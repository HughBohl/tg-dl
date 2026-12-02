// tg-dl Worker: bot Telegram chỉ phục vụ các ID trong OWNER_ID (danh sách cách nhau bởi dấu phẩy),
// xếp hàng việc tải, gọi GitHub Actions, nhận nút "❌ Hủy" (callback_query).
// Secrets (đặt bằng dashboard/wrangler, KHÔNG để trong code): TG_BOT_TOKEN, OWNER_ID, GH_PAT
// Vars: GH_REPO, GH_WORKFLOW, DAILY_LIMIT, MAX_PER_MSG, DRIVE_ROOT_NAME. KV binding: STATE
// Durable Object binding: FWD (class FwdBatch) – gom các tin chuyển tiếp (ảnh/video) thành 1 lượt tải, không đua dữ liệu.
// Durable Object binding: QUOTA (class DailyQuota) – cộng hạn mức ngày tuần tự (mốc mềm 100 lượt).

const LINK_RE = /https?:\/\/(?:t|telegram)\.me\/(c\/\d{5,20}(?:\/\d{1,10})?|[A-Za-z][A-Za-z0-9_]{3,31}(?:\/\d{1,10})?)\/(\d{1,10})(?:-(\d{1,10}))?/g;
const MAX_RANGE = 50;
const LOCK_GRACE_MS = 120_000; // sau khi dispatch, coi như đang chạy 2 phút dù GitHub chưa hiện run
const STALE_ACTIVE_MS = 4 * 3600_000;
const JOB_RE = /^[A-Za-z0-9_-]{1,40}$/;
const PID_RE = /^[a-z0-9]{8,16}$/;
const PENDING_TTL = 86400; // nút hỏi "tải lại?" hết hạn sau 24 giờ
const FWD_ASK_TTL = 15 * 60; // câu hỏi nơi lưu khi chuyển tiếp (kèm ForceReply) hết hạn sau 15 phút
// Chuyển tiếp: gom theo khoảng lặng (debounce) trong 1 Durable Object / chat -> 1 lượt tải.
const BOTAPI_MAX = 20 * 1024 * 1024;   // Bot API getFile chỉ tải được file <= 20 MB
const FWD_QUIET_MS = 4000;             // im lặng 4 giây sau tin cuối -> gom xong
const FWD_MAX_WAIT_MS = 25000;         // tối đa 25 giây kể từ tin đầu (tránh chờ mãi)
const FWD_MAX_STORE = 150;             // giữ tối đa 150 tin mỗi đợt (phần dư báo bỏ)
const DAILY_LIMIT_DEFAULT = 100;       // lượt tải mỗi ngày (có thể đổi bằng biến DAILY_LIMIT)
const FWD_PER_UNIT = 10;               // hạn mức ngày: 10 ảnh/video chuyển tiếp = 1 lượt (bằng 1 link album)
const FID_RE = /^[A-Za-z0-9_-]{20,255}$/;
const FUID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const FNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

const root = (env) => (env.DRIVE_ROOT_NAME || "Tlg");

const HELP = `🤖 tg-dl – tải media Telegram lên Drive (chỉ ảnh/video, không lưu văn bản)

Gửi link tin nhắn. Bot tự chia thư mục:
• 1 link, tin chỉ có 1 ảnh/video → Tlg/đơn lẻ
• 1 link, tin là album (nhiều ảnh/video) → Tlg/album/<số mới> (số lớn nhất + 1)
• Nhiều link trong CÙNG 1 tin nhắn (cách nhau bằng dấu cách, xuống dòng hoặc dấu phẩy) → coi là 1 album, luôn vào Tlg/album/<số mới>
• Khoảng link: https://t.me/c/123456/1521-1530 (tối đa ${MAX_RANGE} tin)
• Link 1 ảnh nằm trong album → bot tự tải CẢ album (các tin cùng nhóm quanh đó, ±10 tin). Link thứ 2 trong cùng album không bị tải trùng.
  Chỉ muốn đúng 1 tin đó: /one <link…>

📨 Chuyển tiếp: chọn nhiều ảnh/video trong nhóm/kênh → Chuyển tiếp → bot này. Bot đợi ~4 giây sau tin cuối rồi gom TẤT CẢ thành 1 lượt:
  Gom xong, nếu không có abNN: bot hỏi "Lưu N ảnh/video này vào đâu?" với nút 📁 Album có sẵn / 🆕 Album mới / ❌ Hủy (thêm 📄 Đơn lẻ nếu chỉ 1 mục).
  Bấm Album có sẵn rồi nhập 47, ab47 hoặc album 47 (1–99999; chưa có thì tạo). Nhập sai thì hỏi lại. Hết hạn 15 phút, nút chỉ dùng 1 lần.
  Muốn bỏ qua câu hỏi: gửi abNN (vd ab42) ngay trước/sau khi chuyển tiếp hoặc ghi vào ô bình luận lúc chuyển tiếp.
  Từ kênh: tải bản gốc bằng tài khoản phụ. Từ nhóm (không có link gốc): tải qua bot, mỗi file tối đa 20 MB (ảnh luôn được; video lớn hơn → gửi link tin gốc).
  Chú thích của tin gốc bị bỏ qua.

Hạn mức ngày (mốc mềm ${DAILY_LIMIT_DEFAULT} lượt, theo giờ UTC+7). /status hiện số LƯỢT, không phải số ảnh:
• 1 link = 1 lượt (link album cũng chỉ 1 lượt, bot tự lấy cả album)
• 10 ảnh/video chuyển tiếp = 1 lượt (làm tròn lên, vd 12 ảnh = 2 lượt)
• Nếu lúc gửi một đợt (một tin có link, hoặc một đợt chuyển tiếp đã gom) số lượt còn dưới ${DAILY_LIMIT_DEFAULT} thì cho tải trọn đợt đó, dù có thể hơi vượt mốc; sau đó khóa đến hết ngày.
• Đã đạt hoặc vượt ${DAILY_LIMIT_DEFAULT} thì không nhận đợt mới. Mỗi đợt tối đa ${MAX_RANGE} link theo khoảng, hoặc 60 ảnh/video chuyển tiếp.

📌 Chọn album ngay trong tin: thêm abNN (NN từ 1 đến 99999) cạnh link, vd:
  https://t.me/c/123456/15 ab42   → tải TẤT CẢ link trong tin vào Tlg/album/42 (chưa có thì tạo)
  Có abNN thì bot không hỏi gì thêm (kể cả link đã tải trước đây, tải lại vẫn được, trùng tên tự thêm _2). Chỉ dùng 1 abNN mỗi tin. Dùng được cùng /main, /sub, /force.

Link đã tải trước đây (không có abNN): bot báo đã lưu ở album nào và hiện các lựa chọn, mỗi lựa chọn một dòng
(tải tiếp link chưa tải vào album đó / tải tất cả vào album đó / tải tất cả vào album mới / Hủy). Nút chỉ dùng 1 lần, hết hạn sau 24 giờ.

/main <link…>  – ép dùng tài khoản chính
/sub <link…>   – chỉ dùng tài khoản phụ
/force <link…> – tải luôn theo cách tự chia, không hỏi dù link đã tải trước đây
/one <link…>   – chỉ tải đúng tin trong link, không tự lấy cả album

Chọn thư mục thủ công:
/cd <đường dẫn> – CHỈ áp dụng cho lần tải kế tiếp (vd: /cd album/17), tính từ thư mục gốc; nếu tin có abNN thì abNN thắng
/auto           – quay lại tự động (mặc định)
/folder         – xem chế độ hiện tại
/mkdir <tên>    – tạo thư mục (tính từ gốc, vd: /mkdir album/50)
/ls [đường dẫn] – liệt kê thư mục con (mặc định: gốc)

/search <link…> – xem link đã lưu ở album/thư mục nào, lúc nào, job nào (chỉ đọc, không tải, không tính lượt)
/status – trạng thái, hàng chờ, số lượt hôm nay
/cancel – hủy việc đang chạy và xóa hàng chờ
/help   – trợ giúp
Khi đang tải có nút ❌ Hủy ngay dưới tin trạng thái.`;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (req.method === "POST" && url.pathname === "/webhook") return await webhook(req, env, ctx);
      if (req.method === "GET" && url.pathname === "/setup") return await setup(req, env);
      if (req.method === "GET" && url.pathname === "/job-state") return await jobState(url, env);
      if (req.method === "POST" && url.pathname === "/job-report") return await jobReport(req, env);
      if (url.pathname === "/") return new Response("ok");
      return new Response("not found", { status: 404 });
    } catch (e) {
      console.error("fetch error", errMsg(env, e));
      return new Response("error", { status: 500 });
    }
  },
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(pump(env).catch((e) => console.error("pump", errMsg(env, e))));
    // Một lần sau khi deploy: đặt menu lệnh cạnh ô nhập (không đụng webhook, không dùng hàng nút cố định).
    ctx.waitUntil(ensureMenu(env).catch((e) => console.error("menu", errMsg(env, e))));
  },
};

// ---------------- helpers ----------------
function parseOwnerIds(raw) {
  const parts = String(raw || "").split(",").map((x) => x.trim()).filter(Boolean);
  for (const p of parts) {
    if (!/^-?[0-9]{1,20}$/.test(p)) throw new Error("OWNER_ID không hợp lệ: mỗi mục phải là số, cách nhau bởi dấu phẩy (vd. 111,222)");
  }
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    if (!seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out;
}
const ownerIds = (env) => parseOwnerIds(env.OWNER_ID);
function firstOwner(env) { try { return ownerIds(env)[0] || ""; } catch { return ""; } }
function isOwner(env, id) { try { return ownerIds(env).includes(String(id ?? "")); } catch { return false; } }

function configured(env) {
  const miss = [];
  if (!env.TG_BOT_TOKEN) miss.push("TG_BOT_TOKEN");
  try { if (!ownerIds(env).length) miss.push("OWNER_ID"); } catch { miss.push("OWNER_ID"); }
  if (!env.GH_PAT) miss.push("GH_PAT");
  return miss;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hmacHex(keyStr, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(keyStr),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
const webhookSecret = async (env) => (await hmacHex(env.TG_BOT_TOKEN, "tg-dl-webhook-v1")).slice(0, 48);
// Chữ ký để workflow hỏi "job này đã bị hủy chưa" (workflow có TG_BOT_TOKEN, không cần secret mới).
const jobSig = (env, job) => hmacHex(env.TG_BOT_TOKEN, `cancel:${job}`);

function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const today = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10); // UTC+7
const limit = (env) => parseInt(env.DAILY_LIMIT || String(DAILY_LIMIT_DEFAULT), 10);

// Che mọi thứ giống secret trước khi gửi ra Telegram hoặc ghi log (phòng lỗi lạ có kèm URL/token).
function redact(env, s) {
  s = String(s ?? "");
  for (const k of ["TG_BOT_TOKEN", "GH_PAT"]) {
    const v = env && env[k];
    if (typeof v === "string" && v.length >= 8) s = s.split(v).join("***");
  }
  return s
    .replace(/bot\d{5,}:[A-Za-z0-9_-]{20,}/g, "bot***")
    .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{16,}/g, "***")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, "***")
    .replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, "***");
}
const errMsg = (env, e) => redact(env, e && e.message ? e.message : "không rõ").slice(0, 300);

async function tg(env, method, body) {
  if (body && typeof body.text === "string") body = { ...body, text: redact(env, body.text) };
  const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) console.error("tg", method, r.status);
  return r;
}

function say(env, text, chatId) {
  let owners;
  try { owners = ownerIds(env); } catch { owners = []; }
  const dest = (chatId != null && String(chatId) !== "") ? String(chatId) : (owners[0] || "");
  if (!dest) return Promise.resolve(null);
  if (owners.length && !owners.includes(dest)) {
    console.warn("chat_id không nằm trong OWNER_ID, bỏ qua gửi tin");
    return Promise.resolve(null);
  }
  return tg(env, "sendMessage", { chat_id: dest, text: String(text).slice(0, 4000), disable_web_page_preview: true });
}

const cancelKb = (jobId) => ({ inline_keyboard: [[{ text: "❌ Hủy", callback_data: `c:${jobId}` }]] });

// Gửi tin trạng thái có nút Hủy; trả về message_id (hoặc "").
async function sendStatus(env, chatId, text, jobId) {
  try {
    const r = await tg(env, "sendMessage", {
      chat_id: String(chatId), text: String(text).slice(0, 4000),
      reply_markup: cancelKb(jobId), disable_web_page_preview: true,
    });
    const j = await r.json().catch(() => ({}));
    return j && j.result && j.result.message_id ? String(j.result.message_id) : "";
  } catch (e) { console.error("sendStatus", e && e.message); return ""; }
}
async function editStatus(env, chatId, msgId, text, jobId /* undefined = bỏ nút */) {
  if (!msgId) return;
  try {
    await tg(env, "editMessageText", {
      chat_id: String(chatId), message_id: Number(msgId), text: String(text).slice(0, 4000),
      reply_markup: jobId ? cancelKb(jobId) : { inline_keyboard: [] }, disable_web_page_preview: true,
    });
  } catch (e) { console.error("editStatus", e && e.message); }
}

async function gh(env, path, init = {}) {
  return fetch(`https://api.github.com/repos/${env.GH_REPO}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GH_PAT}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "tg-dl-worker",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
}

async function getJSON(env, key, def) {
  const v = await env.STATE.get(key);
  if (!v) return def;
  try { return JSON.parse(v); } catch { return def; }
}
const putJSON = (env, key, v, opt) => env.STATE.put(key, JSON.stringify(v), opt);

// Chuẩn hóa thư mục: không '..', không ký tự điều khiển, không \ : ", chuẩn hóa Unicode NFC.
function cleanPath(p) {
  p = String(p || "").trim().normalize("NFC").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
  if (p.length > 200) throw new Error("đường dẫn quá dài (tối đa 200 ký tự)");
  if (/[\u0000-\u001f\u007f\\:"]/.test(p)) throw new Error('đường dẫn có ký tự cấm (\\ : " hoặc ký tự điều khiển)');
  for (const s of p.split("/")) {
    if (s === "." || s === "..") throw new Error("không dùng . hoặc .. ở đây");
    if (s.startsWith("-")) throw new Error("tên thư mục không được bắt đầu bằng -");
  }
  return p;
}
function resolvePath(cur, arg) {
  arg = String(arg || "").trim();
  if (arg === "/" || arg === "") return "";
  const parts = arg.startsWith("/") ? [] : (cur ? cur.split("/") : []);
  for (const s of arg.split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") { parts.pop(); continue; }
    parts.push(s);
  }
  return cleanPath(parts.join("/"));
}

// Tách link; trả {links, group}. group = tin nhắn có nhiều hơn 1 link (sau khi mở rộng khoảng) -> luôn là album.
function planLinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(LINK_RE)) {
    const base = `https://t.me/${m[1]}`;
    const a = parseInt(m[2], 10);
    const b = m[3] ? parseInt(m[3], 10) : a;
    if (b < a) throw new Error(`khoảng ngược: ${a}-${b}`);
    if (b - a + 1 > MAX_RANGE) throw new Error(`khoảng ${a}-${b} quá lớn (tối đa ${MAX_RANGE} tin)`);
    for (let i = a; i <= b; i++) {
      const u = `${base}/${i}`;
      if (!seen.has(u)) { seen.add(u); out.push(u); }
    }
  }
  return { links: out, group: out.length > 1 };
}
const extractLinks = (text) => planLinks(text).links;

function parseCancelData(d) {
  const m = /^c:([A-Za-z0-9_-]{1,40})$/.exec(String(d || ""));
  return m ? m[1] : "";
}

const newJobId = () => `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const newPid = () => {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => (x % 36).toString(36)).join("");
};

// Khóa chuẩn hóa của 1 link: "c/<id>/<msg>" hoặc "u/<tên_thường>/<msg>". Link chủ đề (c/<id>/<topic>/<msg>) cũng về "c/<id>/<msg>".
function linkKey(link) {
  const m = /^https?:\/\/(?:t|telegram)\.me\/(?:c\/(\d{5,20})(?:\/\d{1,10})?|([A-Za-z][A-Za-z0-9_]{3,31}))\/(\d{1,10})$/.exec(String(link || ""));
  if (!m) return "";
  return m[1] ? `c/${m[1]}/${parseInt(m[3], 10)}` : `u/${m[2].toLowerCase()}/${parseInt(m[3], 10)}`;
}
const doneKey = (key) => `done:${key}`;

// Dòng "📁 Lưu vào: ..." trên tin trạng thái (xếp hàng và đang chạy).
// folder có giá trị (abNN / số album / /cd / đơn lẻ) → Tlg/<đường dẫn>;
// folder rỗng + group → album mới (số sẽ báo khi xong); không group → tự chia.
function destLine(env, job) {
  const r = root(env);
  const f = String(job && job.folder != null ? job.folder : "").normalize("NFC");
  if (f) return `📁 Lưu vào: ${r}/${f}`;
  if (job && job.group) return `📁 Lưu vào: ${r}/album mới (số sẽ báo khi xong)`;
  return `📁 Lưu vào: ${r} (tự chia: 1 ảnh/video → đơn lẻ, album → album mới)`;
}

// Tên thư mục để hiển thị: "album/17" -> "album 17".
function prettyFolder(f) {
  f = String(f || "").normalize("NFC");
  if (!f) return "(không rõ thư mục)";
  const m = /^album\/(\d+)$/i.exec(f);
  return m ? `album ${m[1]}` : f;
}
const fmtDate = (ms) => {
  if (!ms) return "";
  const d = new Date(ms + 7 * 3600_000).toISOString();
  return `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
};
// Giờ đầy đủ theo UTC+7 (cho /search): 29/11/2026 10:00
const fmtDateTime = (ms) => {
  if (!ms) return "";
  const d = new Date(ms + 7 * 3600_000).toISOString();
  return `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)} ${d.slice(11, 16)}`;
};
const SEARCH_MAX = 30; // /search chỉ đọc, giới hạn thấp hơn tải để tin trả lời không bị cắt (giới hạn 4000 ký tự)
// Menu lệnh cạnh ô nhập (setMyCommands). Không dùng hàng nút cố định (reply keyboard).
const BOT_COMMANDS = [
  ["search", "Tìm album đã lưu của link"],
  ["one", "Chỉ tải đúng 1 tin, không cả album"],
  ["status", "Trạng thái, hàng chờ, lượt hôm nay"],
  ["ls", "Liệt kê thư mục Drive"],
  ["mkdir", "Tạo thư mục"],
  ["cd", "Chọn thư mục cho lần tải kế tiếp"],
  ["auto", "Quay lại chia thư mục tự động"],
  ["folder", "Xem chế độ thư mục hiện tại"],
  ["main", "Tải bằng tài khoản chính"],
  ["sub", "Tải bằng tài khoản phụ"],
  ["force", "Tải luôn, không hỏi trùng"],
  ["cancel", "Hủy việc đang chạy và hàng chờ"],
  ["help", "Trợ giúp"],
].map(([command, description]) => ({ command, description }));
const shortLink = (l) => String(l).startsWith("tgf:") ? `ảnh/video chuyển tiếp …${String(l).slice(-6)}` : String(l).replace(/^https?:\/\//, "");

// ---------------- chuyển tiếp (forward) ----------------
// Mỗi tin chuyển tiếp là 1 update riêng. Mã định danh 1 mục: link gốc (nếu có) hoặc "tgf:<file_unique_id>".
const fileRef = (f) => (f.l ? f.l : `tgf:${f.u}`);
// Khóa "đã tải": link -> c/<id>/<msg> | u/<tên>/<msg>; file -> f/<file_unique_id>
function refKey(ref) {
  ref = String(ref || "");
  if (ref.startsWith("tgf:")) { const u = ref.slice(4); return FUID_RE.test(u) ? `f/${u}` : ""; }
  return linkKey(ref);
}

const fwdCost = (n) => (n > 0 ? Math.ceil(n / FWD_PER_UNIT) : 0);

// Hạn mức ngày (mốc mềm): nếu số lượt đã dùng còn dưới cap thì cho trọn đợt (có thể vượt cap), rồi khóa.
// Cộng dồn qua Durable Object QUOTA để các đợt đến đồng thời không lọt cả hai.
async function chargeDayKv(env, cost, cap, day) {
  const dk = `count:${day}`;
  const used = parseInt((await env.STATE.get(dk)) || "0", 10);
  if (used >= cap) return { ok: false, used, cap };
  const after = used + cost;
  await env.STATE.put(dk, String(after), { expirationTtl: 3 * 86400 });
  return { ok: true, used, after, cap };
}
let _chargeQ = Promise.resolve();
async function chargeDay(env, cost) {
  const cap = limit(env);
  const day = today();
  cost = Number(cost) || 0;
  if (cost <= 0) {
    const used = parseInt((await env.STATE.get(`count:${day}`)) || "0", 10);
    return { ok: true, used, after: used, cap };
  }
  if (env.QUOTA && env.QUOTA.idFromName) {
    try {
      const stub = env.QUOTA.get(env.QUOTA.idFromName("daily"));
      const r = await stub.fetch(new Request("https://quota/charge", { method: "POST", body: JSON.stringify({ cost, cap, day }) }));
      const j = await r.json();
      if (j && typeof j.ok === "boolean") return j;
    } catch (e) { console.error("chargeDay", e && e.message); }
  }
  const run = () => chargeDayKv(env, cost, cap, day);
  let done;
  _chargeQ = _chargeQ.then(run, run).then((v) => { done = { ok: true, v }; return v; }, (e) => { done = { ok: false, e }; throw e; });
  await _chargeQ;
  if (!done.ok) throw done.e;
  return done.v;
}
export class DailyQuota {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(req) {
    let body = {};
    try { body = await req.json(); } catch { body = {}; }
    const cost = Number(body.cost) || 0;
    const cap = Number.isFinite(Number(body.cap)) ? Number(body.cap) : limit(this.env);
    const day = String(body.day || today());
    return Response.json(await chargeDayKv(this.env, cost, cap, day));
  }
}

const isForwarded = (m) => !!(m && (m.forward_origin || m.forward_from || m.forward_from_chat || m.forward_sender_name || m.forward_date));

const EXT_BY_MIME = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "image/heif": "heic",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv", "video/x-msvideo": "avi", "video/mpeg": "mpg",
};
// Lấy ảnh/video trong 1 tin. Trả {f,u,s,k,e} | {skip:true} (có file nhưng không phải ảnh/video) | null (không có file).
function extractMedia(m) {
  if (!m || typeof m !== "object") return null;
  let o = null, k = "", ext = "";
  if (Array.isArray(m.photo) && m.photo.length) {
    const area = (x) => (x && x.width ? x.width : 0) * (x && x.height ? x.height : 0);
    o = m.photo.slice().sort((a, b) => ((a.file_size || 0) - (b.file_size || 0)) || (area(a) - area(b))).pop();
    k = "photo"; ext = "jpg";
  } else if (m.video) { o = m.video; k = "video"; }
  else if (m.animation) { o = m.animation; k = "anim"; }
  else if (m.video_note) { o = m.video_note; k = "video"; ext = "mp4"; }
  else if (m.document) {
    const mt = String(m.document.mime_type || "").toLowerCase();
    if (!/^(image|video)\//.test(mt)) return { skip: true };
    o = m.document; k = "doc";
  } else if (m.audio || m.voice || m.sticker) return { skip: true };
  if (!o) return null;
  const f = String(o.file_id || ""), u = String(o.file_unique_id || "");
  if (!FID_RE.test(f) || !FUID_RE.test(u)) return { skip: true };
  if (!ext) {
    const fe = /\.([A-Za-z0-9]{1,5})$/.exec(String(o.file_name || ""));
    const mt = String(o.mime_type || "").toLowerCase();
    ext = fe ? fe[1].toLowerCase() : (EXT_BY_MIME[mt] || (/^image\//.test(mt) ? "jpg" : "mp4"));
  }
  if (!/^[a-z0-9]{1,5}$/.test(ext)) ext = k === "photo" ? "jpg" : "mp4";
  const s = Number.isSafeInteger(o.file_size) && o.file_size > 0 ? o.file_size : 0;
  return { f, u, s, k, e: ext };
}
// Nguồn của tin chuyển tiếp: kênh -> có link gốc (tải bằng tdl, đủ dung lượng); nhóm/người/ẩn -> không có link (tải qua Bot API).
function fwdSource(m) {
  if (!isForwarded(m)) return { key: "self", link: "" };
  const o = m.forward_origin || null;
  let chat = null, mid = 0;
  if (o && o.type === "channel" && o.chat) { chat = o.chat; mid = o.message_id; }
  else if (!o && m.forward_from_chat && m.forward_from_chat.type === "channel") { chat = m.forward_from_chat; mid = m.forward_from_message_id; }
  if (chat && Number.isInteger(mid) && mid > 0) {
    let link = "";
    const un = String(chat.username || "");
    const id = String(chat.id ?? "");
    if (/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(un)) link = `https://t.me/${un}/${mid}`;
    else if (/^-100\d{5,20}$/.test(id)) link = `https://t.me/c/${id.slice(4)}/${mid}`;
    if (!linkKey(link)) link = "";
    return { key: `ch:${id || un}`, link };
  }
  // nhóm: Bot API không cho biết nhóm gốc / số tin, nên mọi tin từ nhóm/người/ẩn danh coi là cùng 1 nguồn
  return { key: "grp", link: "" };
}
// Tin chỉ có abNN (không link, không chữ khác) -> dùng làm đích cho đợt chuyển tiếp đang gom.
function onlyTarget(text) {
  const toks = String(text || "").split(/[\s,;]+/).filter(Boolean);
  return toks.length > 0 && toks.length <= 3 && toks.every((t) => /^ab\d+$/i.test(t));
}

// ---------------- routes ----------------
async function jobState(url, env) {
  if (!env.TG_BOT_TOKEN) return new Response("not configured", { status: 503 });
  const job = url.searchParams.get("job") || "";
  const sig = url.searchParams.get("sig") || "";
  if (!JOB_RE.test(job) || !safeEq(sig, await jobSig(env, job))) return new Response("forbidden", { status: 403 });
  return new Response((await env.STATE.get(`cancel:${job}`)) ? "cancel" : "ok", { headers: { "cache-control": "no-store" } });
}

// Workflow báo kết quả (đã upload xong) để Worker ghi nhớ "link nào đã lưu ở đâu".
// Xác thực: x-sig = HMAC-SHA256(bot_token, "report:<job_id>\n<thân yêu cầu>"), cùng cách ký như /job-state.
async function jobReport(req, env) {
  if (!env.TG_BOT_TOKEN) return new Response("not configured", { status: 503 });
  const raw = await req.text();
  if (raw.length > 200_000) return new Response("too large", { status: 413 });
  let b;
  try { b = JSON.parse(raw); } catch { return new Response("bad request", { status: 400 }); }
  const job = b && typeof b.job_id === "string" ? b.job_id : "";
  if (!JOB_RE.test(job)) return new Response("bad request", { status: 400 });
  const want = await hmacHex(env.TG_BOT_TOKEN, `report:${job}\n${raw}`);
  if (!safeEq(req.headers.get("x-sig") || "", want)) return new Response("forbidden", { status: 403 });
  if (await env.STATE.get(`reported:${job}`)) return new Response("dup"); // chỉ nhận 1 lần mỗi job
  let folder;
  try { folder = cleanPath(b.folder); } catch { return new Response("bad folder", { status: 400 }); }
  const kind = ["album", "single", "custom"].includes(b.kind) ? b.kind : "custom";
  const items = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
  const now = Date.now();
  const keys = new Set();
  for (const it of items) {
    // media chuyển tiếp: ghi nhớ theo file_unique_id (lần sau chuyển tiếp lại cùng ảnh -> hỏi như link đã tải)
    const fu = it && typeof it.fu === "string" && FUID_RE.test(it.fu) ? it.fu : "";
    if (fu) keys.add(`f/${fu}`);
    const key = linkKey(it && it.link);
    if (!key) continue;
    keys.add(key);
    // Tin trong cùng album (tdl --group) cũng coi như đã tải: chỉ suy ra được với link c/<id>/…, vì tên file chứa DialogID.
    const cm = /^c\/(\d+)\//.exec(key);
    if (cm && Array.isArray(it.pairs)) {
      for (const pr of it.pairs.slice(0, 100)) {
        const d = String((pr && pr.d) ?? "").replace(/^-100/, "");
        const mid = Number(pr && pr.m);
        if (d === cm[1] && Number.isInteger(mid) && mid > 0 && mid < 1e10) keys.add(`c/${cm[1]}/${mid}`);
      }
    }
  }
  for (const k of keys) await putJSON(env, doneKey(k), { f: folder, k: kind, d: now, j: job });
  await env.STATE.put(`reported:${job}`, "1", { expirationTtl: 7 * 86400 });
  return new Response(`ok ${keys.size}`);
}

async function setup(req, env) {
  let owners;
  try { owners = ownerIds(env); } catch (e) {
    return new Response(e.message, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  const miss = configured(env).filter((k) => k !== "GH_PAT");
  if (miss.length) return new Response(`Thiếu secret: ${miss.join(", ")}`, { status: 503 });
  const origin = new URL(req.url).origin;
  // /setup là trang công khai: nếu webhook đã đúng và đang chạy tốt thì không làm gì (không ghi KV, không bỏ tin đang chờ),
  // để người lạ gọi liên tục cũng không phá được bot hay làm cạn hạn mức ghi KV.
  try {
    const wi = await (await tg(env, "getWebhookInfo", {})).json();
    const r = wi && wi.result;
    const au = (r && r.allowed_updates) || [];
    if (r && r.url === `${origin}/webhook` && au.includes("message") && au.includes("callback_query") && !/40[13]/.test(String(r.last_error_message || ""))) {
      return new Response("Webhook đã đặt sẵn ✅ (không cần làm lại)", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  } catch (e) { console.error("getWebhookInfo", errMsg(env, e)); }
  // chống spam: tối đa 1 lần/phút
  if (await env.STATE.get("setup-lock")) return new Response("Thử lại sau 1 phút", { status: 429 });
  await env.STATE.put("setup-lock", "1", { expirationTtl: 60 });
  const r1 = await tg(env, "setWebhook", {
    url: `${origin}/webhook`,
    secret_token: await webhookSecret(env),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
    max_connections: 5,
  });
  const j1 = await r1.json().catch(() => ({}));
  const commands = BOT_COMMANDS;
  for (const id of owners) {
    await tg(env, "setMyCommands", { commands, scope: { type: "chat", chat_id: Number(id) } });
  }
  return new Response(j1.ok ? "Webhook đã đặt xong ✅" : `setWebhook lỗi: ${j1.description || r1.status}`,
    { status: j1.ok ? 200 : 502, headers: { "content-type": "text/plain; charset=utf-8" } });
}

async function webhook(req, env, ctx) {
  if (!env.TG_BOT_TOKEN) return new Response("not configured", { status: 503 });
  try { if (!ownerIds(env).length) return new Response("not configured", { status: 503 }); }
  catch { return new Response("not configured", { status: 503 }); }
  const got = req.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!safeEq(got, await webhookSecret(env))) return new Response("forbidden", { status: 403 });
  let upd;
  try { upd = await req.json(); } catch { return new Response("ok"); }
  if (!upd || typeof upd !== "object") return new Response("ok");

  const msg = upd.message;
  const cb = upd.callback_query;
  const from = msg ? msg.from : cb ? cb.from : null;
  const chat = msg ? msg.chat : cb && cb.message ? cb.message.chat : null;
  // Chỉ các ID trong OWNER_ID, chỉ chat riêng; người khác: im lặng hoàn toàn (kể cả nút bấm).
  if (!from || !isOwner(env, from.id) || !chat || chat.type !== "private" || String(chat.id) !== String(from.id)) return new Response("ok");

  if (typeof upd.update_id === "number") {
    const k = `upd:${upd.update_id}`;
    if (await env.STATE.get(k)) return new Response("ok"); // Telegram gửi lặp
    await env.STATE.put(k, "1", { expirationTtl: 86400 });
  }
  const chatId = String(chat.id);
  if (cb) {
    ctx.waitUntil(onCallback(env, cb, chatId).catch((e) => console.error("callback", errMsg(env, e))));
    return new Response("ok");
  }
  ctx.waitUntil(handle(env, msg, chatId).catch(async (e) => {
    console.error("handle", errMsg(env, e));
    await say(env, `⚠️ Lỗi: ${errMsg(env, e)}`, chatId).catch(() => {});
  }));
  return new Response("ok");
}

// ---------------- gom tin chuyển tiếp ----------------
// Mỗi chat có 1 Durable Object (FWD) giữ các mục của đợt đang gom. DO chạy tuần tự (không đua ghi như KV),
// đặt alarm = min(tin cuối + 4 giây, tin đầu + 25 giây). Alarm xóa đợt TRƯỚC rồi mới xử lý => không bao giờ xử lý 2 lần.
async function collectForward(env, msg, chatId, media, targetN = 0) {
  if (!env.FWD || typeof env.FWD.idFromName !== "function") {
    return say(env, "⚠️ Tính năng nhận ảnh/video chuyển tiếp chưa được bật trên Worker (thiếu Durable Object FWD). Tạm thời hãy gửi link tin.", chatId);
  }
  const mid = Number(msg.message_id);
  if (!Number.isSafeInteger(mid) || mid <= 0) return;
  let item;
  if (targetN) item = { t: "a", m: mid, a: targetN };
  else if (!media || media.skip) item = { t: "x", m: mid };
  else {
    const src = fwdSource(msg);
    item = { t: "m", m: mid, f: media.f, u: media.u, s: media.s, k: media.k, e: media.e, src: src.key, l: src.link };
    const g = String(msg.media_group_id || "");
    if (/^[0-9A-Za-z_-]{1,40}$/.test(g)) item.g = g;
    // ảnh/video gửi thẳng (không chuyển tiếp): chú thích là của Đại Ca -> nhận abNN trong đó
    if (!isForwarded(msg) && msg.caption) { const t = parseTarget(msg.caption); if (t.n) item.a = t.n; }
  }
  const stub = env.FWD.get(env.FWD.idFromName(`chat:${chatId}`));
  const r = await stub.fetch("https://fwd/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat: String(chatId), item }) });
  if (!r.ok) throw new Error(`không lưu được tin chuyển tiếp (HTTP ${r.status})`);
}

export class FwdBatch {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(req) {
    let b;
    try { b = await req.json(); } catch { return new Response("bad", { status: 400 }); }
    const it = b && b.item;
    const chat = String((b && b.chat) || "");
    if (!/^-?\d{1,20}$/.test(chat) || !it || !["m", "a", "x"].includes(it.t) || !Number.isSafeInteger(it.m)) return new Response("bad", { status: 400 });
    const st = this.state.storage;
    const now = Date.now();
    let first = await st.get("first");
    if (!first) { first = now; await st.put("first", first); }
    await st.put("chat", chat);
    const n = (await st.get("n")) || 0;
    if (n >= FWD_MAX_STORE) await st.put("over", ((await st.get("over")) || 0) + 1);
    else {
      const key = `i:${String(it.m).padStart(12, "0")}`;           // cùng message_id gửi lặp -> ghi đè, không nhân đôi
      if (!(await st.get(key))) await st.put("n", n + 1);
      await st.put(key, it);
    }
    await st.setAlarm(Math.min(now + FWD_QUIET_MS, first + FWD_MAX_WAIT_MS));
    return new Response("ok");
  }
  async alarm() {
    const st = this.state.storage;
    const items = [...(await st.list({ prefix: "i:" })).values()];
    const chat = await st.get("chat");
    const over = (await st.get("over")) || 0;
    await st.deleteAll(); // nhận đợt này trước khi làm gì khác: lỗi giữa chừng cũng không xử lý lại
    if (!chat || !items.length) return;
    try { await flushForward(this.env, chat, items, over); }
    catch (e) {
      console.error("flushForward", errMsg(this.env, e));
      await say(this.env, `⚠️ Lỗi khi xử lý ảnh/video chuyển tiếp: ${errMsg(this.env, e)}\nKhông có gì được tải. Hãy chuyển tiếp lại.`, chat).catch(() => {});
    }
  }
}

// Xử lý 1 đợt đã gom: chọn đích (abNN), loại mục không tải được, tách theo nguồn, rồi đi chung đường với link (hỏi trùng / xếp hàng).
async function flushForward(env, chatId, raw, over = 0) {
  const reply = (t) => say(env, t, chatId);
  const items = raw.filter((i) => i && Number.isSafeInteger(i.m)).sort((a, b) => a.m - b.m);
  const media = items.filter((i) => i.t === "m" && FID_RE.test(String(i.f)) && FUID_RE.test(String(i.u)));
  const other = items.filter((i) => i.t === "x").length;
  const ns = new Set(items.filter((i) => (i.t === "a" || i.t === "m") && Number.isInteger(i.a) && i.a >= 1 && i.a <= 99999).map((i) => i.a));
  if (ns.size > 1) return reply(`❌ Đợt chuyển tiếp có nhiều vị trí khác nhau (${[...ns].map((n) => "ab" + n).join(", ")}). Chỉ dùng một abNN. Chưa tải gì – hãy chuyển tiếp lại.`);
  const n = ns.size ? [...ns][0] : 0;
  if (!media.length) {
    if (n) return reply(`📌 Đã nhận ab${n} nhưng không thấy ảnh/video chuyển tiếp nào trong vài giây.\nGửi abNN ngay trước hoặc ngay sau khi chuyển tiếp (hoặc ghi vào ô bình luận lúc chuyển tiếp), hoặc ghi cạnh link.`);
    return reply("ℹ️ Không có ảnh/video nào để tải trong (các) tin vừa gửi/chuyển tiếp. Bot chỉ tải ảnh/video, không lưu văn bản, PDF hay sticker. Muốn tải theo link thì gửi link t.me.");
  }
  const miss = configured(env);
  if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);
  const notes = [];
  if (other) notes.push(`ℹ️ Bỏ qua ${other} tin không phải ảnh/video.`);
  const maxPer = parseInt(env.MAX_PER_MSG || "60", 10);
  let list = media;
  if (list.length > maxPer || over) {
    notes.push(`⚠️ Một lượt nhận tối đa ${maxPer} ảnh/video: bỏ ${list.length - Math.min(list.length, maxPer) + over} mục cuối. Chuyển tiếp phần còn lại thành đợt sau.`);
    list = list.slice(0, maxPer);
  }
  const big = list.filter((i) => !i.l && i.s > BOTAPI_MAX);
  if (big.length) {
    notes.push(`⚠️ Bỏ ${big.length} file lớn hơn 20 MB: nhóm không cho bot biết tin gốc nên chỉ tải được qua Bot API (tối đa 20 MB/file). Với file đó hãy nhấn giữ tin trong nhóm → Sao chép liên kết rồi gửi link cho bot.`);
    list = list.filter((i) => !big.includes(i));
  }
  if (!list.length) return reply(notes.join("\n"));
  // tách theo nguồn: mỗi kênh một lượt; mọi tin từ nhóm (không rõ nhóm gốc) là một nguồn; ảnh gửi thẳng là một nguồn
  const groups = new Map();
  for (const i of list) { if (!groups.has(i.src)) groups.set(i.src, []); groups.get(i.src).push(i); }
  if (groups.size > 1) notes.push(`ℹ️ Ảnh/video đến từ ${groups.size} nguồn khác nhau → tách thành ${groups.size} lượt tải (mỗi nguồn 1 album).`);
  let first = true;
  for (const its of groups.values()) {
    const files = its.map((i, k) => ({ f: i.f, u: i.u, s: i.s || 0, n: `fwd_${String(k + 1).padStart(3, "0")}_${i.u}.${i.e || "jpg"}`, l: i.l || "" }))
      .filter((f) => FNAME_RE.test(f.n));
    await planForward(env, chatId, files, n, first ? notes.join("\n") : "");
    first = false;
  }
}

async function planForward(env, chatId, files, n, note) {
  const target = n ? `album/${n}` : "";
  const busy = await inflightMap(env);
  const busyF = files.filter((f) => busy.has(refKey(fileRef(f))));
  if (busyF.length) {
    files = files.filter((f) => !busy.has(refKey(fileRef(f))));
    const jobs = [...new Set(busyF.map((f) => busy.get(refKey(fileRef(f)))))].join(", ");
    if (!files.length) return say(env, `⏳ ${busyF.length === 1 ? "Ảnh/video này" : `Cả ${busyF.length} ảnh/video này`} đang trong hàng chờ/đang tải (job ${jobs}).`, chatId);
    note = (note ? note + "\n" : "") + `⏳ Bỏ qua ${busyF.length} mục đang trong hàng chờ/đang tải (job ${jobs}).`;
  }
  const refs = files.map(fileRef);
  if (!target) {
    const dups = await findDups(env, refs);
    if (dups.length) return askChoice(env, chatId, { links: refs, dups, account: "auto", note, files, expand: false });
    return askFwdDest(env, chatId, { files, note });
  }
  note = (note ? note + "\n" : "") + `📌 Theo ab${n}: tải tất cả vào album ${n}.`;
  const r = await enqueue(env, { chatId, links: [], files, account: "auto", group: files.length > 1 || !!target, folder: target || undefined, note, expand: false });
  if (!r.ok) return say(env, r.text, chatId);
}

// Hỏi nơi lưu khi chuyển tiếp không có abNN (chưa tính lượt). Nút 1 lần, hết hạn 15 phút.
function parseDestData(d) {
  const m = /^d:([a-z0-9]{8,16}):([ansx])$/.exec(String(d || ""));
  return m ? { pid: m[1], code: m[2] } : null;
}
// "47" | "ab47" | "album 47" | "album/47" -> {n} hoặc {error}
function parseAlbumNum(text) {
  const s = String(text || "").trim();
  const m = /^(?:ab\s*|album\s*\/?\s*)?(\d{1,5})$/i.exec(s);
  if (!m) return { error: "Số album không hợp lệ. Nhập số từ 1 đến 99999 (vd 47, ab47 hoặc album 47)." };
  const n = parseInt(m[1], 10);
  if (n < 1 || n > 99999) return { error: "Số album không hợp lệ. Nhập số từ 1 đến 99999 (vd 47, ab47 hoặc album 47)." };
  return { n };
}

async function askFwdDest(env, chatId, { files, note }) {
  const pid = newPid();
  const n = files.length;
  const single = n === 1;
  const codes = single ? ["a", "n", "s", "x"] : ["a", "n", "x"];
  const rows = [
    [{ text: "📁 Album có sẵn", callback_data: `d:${pid}:a` }],
    [{ text: "🆕 Album mới", callback_data: `d:${pid}:n` }],
  ];
  if (single) rows.push([{ text: "📄 Đơn lẻ", callback_data: `d:${pid}:s` }]);
  rows.push([{ text: "❌ Hủy", callback_data: `d:${pid}:x` }]);
  let text = `Lưu ${n} ảnh/video này vào đâu?`;
  if (note) text += `\n${note}`;
  const entry = { v: 3, chat_id: chatId, files, links: files.map(fileRef), codes, account: "auto", msg_id: "", created: Date.now(), expand: false, note: note || "" };
  await putJSON(env, `pending:${pid}`, entry, { expirationTtl: FWD_ASK_TTL });
  const r = await tg(env, "sendMessage", { chat_id: String(chatId), text: text.slice(0, 4000), reply_markup: { inline_keyboard: rows }, disable_web_page_preview: true });
  const j = await r.json().catch(() => ({}));
  const mid = j && j.result && j.result.message_id ? String(j.result.message_id) : "";
  if (!mid) { await env.STATE.delete(`pending:${pid}`); return; }
  entry.msg_id = mid;
  await putJSON(env, `pending:${pid}`, entry, { expirationTtl: FWD_ASK_TTL });
}

async function startAlbumPrompt(env, chatId, p, pid, fromMsgId, again) {
  const entry = {
    v: 3, wait: "album", chat_id: chatId, files: p.files || [], links: p.links || [],
    account: p.account || "auto", created: p.created || Date.now(), wait_at: Date.now(),
    expand: false, note: p.note || "", src_msg: fromMsgId || p.src_msg || p.msg_id || "",
  };
  await putJSON(env, `pending:${pid}`, entry, { expirationTtl: FWD_ASK_TTL });
  const text = again
    ? `${again}\nNhập số album (vd 47, ab47 hoặc album 47).`
    : "Nhập số album (vd 47)";
  const r = await tg(env, "sendMessage", {
    chat_id: String(chatId), text: text.slice(0, 4000),
    reply_markup: { force_reply: true, input_field_placeholder: "47, ab47 hoặc album 47", selective: true },
    disable_web_page_preview: true,
  });
  const j = await r.json().catch(() => ({}));
  const mid = j && j.result && j.result.message_id ? String(j.result.message_id) : "";
  if (!mid) { await say(env, "⚠️ Không gửi được câu hỏi số album. Hãy gửi abNN hoặc chuyển tiếp lại.", chatId); return; }
  entry.prompt_id = mid;
  await putJSON(env, `pending:${pid}`, entry, { expirationTtl: FWD_ASK_TTL });
  await env.STATE.put(`fwdprompt:${chatId}:${mid}`, pid, { expirationTtl: FWD_ASK_TTL });
  if (entry.src_msg) await env.STATE.put(`fwdprompt:${chatId}:${entry.src_msg}`, pid, { expirationTtl: FWD_ASK_TTL });
}

async function onDestCallback(env, cb, chatId, { pid, code }, answer) {
  if (configured(env).length) return answer("Bot chưa cấu hình xong.");
  const msgId = cb.message ? String(cb.message.message_id) : "";
  if (await env.STATE.get(`claimed:${pid}`)) return answer("Bạn đã chọn rồi.");
  const p = await getJSON(env, `pending:${pid}`, null);
  if (!p || p.v !== 3 || p.wait === "album") {
    await answer("Yêu cầu này đã hết hạn.");
    await editStatus(env, chatId, msgId, "⌛ Yêu cầu này đã hết hạn (quá 15 phút). Hãy chuyển tiếp lại nếu vẫn muốn tải.");
    return;
  }
  if (String(p.chat_id) !== String(chatId) || (p.msg_id && msgId && String(p.msg_id) !== msgId) || !(p.codes || []).includes(code)) return answer("Nút không hợp lệ.");
  if (code === "a") {
    await env.STATE.put(`claimed:${pid}`, "1", { expirationTtl: 2 * 86400 });
    await answer("Nhập số album.");
    await editStatus(env, chatId, msgId, "📁 Đã chọn album có sẵn. Nhập số album (vd 47, ab47 hoặc album 47).\nHết hạn sau 15 phút.");
    return startAlbumPrompt(env, chatId, p, pid, msgId);
  }
  await env.STATE.put(`claimed:${pid}`, "1", { expirationTtl: 2 * 86400 });
  await env.STATE.delete(`pending:${pid}`);
  if (code === "x") {
    await answer("Đã hủy.");
    await editStatus(env, chatId, msgId, "❌ Đã hủy, không tải gì.");
    return;
  }
  const files = p.files || [];
  if (!files.length) { await answer("Không còn ảnh/video nào để tải."); await editStatus(env, chatId, msgId, "⏭ Không còn ảnh/video nào để tải."); return; }
  await answer("Đang xếp hàng…");
  const group = code !== "s"; // Album mới luôn là album (kể cả 1 mục); Đơn lẻ = không group
  const folder = code === "s" ? "đơn lẻ" : "";
  const note = code === "s"
    ? "📄 Tải vào đơn lẻ."
    : `🆕 Tải ${files.length} ảnh/video vào album mới.`;
  const r = await enqueue(env, { chatId, links: [], files, account: p.account || "auto", group, folder, jobId: `j${pid}`, reuseMsgId: msgId, note, expand: false });
  if (!r.ok) await editStatus(env, chatId, msgId, r.text);
}

// Trả lời ForceReply số album. "skip" = để handle xử lý lệnh/link bình thường (không nuốt).
async function answerFwdAlbum(env, msg, chatId) {
  const replyTo = msg.reply_to_message && Number(msg.reply_to_message.message_id);
  if (!Number.isSafeInteger(replyTo) || replyTo <= 0) return "skip";
  const pid = await env.STATE.get(`fwdprompt:${chatId}:${replyTo}`);
  if (!pid || !PID_RE.test(pid)) return "skip";
  const text = String(msg.text || "").trim();
  if (text.startsWith("/") || planLinksSafe(text).length) return "skip";
  const p = await getJSON(env, `pending:${pid}`, null);
  if (!p || p.v !== 3 || p.wait !== "album" || String(p.chat_id) !== String(chatId)) {
    await say(env, "⌛ Yêu cầu nhập số album đã hết hạn (quá 15 phút). Hãy chuyển tiếp lại nếu vẫn muốn tải.", chatId);
    return "done";
  }
  const age = Date.now() - (p.wait_at || p.created || 0);
  if (age > FWD_ASK_TTL * 1000) {
    await env.STATE.delete(`pending:${pid}`);
    await say(env, "⌛ Yêu cầu nhập số album đã hết hạn (quá 15 phút). Hãy chuyển tiếp lại nếu vẫn muốn tải.", chatId);
    return "done";
  }
  const num = parseAlbumNum(text);
  if (num.error) {
    await startAlbumPrompt(env, chatId, p, pid, p.src_msg, num.error);
    return "retry";
  }
  const files = p.files || [];
  if (!files.length) { await env.STATE.delete(`pending:${pid}`); await say(env, "⏭ Không còn ảnh/video nào để tải.", chatId); return "done"; }
  await env.STATE.delete(`pending:${pid}`);
  const note = `📌 Album có sẵn: tải ${files.length} ảnh/video vào album ${num.n}.`;
  const r = await enqueue(env, { chatId, links: [], files, account: p.account || "auto", group: true, folder: `album/${num.n}`, jobId: `j${pid}`, reuseMsgId: p.src_msg || "", note, expand: false });
  if (!r.ok) await say(env, r.text, chatId);
  return "done";
}


// ---------------- hủy ----------------
async function activeRuns(env) {
  const r = await gh(env, `/actions/workflows/${env.GH_WORKFLOW}/runs?per_page=20`);
  if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`);
  const j = await r.json();
  return (j.workflow_runs || []).filter((x) => x.status !== "completed" && /^download /.test(x.display_title || x.name || ""));
}

// Trả về: "queued" (đã xóa khỏi hàng), "running" (đã gửi lệnh hủy), "none" (không còn chạy).
async function cancelJob(env, jobId) {
  await env.STATE.put(`cancel:${jobId}`, "1", { expirationTtl: 86400 });
  const q = await getJSON(env, "queue", []);
  const idx = q.findIndex((j) => j.job_id === jobId);
  if (idx >= 0) {
    const [job] = q.splice(idx, 1);
    await putJSON(env, "queue", q);
    await editStatus(env, job.chat_id || firstOwner(env), job.msg_id, `⏹ Đã hủy job ${jobId} (chưa chạy).`);
    return "queued";
  }
  let runs = [];
  try { runs = (await activeRuns(env)).filter((x) => (x.display_title || "").includes(jobId)); } catch (e) { console.error(e.message); }
  const act = await getJSON(env, "active", null);
  const recent = act && act.job_id === jobId && Date.now() - act.at < LOCK_GRACE_MS;
  if (!runs.length && !recent) return "none";
  for (const x of runs) await gh(env, `/actions/runs/${x.id}/cancel`, { method: "POST" }).catch(() => {});
  return "running";
}

function parseDupData(d) {
  const m = /^([yn]):([a-z0-9]{8,16})$/.exec(String(d || ""));
  return m && PID_RE.test(m[2]) ? { yes: m[1] === "y", pid: m[2] } : null;
}

// Vị trí lưu viết ngay trong tin: token "abNN" (không phân biệt hoa thường) đứng riêng, cách link bằng dấu cách/xuống dòng/dấu phẩy.
// Trả {n} (0 = không có) hoặc {error}.
function parseTarget(text) {
  const toks = String(text || "").replace(LINK_RE, " ").split(/[\s,;]+/).filter(Boolean);
  if (toks.length && toks[0].startsWith("/")) toks.shift(); // bỏ /main /sub /force
  const nums = new Set();
  for (const tok of toks) {
    const m = /^ab(\d+)$/i.exec(tok);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (m[1].length > 5 || n < 1 || n > 99999) return { error: `Vị trí "${tok.slice(0, 20)}" không hợp lệ: dùng ab1 … ab99999 (vd: ab42).` };
    nums.add(n);
  }
  if (nums.size > 1) return { error: `Tin có nhiều vị trí khác nhau (${[...nums].map((n) => "ab" + n).join(", ")}). Chỉ dùng một abNN mỗi tin.` };
  return { n: nums.size ? [...nums][0] : 0 };
}

// Dữ liệu nút lựa chọn: p:<pid>:<mã>  (k<N> tải tiếp link chưa tải vào album N · t<N> tải tất cả vào album N · n tải tất cả vào album mới
// · kn tải link chưa tải vào album mới · ts tải lại vào đơn lẻ · x hủy)
function parseActData(d) {
  const m = /^p:([a-z0-9]{8,16}):(k\d{1,5}|t\d{1,5}|n|kn|ts|x|a)$/.exec(String(d || ""));
  return m ? { pid: m[1], code: m[2] } : null;
}
const albumOf = (f) => { const m = /^album\/(\d{1,5})$/i.exec(String(f || "").normalize("NFC")); return m ? parseInt(m[1], 10) : 0; };
const isSingleRec = (rec) => rec && (rec.k === "single" || String(rec.f || "").normalize("NFC").toLowerCase() === "đơn lẻ");
const NEWALB = "album mới (số lớn nhất + 1)";

// Dựng câu hỏi + các nút (mỗi nút một dòng) khi có link đã tải và không chỉ định abNN. Không đoán: nhiều album khác nhau thì liệt kê từng cái.
function buildChoice(links, dups) {
  const dupSet = new Set(dups.map((x) => x.link));
  const fresh = links.filter((l) => !dupSet.has(l));
  const albums = [];
  for (const { rec } of dups) { const n = albumOf(rec.f); if (n && !albums.includes(n)) albums.push(n); }
  const others = dups.filter(({ rec }) => !albumOf(rec.f));
  const rows = []; // [nhãn, mã]
  let text;
  const list = () => {
    const l = dups.slice(0, 10).map(({ link, rec }) => `• ${shortLink(link)} → ${rec.f ? prettyFolder(rec.f) : "(không rõ thư mục)"}${rec.d ? ` (${fmtDate(rec.d)})` : ""}`);
    if (dups.length > 10) l.push(`… và ${dups.length - 10} link khác`);
    return l.join("\n");
  };
  if (links.length === 1) {                       // 1 link đã tải
    const { link, rec } = dups[0];
    const n = albumOf(rec.f);
    text = `📂 Đã tải và lưu ${rec.f ? `tại ${prettyFolder(rec.f)}` : "(không rõ thư mục)"}${rec.d ? ` (${fmtDate(rec.d)})` : ""}.\n${shortLink(link)}\nBạn muốn làm gì?`;
    if (n) rows.push([`Tải lại vào album ${n}`, `t${n}`]);
    else if (isSingleRec(rec)) rows.push(["Tải lại vào đơn lẻ", "ts"]);
    rows.push([`Tải lại vào ${NEWALB}`, "n"]);
  } else if (albums.length === 1 && !others.length) {   // mọi link trùng nằm trong cùng 1 album
    const n = albums[0];
    text = dups.length === 1
      ? `📂 Link ${shortLink(dups[0].link)} đã nằm trong album ${n}, chọn:`
      : `📂 ${dups.length} link đã nằm trong album ${n}:\n${list()}\nChọn:`;
    if (fresh.length) text += `\n(Chưa tải: ${fresh.length} link)`;
    if (fresh.length) rows.push(["Tải tiếp link chưa tải vào album " + n, `k${n}`]);
    rows.push([`${fresh.length ? "Tải tất cả" : "Tải lại tất cả"} vào album ${n}`, `t${n}`]);
    rows.push([`${fresh.length ? "Tải tất cả" : "Tải lại tất cả"} vào ${NEWALB}`, "n"]);
  } else {                                        // trùng ở nhiều nơi khác nhau: liệt kê, mỗi album một lựa chọn
    text = `📂 ${dups.length}/${links.length} link đã tải trước đây, nằm ở nhiều nơi khác nhau:\n${list()}\n` +
      (fresh.length ? `Chưa tải: ${fresh.length} link.\n` : "") + "Bot không tự đoán – chọn nơi lưu:";
    if (fresh.length) {
      for (const n of albums.slice(0, 4)) rows.push([`Tải link chưa tải vào album ${n}`, `k${n}`]);
      if (!albums.length) rows.push([`Tải link chưa tải vào ${NEWALB}`, "kn"]);
    }
    rows.push([`Tải tất cả vào ${NEWALB}`, "n"]);
    text += "\n(Mẹo: thêm ab<số> vào tin, vd ab16, để chỉ định album.)";
  }
  rows.push(["❌ Hủy", "x"]);
  return { text, rows, fresh, codes: rows.map((r) => r[1]) };
}

async function onCallback(env, cb, chatId) {
  const answer = (text) => tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text }).catch(() => {});
  const dest = parseDestData(cb.data);
  if (dest) return onDestCallback(env, cb, chatId, dest, answer);
  const act = parseActData(cb.data);
  if (act) return onActCallback(env, cb, chatId, act, answer);
  const dup = parseDupData(cb.data);
  if (dup) return onDupCallback(env, cb, chatId, dup, answer);
  const jobId = parseCancelData(cb.data);
  if (!jobId) return answer("Nút không hợp lệ.");
  if (configured(env).length) return answer("Bot chưa cấu hình xong.");
  const res = await cancelJob(env, jobId);
  if (res === "none") {
    await answer("Job này đã xong hoặc không còn chạy.");
    return;
  }
  await answer("Đang hủy…");
  if (res === "running" && cb.message) {
    await editStatus(env, chatId, String(cb.message.message_id), `⏹ Đang hủy job ${jobId}… (xóa file đã tải, chưa upload gì thêm)`);
  }
}

// Bấm một lựa chọn trên câu hỏi "link đã tải". Dùng 1 lần, hết hạn sau 24 giờ, chỉ chủ bot.
async function onActCallback(env, cb, chatId, { pid, code }, answer) {
  if (configured(env).length) return answer("Bot chưa cấu hình xong.");
  const msgId = cb.message ? String(cb.message.message_id) : "";
  if (await env.STATE.get(`claimed:${pid}`)) return answer("Bạn đã chọn rồi.");
  const p = await getJSON(env, `pending:${pid}`, null);
  if (!p || p.v !== 2) {
    await answer("Yêu cầu này đã hết hạn.");
    await editStatus(env, chatId, msgId, "⌛ Yêu cầu này đã hết hạn (quá 24 giờ). Hãy gửi lại link nếu vẫn muốn tải.");
    return;
  }
  if (String(p.chat_id) !== String(chatId) || (p.msg_id && msgId && String(p.msg_id) !== msgId) || !p.codes.includes(code)) return answer("Nút không hợp lệ.");
  if (code === "a") {
    await env.STATE.put(`claimed:${pid}`, "1", { expirationTtl: 2 * 86400 });
    await answer("Nhập số album.");
    await editStatus(env, chatId, msgId, "📁 Đã chọn album có sẵn. Nhập số album (vd 47, ab47 hoặc album 47).\nHết hạn sau 15 phút.");
    return startAlbumPrompt(env, chatId, p, pid, msgId);
  }
  await env.STATE.put(`claimed:${pid}`, "1", { expirationTtl: 2 * 86400 });
  await env.STATE.delete(`pending:${pid}`);
  if (code === "x") {
    await answer("Đã hủy.");
    await editStatus(env, chatId, msgId, "❌ Đã hủy, không tải gì.");
    return;
  }
  const dupSet = new Set(p.dups);
  const fresh = p.links.filter((l) => !dupSet.has(l));
  const kind = code[0];
  let links = p.links, folder, group = true, note;
  if (code === "n") { folder = ""; note = `🔁 Tải ${links.length} link vào album mới.`; }
  else if (code === "ts") { folder = "đơn lẻ"; group = false; note = "🔁 Tải lại vào đơn lẻ."; }
  else if (code === "kn") { links = fresh; folder = ""; note = `⏭ Bỏ qua ${p.dups.length} link đã tải, tải ${links.length} link chưa tải vào album mới.`; }
  else if (kind === "k") { links = fresh; folder = `album/${parseInt(code.slice(1), 10)}`; note = `⏭ Bỏ qua ${p.dups.length} link đã tải, tải ${links.length} link chưa tải vào album ${code.slice(1)}.`; }
  else { folder = `album/${parseInt(code.slice(1), 10)}`; note = `🔁 Tải ${links.length} link vào album ${code.slice(1)} (file trùng tên tự thêm _2).`; }
  if (!links.length) { await answer("Không còn link nào để tải."); await editStatus(env, chatId, msgId, "⏭ Không còn link nào để tải."); return; }
  await answer("Đang xếp hàng…");
  const sel = splitRefs(p, links);
  const r = await enqueue(env, { chatId, links: sel.links, files: sel.files, account: p.account, group, folder, jobId: `j${pid}`, reuseMsgId: msgId, note, expand: sel.files.length ? false : p.expand !== false });
  if (!r.ok) await editStatus(env, chatId, msgId, r.text);
}

// Bấm ✅ Có / ❌ Không trên câu hỏi "link đã tải, tải mới không?". Dùng 1 lần, hết hạn sau 24 giờ.
async function onDupCallback(env, cb, chatId, { yes, pid }, answer) {
  if (configured(env).length) return answer("Bot chưa cấu hình xong.");
  const msgId = cb.message ? String(cb.message.message_id) : "";
  if (await env.STATE.get(`claimed:${pid}`)) return answer("Bạn đã chọn rồi.");   // bấm đúp / bấm lại
  const p = await getJSON(env, `pending:${pid}`, null);
  if (!p) {
    await answer("Yêu cầu này đã hết hạn.");
    await editStatus(env, chatId, msgId, "⌛ Yêu cầu này đã hết hạn (quá 24 giờ). Hãy gửi lại link nếu vẫn muốn tải.");
    return;
  }
  if (String(p.chat_id) !== String(chatId) || (p.msg_id && msgId && String(p.msg_id) !== msgId)) return answer("Nút không hợp lệ.");
  // Nhận phần việc ngay: đánh dấu đã dùng + xóa yêu cầu trước khi làm gì khác (an toàn khi bấm đúp).
  await env.STATE.put(`claimed:${pid}`, "1", { expirationTtl: 2 * 86400 });
  await env.STATE.delete(`pending:${pid}`);
  const dupSet = new Set(p.dups);
  const links = yes ? p.links : p.links.filter((l) => !dupSet.has(l));
  if (!links.length) {
    await answer("Đã bỏ qua.");
    await editStatus(env, chatId, msgId, "⏭ Đã bỏ qua, không tải gì.");
    return;
  }
  await answer(yes ? "Đang xếp hàng tải mới…" : "Chỉ tải phần chưa tải…");
  const group = yes ? true : links.length > 1;
  const note = yes
    ? `🔁 Tải mới ${links.length} link vào album mới.`
    : `⏭ Bỏ qua ${p.links.length - links.length} link đã tải, tải ${links.length} link còn lại.`;
  const sel = splitRefs(p, links);
  const r = await enqueue(env, { chatId, links: sel.links, files: sel.files, account: p.account, group, jobId: `j${pid}`, reuseMsgId: msgId, note, expand: p.expand !== false });
  if (!r.ok) await editStatus(env, chatId, msgId, r.text);
}
// Yêu cầu chờ của đợt chuyển tiếp: các mục chọn -> danh sách file (không có link rời).
function splitRefs(p, refs) {
  if (!Array.isArray(p.files) || !p.files.length) return { links: refs, files: [] };
  const want = new Set(refs);
  return { links: [], files: p.files.filter((f) => want.has(fileRef(f))) };
}

// ---------------- lệnh ----------------
async function handle(env, msg, chatId) {
  // Ảnh/video (chuyển tiếp hoặc gửi thẳng) -> gom vào đợt chuyển tiếp. Chú thích của tin chuyển tiếp là nội dung gốc: bỏ qua.
  const media = extractMedia(msg);
  const fwd = isForwarded(msg);
  const body = String(msg.text || "").trim();
  // Trả lời ForceReply số album: chỉ với tin chữ, không nuốt lệnh / link / ảnh mới
  if (!media && !fwd) {
    const hit = await answerFwdAlbum(env, msg, chatId);
    if (hit !== "skip") return;
  }
  if (media || (fwd && !planLinksSafe(body).length)) return collectForward(env, msg, chatId, media);
  const text = String(msg.text || msg.caption || "").trim();
  if (!text) return;
  // Tin chỉ có abNN (không link): đích cho đợt chuyển tiếp ngay trước/sau đó
  if (!planLinksSafe(text).length && onlyTarget(text)) {
    const t = parseTarget(text);
    if (t.error) return say(env, `❌ ${t.error}`, chatId);
    return collectForward(env, msg, chatId, null, t.n);
  }
  const reply = (t) => say(env, t, chatId);
  const miss = configured(env);
  const [cmdRaw] = text.split(/\s+/);
  const cmd = cmdRaw.startsWith("/") ? cmdRaw.slice(1).split("@")[0].toLowerCase() : "";
  const arg = text.slice(cmdRaw.length).trim();

  switch (cmd) {
    case "start": case "help": return reply(HELP);
    case "folder": return reply(await modeText(env));
    case "auto": await env.STATE.delete("dest"); return reply("🤖 Đã về chế độ tự động: đơn lẻ / album (số mới).");
    case "cd": {
      if (!arg) return reply("Dùng: /cd <đường dẫn> (vd: /cd album/17). Gõ /auto để về tự động.");
      const next = resolvePath("", arg);
      if (!next) { await env.STATE.delete("dest"); return reply("🤖 Về chế độ tự động."); }
      await env.STATE.put("dest", next, { expirationTtl: 7 * 86400 });
      return reply(`📁 Lần tải KẾ TIẾP sẽ lưu vào: ${root(env)}/${next}\n(Chỉ một lần, sau đó tự về chế độ tự động. Thư mục sẽ được tạo nếu chưa có.)`);
    }
    case "mkdir": {
      if (!arg) return reply("Dùng: /mkdir <tên>  (tính từ thư mục gốc, vd: /mkdir album/50)");
      const p = resolvePath("", arg);
      if (!p) return reply("Cần tên thư mục.");
      if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);
      return driveOp(env, "mkdir", p, chatId);
    }
    case "ls": {
      const p = arg ? resolvePath("", arg) : "";
      if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);
      return driveOp(env, "ls", p, chatId);
    }
    case "search": return searchLinks(env, chatId, arg);
    case "status": return status(env, chatId);
    case "cancel": return cancelAll(env, chatId);
    case "main": case "sub": case "force": case "one": case "": break;
    default: return reply("Lệnh không rõ. Gõ /help.");
  }

  // ---- tải ----
  const account = cmd === "main" ? "main" : cmd === "sub" ? "sub" : "auto";
  let plan;
  try { plan = planLinks(text); } catch (e) { return reply(`❌ ${e.message}`); }
  let links = plan.links;
  if (!links.length) return reply("Không thấy link t.me hợp lệ. Gõ /help.");
  const maxPer = parseInt(env.MAX_PER_MSG || "60", 10);
  if (links.length > maxPer) return reply(`❌ Quá nhiều link (${links.length}), tối đa ${maxPer} mỗi lần.`);
  if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);

  // Vị trí lưu ghi ngay trong tin (abNN): tải TẤT CẢ vào album đó, không hỏi gì về link đã tải.
  const tgt = parseTarget(text);
  if (tgt.error) return reply(`❌ ${tgt.error}`);
  const target = tgt.n ? `album/${tgt.n}` : "";

  // Link đang xếp hàng/đang tải thì không nhận lại (trừ /force); link đã tải xong thì hỏi (trừ /force hoặc có abNN).
  let note = "";
  if (cmd !== "force") {
    const busy = await inflightMap(env);
    const busyLinks = links.filter((l) => busy.has(refKey(l)));
    if (busyLinks.length) {
      links = links.filter((l) => !busy.has(refKey(l)));
      const jobs = [...new Set(busyLinks.map((l) => busy.get(refKey(l))))].join(", ");
      if (!links.length) return reply(`⏳ ${busyLinks.length === 1 ? "Link này" : `Cả ${busyLinks.length} link này`} đang trong hàng chờ/đang tải (job ${jobs}). Chờ job xong rồi gửi lại nếu cần.`);
      note = `⏳ Bỏ qua ${busyLinks.length} link đang trong hàng chờ/đang tải (job ${jobs}).`;
    }
    if (!target) {
      const dups = await findDups(env, links);
      if (dups.length) return askChoice(env, chatId, { links, dups, account, note, expand: cmd !== "one" });
    }
  }
  if (target) note = (note ? note + "\n" : "") + `📌 Theo ab${tgt.n}: tải tất cả vào album ${tgt.n}.`;
  const expand = cmd !== "one";
  if (!expand) note = (note ? note + "\n" : "") + "1️⃣ /one: chỉ tải đúng tin trong link, không lấy cả album.";
  const r = await enqueue(env, { chatId, links, account, group: plan.group || !!target, folder: target || undefined, note, expand });
  if (!r.ok) return reply(r.text);
}
const planLinksSafe = (t) => { try { return planLinks(String(t || "")).links; } catch { return ["x"]; } };

// Hỏi nơi lưu khi có link đã tải: mỗi lựa chọn một dòng, hết hạn sau 24 giờ.
async function findDups(env, refs) {
  const recs = await Promise.all(refs.map(async (l) => [l, refKey(l) ? await getJSON(env, doneKey(refKey(l)), null) : null]));
  return recs.filter(([, r]) => r).map(([l, r]) => ({ link: l, rec: r }));
}

async function askChoice(env, chatId, { links, dups, account, note, files, expand }) {
  const pid = newPid();
  const ch = buildChoice(links, dups);
  const isF = Array.isArray(files) && files.length > 0;
  if (isF) { // hợp nhất: thêm "Album có sẵn" (nhập số) trước nút Hủy
    const x = ch.rows.findIndex((r) => r[1] === "x");
    const row = ["📁 Album có sẵn", "a"];
    if (x >= 0) ch.rows.splice(x, 0, row); else ch.rows.push(row);
    ch.codes = ch.rows.map((r) => r[1]);
  }
  const word = (t) => (isF ? t.replace(/\blink\b/g, "ảnh/video") : t); // đợt chuyển tiếp: nói "ảnh/video" thay cho "link"
  const kb = { inline_keyboard: ch.rows.map(([label, code]) => [{ text: word(label), callback_data: `p:${pid}:${code}` }]) };
  let text = word(ch.text);
  if (note) text += `\n${note}`;
  const entry = { v: 2, chat_id: chatId, links, dups: dups.map((x) => x.link), codes: ch.codes, account, msg_id: "", created: Date.now() };
  if (Array.isArray(files) && files.length) entry.files = files;
  if (expand === false) entry.expand = false;
  await putJSON(env, `pending:${pid}`, entry, { expirationTtl: PENDING_TTL }); // lưu trước khi gửi để nút bấm được ngay
  const r = await tg(env, "sendMessage", { chat_id: String(chatId), text: text.slice(0, 4000), reply_markup: kb, disable_web_page_preview: true });
  const j = await r.json().catch(() => ({}));
  const mid = j && j.result && j.result.message_id ? String(j.result.message_id) : "";
  if (!mid) { await env.STATE.delete(`pending:${pid}`); return; }
  entry.msg_id = mid;
  await putJSON(env, `pending:${pid}`, entry, { expirationTtl: PENDING_TTL });
}

// Link nào đang xếp hàng hoặc đang chạy: Map<khóa link, job_id>.
async function inflightMap(env) {
  const m = new Map();
  const q = await getJSON(env, "queue", []);
  for (const j of q) for (const l of jobRefs(j)) m.set(refKey(l), j.job_id);
  const act = await getJSON(env, "active", null);
  if (act && act.job_id && Array.isArray(act.links)) {
    let live = Date.now() - act.at < LOCK_GRACE_MS;
    if (!live && !configured(env).length) {
      try { live = (await activeRuns(env)).some((x) => (x.display_title || "").includes(act.job_id)); } catch { live = false; }
    }
    if (live) for (const l of act.links) m.set(refKey(l), act.job_id);
  }
  m.delete("");
  return m;
}

// Xếp 1 job vào hàng chờ (giới hạn ngày, thư mục /cd một lần, tin trạng thái có nút Hủy) rồi chạy nếu rảnh.
// Hạn mức ngày: mỗi link = 1 lượt (link trỏ vào album, bot tự lấy cả album, vẫn chỉ 1 lượt);
// media chuyển tiếp: mỗi 10 file = 1 lượt (làm tròn lên), tương đương 1 album.
async function enqueue(env, { chatId, links, files = [], account, group, folder, jobId, reuseMsgId, note, expand = true }) {
  const id = jobId || newJobId();
  links = Array.isArray(links) ? links : [];
  files = Array.isArray(files) ? files : [];
  if (!links.length && !files.length) return { ok: false, text: "⏭ Không còn gì để tải." };
  const q = await getJSON(env, "queue", []);
  const act = await getJSON(env, "active", null);
  if (q.some((j) => j.job_id === id) || (act && act.job_id === id)) return { ok: false, text: "Yêu cầu này đã được xếp hàng rồi." };
  const cost = links.length + fwdCost(files.length);
  const charged = await chargeDay(env, cost);
  if (!charged.ok) {
    return { ok: false, text: `🚫 Vượt giới hạn ngày: đã dùng ${charged.used}/${charged.cap} lượt, không nhận đợt mới (mốc mềm: chỉ cho hết đợt khi lúc gửi còn dưới ${charged.cap}).${files.length ? ` Đợt này ${files.length} ảnh/video chuyển tiếp = ${fwdCost(files.length)} lượt.` : cost > 1 ? ` Đợt này ${cost} lượt.` : ""} Thử lại ngày mai (tính theo giờ UTC+7).` };
  }
  if (charged.after > charged.cap) {
    note = (note ? note + "\n" : "") + `ℹ️ Đợt này ${cost} lượt, hôm nay ${charged.after}/${charged.cap} lượt (mốc mềm: cho hết đợt đang gửi, rồi khóa đến hết ngày).`;
  }

  // folder !== undefined: nơi lưu do người dùng chọn rõ (abNN / nút) -> thắng /cd; "" = tự chia (album mới / đơn lẻ).
  let dest = (await env.STATE.get("dest")) || "";
  if (dest) await env.STATE.delete("dest"); // /cd chỉ áp dụng một lần
  if (folder !== undefined) {
    if (dest && dest !== folder) note = (note ? note + "\n" : "") + `ℹ️ Bỏ qua /cd ${dest} vì đã chọn nơi lưu rõ ràng.`;
    dest = folder;
  }
  const job = { job_id: id, links, account, folder: dest, group: !!group, chat_id: chatId, msg_id: "", created: Date.now(), attempts: 0 };
  if (files.length) job.files = files;
  if (expand === false) job.expand = false;
  q.push(job);
  const what = [links.length ? `${links.length} link` : "", files.length ? `${files.length} ảnh/video chuyển tiếp` : ""].filter(Boolean).join(" + ");
  const head = `📥 Đã xếp hàng ${what} (job ${job.job_id}, tài khoản ${account})\n${destLine(env, job)}` +
    (note ? `\n${note}` : "") +
    (q.length > 1 ? `\n⏳ Đứng thứ ${q.length} trong hàng chờ.` : "\n⏳ Đang chờ khởi động…");
  if (reuseMsgId) { job.msg_id = reuseMsgId; await editStatus(env, chatId, reuseMsgId, head, job.job_id); }
  else job.msg_id = await sendStatus(env, chatId, head, job.job_id);
  await putJSON(env, "queue", q);
  await pump(env);
  return { ok: true };
}

const jobRefs = (j) => [...(j.links || []), ...((j.files || []).map(fileRef))];
const jobSize = (j) => (j.links || []).length + (j.files || []).length;
const slimFile = (f) => ({ f: f.f, u: f.u, s: f.s || 0, n: f.n, l: f.l || "" });

async function modeText(env) {
  const d = await env.STATE.get("dest");
  return d
    ? `📁 Lần tải kế tiếp (một lần): ${root(env)}/${d}\nGõ /auto để về tự động.`
    : `🤖 Chế độ tự động:\n• 1 ảnh/video → ${root(env)}/đơn lẻ\n• album hoặc nhiều link trong 1 tin → ${root(env)}/album/<số mới>`;
}

const DRIVE_OPS_PER_DAY = 40; // /ls + /mkdir mỗi ngày (mỗi lần tốn 1 lượt GitHub Actions)

async function driveOp(env, op, path, chatId) {
  const dest = String(chatId || firstOwner(env));
  const dk = `drvops:${today()}`;
  const used = parseInt((await env.STATE.get(dk)) || "0", 10);
  if (used >= DRIVE_OPS_PER_DAY) return say(env, `🚫 Đã dùng ${used}/${DRIVE_OPS_PER_DAY} lệnh /ls, /mkdir hôm nay. Thử lại ngày mai.`, dest);
  await env.STATE.put(dk, String(used + 1), { expirationTtl: 3 * 86400 });
  const r = await gh(env, `/actions/workflows/${env.GH_WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs: { mode: "drive", op, path, chat_id: dest, job_id: newJobId() } }),
  });
  if (r.status !== 204) return say(env, `❌ Không gọi được GitHub (HTTP ${r.status}). Kiểm tra GH_PAT.`, dest);
  return say(env, op === "ls" ? "🔎 Đang lấy danh sách thư mục… (khoảng 30–60 giây)" : "🛠 Đang tạo thư mục… (khoảng 30–60 giây)", dest);
}

// Gửi job kế tiếp khi không có job tải nào đang chạy (khóa tuần tự).
async function pump(env) {
  const q = await getJSON(env, "queue", []);
  if (!q.length || configured(env).length) return;
  const act = await getJSON(env, "active", null);
  if (act && Date.now() - act.at < LOCK_GRACE_MS) return;
  let running;
  try { running = await activeRuns(env); } catch (e) { console.error(e.message); return; }
  if (running.length) {
    if (act && Date.now() - act.at > STALE_ACTIVE_MS) console.warn("active run quá lâu");
    return;
  }
  const job = q[0];
  if (await env.STATE.get(`cancel:${job.job_id}`)) { // bị hủy khi đang chờ
    q.shift(); await putJSON(env, "queue", q);
    await editStatus(env, job.chat_id, job.msg_id, `⏹ Đã hủy job ${job.job_id} (chưa chạy).`);
    return;
  }
  const r = await gh(env, `/actions/workflows/${env.GH_WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({
      ref: "main",
      inputs: {
        mode: "download", links: JSON.stringify(job.links || []), account: job.account,
        folder: job.folder || "", chat_id: String(job.chat_id || firstOwner(env)), job_id: job.job_id,
        msg_id: String(job.msg_id || ""), group: job.group ? "true" : "false",
        files: JSON.stringify((job.files || []).map(slimFile)), expand: job.expand === false ? "false" : "true",
      },
    }),
  });
  if (r.status === 204) {
    q.shift();
    await putJSON(env, "queue", q);
    await putJSON(env, "active", { job_id: job.job_id, at: Date.now(), n: jobSize(job), links: jobRefs(job), chat_id: job.chat_id, msg_id: job.msg_id });
    const what = [(job.links || []).length ? `🔗 ${job.links.length} link` : "", (job.files || []).length ? `📨 ${job.files.length} ảnh/video chuyển tiếp` : ""].filter(Boolean).join(" · ");
    await editStatus(env, job.chat_id, job.msg_id, `🚀 Job ${job.job_id}: đang khởi động máy chạy… (khoảng 30–60 giây)\n${what}\n${destLine(env, job)}`, job.job_id);
    return;
  }
  job.attempts = (job.attempts || 0) + 1;
  if (job.attempts >= 3) {
    q.shift();
    await editStatus(env, job.chat_id, job.msg_id, `❌ Job ${job.job_id}: GitHub từ chối 3 lần (HTTP ${r.status}), đã bỏ. Kiểm tra GH_PAT/repo.`);
    await say(env, `❌ Job ${job.job_id}: GitHub từ chối 3 lần (HTTP ${r.status}), đã bỏ. Kiểm tra GH_PAT/repo.`, job.chat_id || firstOwner(env));
  }
  await putJSON(env, "queue", q);
}

// Đặt danh sách lệnh (nút Menu mặc định của Telegram). Phạm vi từng chat chủ bot — bot chỉ phục vụ OWNER_ID,
// không hiện menu cho người lạ. Idempotent nhờ KV menu:v1. Không gọi setWebhook / setChatMenuButton trừ khi
// nút menu đang là kiểu lạ (web_app…); kiểu default/commands giữ nguyên vì điện thoại đã hiện danh sách lệnh.
async function ensureMenu(env) {
  if (await env.STATE.get("menu:v1")) return;
  if (!env.TG_BOT_TOKEN) return;
  let owners;
  try { owners = ownerIds(env); } catch { return; }
  if (!owners.length) return;
  if (await env.STATE.get("menu:lock")) return;
  await env.STATE.put("menu:lock", "1", { expirationTtl: 60 });
  for (const id of owners) {
    const r = await tg(env, "setMyCommands", { commands: BOT_COMMANDS, scope: { type: "chat", chat_id: Number(id) } });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(`setMyCommands lỗi: ${j.description || r.status}`);
  }
  const audit = [];
  for (const id of owners) {
    const r = await tg(env, "getMyCommands", { scope: { type: "chat", chat_id: Number(id) } });
    const j = await r.json().catch(() => ({}));
    const cmds = Array.isArray(j.result) ? j.result.map((c) => (c && c.command) ? String(c.command) : "").filter(Boolean) : [];
    audit.push({ n: cmds.length, cmds });
  }
  const want = BOT_COMMANDS.map((c) => c.command).join(",");
  if (!audit.length || audit.some((a) => a.cmds.join(",") !== want)) throw new Error("getMyCommands chưa khớp danh sách lệnh, sẽ thử lại sau");
  // Nút menu: chỉ đổi khi đang là kiểu khác (vd. web_app). default hoặc commands thì để nguyên.
  let button = "kept";
  try {
    for (const id of owners) {
      const r = await tg(env, "getChatMenuButton", { chat_id: Number(id) });
      const j = await r.json().catch(() => ({}));
      const typ = j && j.result && typeof j.result.type === "string" ? j.result.type : "default";
      if (typ !== "default" && typ !== "commands") {
        await tg(env, "setChatMenuButton", { chat_id: Number(id), menu_button: { type: "commands" } });
        button = typ + "->commands";
      }
    }
  } catch (e) { button = "check-error"; console.error("menu button", errMsg(env, e)); }
  await putJSON(env, "menu:audit", { at: Date.now(), ok: true, button, chats: audit.length, commands: (audit[0] && audit[0].cmds) || BOT_COMMANDS.map((c) => c.command) });
  await env.STATE.put("menu:v1", "1");
}

// /search: chỉ đọc KV (doneKey) + hàng chờ/đang chạy. Không gọi GitHub, không tính lượt ngày, không đụng /ls /mkdir.
async function searchLinks(env, chatId, text) {
  let plan;
  try { plan = planLinks(text); } catch (e) { return say(env, `❌ ${e.message}`, chatId); }
  const links = plan.links;
  if (!links.length) {
    return say(env, "Dùng: /search <link…>\nVí dụ: /search https://t.me/c/123456/15\nNhiều link hoặc khoảng …/1521-1530 cũng được (tối đa 30). Không tải gì, không tính vào hạn mức ngày.", chatId);
  }
  if (links.length > SEARCH_MAX) return say(env, `❌ Quá nhiều link (${links.length}), /search tối đa ${SEARCH_MAX} mỗi lần.`, chatId);
  const busy = await inflightMap(env);
  const lines = [`🔎 ${links.length} link (giờ UTC+7):`];
  for (const l of links) {
    const key = linkKey(l);
    const rec = key ? await getJSON(env, doneKey(key), null) : null;
    const job = key ? busy.get(key) : "";
    let line = `• ${shortLink(l)} → `;
    if (rec) {
      const when = rec.d ? fmtDateTime(rec.d) : "";
      const jid = rec.j && JOB_RE.test(String(rec.j)) ? String(rec.j) : "";
      line += `đã lưu tại ${rec.f ? prettyFolder(rec.f) : "(không rõ thư mục)"}` +
        (when ? ` · ${when}` : "") + (jid ? ` · job ${jid}` : "");
    } else line += "chưa thấy trong sổ tải";
    if (job) line += `${rec ? " ·" : " —"} đang trong hàng chờ/đang tải (job ${job})`;
    lines.push(line);
  }
  return say(env, lines.join("\n"), chatId);
}

async function status(env, chatId) {
  const q = await getJSON(env, "queue", []);
  const used = parseInt((await env.STATE.get(`count:${today()}`)) || "0", 10);
  const miss = configured(env);
  let runs = "—";
  if (!miss.length) {
    try {
      const a = await activeRuns(env);
      runs = a.length ? a.map((x) => `• ${x.display_title} (${x.status})`).join("\n") : "không có";
    } catch (e) { runs = `không đọc được (${e.message})`; }
  }
  return say(env, [
    await modeText(env),
    `📊 Hôm nay: ${used}/${limit(env)} lượt (1 link = 1 lượt, 10 ảnh/video chuyển tiếp = 1 lượt)`,
    used >= limit(env) ? `🔒 Đã khóa đến hết ngày (UTC+7). Mốc mềm: đợt gửi khi còn dưới ${limit(env)} lượt được phép hơi vượt.` : `Mốc mềm ${limit(env)} lượt: còn dưới mốc thì cho hết đợt đang gửi, sau đó mới khóa.`,
    `⏳ Hàng chờ: ${q.length} job${q.length ? " (" + q.map((j) => `${j.job_id}:${jobSize(j)}`).join(", ") + ")" : ""}`,
    `🏃 Đang chạy:\n${runs}`,
    miss.length ? `⚠️ Thiếu secret: ${miss.join(", ")}` : "",
  ].filter(Boolean).join("\n"), chatId);
}

async function cancelAll(env, chatId) {
  const q = await getJSON(env, "queue", []);
  await putJSON(env, "queue", []);
  for (const j of q) {
    await env.STATE.put(`cancel:${j.job_id}`, "1", { expirationTtl: 86400 });
    await editStatus(env, j.chat_id, j.msg_id, `⏹ Đã hủy job ${j.job_id} (chưa chạy).`);
  }
  const act = await getJSON(env, "active", null);
  if (act && act.job_id) await env.STATE.put(`cancel:${act.job_id}`, "1", { expirationTtl: 86400 });
  await env.STATE.delete("active");
  let n = 0, err = "";
  if (!configured(env).length) {
    try {
      for (const x of await activeRuns(env)) {
        const r = await gh(env, `/actions/runs/${x.id}/cancel`, { method: "POST" });
        if (r.status === 202) n++;
      }
    } catch (e) { err = e.message; }
  }
  return say(env, `⏹ Đã xóa ${q.length} job trong hàng chờ, gửi lệnh hủy ${n} lượt đang chạy.${err ? " (lỗi: " + err + ")" : ""}\nLưu ý: số lượt hôm nay không được hoàn lại.`, chatId);
}

export { redact, extractLinks, planLinks, resolvePath, cleanPath, parseOwnerIds, isOwner, firstOwner, parseCancelData, jobSig, linkKey, prettyFolder, destLine, parseDupData, parseTarget, parseActData, buildChoice, extractMedia, fwdSource, refKey, fileRef, fwdCost, chargeDay, onlyTarget, flushForward, fmtDate, fmtDateTime, SEARCH_MAX, BOT_COMMANDS, parseDestData, parseAlbumNum, FWD_ASK_TTL };
