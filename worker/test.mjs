import worker, { redact, extractLinks, planLinks, resolvePath, parseOwnerIds, isOwner, firstOwner, parseCancelData, jobSig, linkKey, prettyFolder, parseDupData, parseTarget, parseActData } from "./src/index.js";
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

// ======== Lựa chọn nơi lưu khi link đã tải (nút mỗi dòng) + abNN ========
let pid;
const rowsOf = (m) => m.body.reply_markup.inline_keyboard;
const labels = (m) => rowsOf(m).map((r) => { assert.equal(r.length, 1, "mỗi nút một dòng"); return r[0].text; });
const codesOf = (m) => rowsOf(m).map((r) => r[0].callback_data.split(":")[2]);
const fresh = async (...recs) => { await reset(); await env.STATE.delete("active"); for (const k of [...env.STATE.m.keys()]) if (k.startsWith("done:c/555555")) env.STATE.m.delete(k); for (const [k, f, kind] of recs) await markDone(k, f, kind); clear(); };
const L = (n) => `https://t.me/c/555555/${n}`;
for (const k of [...env.STATE.m.keys()]) if (k.startsWith("done:c/555555")) env.STATE.m.delete(k);

// parseTarget
assert.deepEqual(parseTarget("https://t.me/c/1234567/5 ab42"), { n: 42 });
assert.deepEqual(parseTarget("/main https://t.me/c/1234567/5\nAB7"), { n: 7 });
assert.deepEqual(parseTarget("https://t.me/c/1234567/5,ab042, https://t.me/c/1234567/6"), { n: 42 });
assert.deepEqual(parseTarget("https://t.me/c/1234567/5 ab42 ab42"), { n: 42 });
assert.deepEqual(parseTarget("https://t.me/ab42/5"), { n: 0 });            // 'ab42' nằm trong link thì không phải vị trí
assert.deepEqual(parseTarget("https://t.me/c/1234567/5 ab"), { n: 0 });
assert.ok(parseTarget("https://t.me/c/1234567/5 ab0").error);
assert.ok(parseTarget("https://t.me/c/1234567/5 ab100000").error);
assert.ok(parseTarget("https://t.me/c/1234567/5 ab1 ab2").error);
assert.deepEqual(parseActData("p:abcd1234:k16"), { pid: "abcd1234", code: "k16" });
assert.equal(parseActData("p:abcd1234:k../"), null); assert.equal(parseActData("p:abcd1234:t1234567"), null);
// dấu phẩy / xuống dòng / cách đều tách được link
assert.deepEqual(extractLinks("https://t.me/c/123456/1,https://t.me/c/123456/2, https://t.me/abcd_e/3\nhttps://t.me/c/123456/4"),
  ["https://t.me/c/123456/1", "https://t.me/c/123456/2", "https://t.me/abcd_e/3", "https://t.me/c/123456/4"]);
assert.equal(planLinks("https://t.me/c/123456/1,https://t.me/c/123456/2").group, true);

// --- 1) nhiều link, trùng đều nằm trong 1 album (A ở 16; B, C mới)
await fresh(); await markDone("c/555555/1", "album/16");
await post(msg(111, `${L(1)}\n${L(2)}\n${L(3)}`));
assert.equal(dispatches().length, 0);
let ch = sent()[0]; pid = pidOf(ch);
assert.match(ch.body.text, /Link t\.me\/c\/555555\/1 đã nằm trong album 16, chọn:/);
assert.deepEqual(labels(ch), ["Tải tiếp link chưa tải vào album 16", "Tải tất cả vào album 16", "Tải tất cả vào album mới (số lớn nhất + 1)", "❌ Hủy"]);
assert.deepEqual(codesOf(ch), ["k16", "t16", "n", "x"]);
// tải tiếp link chưa tải vào album 16 -> chỉ B, C, folder=album/16
clear(); await press(111, `p:${pid}:k16`, 4242);
d = dispatches()[0]; assert.deepEqual(JSON.parse(d.body.inputs.links), [L(2), L(3)]); assert.equal(d.body.inputs.folder, "album/16");
assert.equal(d.body.inputs.msg_id, "4242"); assert.equal(d.body.inputs.job_id, `j${pid}`);
assert.ok(edits().some((e) => e.body.reply_markup.inline_keyboard[0][0].callback_data === `c:j${pid}`));
// bấm lại / bấm lựa chọn khác -> đã chọn rồi
clear(); await press(111, `p:${pid}:t16`, 4242); await press(111, `p:${pid}:x`, 4242);
assert.deepEqual(answers(), ["Bạn đã chọn rồi.", "Bạn đã chọn rồi."]); assert.equal(dispatches().length + (await queueNow()).length, 0);
// tải tất cả vào album 16 (cả A trùng)
await fresh(["c/555555/1", "album/16"]); await post(msg(111, `${L(1)}\n${L(2)}\n${L(3)}`)); pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:t16`, 4242);
d = dispatches()[0]; assert.equal(JSON.parse(d.body.inputs.links).length, 3); assert.equal(d.body.inputs.folder, "album/16");
// tải tất cả vào album mới -> folder rỗng + group=true
await fresh(["c/555555/1", "album/16"]); await post(msg(111, `${L(1)},${L(2)},${L(3)}`)); pid = pidOf(sent()[0]);   // cách nhau dấu phẩy
clear(); await press(111, `p:${pid}:n`, 4242);
d = dispatches()[0]; assert.equal(JSON.parse(d.body.inputs.links).length, 3); assert.equal(d.body.inputs.folder, ""); assert.equal(d.body.inputs.group, "true");
// hủy
await fresh(["c/555555/1", "album/16"]); await post(msg(111, `${L(1)} ${L(2)}`)); pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:x`, 4242);
assert.equal(dispatches().length + (await queueNow()).length, 0); assert.match(edits()[0].body.text, /Đã hủy/);
// mã không có trong danh sách nút -> từ chối, không tiêu thụ
await fresh(["c/555555/1", "album/16"]); await post(msg(111, `${L(1)} ${L(2)}`)); pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:t99`, 4242);
assert.match(answers()[0], /không hợp lệ/); assert.ok(await env.STATE.get(`pending:${pid}`));
// người lạ / owner khác chat
clear(); await press(999, `p:${pid}:x`, 4242); assert.equal(calls.length, 0);
clear(); await press(222, `p:${pid}:x`, 4242); assert.match(answers()[0], /không hợp lệ/); assert.ok(await env.STATE.get(`pending:${pid}`));
// hết hạn
await env.STATE.delete(`pending:${pid}`);
clear(); await press(111, `p:${pid}:x`, 4242);
assert.match(answers()[0], /hết hạn/); assert.match(edits()[0].body.text, /hết hạn/);
// tất cả link trùng cùng 1 album: không có 'tải tiếp'
await fresh(["c/555555/2", "album/16"], ["c/555555/1", "album/16"]);
await post(msg(111, `${L(1)} ${L(2)}`));
assert.deepEqual(codesOf(sent()[0]), ["t16", "n", "x"]); assert.match(sent()[0].body.text, /2 link đã nằm trong album 16/);

// --- 2) trùng ở nhiều album khác nhau: A ở 16, B ở 18, C mới
await fresh(["c/555555/1", "album/16"], ["c/555555/2", "album/18"], ["c/555555/9", "đơn lẻ", "single"]);
await post(msg(111, `${L(1)}\n${L(2)}\n${L(3)}`));
ch = sent()[0]; pid = pidOf(ch);
assert.match(ch.body.text, /2\/3 link đã tải trước đây, nằm ở nhiều nơi khác nhau/);
assert.match(ch.body.text, /c\/555555\/1 → album 16/); assert.match(ch.body.text, /c\/555555\/2 → album 18/); assert.match(ch.body.text, /không tự đoán/);
assert.deepEqual(labels(ch), ["Tải link chưa tải vào album 16", "Tải link chưa tải vào album 18", "Tải tất cả vào album mới (số lớn nhất + 1)", "❌ Hủy"]);
clear(); await press(111, `p:${pid}:k18`, 4242);
d = dispatches()[0]; assert.deepEqual(JSON.parse(d.body.inputs.links), [L(3)]); assert.equal(d.body.inputs.folder, "album/18");
// album 16 + 18 + đơn lẻ, giới hạn 4 album
await fresh(); for (const [i, a] of [[11, 1], [12, 2], [13, 3], [14, 4], [15, 5], [16, 6]]) await markDone(`c/555555/${i}`, `album/${a}`);
await post(msg(111, [11, 12, 13, 14, 15, 16, 17].map(L).join(" ")));
assert.deepEqual(codesOf(sent()[0]), ["k1", "k2", "k3", "k4", "n", "x"]);
// toàn bộ link trùng ở 2 album: chỉ album mới + hủy
await fresh(["c/555555/1", "album/16"], ["c/555555/2", "album/18"]); await post(msg(111, `${L(1)} ${L(2)}`));
assert.deepEqual(codesOf(sent()[0]), ["n", "x"]);

// --- 3) bản ghi đơn lẻ / không rõ thư mục
await fresh(["c/555555/1", "đơn lẻ", "single"]);
await post(msg(111, `${L(1)} ${L(2)}`));
assert.deepEqual(labels(sent()[0]), ["Tải link chưa tải vào album mới (số lớn nhất + 1)", "Tải tất cả vào album mới (số lớn nhất + 1)", "❌ Hủy"]);
pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:kn`, 4242);
d = dispatches()[0]; assert.deepEqual(JSON.parse(d.body.inputs.links), [L(2)]); assert.equal(d.body.inputs.folder, ""); assert.equal(d.body.inputs.group, "true");
await fresh(["c/555555/1", "đơn lẻ", "single"]); await post(msg(111, L(1)));          // 1 link đơn lẻ
assert.deepEqual(labels(sent()[0]), ["Tải lại vào đơn lẻ", "Tải lại vào album mới (số lớn nhất + 1)", "❌ Hủy"]);
pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:ts`, 4242);
d = dispatches()[0]; assert.equal(d.body.inputs.group, "false"); assert.equal(d.body.inputs.folder, "");
await fresh(); await env.STATE.put("done:c/555555/1", JSON.stringify({ f: "", k: "album", d: 0, j: "x" }));   // không rõ thư mục
await post(msg(111, L(1)));
assert.deepEqual(labels(sent()[0]), ["Tải lại vào album mới (số lớn nhất + 1)", "❌ Hủy"]); assert.match(sent()[0].body.text, /không rõ thư mục/);
await fresh(["c/555555/1", "album/16"]); await post(msg(111, L(1)));            // 1 link, album 16
assert.deepEqual(labels(sent()[0]), ["Tải lại vào album 16", "Tải lại vào album mới (số lớn nhất + 1)", "❌ Hủy"]);
assert.match(sent()[0].body.text, /Đã tải và lưu tại album 16/);
pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:t16`, 4242);
d = dispatches()[0]; assert.equal(d.body.inputs.folder, "album/16"); assert.deepEqual(JSON.parse(d.body.inputs.links), [L(1)]);
// /cd bị thay thế bởi lựa chọn rõ ràng
await fresh(["c/555555/1", "album/16"]); await post(msg(111, L(1))); pid = pidOf(sent()[0]); await post(msg(111, "/cd Khac/Thu"));
clear(); await press(111, `p:${pid}:n`, 4242);
d = dispatches()[0]; assert.equal(d.body.inputs.folder, ""); assert.equal(await env.STATE.get("dest"), null);
assert.ok(edits().some((e) => /Bỏ qua \/cd/.test(e.body.text)));
// giới hạn ngày vẫn áp dụng
await fresh(["c/555555/1", "album/16"]); await post(msg(111, `${L(1)} ${L(2)}`)); pid = pidOf(sent()[0]);
await env.STATE.put(`count:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "30");
clear(); await press(111, `p:${pid}:n`, 4242);
assert.equal(dispatches().length, 0); assert.match(edits()[0].body.text, /Vượt giới hạn ngày/);
// đang có job chạy: xếp hàng chờ (1 job một lúc)
await fresh(); await post(msg(111, L(500)));      // chạy ngay
await env.STATE.put("done:c/555555/1", JSON.stringify({ f: "album/16", k: "album", d: 1, j: "x" }));
clear(); await post(msg(111, `${L(1)} ${L(2)}`)); pid = pidOf(sent()[0]);
clear(); await press(111, `p:${pid}:n`, 4242);
assert.equal(dispatches().length, 0); assert.equal((await queueNow()).length, 1);
clear(); await post(msg(111, L(2)));          // đang trong hàng chờ -> không hỏi
assert.match(sent()[0].body.text, /đang trong hàng chờ/); assert.ok(!sent()[0].body.reply_markup);

// --- 4) /force: bỏ qua mọi câu hỏi, tự chia như thường
await fresh(); clear(); await post(msg(111, `/force ${L(1)} ${L(2)}`));
d = dispatches()[0]; assert.ok(d); assert.equal(d.body.inputs.folder, ""); assert.equal(d.body.inputs.group, "true"); assert.ok(!sent().some((m) => /p:/.test(JSON.stringify(m.body.reply_markup || {}))));

// --- 5) abNN: tải TẤT CẢ vào album đó, không hỏi, kể cả link trùng
await fresh(["c/555555/1", "album/16"], ["c/555555/2", "album/18"]);
await post(msg(111, `${L(1)} ${L(2)} ${L(3)} ab42`));
d = dispatches()[0]; assert.ok(d, "abNN phải dispatch ngay, không hỏi");
assert.equal(d.body.inputs.folder, "album/42"); assert.equal(JSON.parse(d.body.inputs.links).length, 3);
assert.ok(!sent().some((m) => /p:/.test(JSON.stringify(m.body.reply_markup || {}))));
assert.match(sent()[0].body.text, /album\/42/);
// 1 link + ab42 viết hoa, xuống dòng, dấu phẩy, kèm /sub
await fresh(); await post(msg(111, `/sub ${L(1)},\nAB5`));
d = dispatches()[0]; assert.equal(d.body.inputs.folder, "album/5"); assert.equal(d.body.inputs.account, "sub");
await fresh(); await post(msg(111, `ab9 ${L(7)}`));    // abNN đứng trước link
d = dispatches()[0]; assert.equal(d.body.inputs.folder, "album/9");
await fresh(); await post(msg(111, `${L(4)},${L(5)},${L(6)},ab33`));
d = dispatches()[0]; assert.equal(JSON.parse(d.body.inputs.links).length, 3); assert.equal(d.body.inputs.folder, "album/33");
// abNN thắng /cd
await fresh(); await post(msg(111, "/cd Khac/Thu")); clear(); await post(msg(111, `${L(8)} ab12`));
d = dispatches()[0]; assert.equal(d.body.inputs.folder, "album/12"); assert.equal(await env.STATE.get("dest"), null);
assert.match(sent()[0].body.text, /Bỏ qua \/cd/);
// abNN: sai / nhiều vị trí khác nhau -> báo lỗi, không tải
for (const bad of [`${L(1)} ab0`, `${L(1)} ab100000`, `${L(1)} ab1 ab2`]) {
  await fresh(); await post(msg(111, bad));
  assert.equal(dispatches().length + (await queueNow()).length, 0, bad); assert.match(sent()[0].body.text, /^❌/); 
}
// abNN không có link -> hướng dẫn
await fresh(); await post(msg(111, "ab42")); assert.match(sent()[0].body.text, /Không thấy link/);
// abNN vẫn tôn trọng giới hạn ngày và hàng chờ (một job một lúc)
await fresh(); await env.STATE.put(`count:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "29");
await post(msg(111, `${L(1)} ${L(2)} ab3`)); assert.equal(dispatches().length, 0); assert.match(sent()[0].body.text, /Vượt giới hạn ngày/);
await fresh(); await post(msg(111, `${L(20)} ab3`)); clear(); await post(msg(111, `${L(21)} ab3`));
assert.equal(dispatches().length, 0); assert.equal((await queueNow()).length, 1);
// abNN: link đang trong hàng chờ vẫn bị chặn (chống gửi đúp)
clear(); await post(msg(111, `${L(21)} ab3`)); assert.match(sent()[0].body.text, /đang trong hàng chờ/);
// báo cáo thư mục sau khi xong: folder album/42 kind custom -> lần sau hỏi, hiển thị album 42
await fresh();
await report({ job_id: "jab42", folder: "album/42", kind: "custom", items: [{ link: L(300), pairs: [] }] });
await post(msg(111, L(300)));
assert.match(sent()[0].body.text, /Đã tải và lưu tại album 42/); assert.deepEqual(codesOf(sent()[0]), ["t42", "n", "x"]);

// --- 6) nút "y:/n:" của bản cũ (yêu cầu đã gửi trước khi nâng cấp) vẫn chạy
await fresh();
await env.STATE.put("pending:legacy001", JSON.stringify({ chat_id: "111", links: [L(1)], dups: [L(1)], account: "auto", group: false, msg_id: "77" }));
clear(); await press(111, "y:legacy001", 77);
d = dispatches()[0]; assert.equal(d.body.inputs.group, "true"); assert.equal(d.body.inputs.folder, "");

// bản ghi cũ (backfill) không rõ thư mục
await reset(); await env.STATE.delete("active");
await env.STATE.put("done:u/oldchan/4321", JSON.stringify({ f: "", k: "album", d: Date.UTC(2026, 10, 29, 2), j: "jold" }));
clear(); await post(msg(111, "https://t.me/OldChan/4321"));
assert.match(sent()[0].body.text, /Đã tải và lưu \(không rõ thư mục\) \(29\/11\/2026\)\.\nt\.me\/OldChan\/4321\nBạn muốn làm gì\?/);

// ---------- bảo mật ----------
// che token trong mọi chữ gửi ra ngoài
assert.equal(redact({ TG_BOT_TOKEN: "123456:ABCDEF" }, "x https://api.telegram.org/bot123456:ABCDEF/sendMessage y"), "x https://api.telegram.org/bot***/sendMessage y");
assert.ok(!redact({}, "url bot1234567:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0 z").includes("AAHdq"));
assert.ok(!redact({}, "github_pat_11ABCDEFG0123456789_abcdefghijkl").includes("11ABCDEFG"));
assert.ok(!redact({}, "tok ya29.a0AfH6SMBxxxxxxxxxxxx").includes("a0AfH6"));
assert.ok(!redact({ GH_PAT: "secretpat-value-1234" }, "err secretpat-value-1234").includes("secretpat"));
// chat riêng nhưng chat.id khác from.id (không thể xảy ra với Telegram thật) -> bỏ qua
clear(); await post(msg(111, "/help", 222)); assert.equal(calls.length, 0);
// /ls, /mkdir: tối đa 40 lần/ngày
await env.STATE.put(`drvops:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "40");
clear(); await post(msg(111, "/ls"));
assert.equal(dispatches().length, 0); assert.match(sent()[0].body.text, /40\/40/);
await env.STATE.delete(`drvops:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`);
clear(); await post(msg(111, "/ls album"));
assert.equal(dispatches().length, 1); assert.equal(dispatches()[0].body.inputs.path, "album");
// /setup: webhook đã đúng -> không gọi setWebhook, không ghi KV
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).endsWith("/getWebhookInfo")
    ? new Response(JSON.stringify({ ok: true, result: { url: "https://w.example/webhook", allowed_updates: ["message", "callback_query"] } }))
    : realFetch(url, init);
  await env.STATE.delete("setup-lock"); clear();
  const r = await worker.fetch(new Request("https://w.example/setup"), env, ctx);
  assert.equal(r.status, 200); assert.match(await r.text(), /đặt sẵn/);
  assert.equal(await env.STATE.get("setup-lock"), null);
  assert.ok(!calls.some((c) => c.u.endsWith("/setWebhook")));
  // webhook đang lỗi 403 (vd. đổi token) -> đặt lại
  globalThis.fetch = async (url, init) => String(url).endsWith("/getWebhookInfo")
    ? new Response(JSON.stringify({ ok: true, result: { url: "https://w.example/webhook", allowed_updates: ["message", "callback_query"], last_error_message: "Wrong response from the webhook: 403 Forbidden" } }))
    : realFetch(url, init);
  clear(); await worker.fetch(new Request("https://w.example/setup"), env, ctx);
  assert.ok(calls.some((c) => c.u.endsWith("/setWebhook")));
  globalThis.fetch = realFetch;
}

console.log("tests ok");
