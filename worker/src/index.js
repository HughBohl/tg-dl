// tg-dl Worker: bot Telegram chỉ phục vụ các ID trong OWNER_ID (danh sách cách nhau bởi dấu phẩy).
// Secrets (đặt bằng dashboard/wrangler, KHÔNG để trong code): TG_BOT_TOKEN, OWNER_ID, GH_PAT
// Vars: GH_REPO, GH_WORKFLOW, DAILY_LIMIT, MAX_PER_MSG, DEFAULT_FOLDER. KV binding: STATE

const LINK_RE = /https?:\/\/(?:t|telegram)\.me\/(c\/\d{5,20}(?:\/\d{1,10})?|[A-Za-z][A-Za-z0-9_]{3,31}(?:\/\d{1,10})?)\/(\d{1,10})(?:-(\d{1,10}))?/g;
const MAX_RANGE = 50;
const LOCK_GRACE_MS = 120_000; // sau khi dispatch, coi như đang chạy 2 phút dù GitHub chưa hiện run
const STALE_ACTIVE_MS = 4 * 3600_000;

const HELP = `🤖 tg-dl – tải media Telegram lên Drive

Gửi link tin nhắn (1 hoặc nhiều):
  https://t.me/c/4357873265/1521
  https://t.me/c/4357873265/1521-1530  (khoảng, tối đa ${MAX_RANGE})
/main <link…>  – ép dùng tài khoản chính
/sub <link…>   – chỉ dùng tài khoản phụ
/force <link…> – tải lại cả link đã tải trong 7 ngày

Thư mục Drive (bên trong thư mục gốc):
/folder        – xem thư mục đang lưu
/cd <đường dẫn> – đổi (vd: /cd Phim/2026, /cd .., /cd /)
/mkdir <tên>   – tạo thư mục con trong thư mục hiện tại
/ls [đường dẫn] – liệt kê thư mục con

/status – trạng thái, hàng chờ, số lượt hôm nay
/cancel – hủy việc đang chạy và xóa hàng chờ
/help   – trợ giúp`;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (req.method === "POST" && url.pathname === "/webhook") return await webhook(req, env, ctx);
      if (req.method === "GET" && url.pathname === "/setup") return await setup(req, env);
      if (url.pathname === "/") return new Response("ok");
      return new Response("not found", { status: 404 });
    } catch (e) {
      console.error("fetch error", e && e.message);
      return new Response("error", { status: 500 });
    }
  },
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(pump(env).catch((e) => console.error("pump", e && e.message)));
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

function ownerIds(env) {
  return parseOwnerIds(env.OWNER_ID);
}

function firstOwner(env) {
  try { return ownerIds(env)[0] || ""; } catch { return ""; }
}

function isOwner(env, id) {
  try { return ownerIds(env).includes(String(id ?? "")); } catch { return false; }
}

function configured(env) {
  const miss = [];
  if (!env.TG_BOT_TOKEN) miss.push("TG_BOT_TOKEN");
  try {
    if (!ownerIds(env).length) miss.push("OWNER_ID");
  } catch {
    miss.push("OWNER_ID");
  }
  if (!env.GH_PAT) miss.push("GH_PAT");
  return miss;
}

async function webhookSecret(env) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.TG_BOT_TOKEN),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("tg-dl-webhook-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const today = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10); // UTC+7
const limit = (env) => parseInt(env.DAILY_LIMIT || "30", 10);

async function tg(env, method, body) {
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
  let dest = (chatId != null && String(chatId) !== "") ? String(chatId) : (owners[0] || "");
  if (!dest) return Promise.resolve(null);
  if (owners.length && !owners.includes(dest)) {
    console.warn("chat_id không nằm trong OWNER_ID, bỏ qua gửi tin");
    return Promise.resolve(null);
  }
  return tg(env, "sendMessage", { chat_id: dest, text: String(text).slice(0, 4000), disable_web_page_preview: true });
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

// Chuẩn hóa thư mục: không '..', không ký tự điều khiển, không \ : "
function cleanPath(p) {
  p = String(p || "").trim().replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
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
  let parts = arg.startsWith("/") ? [] : (cur ? cur.split("/") : []);
  for (const s of arg.split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") { parts.pop(); continue; }
    parts.push(s);
  }
  return cleanPath(parts.join("/"));
}

function extractLinks(text) {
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
  return out;
}

const newJobId = () => `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// ---------------- routes ----------------
async function setup(req, env) {
  let owners;
  try { owners = ownerIds(env); } catch (e) {
    return new Response(e.message, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  const miss = configured(env).filter((k) => k !== "GH_PAT");
  if (miss.length) return new Response(`Thiếu secret: ${miss.join(", ")}`, { status: 503 });
  // chống spam: tối đa 1 lần/phút
  if (await env.STATE.get("setup-lock")) return new Response("Thử lại sau 1 phút", { status: 429 });
  await env.STATE.put("setup-lock", "1", { expirationTtl: 60 });
  const origin = new URL(req.url).origin;
  const r1 = await tg(env, "setWebhook", {
    url: `${origin}/webhook`,
    secret_token: await webhookSecret(env),
    allowed_updates: ["message"],
    drop_pending_updates: true,
    max_connections: 5,
  });
  const j1 = await r1.json().catch(() => ({}));
  const commands = [
    ["folder", "Xem thư mục đang lưu"], ["cd", "Đổi thư mục"], ["mkdir", "Tạo thư mục"],
    ["ls", "Liệt kê thư mục"], ["main", "Tải bằng tài khoản chính"], ["status", "Trạng thái"],
    ["cancel", "Hủy việc đang chạy"], ["help", "Trợ giúp"],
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
  const msg = upd && upd.message;
  // Chỉ các ID trong OWNER_ID, chỉ chat riêng; người khác: im lặng hoàn toàn.
  if (!msg || !msg.from || !isOwner(env, msg.from.id) || !msg.chat || msg.chat.type !== "private") {
    return new Response("ok");
  }
  if (typeof upd.update_id === "number") {
    const k = `upd:${upd.update_id}`;
    if (await env.STATE.get(k)) return new Response("ok"); // Telegram gửi lặp
    await env.STATE.put(k, "1", { expirationTtl: 86400 });
  }
  const chatId = String(msg.chat.id);
  ctx.waitUntil(handle(env, msg, chatId).catch(async (e) => {
    console.error("handle", e && e.message);
    await say(env, `⚠️ Lỗi: ${e && e.message ? e.message : "không rõ"}`, chatId).catch(() => {});
  }));
  return new Response("ok");
}

async function handle(env, msg, chatId) {
  const text = String(msg.text || msg.caption || "").trim();
  if (!text) return;
  const reply = (t) => say(env, t, chatId);
  const miss = configured(env);
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = cmdRaw.startsWith("/") ? cmdRaw.slice(1).split("@")[0].toLowerCase() : "";
  const arg = text.slice(cmdRaw.length).trim();

  switch (cmd) {
    case "start": case "help": return reply(HELP);
    case "folder": return reply(`📁 Đang lưu vào: ${await shownFolder(env)}`);
    case "cd": {
      const cur = await curFolder(env);
      const next = resolvePath(cur, arg);
      await env.STATE.put("folder", next);
      return reply(`📁 Đã đổi sang: ${await shownFolder(env)}\n(Thư mục sẽ tự được tạo khi tải file đầu tiên.)`);
    }
    case "mkdir": {
      if (!arg) return reply("Dùng: /mkdir <tên>");
      const p = resolvePath(await curFolder(env), arg);
      if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);
      return driveOp(env, "mkdir", p, chatId);
    }
    case "ls": {
      const p = arg ? resolvePath(await curFolder(env), arg) : await curFolder(env);
      if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);
      return driveOp(env, "ls", p, chatId);
    }
    case "status": return status(env, chatId);
    case "cancel": return cancel(env, chatId);
    case "main": case "sub": case "force": case "": break;
    default: return reply("Lệnh không rõ. Gõ /help.");
  }

  // ---- tải ----
  const account = cmd === "main" ? "main" : cmd === "sub" ? "sub" : "auto";
  let links;
  try { links = extractLinks(text); } catch (e) { return reply(`❌ ${e.message}`); }
  if (!links.length) return reply("Không thấy link t.me hợp lệ. Gõ /help.");
  const maxPer = parseInt(env.MAX_PER_MSG || "60", 10);
  if (links.length > maxPer) return reply(`❌ Quá nhiều link (${links.length}), tối đa ${maxPer} mỗi lần.`);
  if (miss.length) return reply(`⚠️ Chưa cấu hình xong: thiếu ${miss.join(", ")}`);

  // chống trùng (7 ngày) trừ khi /force
  let skipped = [];
  if (cmd !== "force") {
    const fresh = [];
    for (const l of links) ((await env.STATE.get(`seen:${l}`)) ? skipped : fresh).push(l);
    links = fresh;
  }
  if (!links.length) return reply(`⏭ Tất cả ${skipped.length} link đã gửi trong 7 ngày qua. Dùng /force <link> để tải lại.`);

  // giới hạn mỗi ngày
  const dk = `count:${today()}`;
  const used = parseInt((await env.STATE.get(dk)) || "0", 10);
  if (used + links.length > limit(env)) {
    return reply(`🚫 Vượt giới hạn ngày: đã dùng ${used}/${limit(env)}, yêu cầu thêm ${links.length}.`);
  }
  await env.STATE.put(dk, String(used + links.length), { expirationTtl: 3 * 86400 });
  for (const l of links) await env.STATE.put(`seen:${l}`, "1", { expirationTtl: 7 * 86400 });

  const job = { job_id: newJobId(), links, account, folder: await curFolder(env), chat_id: String(chatId), created: Date.now(), attempts: 0 };
  const q = await getJSON(env, "queue", []);
  q.push(job);
  await putJSON(env, "queue", q);
  await reply(`📥 Đã xếp hàng ${links.length} link (job ${job.job_id}, tài khoản ${account}) → ${await shownFolder(env)}` +
    (skipped.length ? `\n⏭ Bỏ qua ${skipped.length} link trùng (dùng /force để tải lại).` : "") +
    (q.length > 1 ? `\n⏳ Đứng thứ ${q.length} trong hàng chờ.` : ""));
  await pump(env);
}

async function curFolder(env) {
  const f = await env.STATE.get("folder");
  if (f !== null) return f;
  return cleanPath(env.DEFAULT_FOLDER || "");
}
async function shownFolder(env) {
  const f = await curFolder(env);
  return `Drive/<gốc>${f ? "/" + f : ""}`;
}

async function driveOp(env, op, path, chatId) {
  const dest = String(chatId || firstOwner(env));
  const r = await gh(env, `/actions/workflows/${env.GH_WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs: { mode: "drive", op, path, chat_id: dest, job_id: newJobId() } }),
  });
  if (r.status !== 204) return say(env, `❌ Không gọi được GitHub (HTTP ${r.status}). Kiểm tra GH_PAT.`, dest);
  return say(env, op === "ls" ? "🔎 Đang lấy danh sách thư mục… (khoảng 30–60 giây)" : "🛠 Đang tạo thư mục… (khoảng 30–60 giây)", dest);
}

async function activeRuns(env) {
  const r = await gh(env, `/actions/workflows/${env.GH_WORKFLOW}/runs?per_page=20`);
  if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`);
  const j = await r.json();
  return (j.workflow_runs || []).filter((x) => x.status !== "completed" && /^download /.test(x.display_title || x.name || ""));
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
  const r = await gh(env, `/actions/workflows/${env.GH_WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({
      ref: "main",
      inputs: {
        mode: "download", links: JSON.stringify(job.links), account: job.account,
        folder: job.folder, chat_id: String(job.chat_id || firstOwner(env)), job_id: job.job_id,
      },
    }),
  });
  if (r.status === 204) {
    q.shift();
    await putJSON(env, "queue", q);
    await putJSON(env, "active", { job_id: job.job_id, at: Date.now(), n: job.links.length });
    return;
  }
  job.attempts = (job.attempts || 0) + 1;
  if (job.attempts >= 3) {
    q.shift();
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
    `📁 Thư mục: ${await shownFolder(env)}`,
    `📊 Hôm nay: ${used}/${limit(env)} link`,
    `⏳ Hàng chờ: ${q.length} job${q.length ? " (" + q.map((j) => `${j.job_id}:${j.links.length}`).join(", ") + ")" : ""}`,
    `🏃 Đang chạy:\n${runs}`,
    miss.length ? `⚠️ Thiếu secret: ${miss.join(", ")}` : "",
  ].filter(Boolean).join("\n"), chatId);
}

async function cancel(env, chatId) {
  const q = await getJSON(env, "queue", []);
  await putJSON(env, "queue", []);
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

export { extractLinks, resolvePath, cleanPath, parseOwnerIds, isOwner, firstOwner };
