// tg-dl Worker: bot Telegram chỉ phục vụ các ID trong OWNER_ID (danh sách cách nhau bởi dấu phẩy),
// xếp hàng việc tải, gọi GitHub Actions, nhận nút "❌ Hủy" (callback_query).
// Secrets (đặt bằng dashboard/wrangler, KHÔNG để trong code): TG_BOT_TOKEN, OWNER_ID, GH_PAT
// Vars: GH_REPO, GH_WORKFLOW, DAILY_LIMIT, MAX_PER_MSG, DRIVE_ROOT_NAME. KV binding: STATE

const LINK_RE = /https?:\/\/(?:t|telegram)\.me\/(c\/\d{5,20}(?:\/\d{1,10})?|[A-Za-z][A-Za-z0-9_]{3,31}(?:\/\d{1,10})?)\/(\d{1,10})(?:-(\d{1,10}))?/g;
const MAX_RANGE = 50;
const LOCK_GRACE_MS = 120_000; // sau khi dispatch, coi như đang chạy 2 phút dù GitHub chưa hiện run
const STALE_ACTIVE_MS = 4 * 3600_000;
const JOB_RE = /^[A-Za-z0-9_-]{1,40}$/;
const PID_RE = /^[a-z0-9]{8,16}$/;
const PENDING_TTL = 86400; // nút hỏi "tải lại?" hết hạn sau 24 giờ

const root = (env) => (env.DRIVE_ROOT_NAME || "Tlg");

const HELP = `🤖 tg-dl – tải media Telegram lên Drive (chỉ ảnh/video, không lưu văn bản)

Gửi link tin nhắn. Bot tự chia thư mục:
• 1 link, tin chỉ có 1 ảnh/video → Tlg/đơn lẻ
• 1 link, tin là album (nhiều ảnh/video) → Tlg/album/<số mới> (số lớn nhất + 1)
• Nhiều link trong CÙNG 1 tin nhắn (cách nhau bằng dấu cách, xuống dòng hoặc dấu phẩy) → coi là 1 album, luôn vào Tlg/album/<số mới>
• Khoảng link: https://t.me/c/123456/1521-1530 (tối đa ${MAX_RANGE} tin)

📌 Chọn album ngay trong tin: thêm abNN (NN từ 1 đến 99999) cạnh link, vd:
  https://t.me/c/123456/15 ab42   → tải TẤT CẢ link trong tin vào Tlg/album/42 (chưa có thì tạo)
  Có abNN thì bot không hỏi gì thêm (kể cả link đã tải trước đây, tải lại vẫn được, trùng tên tự thêm _2). Chỉ dùng 1 abNN mỗi tin. Dùng được cùng /main, /sub, /force.

Link đã tải trước đây (không có abNN): bot báo đã lưu ở album nào và hiện các lựa chọn, mỗi lựa chọn một dòng
(tải tiếp link chưa tải vào album đó / tải tất cả vào album đó / tải tất cả vào album mới / Hủy). Nút chỉ dùng 1 lần, hết hạn sau 24 giờ.

/main <link…>  – ép dùng tài khoản chính
/sub <link…>   – chỉ dùng tài khoản phụ
/force <link…> – tải luôn theo cách tự chia, không hỏi dù link đã tải trước đây

Chọn thư mục thủ công:
/cd <đường dẫn> – CHỈ áp dụng cho lần tải kế tiếp (vd: /cd album/17), tính từ thư mục gốc; nếu tin có abNN thì abNN thắng
/auto           – quay lại tự động (mặc định)
/folder         – xem chế độ hiện tại
/mkdir <tên>    – tạo thư mục (tính từ gốc, vd: /mkdir album/50)
/ls [đường dẫn] – liệt kê thư mục con (mặc định: gốc)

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
const limit = (env) => parseInt(env.DAILY_LIMIT || "30", 10);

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
const shortLink = (l) => String(l).replace(/^https?:\/\//, "");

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
  const commands = [
    ["folder", "Xem chế độ thư mục"], ["cd", "Chọn thư mục cho lần tải kế tiếp"], ["auto", "Quay lại tự động chia thư mục"],
    ["mkdir", "Tạo thư mục"], ["ls", "Liệt kê thư mục"], ["main", "Tải bằng tài khoản chính"],
    ["status", "Trạng thái"], ["cancel", "Hủy việc đang chạy"], ["help", "Trợ giúp"],
  ].map(([command, description]) => ({ command, description }));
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
  const m = /^p:([a-z0-9]{8,16}):(k\d{1,5}|t\d{1,5}|n|kn|ts|x)$/.exec(String(d || ""));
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
  else if (code === "ts") { folder = ""; group = false; note = "🔁 Tải lại vào đơn lẻ."; }
  else if (code === "kn") { links = fresh; folder = ""; note = `⏭ Bỏ qua ${p.dups.length} link đã tải, tải ${links.length} link chưa tải vào album mới.`; }
  else if (kind === "k") { links = fresh; folder = `album/${parseInt(code.slice(1), 10)}`; note = `⏭ Bỏ qua ${p.dups.length} link đã tải, tải ${links.length} link chưa tải vào album ${code.slice(1)}.`; }
  else { folder = `album/${parseInt(code.slice(1), 10)}`; note = `🔁 Tải ${links.length} link vào album ${code.slice(1)} (file trùng tên tự thêm _2).`; }
  if (!links.length) { await answer("Không còn link nào để tải."); await editStatus(env, chatId, msgId, "⏭ Không còn link nào để tải."); return; }
  await answer("Đang xếp hàng…");
  const r = await enqueue(env, { chatId, links, account: p.account, group, folder, jobId: `j${pid}`, reuseMsgId: msgId, note });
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
  const r = await enqueue(env, { chatId, links, account: p.account, group, jobId: `j${pid}`, reuseMsgId: msgId, note });
  if (!r.ok) await editStatus(env, chatId, msgId, r.text);
}

// ---------------- lệnh ----------------
async function handle(env, msg, chatId) {
  const text = String(msg.text || msg.caption || "").trim();
  if (!text) return;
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
    case "status": return status(env, chatId);
    case "cancel": return cancelAll(env, chatId);
    case "main": case "sub": case "force": case "": break;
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
    const busyLinks = links.filter((l) => busy.has(linkKey(l)));
    if (busyLinks.length) {
      links = links.filter((l) => !busy.has(linkKey(l)));
      const jobs = [...new Set(busyLinks.map((l) => busy.get(linkKey(l))))].join(", ");
      if (!links.length) return reply(`⏳ ${busyLinks.length === 1 ? "Link này" : `Cả ${busyLinks.length} link này`} đang trong hàng chờ/đang tải (job ${jobs}). Chờ job xong rồi gửi lại nếu cần.`);
      note = `⏳ Bỏ qua ${busyLinks.length} link đang trong hàng chờ/đang tải (job ${jobs}).`;
    }
    if (!target) {
      const recs = await Promise.all(links.map(async (l) => [l, await getJSON(env, doneKey(linkKey(l)), null)]));
      const dups = recs.filter(([, r]) => r).map(([l, r]) => ({ link: l, rec: r }));
      if (dups.length) return askChoice(env, chatId, { links, dups, account, note });
    }
  }
  if (target) note = (note ? note + "\n" : "") + `📌 Theo ab${tgt.n}: tải tất cả vào album ${tgt.n}.`;
  const r = await enqueue(env, { chatId, links, account, group: plan.group || !!target, folder: target || undefined, note });
  if (!r.ok) return reply(r.text);
}

// Hỏi nơi lưu khi có link đã tải: mỗi lựa chọn một dòng, hết hạn sau 24 giờ.
async function askChoice(env, chatId, { links, dups, account, note }) {
  const pid = newPid();
  const ch = buildChoice(links, dups);
  const kb = { inline_keyboard: ch.rows.map(([label, code]) => [{ text: label, callback_data: `p:${pid}:${code}` }]) };
  let text = ch.text;
  if (note) text += `\n${note}`;
  const entry = { v: 2, chat_id: chatId, links, dups: dups.map((x) => x.link), codes: ch.codes, account, msg_id: "", created: Date.now() };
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
  for (const j of q) for (const l of j.links || []) m.set(linkKey(l), j.job_id);
  const act = await getJSON(env, "active", null);
  if (act && act.job_id && Array.isArray(act.links)) {
    let live = Date.now() - act.at < LOCK_GRACE_MS;
    if (!live && !configured(env).length) {
      try { live = (await activeRuns(env)).some((x) => (x.display_title || "").includes(act.job_id)); } catch { live = false; }
    }
    if (live) for (const l of act.links) m.set(linkKey(l), act.job_id);
  }
  m.delete("");
  return m;
}

// Xếp 1 job vào hàng chờ (giới hạn ngày, thư mục /cd một lần, tin trạng thái có nút Hủy) rồi chạy nếu rảnh.
async function enqueue(env, { chatId, links, account, group, folder, jobId, reuseMsgId, note }) {
  const id = jobId || newJobId();
  const q = await getJSON(env, "queue", []);
  const act = await getJSON(env, "active", null);
  if (q.some((j) => j.job_id === id) || (act && act.job_id === id)) return { ok: false, text: "Yêu cầu này đã được xếp hàng rồi." };
  const dk = `count:${today()}`;
  const used = parseInt((await env.STATE.get(dk)) || "0", 10);
  if (used + links.length > limit(env)) {
    return { ok: false, text: `🚫 Vượt giới hạn ngày: đã dùng ${used}/${limit(env)}, yêu cầu thêm ${links.length}.` };
  }
  await env.STATE.put(dk, String(used + links.length), { expirationTtl: 3 * 86400 });

  // folder !== undefined: nơi lưu do người dùng chọn rõ (abNN / nút) -> thắng /cd; "" = tự chia (album mới / đơn lẻ).
  let dest = (await env.STATE.get("dest")) || "";
  if (dest) await env.STATE.delete("dest"); // /cd chỉ áp dụng một lần
  if (folder !== undefined) {
    if (dest && dest !== folder) note = (note ? note + "\n" : "") + `ℹ️ Bỏ qua /cd ${dest} vì đã chọn nơi lưu rõ ràng.`;
    dest = folder;
  }
  const job = { job_id: id, links, account, folder: dest, group: !!group, chat_id: chatId, msg_id: "", created: Date.now(), attempts: 0 };
  q.push(job);
  const where = dest ? `${root(env)}/${dest}` : (job.group ? `${root(env)}/album/<số mới>` : `${root(env)} (tự chia: đơn lẻ / album)`);
  const head = `📥 Đã xếp hàng ${links.length} link (job ${job.job_id}, tài khoản ${account})\n📁 ${where}` +
    (note ? `\n${note}` : "") +
    (q.length > 1 ? `\n⏳ Đứng thứ ${q.length} trong hàng chờ.` : "\n⏳ Đang chờ khởi động…");
  if (reuseMsgId) { job.msg_id = reuseMsgId; await editStatus(env, chatId, reuseMsgId, head, job.job_id); }
  else job.msg_id = await sendStatus(env, chatId, head, job.job_id);
  await putJSON(env, "queue", q);
  await pump(env);
  return { ok: true };
}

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
        mode: "download", links: JSON.stringify(job.links), account: job.account,
        folder: job.folder || "", chat_id: String(job.chat_id || firstOwner(env)), job_id: job.job_id,
        msg_id: String(job.msg_id || ""), group: job.group ? "true" : "false",
      },
    }),
  });
  if (r.status === 204) {
    q.shift();
    await putJSON(env, "queue", q);
    await putJSON(env, "active", { job_id: job.job_id, at: Date.now(), n: job.links.length, links: job.links, chat_id: job.chat_id, msg_id: job.msg_id });
    await editStatus(env, job.chat_id, job.msg_id, `🚀 Job ${job.job_id}: đang khởi động máy chạy… (khoảng 30–60 giây)\n🔗 ${job.links.length} link`, job.job_id);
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
    `📊 Hôm nay: ${used}/${limit(env)} link`,
    `⏳ Hàng chờ: ${q.length} job${q.length ? " (" + q.map((j) => `${j.job_id}:${j.links.length}`).join(", ") + ")" : ""}`,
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

export { redact, extractLinks, planLinks, resolvePath, cleanPath, parseOwnerIds, isOwner, firstOwner, parseCancelData, jobSig, linkKey, prettyFolder, parseDupData, parseTarget, parseActData, buildChoice };
