import worker, { extractLinks, planLinks, resolvePath, parseOwnerIds, isOwner, firstOwner, parseCancelData, jobSig, linkKey, prettyFolder, parseDupData } from "./src/index.js";
import assert from "node:assert";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";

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
// gửi lại link y hệt khi job còn đang chờ/chạy: báo đang xử lý, không xếp thêm, không hỏi
clear(); await post(msg(222, "https://t.me/c/123456/5"));
assert.ok(!calls.some((c) => c.u.includes("/dispatches")));
assert.match(sent()[0].body.text, /đang trong hàng chờ\/đang tải/);
assert.ok(!sent()[0].body.reply_markup);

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

// ======================= TÍNH NĂNG: link đã tải -> hỏi tải lại =======================
assert.equal(linkKey("https://t.me/c/123456/5"), "c/123456/5");
assert.equal(linkKey("https://t.me/c/123456/9/77"), "c/123456/77");     // link chủ đề
assert.equal(linkKey("https://t.me/SomeChan/0012"), "u/somechan/12");
assert.equal(linkKey("https://evil.com/c/123456/5"), "");
assert.equal(prettyFolder("album/17"), "album 17");
assert.equal(prettyFolder("đơn lẻ"), "đơn lẻ");
assert.equal(prettyFolder(""), "(không rõ thư mục)");
assert.deepEqual(parseDupData("y:abcd1234"), { yes: true, pid: "abcd1234" });
assert.deepEqual(parseDupData("n:abcd1234"), { yes: false, pid: "abcd1234" });
assert.equal(parseDupData("y:../x"), null);
assert.equal(parseDupData("c:abcd1234"), null);

const reset = async () => { for (const k of ["queue", "active"]) await env.STATE.delete(k); await env.STATE.put(`count:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "0"); };
const queueNow = async () => JSON.parse((await env.STATE.get("queue")) || "[]");
const dispatches = () => calls.filter((c) => c.u.includes("/dispatches"));
const press = (from, data, mid, chat = from) => post({ callback_query: { id: "cb" + uid, from: { id: from }, data, message: { message_id: mid, chat: { id: chat, type: "private" } } } });
const answers = () => calls.filter((c) => c.u.endsWith("/answerCallbackQuery")).map((c) => c.body.text);
const edits = () => calls.filter((c) => c.u.endsWith("/editMessageText"));
const pidOf = (m) => m.body.reply_markup.inline_keyboard[0][0].callback_data.split(":")[1];
const markDone = (key, f, kind = "album", d = Date.UTC(2026, 10, 29, 3)) => env.STATE.put(`done:${key}`, JSON.stringify({ f, k: kind, d, j: "jold" }));

// ---- /job-report: chữ ký do Python (giống workflow) -> Worker chấp nhận
const pysig = (job, body) => spawnSync("python3", ["-c", 'import hmac,hashlib,os,sys;b=sys.stdin.buffer.read();print(hmac.new(os.environ["TG_BOT_TOKEN"].encode(),("report:"+sys.argv[1]+"\\n").encode()+b,hashlib.sha256).hexdigest())', job],
  { input: Buffer.from(body, "utf8"), env: { ...process.env, TG_BOT_TOKEN: env.TG_BOT_TOKEN } }).stdout.toString().trim();
const report = (obj, sigOverride) => { const body = JSON.stringify(obj); return worker.fetch(new Request("https://w.example/job-report", { method: "POST", headers: { "x-sig": sigOverride ?? pysig(obj.job_id, body) }, body }), env, ctx); };
const rp = { job_id: "jrep1", folder: "album/18", kind: "album", items: [
  { link: "https://t.me/c/123456/2", pairs: [{ d: "123456", m: 2 }, { d: "123456", m: 21 }, { d: "123456", m: 22 }, { d: "999999", m: 55 }] },
  { link: "https://t.me/SomeChan/40", pairs: [{ d: "777777", m: 41 }] },
  { link: "https://evil.com/x/1", pairs: [] } ] };
assert.equal((await report(rp, "0".repeat(64))).status, 403);
assert.equal(await env.STATE.get("done:c/123456/2"), null);
r = await report(rp); assert.equal(r.status, 200); assert.match(await r.text(), /^ok 4$/);
const rec2 = JSON.parse(await env.STATE.get("done:c/123456/2"));
assert.equal(rec2.f, "album/18"); assert.equal(rec2.k, "album"); assert.ok(rec2.d > 0); assert.equal(rec2.j, "jrep1");
assert.ok(await env.STATE.get("done:c/123456/21")); assert.ok(await env.STATE.get("done:c/123456/22"));
assert.equal(await env.STATE.get("done:c/123456/55"), null);                 // DialogID khác -> không tin
assert.ok(await env.STATE.get("done:u/somechan/40"));
assert.equal(await env.STATE.get("done:u/somechan/41"), null);                // link username: không suy ra tin cùng album
assert.equal(await (await report(rp)).text(), "dup");                         // gửi lại: không ghi đè
assert.equal((await report({ ...rp, job_id: "jrep2", folder: "../x" })).status, 400);
assert.equal((await report({ ...rp, job_id: "bad id!" })).status, 400);
assert.equal((await worker.fetch(new Request("https://w.example/job-report", { method: "POST", body: "{" }), env, ctx)).status, 400);
// báo cáo lại cho link cũ bằng job khác -> ghi đè thư mục mới nhất
await report({ job_id: "jrep3", folder: "album/30", kind: "album", items: [{ link: "https://t.me/c/123456/2", pairs: [] }] });
assert.equal(JSON.parse(await env.STATE.get("done:c/123456/2")).f, "album/30");

// ---- 1 link đã tải: hỏi, KHÔNG dispatch
await reset(); await markDone("c/555555/7", "album/17");
clear(); await post(msg(111, "https://t.me/c/555555/7"));
assert.equal(dispatches().length, 0); assert.equal((await queueNow()).length, 0);
let ask = sent()[0];
assert.match(ask.body.text, /Đã tải và lưu tại album 17 \(29\/11\/2026\) – bạn có muốn tải mới không\?/);
assert.deepEqual(ask.body.reply_markup.inline_keyboard[0].map((b) => b.text), ["✅ Có", "❌ Không"]);
let pid = pidOf(ask);
assert.ok(JSON.parse(await env.STATE.get(`pending:${pid}`)).links.length === 1);
// người lạ bấm -> im lặng, yêu cầu còn nguyên
clear(); await press(999, `y:${pid}`, 4242);
assert.equal(calls.length, 0); assert.ok(await env.STATE.get(`pending:${pid}`));
// owner khác (222) bấm nút của 111 -> từ chối, không tiêu thụ yêu cầu
clear(); await press(222, `y:${pid}`, 4242);
assert.match(answers()[0], /không hợp lệ/); assert.ok(await env.STATE.get(`pending:${pid}`)); assert.equal((await queueNow()).length + dispatches().length, 0);
// bấm ✅ Có -> tải lại vào album MỚI (group=true), dùng lại tin hỏi làm tin trạng thái
clear(); await press(111, `y:${pid}`, 4242);
d = dispatches()[0]; assert.ok(d, "phải dispatch sau khi bấm Có");
assert.equal(d.body.inputs.group, "true"); assert.equal(d.body.inputs.folder, "");
assert.deepEqual(JSON.parse(d.body.inputs.links), ["https://t.me/c/555555/7"]);
assert.equal(d.body.inputs.msg_id, "4242"); assert.equal(d.body.inputs.job_id, `j${pid}`);
assert.ok(edits().some((e) => String(e.body.message_id) === "4242" && e.body.reply_markup.inline_keyboard[0][0].callback_data === `c:j${pid}`));
assert.equal(await env.STATE.get(`pending:${pid}`), null);
// bấm đúp / bấm lại -> "đã chọn rồi", không tạo thêm job
clear(); await press(111, `y:${pid}`, 4242); await press(111, `n:${pid}`, 4242);
assert.equal(dispatches().length, 0); assert.equal((await queueNow()).length, 0);
assert.deepEqual(answers(), ["Bạn đã chọn rồi.", "Bạn đã chọn rồi."]); assert.equal(edits().length, 0);
// job vừa gửi đang chạy -> gửi lại cùng link: báo đang tải, không hỏi
clear(); await post(msg(111, "https://t.me/c/555555/7"));
assert.match(sent()[0].body.text, /đang trong hàng chờ\/đang tải/); assert.ok(!sent()[0].body.reply_markup);

// ---- ❌ Không (1 link) -> bỏ qua, sửa tin, không tải
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "https://t.me/c/555555/7")); pid = pidOf(sent()[0]);
clear(); await press(111, `n:${pid}`, 4242);
assert.equal(dispatches().length, 0); assert.equal((await queueNow()).length, 0);
assert.match(edits()[0].body.text, /Đã bỏ qua/); assert.deepEqual(edits()[0].body.reply_markup, { inline_keyboard: [] });

// ---- hết hạn (KV xóa pending sau 24h): nút cũ -> 'hết hạn'
clear(); await post(msg(111, "https://t.me/c/555555/7")); pid = pidOf(sent()[0]);
await env.STATE.delete(`pending:${pid}`);
clear(); await press(111, `y:${pid}`, 4242);
assert.match(answers()[0], /hết hạn/); assert.match(edits()[0].body.text, /hết hạn/); assert.equal(dispatches().length, 0);
clear(); await press(111, "y:zzzzzzzz", 4242); assert.match(answers()[0], /hết hạn/);   // id không tồn tại

// ---- nhiều link, 2/3 đã tải
await reset(); await env.STATE.delete("active");
await env.STATE.delete("done:c/555555/7");
await markDone("c/555555/8", "album/17"); await markDone("c/555555/9", "đơn lẻ", "single", Date.UTC(2026, 10, 1, 3));
clear(); await post(msg(111, "https://t.me/c/555555/7 https://t.me/c/555555/8\nhttps://t.me/c/555555/9"));
ask = sent()[0]; pid = pidOf(ask);
assert.match(ask.body.text, /2\/3 link đã được tải trước đây/);
assert.match(ask.body.text, /t\.me\/c\/555555\/8 → album 17/); assert.match(ask.body.text, /t\.me\/c\/555555\/9 → đơn lẻ \(01\/11\/2026\)/);
assert.ok(!/c\/555555\/7 →/.test(ask.body.text));
assert.match(ask.body.text, /Có = tải cả 3 link vào 1 album mới/); assert.match(ask.body.text, /Không = chỉ tải 1 link chưa tải/);
// Không -> chỉ link 7; còn 1 link nên group=false (theo luật >1 link mới là album)
clear(); await press(111, `n:${pid}`, 4242);
d = dispatches()[0]; assert.deepEqual(JSON.parse(d.body.inputs.links), ["https://t.me/c/555555/7"]); assert.equal(d.body.inputs.group, "false");
// Có -> cả 3 link, 1 album mới
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "https://t.me/c/555555/7 https://t.me/c/555555/8\nhttps://t.me/c/555555/9")); pid = pidOf(sent()[0]);
clear(); await press(111, `y:${pid}`, 4242);
d = dispatches()[0]; assert.equal(JSON.parse(d.body.inputs.links).length, 3); assert.equal(d.body.inputs.group, "true");
// Không với 2 link chưa tải -> album (group=true)
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "https://t.me/c/555555/6 https://t.me/c/555555/7 https://t.me/c/555555/8")); pid = pidOf(sent()[0]);
assert.match(sent()[0].body.text, /Không = chỉ tải 2 link chưa tải \(vào 1 album mới\)/);
clear(); await press(111, `n:${pid}`, 4242);
d = dispatches()[0]; assert.equal(JSON.parse(d.body.inputs.links).length, 2); assert.equal(d.body.inputs.group, "true");
// Tất cả đã tải + Không -> không tải gì
await reset(); await env.STATE.delete("active");
await markDone("c/555555/7", "album/3");
clear(); await post(msg(111, "https://t.me/c/555555/7 https://t.me/c/555555/8")); pid = pidOf(sent()[0]);
assert.match(sent()[0].body.text, /Không = bỏ qua, không tải gì/);
clear(); await press(111, `n:${pid}`, 4242);
assert.equal(dispatches().length + (await queueNow()).length, 0); assert.match(edits()[0].body.text, /Đã bỏ qua/);

// ---- khoảng link: chỉ cần 1 id trong khoảng đã tải là hỏi
await reset(); await env.STATE.delete("active");
await markDone("c/555555/102", "album/9");
clear(); await post(msg(111, "https://t.me/c/555555/100-103"));
ask = sent()[0]; pid = pidOf(ask);
assert.match(ask.body.text, /1\/4 link đã được tải/); assert.match(ask.body.text, /c\/555555\/102 → album 9/);
clear(); await press(111, `n:${pid}`, 4242);
assert.equal(JSON.parse(dispatches()[0].body.inputs.links).length, 3);

// ---- /force bỏ qua câu hỏi
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "/force https://t.me/c/555555/7"));
assert.equal(dispatches().length, 1); assert.ok(!sent().some((m) => m.body.reply_markup && /y:/.test(JSON.stringify(m.body.reply_markup)) ));
// link chưa từng tải: tải thẳng, không hỏi
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "https://t.me/c/555555/999"));
assert.equal(dispatches().length, 1);
// /cd được dùng ở thời điểm xếp hàng (khi bấm Có), chỉ một lần
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "https://t.me/c/555555/8")); pid = pidOf(sent()[0]);
await post(msg(111, "/cd album/50"));
clear(); await press(111, `y:${pid}`, 4242);
assert.equal(dispatches()[0].body.inputs.folder, "album/50"); assert.equal(await env.STATE.get("dest"), null);
// giới hạn ngày vẫn áp dụng khi bấm Có
await reset(); await env.STATE.delete("active");
clear(); await post(msg(111, "https://t.me/c/555555/8")); pid = pidOf(sent()[0]);
await env.STATE.put(`count:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "30");
clear(); await press(111, `y:${pid}`, 4242);
assert.equal(dispatches().length, 0); assert.match(edits()[0].body.text, /Vượt giới hạn ngày/);
// một job chỉ chạy tại một thời điểm: bấm Có khi đang có job -> xếp hàng chờ
await reset(); await env.STATE.delete("active");
await post(msg(111, "https://t.me/c/555555/1001"));      // job chạy ngay (active)
clear(); await post(msg(111, "https://t.me/c/555555/8")); pid = pidOf(sent()[0]);
clear(); await press(111, `y:${pid}`, 4242);
assert.equal(dispatches().length, 0); assert.equal((await queueNow()).length, 1);
assert.match(edits()[0].body.text, /Đang chờ khởi động/);
// link đang nằm trong hàng chờ: gửi lại -> báo đang xử lý (không hỏi)
clear(); await post(msg(111, "https://t.me/c/555555/8"));
assert.match(sent()[0].body.text, /đang trong hàng chờ/);
// kết thúc job (report) -> link được ghi nhớ -> lần sau hỏi, hiển thị đúng thư mục
await env.STATE.delete("queue"); await env.STATE.delete("active");
await report({ job_id: "jfin1", folder: "album/18", kind: "album", items: [{ link: "https://t.me/c/555555/1001", pairs: [] }] });
clear(); await post(msg(111, "https://t.me/c/555555/1001"));
assert.match(sent()[0].body.text, /Đã tải và lưu tại album 18/);

// bản ghi cũ (backfill) không rõ thư mục
await reset(); await env.STATE.delete("active");
await env.STATE.put("done:u/oldchan/4321", JSON.stringify({ f: "", k: "album", d: Date.UTC(2026, 10, 29, 2), j: "jold" }));
clear(); await post(msg(111, "https://t.me/OldChan/4321"));
assert.match(sent()[0].body.text, /Đã tải và lưu \(không rõ thư mục\) \(29\/11\/2026\) – bạn có muốn tải mới không\?/);

console.log("tests ok");
