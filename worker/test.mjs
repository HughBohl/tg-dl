import worker, { extractLinks, planLinks, resolvePath, parseOwnerIds, isOwner, firstOwner, parseCancelData, jobSig } from "./src/index.js";
import assert from "node:assert";
import { createHmac } from "node:crypto";

// ---------- hàm thuần ----------
assert.deepEqual(extractLinks("x https://t.me/c/4357873265/1521-1523 and https://t.me/c/4357873265/1522 https://t.me/abcd_e/9"),
  ["https://t.me/c/4357873265/1521","https://t.me/c/4357873265/1522","https://t.me/c/4357873265/1523","https://t.me/abcd_e/9"]);
assert.deepEqual(extractLinks("https://t.me/c/1492447836/251015/251021"), ["https://t.me/c/1492447836/251015/251021"]);
assert.throws(() => extractLinks("https://t.me/c/123456/1-100"));
assert.deepEqual(extractLinks("https://evil.com/c/1/2"), []);
// group: 1 link = false; nhiều link (cách nhau bằng dấu cách / xuống dòng / khoảng) = true; trùng link không tính
assert.equal(planLinks("https://t.me/c/123456/5").group, false);
assert.equal(planLinks("https://t.me/c/123456/5 https://t.me/c/123456/9").group, true);
assert.equal(planLinks("https://t.me/c/123456/5\nhttps://t.me/c/123456/9\n").group, true);
assert.equal(planLinks("https://t.me/c/123456/5-8").group, true);
assert.equal(planLinks("https://t.me/c/123456/5 https://t.me/c/123456/5").group, false);
assert.equal(planLinks("chỉ chữ").links.length, 0);

assert.equal(resolvePath("", "album/17"), "album/17");
assert.equal(resolvePath("", "/đơn lẻ"), "đơn lẻ");
assert.equal(resolvePath("", "e\u0309").normalize("NFC"), "\u1EBB"); // NFC
assert.throws(() => resolvePath("", "a:b"));
assert.throws(() => resolvePath("", "-x"));
assert.throws(() => resolvePath("", "a\\b"));
assert.equal(resolvePath("Phim", "2026"), "Phim/2026");
assert.equal(resolvePath("Phim/2026", ".."), "Phim");
assert.equal(resolvePath("Phim", "../../.."), "");

assert.deepEqual(parseOwnerIds("111,222"), ["111", "222"]);
assert.deepEqual(parseOwnerIds(" 111 , 222 ,111 "), ["111", "222"]);
assert.deepEqual(parseOwnerIds(""), []);
assert.throws(() => parseOwnerIds("111,abc"));
assert.ok(isOwner({ OWNER_ID: "111, 222" }, 222));
assert.ok(!isOwner({ OWNER_ID: "111,222" }, "333"));
assert.equal(firstOwner({ OWNER_ID: " 111 , 222" }), "111");

assert.equal(parseCancelData("c:j123abc"), "j123abc");
assert.equal(parseCancelData("c:../x"), "");
assert.equal(parseCancelData("x:j1"), "");
// chữ ký phải khớp với cách workflow tính (HMAC-SHA256 hex của "cancel:<job>")
assert.equal(await jobSig({ TG_BOT_TOKEN: "123:ABC" }, "j1"), createHmac("sha256", "123:ABC").update("cancel:j1").digest("hex"));

// ---------- mô phỏng Worker với KV + fetch giả ----------
class KV {
  m = new Map();
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async put(k, v) { this.m.set(k, String(v)); }
  async delete(k) { this.m.delete(k); }
}
const calls = [];
let ghRuns = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ u, method: init.method || "GET", body });
  if (u.includes("api.telegram.org")) {
    if (u.endsWith("/sendMessage")) return new Response(JSON.stringify({ ok: true, result: { message_id: 4242 } }));
    return new Response(JSON.stringify({ ok: true, result: true }));
  }
  if (u.includes("/dispatches")) return new Response(null, { status: 204 });
  if (u.includes("/runs?")) return new Response(JSON.stringify({ workflow_runs: ghRuns }));
  if (u.includes("/cancel")) return new Response("{}", { status: 202 });
  return new Response("{}", { status: 404 });
};
const env = { TG_BOT_TOKEN: "123:ABC", OWNER_ID: "111, 222", GH_PAT: "x", GH_REPO: "HughBohl/tg-dl", GH_WORKFLOW: "download.yml", DAILY_LIMIT: "30", STATE: new KV() };
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const secret = (await import("node:crypto")).createHmac("sha256", env.TG_BOT_TOKEN).update("tg-dl-webhook-v1").digest("hex").slice(0, 48);
let uid = 1;
const post = async (obj, sec = secret) => {
  const r = await worker.fetch(new Request("https://w.example/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": sec }, body: JSON.stringify({ update_id: uid++, ...obj }) }), env, ctx);
  await Promise.all(pending.splice(0));
  return r;
};
const msg = (from, text, chat = from) => ({ message: { from: { id: from }, chat: { id: chat, type: "private" }, text } });
const clear = () => { calls.length = 0; };
const sent = () => calls.filter((c) => c.u.endsWith("/sendMessage"));

// sai secret -> 403
assert.equal((await post(msg(111, "/help"), "bad")).status, 403);
// người lạ -> im lặng (không gửi gì, không gọi GitHub)
clear(); assert.equal((await post(msg(999, "https://t.me/c/123456/5"))).status, 200);
assert.equal(calls.length, 0);
// chat nhóm -> bỏ qua
clear(); await post({ message: { from: { id: 111 }, chat: { id: -100, type: "supergroup" }, text: "/help" } });
assert.equal(calls.length, 0);

// owner thứ 2 (222) gửi 1 link: trả lời đúng chat 222, dispatch với group=false, folder rỗng
clear(); await post(msg(222, "https://t.me/c/123456/5"));
let d = calls.find((c) => c.u.includes("/dispatches"));
assert.ok(d, "phải dispatch");
assert.equal(d.body.inputs.mode, "download");
assert.equal(d.body.inputs.group, "false");
assert.equal(d.body.inputs.folder, "");
assert.equal(d.body.inputs.chat_id, "222");
assert.equal(d.body.inputs.msg_id, "4242");
assert.equal(sent()[0].body.chat_id, "222");
assert.ok(sent()[0].body.reply_markup.inline_keyboard[0][0].callback_data.startsWith("c:"));
const job1 = d.body.inputs.job_id;
// gửi lại link y hệt: bị bỏ qua vì trùng
clear(); await post(msg(222, "https://t.me/c/123456/5"));
assert.ok(!calls.some((c) => c.u.includes("/dispatches")));
assert.match(sent()[0].body.text, /đã gửi trong 7 ngày/);

// nhiều link trong cùng 1 tin -> group=true (job chờ vì job1 đang "active")
clear(); await post(msg(111, "https://t.me/c/123456/10 https://t.me/c/123456/11\nhttps://t.me/c/123456/12"));
assert.ok(!calls.some((c) => c.u.includes("/dispatches")), "đang có job active nên phải xếp hàng");
const q = JSON.parse(await env.STATE.get("queue"));
assert.equal(q.length, 1); assert.equal(q[0].group, true); assert.equal(q[0].links.length, 3);
const job2 = q[0].job_id;

// /cd chỉ áp dụng 1 lần
clear(); await post(msg(111, "/cd album/17"));
assert.equal(await env.STATE.get("dest"), "album/17");
await post(msg(111, "https://t.me/c/123456/20"));
let q2 = JSON.parse(await env.STATE.get("queue"));
assert.equal(q2[1].folder, "album/17");
assert.equal(await env.STATE.get("dest"), null);
await post(msg(111, "/cd album/9")); await post(msg(111, "/auto"));
assert.equal(await env.STATE.get("dest"), null);

// callback: người lạ bấm nút -> im lặng
clear(); await post({ callback_query: { id: "cb1", from: { id: 999 }, data: `c:${job2}`, message: { message_id: 7, chat: { id: 999, type: "private" } } } });
assert.equal(calls.length, 0);
assert.equal(await env.STATE.get(`cancel:${job2}`), null);
// callback: owner hủy job đang chờ trong hàng -> bị xóa khỏi hàng, sửa tin, trả lời callback
clear(); await post({ callback_query: { id: "cb2", from: { id: 111 }, data: `c:${job2}`, message: { message_id: 7, chat: { id: 111, type: "private" } } } });
q2 = JSON.parse(await env.STATE.get("queue"));
assert.ok(!q2.some((j) => j.job_id === job2));
assert.equal(await env.STATE.get(`cancel:${job2}`), "1");
assert.ok(calls.some((c) => c.u.endsWith("/answerCallbackQuery")));
assert.ok(calls.some((c) => c.u.endsWith("/editMessageText") && /Đã hủy/.test(c.body.text)));
// callback dữ liệu xấu
clear(); await post({ callback_query: { id: "cb3", from: { id: 111 }, data: "c:../../x", message: { message_id: 7, chat: { id: 111, type: "private" } } } });
assert.match(calls.find((c) => c.u.endsWith("/answerCallbackQuery")).body.text, /không hợp lệ/);
// callback: job đang chạy -> gửi lệnh cancel run
ghRuns = [{ id: 555, status: "in_progress", display_title: `download ${job1}` }];
clear(); await post({ callback_query: { id: "cb4", from: { id: 222 }, data: `c:${job1}`, message: { message_id: 4242, chat: { id: 222, type: "private" } } } });
assert.ok(calls.some((c) => c.u.endsWith("/actions/runs/555/cancel") && c.method === "POST"));
// callback: job đã xong (không còn run, không còn trong thời gian chờ) -> không sửa tin
ghRuns = []; await env.STATE.put("active", JSON.stringify({ job_id: "other", at: 0 }));
clear(); await post({ callback_query: { id: "cb5", from: { id: 111 }, data: "c:jdone123", message: { message_id: 8, chat: { id: 111, type: "private" } } } });
assert.ok(!calls.some((c) => c.u.endsWith("/editMessageText")));
assert.match(calls.find((c) => c.u.endsWith("/answerCallbackQuery")).body.text, /đã xong|không còn/);

// /job-state: chữ ký đúng/sai
const sig = createHmac("sha256", env.TG_BOT_TOKEN).update(`cancel:${job2}`).digest("hex");
let r = await worker.fetch(new Request(`https://w.example/job-state?job=${job2}&sig=${sig}`), env, ctx);
assert.equal(await r.text(), "cancel");
const sig3 = createHmac("sha256", env.TG_BOT_TOKEN).update("cancel:jnew1").digest("hex");
r = await worker.fetch(new Request(`https://w.example/job-state?job=jnew1&sig=${sig3}`), env, ctx);
assert.equal(await r.text(), "ok");
r = await worker.fetch(new Request(`https://w.example/job-state?job=${job2}&sig=${"0".repeat(64)}`), env, ctx);
assert.equal(r.status, 403);
r = await worker.fetch(new Request(`https://w.example/job-state?job=../x&sig=abc`), env, ctx);
assert.equal(r.status, 403);

console.log("tests ok");
