import worker, { FwdBatch, DailyQuota, extractMedia, fwdSource, refKey, fileRef, fwdCost, chargeDay, onlyTarget, redact, fmtDateTime, SEARCH_MAX, BOT_COMMANDS, parseDestData, parseAlbumNum, FWD_ASK_TTL, extractLinks, planLinks, resolvePath, parseOwnerIds, isOwner, firstOwner, parseCancelData, jobSig, linkKey, prettyFolder, destLine, parseDupData, parseTarget, parseActData } from "./src/index.js";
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

// destLine: tin trạng thái ghi rõ nơi lưu
{
  const e = { DRIVE_ROOT_NAME: "Tlg" };
  assert.equal(destLine(e, { folder: "album/47" }), "📁 Lưu vào: Tlg/album/47");
  assert.equal(destLine(e, { folder: "đơn lẻ" }), "📁 Lưu vào: Tlg/đơn lẻ");
  assert.equal(destLine(e, { folder: "Bộ sưu tập/Mới" }), "📁 Lưu vào: Tlg/Bộ sưu tập/Mới");
  assert.equal(destLine(e, { folder: "", group: true }), "📁 Lưu vào: Tlg/album mới (số sẽ báo khi xong)");
  assert.equal(destLine(e, { folder: "", group: false }), "📁 Lưu vào: Tlg (tự chia: 1 ảnh/video → đơn lẻ, album → album mới)");
  assert.equal(destLine({ DRIVE_ROOT_NAME: "MyDrive" }, { folder: "album/1" }), "📁 Lưu vào: MyDrive/album/1");
}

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
    if (u.endsWith("/sendMessage")) {
      const fr = body && body.reply_markup && body.reply_markup.force_reply;
      const id = fr ? 9000 + calls.filter((c) => c.u.endsWith("/sendMessage") && c.body && c.body.reply_markup && c.body.reply_markup.force_reply).length : 4242;
      return new Response(JSON.stringify({ ok: true, result: { message_id: id } }));
    }
    if (u.endsWith("/getMyCommands")) return new Response(JSON.stringify({ ok: true, result: BOT_COMMANDS }));
    if (u.endsWith("/getChatMenuButton")) return new Response(JSON.stringify({ ok: true, result: { type: "default" } }));
    return new Response(JSON.stringify({ ok: true, result: true }));
  }
  if (u.includes("/dispatches")) return new Response(null, { status: 204 });
  if (u.includes("/runs?")) return new Response(JSON.stringify({ workflow_runs: ghRuns }));
  if (u.includes("/cancel")) return new Response("{}", { status: 202 });
  return new Response("{}", { status: 404 });
};
const env = { TG_BOT_TOKEN: "123:ABC", OWNER_ID: "111, 222", GH_PAT: "x", GH_REPO: "HughBohl/tg-dl", GH_WORKFLOW: "download.yml", DAILY_LIMIT: "100", STATE: new KV() };
// Durable Object giả: storage trong bộ nhớ + chạy tuần tự từng yêu cầu (giống "input gate" của DO thật). Alarm bắn bằng tay.
class MemStorage {
  m = new Map(); alarm = null;
  async get(k) { return this.m.has(k) ? structuredClone(this.m.get(k)) : undefined; }
  async put(k, v) { this.m.set(k, structuredClone(v)); }
  async list({ prefix }) { return new Map([...this.m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))); }
  async deleteAll() { this.m.clear(); }
  async setAlarm(t) { this.alarm = t; }
}
const doInst = new Map();
env.FWD = {
  idFromName: (n) => n,
  get: (id) => {
    if (!doInst.has(id)) doInst.set(id, { o: new FwdBatch({ storage: new MemStorage() }, env), chain: Promise.resolve() });
    const x = doInst.get(id);
    return { fetch: (u, init) => (x.chain = x.chain.then(() => x.o.fetch(new Request(u, init)))) };
  },
};
const quotaInst = { o: new DailyQuota({ storage: new MemStorage() }, env), chain: Promise.resolve() };
env.QUOTA = {
  idFromName: (n) => n,
  get: () => ({ fetch: (u, init) => (quotaInst.chain = quotaInst.chain.then(() => quotaInst.o.fetch(new Request(u, init)))) }),
};
const fireAlarms = async () => { for (const { o } of doInst.values()) if (o.state.storage.alarm) { o.state.storage.alarm = null; await o.alarm(); } };
const doItems = (chat) => { const x = doInst.get(`chat:${chat}`); return x ? [...x.o.state.storage.m.keys()].filter((k) => k.startsWith("i:")).length : 0; };
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const secret = (await import("node:crypto")).createHmac("sha256", env.TG_BOT_TOKEN).update("tg-dl-webhook-v1").digest("hex").slice(0, 48);
let uid = 1;
const post = async (obj, sec = secret) => {
  const r = await worker.fetch(new Request("https://w.example/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": sec }, body: JSON.stringify({ update_id: uid++, ...obj }) }), env, ctx);
  await Promise.all(pending.splice(0));
  return r;
};
let mid = 1000;
const msg = (from, text, chat = from) => ({ message: { message_id: mid++, from: { id: from }, chat: { id: chat, type: "private" }, text } });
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
d = dispatches()[0]; assert.equal(d.body.inputs.group, "false"); assert.equal(d.body.inputs.folder, "đơn lẻ");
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
await env.STATE.put(`count:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "100");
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
await fresh(); await post(msg(111, "ab42")); assert.equal(sent().length, 0); await fireAlarms();
assert.match(sent()[0].body.text, /Đã nhận ab42 nhưng không thấy ảnh\/video chuyển tiếp/);
// abNN vẫn tôn trọng giới hạn ngày và hàng chờ (một job một lúc)
await fresh(); await env.STATE.put(`count:${new Date(Date.now()+7*3600e3).toISOString().slice(0,10)}`, "100");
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
  assert.ok(!calls.some((c) => c.u.endsWith("/setMyCommands")), "/setup khi webhook ổn không đụng menu");
  // webhook đang lỗi 403 (vd. đổi token) -> đặt lại
  globalThis.fetch = async (url, init) => String(url).endsWith("/getWebhookInfo")
    ? new Response(JSON.stringify({ ok: true, result: { url: "https://w.example/webhook", allowed_updates: ["message", "callback_query"], last_error_message: "Wrong response from the webhook: 403 Forbidden" } }))
    : realFetch(url, init);
  clear(); await worker.fetch(new Request("https://w.example/setup"), env, ctx);
  assert.ok(calls.some((c) => c.u.endsWith("/setWebhook")));
  const setCmds = calls.filter((c) => c.u.endsWith("/setMyCommands"));
  assert.ok(setCmds.length >= 1);
  assert.deepEqual(setCmds[0].body.commands.map((c) => c.command), BOT_COMMANDS.map((c) => c.command));
  assert.equal(setCmds[0].body.scope.type, "chat");
  globalThis.fetch = realFetch;
}

// ================= chuyển tiếp (forward) + album =================
{
  // ---- hàm thuần ----
  const FID = (i) => `AgACAgUAAxkBAAI${String(i).padStart(6, "0")}_fileid_xxxx`;
  const FU = (i) => `AQAD${String(i).padStart(5, "0")}x`;
  const photo = (i, size = 50000) => [{ file_id: FID(i) + "s", file_unique_id: FU(i) + "s", file_size: 900, width: 90, height: 90 }, { file_id: FID(i), file_unique_id: FU(i), file_size: size, width: 1280, height: 960 }];
  let m = extractMedia({ photo: photo(1) });
  assert.deepEqual(m, { f: FID(1), u: FU(1), s: 50000, k: "photo", e: "jpg" }, "chọn ảnh lớn nhất");
  assert.deepEqual(extractMedia({ document: { file_id: FID(2), file_unique_id: FU(2), mime_type: "application/pdf" } }), { skip: true });
  assert.equal(extractMedia({ document: { file_id: FID(2), file_unique_id: FU(2), mime_type: "image/png", file_name: "x" } }).e, "png");
  assert.equal(extractMedia({ video: { file_id: FID(3), file_unique_id: FU(3), mime_type: "video/quicktime", file_name: "clip.MOV" } }).e, "mov");
  assert.equal(extractMedia({ video: { file_id: FID(3), file_unique_id: FU(3), mime_type: "video/webm" } }).e, "webm");
  assert.deepEqual(extractMedia({ video: { file_id: "../../x", file_unique_id: FU(3) } }), { skip: true }, "file_id xấu");
  assert.deepEqual(extractMedia({ sticker: { file_id: FID(4) } }), { skip: true });
  assert.equal(extractMedia({ text: "hi" }), null);
  assert.deepEqual(fwdSource({ forward_origin: { type: "channel", chat: { id: -1001234567890, username: "chanA", type: "channel" }, message_id: 77 } }), { key: "ch:-1001234567890", link: "https://t.me/chanA/77" });
  assert.deepEqual(fwdSource({ forward_origin: { type: "channel", chat: { id: -1001234567890, type: "channel" }, message_id: 77 } }), { key: "ch:-1001234567890", link: "https://t.me/c/1234567890/77" });
  assert.deepEqual(fwdSource({ forward_origin: { type: "user", sender_user: { id: 5 } } }), { key: "grp", link: "" });
  assert.deepEqual(fwdSource({ forward_origin: { type: "hidden_user", sender_user_name: "A" } }), { key: "grp", link: "" });
  assert.deepEqual(fwdSource({ forward_origin: { type: "chat", sender_chat: { id: -1009 } } }), { key: "grp", link: "" });
  assert.deepEqual(fwdSource({ photo: [] }), { key: "self", link: "" });
  assert.equal(refKey(`tgf:${FU(9)}`), `f/${FU(9)}`); assert.equal(refKey("tgf:../x"), ""); assert.equal(refKey("https://t.me/c/123456/7"), "c/123456/7");
  assert.equal(fileRef({ u: FU(9), l: "" }), `tgf:${FU(9)}`); assert.equal(fileRef({ u: FU(9), l: "https://t.me/a_bcd/1" }), "https://t.me/a_bcd/1");
  assert.deepEqual([1, 10, 11, 20, 21].map(fwdCost), [1, 1, 2, 2, 3]);
  assert.ok(onlyTarget("ab42") && onlyTarget(" AB7 ") && !onlyTarget("ab42 xin chào") && !onlyTarget("hello"));

  // ---- mô phỏng ----
  const today_ = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const fmsg = (i, extra = {}) => ({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, date: 1, photo: photo(i),
    forward_origin: { type: "user", sender_user: { id: 5 }, date: 1 }, media_group_id: "13579", caption: "https://t.me/c/999999/1 ab77 (chú thích gốc)", ...extra } });
  const postPar = async (objs) => {
    await Promise.all(objs.map((o) => worker.fetch(new Request("https://w.example/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify({ update_id: uid++, ...o }) }), env, ctx)));
    await Promise.all(pending.splice(0));
  };
  const lastFiles = () => JSON.parse(dispatches().at(-1).body.inputs.files);
  const fwdFresh = async () => { await fresh(); for (const k of [...env.STATE.m.keys()]) if (k.startsWith("done:f/") || k.startsWith("done:u/chana") || k.startsWith("pending:") || k.startsWith("claimed:") || k.startsWith("fwdprompt:")) env.STATE.m.delete(k); doInst.clear(); };
  const destMsgs = () => sent().filter((c) => /Lưu \d+ ảnh\/video này vào đâu\?/.test(c.body.text));
  const btnOf = (m, suffix) => m.body.reply_markup.inline_keyboard.map((r) => r[0]).find((b) => b.callback_data.endsWith(suffix));
  const labelsOf = (m) => m.body.reply_markup.inline_keyboard.map((r) => r[0].text);
  const pressD = (data, mid = 4242) => post({ callback_query: { id: "cbd" + uid++, from: { id: 111 }, data, message: { message_id: mid, chat: { id: 111, type: "private" } } } });
  const albumReply = (promptId, text) => post({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, text, reply_to_message: { message_id: Number(promptId) } } });
  const forceId = () => { const m = sent().filter((c) => c.body.reply_markup && c.body.reply_markup.force_reply).at(-1); return m && m.body && 0; };
  const lastForceId = () => {
    const idx = calls.map((c, i) => [c, i]).filter(([c]) => c.u.endsWith("/sendMessage") && c.body && c.body.reply_markup && c.body.reply_markup.force_reply).at(-1);
    // message_id is not stored on the request; reconstruct like the mock: 9000 + count up to and including this call
    let n = 0;
    for (const c of calls) {
      if (c.u.endsWith("/sendMessage") && c.body && c.body.reply_markup && c.body.reply_markup.force_reply) n++;
      if (idx && c === idx[0]) return 9000 + n;
    }
    return n ? 9000 + n : 0;
  };

  assert.equal(FWD_ASK_TTL, 15 * 60);
  assert.deepEqual(parseDestData("d:abcd1234:a"), { pid: "abcd1234", code: "a" });
  assert.equal(parseDestData("p:abcd1234:n"), null);
  assert.deepEqual(parseAlbumNum("47"), { n: 47 });
  assert.deepEqual(parseAlbumNum("ab47"), { n: 47 });
  assert.deepEqual(parseAlbumNum("AB 47"), { n: 47 });
  assert.deepEqual(parseAlbumNum("album 47"), { n: 47 });
  assert.deepEqual(parseAlbumNum("album/47"), { n: 47 });
  assert.ok(parseAlbumNum("0").error); assert.ok(parseAlbumNum("100000").error); assert.ok(parseAlbumNum("hello").error);
  assert.ok(!parseAlbumNum("/status").n && parseAlbumNum("/status").error);

  // 1) gom 12 ảnh chuyển tiếp (đến song song) -> chưa tải gì cho tới khi hết khoảng lặng, rồi đúng 1 job album
  await fwdFresh();
  await postPar(Array.from({ length: 12 }, (_, k) => fmsg(100 + k)));
  assert.equal(dispatches().length, 0, "chưa dispatch trước khi gom xong"); assert.equal(sent().length, 0, "không trả lời từng ảnh");
  assert.equal(doItems(111), 12);
  const al = doInst.get("chat:111").o.state.storage.alarm;
  assert.ok(al > Date.now() && al <= Date.now() + 4100, "alarm = tin cuối + 4 giây");
  await fireAlarms();
  assert.equal(dispatches().length, 0, "chưa xếp hàng khi chưa chọn nơi lưu");
  assert.equal(await env.STATE.get(`count:${today_()}`), "0", "chưa tính lượt khi mới hỏi");
  assert.equal(doItems(111), 0, "đợt đã được xóa");
  assert.equal(destMsgs().length, 1);
  assert.match(destMsgs()[0].body.text, /Lưu 12 ảnh\/video này vào đâu\?/);
  assert.ok(!/album\/77|999999/.test(destMsgs()[0].body.text), "chú thích của tin gốc bị bỏ qua");
  assert.deepEqual(labelsOf(destMsgs()[0]), ["📁 Album có sẵn", "🆕 Album mới", "❌ Hủy"]);
  const new12 = btnOf(destMsgs()[0], ":n").callback_data;
  assert.ok(/^d:[a-z0-9]{8,16}:n$/.test(new12));
  // alarm bắn lại (retry) -> không hỏi lần 2
  const sentN = sent().length;
  await doInst.get("chat:111").o.alarm();
  assert.equal(dispatches().length, 0);
  assert.equal(sent().length, sentN, "không xử lý 2 lần");
  clear(); await pressD(new12);
  assert.equal(dispatches().length, 1, "đúng 1 job sau khi chọn Album mới");
  let di = dispatches()[0].body.inputs;
  assert.equal(di.links, "[]"); assert.equal(di.group, "true"); assert.equal(di.folder, ""); assert.equal(di.expand, "false");
  let files = JSON.parse(di.files);
  assert.equal(files.length, 12);
  assert.deepEqual(files[0], { f: FID(100), u: FU(100), s: 50000, n: `fwd_001_${FU(100)}.jpg`, l: "" });
  assert.equal(await env.STATE.get(`count:${today_()}`), "2", "12 ảnh = 2 lượt, chỉ khi xếp hàng");

  // 2) Telegram gửi lặp cùng update_id / cùng message_id -> không nhân đôi
  await fwdFresh();
  const one = fmsg(200, { media_group_id: undefined });
  const upd = { update_id: uid++, ...one };
  for (let k = 0; k < 2; k++) await worker.fetch(new Request("https://w.example/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(upd) }), env, ctx);
  await post(one); // cùng message_id, update_id khác
  await Promise.all(pending.splice(0));
  assert.equal(doItems(111), 1);
  await fireAlarms();
  assert.equal(dispatches().length, 0);
  assert.deepEqual(labelsOf(destMsgs()[0]), ["📁 Album có sẵn", "🆕 Album mới", "📄 Đơn lẻ", "❌ Hủy"]);
  await pressD(btnOf(destMsgs()[0], ":s").callback_data);
  di = dispatches()[0].body.inputs; assert.equal(JSON.parse(di.files).length, 1); assert.equal(di.group, "false", "nút Đơn lẻ"); assert.equal(di.folder, "đơn lẻ");
  assert.equal(await env.STATE.get(`count:${today_()}`), "1");

  // 3) debounce: tối đa 25 giây kể từ tin đầu
  await fwdFresh();
  await post(fmsg(300));
  const stg = doInst.get("chat:111").o.state.storage;
  await stg.put("first", Date.now() - 24000); await post(fmsg(301));
  assert.ok(stg.alarm <= Date.now() - 24000 + 25000 + 50, "không chờ quá 25 giây");

  // 4) abNN gửi trước / sau khi chuyển tiếp; abNN mâu thuẫn -> không tải
  await fwdFresh();
  await post(msg(111, "ab42")); await postPar([fmsg(400), fmsg(401)]); await fireAlarms();
  di = dispatches()[0].body.inputs; assert.equal(di.folder, "album/42"); assert.match(sent()[0].body.text, /Theo ab42/);
  await fwdFresh();
  await postPar([fmsg(410), fmsg(411)]); await post(msg(111, "AB43")); await fireAlarms();
  assert.equal(dispatches()[0].body.inputs.folder, "album/43");
  await fwdFresh();
  await post(msg(111, "ab1")); await post(fmsg(420)); await post(msg(111, "ab2")); await fireAlarms();
  assert.equal(dispatches().length + (await queueNow()).length, 0); assert.match(sent()[0].body.text, /nhiều vị trí khác nhau/);
  await fwdFresh(); await post(msg(111, "ab0")); assert.match(sent()[0].body.text, /^❌/); assert.equal(doItems(111), 0);
  // ảnh gửi thẳng (không chuyển tiếp) có chú thích ab5 -> album/5
  await fwdFresh();
  await post({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, photo: photo(430), caption: "ab5" } }); await fireAlarms();
  assert.equal(dispatches()[0].body.inputs.folder, "album/5");

  // 5) nhiều nguồn: 2 tin từ kênh chanA (có link gốc) + 2 tin từ nhóm -> 2 lượt riêng; kênh dùng link (tdl, không giới hạn 20 MB)
  await fwdFresh();
  const ch = (i, id) => fmsg(i, { forward_origin: { type: "channel", chat: { id: -1001234567890, username: "chanA", type: "channel" }, message_id: id, date: 1 } });
  await postPar([ch(500, 10), ch(501, 11), fmsg(502), fmsg(503, { video: { file_id: FID(503), file_unique_id: FU(503), file_size: 30 * 1024 * 1024, mime_type: "video/mp4" }, photo: undefined })]);
  await fireAlarms();
  assert.equal(dispatches().length, 0);
  const asks5 = destMsgs();
  assert.equal(asks5.length, 2, "mỗi nguồn một câu hỏi nơi lưu");
  const txt5 = asks5.map((x) => x.body.text).join("\n");
  assert.match(txt5, /2 nguồn khác nhau/); assert.match(txt5, /lớn hơn 20 MB/);
  clear(); await pressD(btnOf(asks5[0], ":n").callback_data);
  assert.equal(dispatches().length, 1);
  files = lastFiles();
  assert.deepEqual(files.map((f) => f.l), ["https://t.me/chanA/10", "https://t.me/chanA/11"]);
  clear(); await pressD(btnOf(asks5[1], ":s").callback_data);
  const q5 = await queueNow(); assert.equal(q5.length, 1, "lượt thứ 2 xếp hàng");
  assert.equal(q5[0].files.length, 1, "video 30 MB từ nhóm bị loại (Bot API tối đa 20 MB)");
  assert.equal(q5[0].group, false, "còn 1 ảnh -> Đơn lẻ"); assert.equal(q5[0].folder, "đơn lẻ");
  // video 30 MB từ kênh vẫn nhận (tải bằng link gốc)
  await fwdFresh();
  await post(fmsg(510, { forward_origin: { type: "channel", chat: { id: -1001234567890, username: "chanA", type: "channel" }, message_id: 12 }, video: { file_id: FID(510), file_unique_id: FU(510), file_size: 30 * 1024 * 1024, mime_type: "video/mp4" }, photo: undefined }));
  await fireAlarms();
  await pressD(btnOf(destMsgs()[0], ":n").callback_data);
  assert.equal(lastFiles()[0].l, "https://t.me/chanA/12"); assert.equal(lastFiles()[0].n, `fwd_001_${FU(510)}.mp4`);
  assert.equal(dispatches()[0].body.inputs.group, "true", "1 mục bấm Album mới -> album mới, không phải đơn lẻ");

  // 6) tin chuyển tiếp không có media: chữ không link -> im lặng rồi báo 1 lần; tài liệu PDF -> bỏ qua; chữ có link -> đi đường link
  await fwdFresh();
  await post({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, text: "chào", forward_origin: { type: "user" } } });
  await post({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, document: { file_id: FID(600), file_unique_id: FU(600), mime_type: "application/pdf" }, forward_origin: { type: "user" } } });
  assert.equal(sent().length, 0); await fireAlarms();
  assert.equal(sent().length, 1); assert.match(sent()[0].body.text, /Không có ảnh\/video nào/); assert.equal(dispatches().length, 0);
  await fwdFresh();
  await post({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, text: `xem ${L(61)}`, forward_origin: { type: "user" } } });
  assert.equal(JSON.parse(dispatches()[0].body.inputs.links)[0], L(61)); assert.equal(doItems(111), 0);
  // ảnh lẫn chữ trong 1 đợt: chữ bị bỏ qua, ảnh vẫn tải, có ghi chú
  await fwdFresh();
  await post({ message: { message_id: mid++, from: { id: 111 }, chat: { id: 111, type: "private" }, text: "mô tả", forward_origin: { type: "user" } } });
  await postPar([fmsg(610), fmsg(611)]); await fireAlarms();
  assert.match(destMsgs()[0].body.text, /Bỏ qua 1 tin không phải ảnh\/video/);
  assert.match(destMsgs()[0].body.text, /Lưu 2 ảnh\/video này vào đâu\?/);
  await pressD(btnOf(destMsgs()[0], ":n").callback_data);
  assert.equal(lastFiles().length, 2);

  // 7) hạn mức ngày: đã dùng 100, 12 ảnh = 2 lượt -> từ chối; câu hỏi chưa tính lượt; tối đa MAX_PER_MSG mục mỗi đợt
  await fwdFresh(); await env.STATE.put(`count:${today_()}`, "100");
  await postPar(Array.from({ length: 12 }, (_, k) => fmsg(700 + k))); await fireAlarms();
  assert.equal(dispatches().length, 0);
  assert.equal(await env.STATE.get(`count:${today_()}`), "100", "câu hỏi không tính lượt");
  assert.match(destMsgs()[0].body.text, /Lưu 12 ảnh\/video này vào đâu\?/);
  await pressD(btnOf(destMsgs()[0], ":n").callback_data);
  assert.equal(dispatches().length, 0);
  assert.match((edits()[0] || sent()[0]).body.text, /Vượt giới hạn ngày.*12 ảnh\/video chuyển tiếp = 2 lượt/);
  assert.equal(await env.STATE.get(`count:${today_()}`), "100");
  await fwdFresh(); env.MAX_PER_MSG = "5";
  await postPar(Array.from({ length: 7 }, (_, k) => fmsg(720 + k))); await fireAlarms();
  assert.match(destMsgs()[0].body.text, /tối đa 5 ảnh\/video: bỏ 2 mục/);
  await pressD(btnOf(destMsgs()[0], ":n").callback_data);
  assert.equal(lastFiles().length, 5);
  delete env.MAX_PER_MSG;

  // 8) đang trong hàng chờ -> không xếp lại; đã tải (báo cáo theo file_unique_id) -> hỏi album như link
  await fwdFresh();
  await postPar([fmsg(800), fmsg(801)]); await fireAlarms();
  await pressD(btnOf(destMsgs()[0], ":n").callback_data);
  const jobF = dispatches()[0].body.inputs.job_id;
  clear(); await postPar([fmsg(800), fmsg(801)]); await fireAlarms();
  assert.equal(dispatches().length, 0); assert.match(sent()[0].body.text, /đang trong hàng chờ\/đang tải/);
  const rr = await report({ job_id: jobF, folder: "album/50", kind: "album", items: [{ link: "", fu: FU(800), pairs: [] }, { link: "", fu: FU(801) }, { fu: "../bad" }] });
  assert.equal(await rr.text(), "ok 2");
  assert.ok(await env.STATE.get(`done:f/${FU(800)}`));
  await reset(); await env.STATE.delete("active"); clear(); doInst.clear();
  await postPar([fmsg(800), fmsg(801), fmsg(802)]); await fireAlarms();
  assert.equal(dispatches().length, 0);
  const ask = sent()[0].body; assert.match(ask.text, /2 ảnh\/video đã nằm trong album 50/); assert.match(ask.text, /ảnh\/video chuyển tiếp …/);
  const kbtn = ask.reply_markup.inline_keyboard.map((r) => r[0].callback_data).find((x) => x.endsWith(":k50"));
  assert.ok(kbtn, "có nút tải tiếp vào album 50");
  assert.ok(ask.reply_markup.inline_keyboard.some((r) => r[0].text === "📁 Album có sẵn" && r[0].callback_data.endsWith(":a")), "hợp nhất: có nút Album có sẵn");
  clear(); await post({ callback_query: { id: "cbf", from: { id: 111 }, data: kbtn, message: { message_id: 4242, chat: { id: 111, type: "private" } } } });
  di = dispatches()[0].body.inputs; assert.equal(di.folder, "album/50"); assert.equal(di.links, "[]");
  assert.deepEqual(JSON.parse(di.files).map((f) => f.u), [FU(802)], "chỉ tải ảnh chưa tải");
  // abNN thắng câu hỏi trùng
  await reset(); await env.STATE.delete("active"); clear(); doInst.clear();
  await postPar([fmsg(800), fmsg(801)]); await post(msg(111, "ab50")); await fireAlarms();
  assert.equal(JSON.parse(dispatches()[0].body.inputs.files).length, 2); assert.equal(dispatches()[0].body.inputs.folder, "album/50");

  // 9) người lạ chuyển tiếp -> im lặng, không lưu gì; thiếu binding FWD -> báo rõ
  await fwdFresh();
  await post({ message: { message_id: mid++, from: { id: 999 }, chat: { id: 999, type: "private" }, photo: photo(900), forward_origin: { type: "user" } } });
  assert.equal(calls.length, 0); assert.equal(doInst.size, 0);
  const FWD = env.FWD; delete env.FWD;
  await post(fmsg(901)); assert.match(sent()[0].body.text, /chưa được bật/); env.FWD = FWD;

  // 10) lỗi khi xử lý (GitHub sập) -> báo lỗi tiếng Việt, đợt đã xóa (không lặp)
  await fwdFresh();
  await post(fmsg(950));
  await fireAlarms();
  assert.equal(doItems(111), 0); assert.equal((await queueNow()).length, 0, "chưa xếp hàng khi mới hỏi");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => { if (String(u).includes("/runs?")) throw new Error("network down"); return realFetch(u, init); };
  await pressD(btnOf(destMsgs()[0], ":n").callback_data);
  globalThis.fetch = realFetch;
  assert.equal((await queueNow()).length, 1, "job vẫn nằm trong hàng chờ, cron sẽ chạy lại");

  // 12) Album có sẵn + ForceReply: số album, nhập sai, không nuốt lệnh/link, hết hạn, nút 1 lần, Hủy, hợp nhất câu hỏi trùng
  await fwdFresh();
  await postPar([fmsg(960), fmsg(961)]); await fireAlarms();
  const dest12 = destMsgs()[0];
  const aBtn = btnOf(dest12, ":a").callback_data;
  const nBtn = btnOf(dest12, ":n").callback_data;
  clear(); await pressD(aBtn);
  assert.equal(dispatches().length, 0);
  assert.equal(await env.STATE.get(`count:${today_()}`), "0");
  assert.match(edits()[0].body.text, /Đã chọn album có sẵn/);
  const fr = sent().find((c) => c.body.reply_markup && c.body.reply_markup.force_reply);
  assert.ok(fr && fr.body.reply_markup.force_reply);
  assert.match(fr.body.text, /Nhập số album \(vd 47\)/);
  const promptId = lastForceId();
  // nút chỉ dùng 1 lần
  clear(); await pressD(nBtn);
  assert.match(calls.find((c) => c.u.endsWith("/answerCallbackQuery")).body.text, /đã chọn rồi/i);
  assert.equal(dispatches().length, 0);
  // nhập sai -> hỏi lại
  clear(); await albumReply(promptId, "abc");
  assert.equal(dispatches().length, 0);
  assert.match(sent()[0].body.text, /không hợp lệ/i);
  assert.equal(sent()[0].body.reply_markup.force_reply, true);
  const prompt2 = lastForceId();
  clear(); await albumReply(prompt2, "0");
  assert.match(sent()[0].body.text, /không hợp lệ/i);
  const prompt3 = lastForceId();
  // không nuốt /status
  clear(); await albumReply(prompt3, "/status");
  assert.match(sent()[0].body.text, /Hôm nay:/);
  assert.equal(dispatches().length, 0);
  // không nuốt link
  clear(); await albumReply(prompt3, L(80));
  assert.equal(JSON.parse(dispatches()[0].body.inputs.links)[0], L(80));
  const countAfterLink = parseInt(await env.STATE.get(`count:${today_()}`), 10);
  // 47 vẫn nhận trên cùng prompt (xóa job link đang chạy để job album được dispatch, dễ kiểm tra)
  await env.STATE.delete("active"); await env.STATE.put("queue", "[]");
  clear(); await albumReply(prompt3, "47");
  di = dispatches()[0].body.inputs;
  assert.equal(di.folder, "album/47"); assert.equal(di.group, "true");
  assert.equal(JSON.parse(di.files).length, 2);
  assert.ok(parseInt(await env.STATE.get(`count:${today_()}`), 10) > countAfterLink);

  await fwdFresh();
  await postPar([fmsg(970), fmsg(971)]); await fireAlarms();
  await pressD(btnOf(destMsgs()[0], ":a").callback_data);
  const pAb = lastForceId(); clear(); await albumReply(pAb, "ab48");
  assert.equal(dispatches()[0].body.inputs.folder, "album/48");

  await fwdFresh();
  await postPar([fmsg(972), fmsg(973)]); await fireAlarms();
  await pressD(btnOf(destMsgs()[0], ":a").callback_data);
  const pAlb = lastForceId(); clear(); await albumReply(pAlb, "album 49");
  assert.equal(dispatches()[0].body.inputs.folder, "album/49");

  await fwdFresh();
  await post(fmsg(974)); await fireAlarms();
  await pressD(btnOf(destMsgs()[0], ":x").callback_data);
  assert.equal(dispatches().length, 0);
  assert.match(edits()[0].body.text, /Đã hủy, không tải gì/);
  assert.equal(await env.STATE.get(`count:${today_()}`), "0");

  await fwdFresh();
  await post(fmsg(975)); await fireAlarms();
  await pressD(btnOf(destMsgs()[0], ":a").callback_data);
  const pExpKey = [...env.STATE.m.keys()].find((k) => k.startsWith("pending:"));
  const pExp = JSON.parse(await env.STATE.get(pExpKey));
  pExp.wait_at = Date.now() - (FWD_ASK_TTL + 1) * 1000;
  await env.STATE.put(pExpKey, JSON.stringify(pExp));
  const pExpId = lastForceId(); clear(); await albumReply(pExpId, "47");
  assert.equal(dispatches().length, 0);
  assert.match(sent()[0].body.text, /hết hạn/);
  assert.equal(await env.STATE.get(`count:${today_()}`), "0");

  // từ câu hỏi trùng: Album có sẵn rồi nhập 51 -> tải tất cả vào album 51
  await fwdFresh();
  await env.STATE.put(`done:f/${FU(980)}`, JSON.stringify({ f: "album/50", k: "album", d: Date.UTC(2026, 10, 29, 3), j: "jold50" }));
  await postPar([fmsg(980), fmsg(981)]); await fireAlarms();
  const aFromDup = sent()[0].body.reply_markup.inline_keyboard.map((r) => r[0]).find((b) => /:a$/.test(b.callback_data) && b.text.includes("Album có sẵn"));
  assert.ok(aFromDup, "câu hỏi trùng có nút Album có sẵn");
  clear(); await pressD(aFromDup.callback_data);
  const pDup = lastForceId(); clear(); await albumReply(pDup, "51");
  di = dispatches()[0].body.inputs;
  assert.equal(di.folder, "album/51");
  assert.equal(JSON.parse(di.files).length, 2);

  // 11) /one: không tự lấy cả album; link thường: expand=true
  await fwdFresh(); await post(msg(111, `/one ${L(70)}`));
  assert.equal(dispatches()[0].body.inputs.expand, "false"); assert.match(sent()[0].body.text, /\/one/);
  await fwdFresh(); await post(msg(111, L(71))); assert.equal(dispatches()[0].body.inputs.expand, "true");
  assert.equal(dispatches()[0].body.inputs.files, "[]");
  // hạn mức: 1 link album vẫn chỉ 1 lượt
  assert.equal(await env.STATE.get(`count:${today_()}`), "1");

  // 12) tin trạng thái ghi nơi lưu cho chuyển tiếp
  const allTextF = () => [...sent(), ...edits()].map((c) => c.body.text).join("\n---\n");
  const startOfF = (t) => /🚀 Job [\w-]+: đang khởi động máy chạy… \(khoảng 30–60 giây\)/.test(t);
  await fwdFresh(); await post(msg(111, "ab12")); await postPar([fmsg(900, { caption: "" }), fmsg(901, { caption: "" })]); await fireAlarms();
  assert.ok(allTextF().includes("📁 Lưu vào: Tlg/album/12"));
  assert.ok(edits().some((c) => startOfF(c.body.text) && /📨 2 ảnh\/video chuyển tiếp/.test(c.body.text) && /📁 Lưu vào: Tlg\/album\/12/.test(c.body.text)));

  await fwdFresh();
  await post(fmsg(910, { media_group_id: undefined, caption: "" })); await fireAlarms();
  const sBtn = btnOf(destMsgs()[0], ":s");
  clear(); await pressD(sBtn.callback_data);
  assert.ok(allTextF().includes("📁 Lưu vào: Tlg/đơn lẻ"));
  assert.equal(dispatches()[0].body.inputs.folder, "đơn lẻ");

  await fwdFresh();
  await postPar([fmsg(920, { caption: "" }), fmsg(921, { caption: "" })]); await fireAlarms();
  const nBtn2 = btnOf(destMsgs()[0], ":n");
  clear(); await pressD(nBtn2.callback_data);
  assert.ok(allTextF().includes("📁 Lưu vào: Tlg/album mới (số sẽ báo khi xong)"));
}

// ================= /search (chỉ đọc, không tải) + menu lệnh =================
{
  assert.equal(fmtDateTime(Date.UTC(2026, 10, 29, 3, 4)), "29/11/2026 10:04");
  assert.equal(fmtDateTime(0), "");
  assert.equal(SEARCH_MAX, 30);
  assert.deepEqual(BOT_COMMANDS.map((c) => c.command), ["search","one","status","ls","mkdir","cd","auto","folder","main","sub","force","cancel","help"]);
  const today_ = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const countKey = `count:${today_()}`;
  const drvKey = `drvops:${today_()}`;

  await fresh();
  await env.STATE.put("done:c/555555/15", JSON.stringify({ f: "album/42", k: "album", d: Date.UTC(2026, 10, 29, 3, 4), j: "jabc12" }));
  await env.STATE.put("done:c/555555/16", JSON.stringify({ f: "đơn lẻ", k: "single", d: Date.UTC(2026, 10, 28, 17, 30), j: "jxyz99" }));
  await env.STATE.put("done:c/555555/17", JSON.stringify({ f: "", k: "album", d: Date.UTC(2026, 10, 27, 2), j: "jold17" }));
  const used0 = await env.STATE.get(countKey);
  const drv0 = await env.STATE.get(drvKey);
  clear();
  await post(msg(111, "/search https://t.me/c/555555/15 https://t.me/c/555555/99\nhttps://telegram.me/c/555555/16,https://t.me/c/555555/17"));
  assert.equal(dispatches().length, 0, "/search không gọi GitHub Actions");
  assert.equal(await env.STATE.get(countKey), used0, "không tính hạn mức ngày");
  assert.equal(await env.STATE.get(drvKey), drv0, "không tính /ls /mkdir");
  let t = sent()[0].body.text;
  assert.match(t, /🔎 4 link \(giờ UTC\+7\)/);
  assert.match(t, /t\.me\/c\/555555\/15 → đã lưu tại album 42 · 29\/11\/2026 10:04 · job jabc12/);
  assert.match(t, /t\.me\/c\/555555\/16 → đã lưu tại đơn lẻ · 29\/11\/2026 00:30 · job jxyz99/);
  assert.match(t, /t\.me\/c\/555555\/17 → đã lưu tại \(không rõ thư mục\) · 27\/11\/2026 09:00 · job jold17/);
  assert.match(t, /t\.me\/c\/555555\/99 → chưa thấy trong sổ tải/);
  assert.ok(!sent()[0].body.reply_markup);

  // chuẩn hóa: link chủ đề, username hoa/thường, số có 0 đứng đầu; trả lời đúng chat owner thứ 2
  await env.STATE.put("done:c/1492447836/251021", JSON.stringify({ f: "album/7", k: "album", d: Date.UTC(2026, 11, 1, 5, 15), j: "jtopic" }));
  await env.STATE.put("done:u/somechan/12", JSON.stringify({ f: "album/8", k: "album", d: Date.UTC(2026, 11, 1, 6), j: "juser" }));
  clear(); await post(msg(222, "/search https://t.me/c/1492447836/251015/251021 https://t.me/SomeChan/0012"));
  assert.equal(sent()[0].body.chat_id, "222");
  assert.match(sent()[0].body.text, /t\.me\/c\/1492447836\/251015\/251021 → đã lưu tại album 7 · 01\/12\/2026 12:15 · job jtopic/);
  assert.match(sent()[0].body.text, /t\.me\/SomeChan\/12 → đã lưu tại album 8 · 01\/12\/2026 13:00 · job juser/);
  assert.equal(dispatches().length, 0);

  // khoảng link; đang xếp hàng / đang tải (kể cả link đã có trong sổ)
  await fresh();
  await env.STATE.put("done:c/555555/20", JSON.stringify({ f: "album/9", k: "album", d: Date.UTC(2026, 10, 29, 3), j: "jold20" }));
  await env.STATE.put("queue", JSON.stringify([{ job_id: "jqueue1", links: ["https://t.me/c/555555/21"], account: "auto", chat_id: "111" }]));
  await env.STATE.put("active", JSON.stringify({ job_id: "jrun1", at: Date.now(), links: ["https://t.me/c/555555/20"], chat_id: "111" }));
  clear(); await post(msg(111, "/search https://t.me/c/555555/20-22"));
  t = sent()[0].body.text;
  assert.match(t, /🔎 3 link/);
  assert.match(t, /t\.me\/c\/555555\/20 → đã lưu tại album 9 · 29\/11\/2026 10:00 · job jold20 · đang trong hàng chờ\/đang tải \(job jrun1\)/);
  assert.match(t, /t\.me\/c\/555555\/21 → chưa thấy trong sổ tải — đang trong hàng chờ\/đang tải \(job jqueue1\)/);
  assert.match(t, /t\.me\/c\/555555\/22 → chưa thấy trong sổ tải/);
  assert.equal(dispatches().length, 0);

  // không có link / sai cú pháp / quá 30 / khoảng quá lớn
  await fresh(); clear(); await post(msg(111, "/search"));
  assert.match(sent()[0].body.text, /^Dùng: \/search /);
  clear(); await post(msg(111, "/search không có link nào"));
  assert.match(sent()[0].body.text, /^Dùng: \/search /);
  clear(); await post(msg(111, "/search https://t.me/c/555555/10-9"));
  assert.match(sent()[0].body.text, /khoảng ngược/);
  clear(); await post(msg(111, "/search https://t.me/c/555555/1-50"));
  assert.match(sent()[0].body.text, /\/search tối đa 30/);
  assert.equal(dispatches().length, 0);
  assert.equal(await env.STATE.get(countKey), "0");

  // người lạ im lặng; token trong thư mục bị che
  clear(); await post(msg(999, "/search https://t.me/c/555555/15"));
  assert.equal(calls.length, 0);
  await fresh();
  await env.STATE.put("done:c/555555/30", JSON.stringify({ f: "album/github_pat_11ABCDEFG0123456789_abcdefghijkl", k: "custom", d: Date.UTC(2026, 10, 29, 3), j: "jtok" }));
  clear(); await post(msg(111, "/search https://t.me/c/555555/30"));
  assert.ok(!sent()[0].body.text.includes("11ABCDEFG"));
  assert.match(sent()[0].body.text, /\*\*\*/);

  // /help nêu /search và /one
  clear(); await post(msg(111, "/help"));
  assert.match(sent()[0].body.text, /\/search <link/);
  assert.match(sent()[0].body.text, /\/one <link/);

  // cron đặt menu một lần, phạm vi chat chủ bot, không đụng webhook / hàng nút
  await env.STATE.delete("menu:v1"); await env.STATE.delete("menu:lock"); await env.STATE.delete("menu:audit");
  clear();
  await worker.scheduled({}, env, ctx);
  await Promise.all(pending.splice(0));
  const setC = calls.filter((c) => c.u.endsWith("/setMyCommands"));
  assert.equal(setC.length, 2, "một lần cho mỗi chủ bot");
  assert.deepEqual(setC.map((c) => c.body.scope.chat_id).sort(), [111, 222]);
  assert.deepEqual(setC[0].body.commands.map((c) => c.command), BOT_COMMANDS.map((c) => c.command));
  assert.ok(calls.some((c) => c.u.endsWith("/getMyCommands")));
  assert.ok(calls.some((c) => c.u.endsWith("/getChatMenuButton")));
  assert.ok(!calls.some((c) => c.u.endsWith("/setWebhook")));
  assert.ok(!calls.some((c) => c.u.endsWith("/setChatMenuButton")), "nút mặc định thì không đổi");
  assert.equal(await env.STATE.get("menu:v1"), "1");
  const audit = JSON.parse(await env.STATE.get("menu:audit"));
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.commands, BOT_COMMANDS.map((c) => c.command));
  // lần cron sau: không gọi lại
  clear();
  await worker.scheduled({}, env, ctx);
  await Promise.all(pending.splice(0));
  assert.ok(!calls.some((c) => c.u.endsWith("/setMyCommands")));
  assert.ok(!calls.some((c) => c.u.endsWith("/setWebhook")));

  // nếu nút menu đang là web_app -> đặt lại type commands, vẫn không đụng webhook
  await env.STATE.delete("menu:v1"); await env.STATE.delete("menu:lock");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/getChatMenuButton")) return new Response(JSON.stringify({ ok: true, result: { type: "web_app", text: "App", web_app: { url: "https://example.com" } } }));
    return realFetch(url, init);
  };
  clear();
  await worker.scheduled({}, env, ctx);
  await Promise.all(pending.splice(0));
  globalThis.fetch = realFetch;
  assert.ok(calls.some((c) => c.u.endsWith("/setChatMenuButton") && c.body.menu_button.type === "commands"));
  assert.ok(!calls.some((c) => c.u.endsWith("/setWebhook")));
}

// --- giới hạn ngày 100 (trước là 30) ---
{
  const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const savedLimit = env.DAILY_LIMIT;
  delete env.DAILY_LIMIT; // dùng mặc định trong code
  await fresh(); clear(); await post(msg(111, "/help"));
  assert.match(sent()[0].body.text, /mốc mềm 100 lượt/);
  clear(); await post(msg(111, "/status")); assert.match(sent()[0].body.text, /Hôm nay: \d+\/100 lượt/);
  // đã dùng 99 -> còn nhận 1 link; đã dùng 100 -> chặn; 30 không còn bị chặn
  await fresh(); await env.STATE.put(`count:${today()}`, "30");
  clear(); await post(msg(111, L(700)));
  assert.equal(dispatches().length, 1, "đã dùng 30 vẫn tải được (giới hạn mới 100)");
  await fresh(); await env.STATE.put(`count:${today()}`, "100");
  clear(); await post(msg(111, L(701)));
  assert.equal(dispatches().length, 0); assert.match(sent().map((c) => c.body.text).join("\n"), /Vượt giới hạn ngày: đã dùng 100\/100/);
  await fresh(); await env.STATE.put(`count:${today()}`, "99");
  clear(); await post(msg(111, L(702)));
  assert.equal(dispatches().length, 1); assert.equal(await env.STATE.get(`count:${today()}`), "100");
  env.DAILY_LIMIT = savedLimit;
  assert.equal(savedLimit, "100");
}


// --- tin trạng thái ghi nơi lưu (xếp hàng + đang chạy, job từ link) ---
{
  const allText = () => [...sent(), ...edits()].map((c) => c.body.text).join("\n---\n");
  const startOf = (t) => /🚀 Job [\w-]+: đang khởi động máy chạy… \(khoảng 30–60 giây\)/.test(t);
  const queueOf = (t) => /📥 Đã xếp hàng/.test(t);

  // 1 link, tự chia
  await fresh(); clear(); await post(msg(111, L(800)));
  const t1 = allText();
  assert.match(t1, /📁 Lưu vào: Tlg \(tự chia: 1 ảnh\/video → đơn lẻ, album → album mới\)/);
  assert.ok(sent().some((c) => queueOf(c.body.text) && /📁 Lưu vào: Tlg \(tự chia/.test(c.body.text)), "tin xếp hàng có nơi lưu");
  assert.ok(edits().some((c) => startOf(c.body.text) && /🔗 1 link/.test(c.body.text) && /📁 Lưu vào: Tlg \(tự chia/.test(c.body.text)), "tin đang chạy có nơi lưu");

  // ab47 / số album
  await fresh(); clear(); await post(msg(111, `${L(801)} ab47`));
  assert.ok(edits().some((c) => startOf(c.body.text) && c.body.text.includes("📁 Lưu vào: Tlg/album/47")));
  assert.ok(sent().some((c) => queueOf(c.body.text) && c.body.text.includes("📁 Lưu vào: Tlg/album/47")));

  // /cd
  await fresh(); await post(msg(111, "/cd Bộ sưu tập/Mới"));
  clear(); await post(msg(111, L(802)));
  assert.ok(allText().includes("📁 Lưu vào: Tlg/Bộ sưu tập/Mới"));
  assert.equal(dispatches()[0].body.inputs.folder, "Bộ sưu tập/Mới");

  // nhiều link → album mới chưa biết số
  await fresh(); clear(); await post(msg(111, `${L(803)} ${L(804)}`));
  assert.ok(allText().includes("📁 Lưu vào: Tlg/album mới (số sẽ báo khi xong)"));

  // job xếp hàng (đang có job khác chạy) vẫn có dòng nơi lưu
  await fresh(); await post(msg(111, L(930)));
  clear(); await post(msg(111, `${L(931)} ab55`));
  assert.equal(dispatches().length, 0);
  assert.equal((await queueNow()).length, 1);
  assert.ok(sent().some((c) => queueOf(c.body.text) && c.body.text.includes("📁 Lưu vào: Tlg/album/55") && /Đang chờ khởi động/.test(c.body.text)));
}



// --- hạn mức mềm 100: còn dưới 100 thì cho hết đợt, rồi khóa ---
{
  const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const ten = (base) => Array.from({ length: 10 }, (_, i) => L(base + i)).join(" ");
  const count = async () => await env.STATE.get(`count:${today()}`);

  // chargeDay thuần: 98+10 được → 108; 108 bị chặn; 99+1 được → 100; 100 bị chặn
  await fresh(); await env.STATE.put(`count:${today()}`, "98");
  let ch = await chargeDay(env, 10);
  assert.equal(ch.ok, true); assert.equal(ch.after, 108); assert.equal(await count(), "108");
  ch = await chargeDay(env, 1);
  assert.equal(ch.ok, false); assert.equal(ch.used, 108); assert.equal(await count(), "108");
  await fresh(); await env.STATE.put(`count:${today()}`, "99");
  ch = await chargeDay(env, 1);
  assert.equal(ch.ok, true); assert.equal(ch.after, 100);
  ch = await chargeDay(env, 1);
  assert.equal(ch.ok, false); assert.equal(ch.used, 100);

  // 98 + 10 link trong 1 tin → được, thành 108, tin trạng thái nói mốc mềm
  await fresh(); await env.STATE.put(`count:${today()}`, "98");
  clear(); await post(msg(111, ten(8000)));
  assert.equal(dispatches().length, 1, "98+10 được");
  assert.equal(await count(), "108");
  assert.match([...sent(), ...edits()].map((c) => c.body.text).join("\n"), /hôm nay 108\/100 lượt \(mốc mềm/);

  // 99+1 được
  await fresh(); await env.STATE.put(`count:${today()}`, "99");
  clear(); await post(msg(111, L(8100)));
  assert.equal(dispatches().length, 1, "99+1 được");
  assert.equal(await count(), "100");

  // 100 bị chặn
  await fresh(); await env.STATE.put(`count:${today()}`, "100");
  clear(); await post(msg(111, L(8101)));
  assert.equal(dispatches().length, 0); assert.match(sent().map((c) => c.body.text).join("\n"), /Vượt giới hạn ngày: đã dùng 100\/100 lượt/);

  // 108 bị chặn
  await fresh(); await env.STATE.put(`count:${today()}`, "108");
  clear(); await post(msg(111, ten(8200)));
  assert.equal(dispatches().length, 0);
  assert.match(sent().map((c) => c.body.text).join("\n"), /Vượt giới hạn ngày: đã dùng 108\/100 lượt/);
  assert.equal(await count(), "108");

  // /status sau khi vượt mốc: lượt (không phải "link") + đã khóa
  clear(); await post(msg(111, "/status"));
  assert.match(sent()[0].body.text, /Hôm nay: 108\/100 lượt/);
  assert.match(sent()[0].body.text, /Đã khóa đến hết ngày/);
  assert.match(sent()[0].body.text, /1 link = 1 lượt/);

  // hai tin 10 link đến đồng thời khi đã dùng 98: chỉ 1 đợt được, còn 108 không phải 118
  await fresh(); await env.STATE.put(`count:${today()}`, "98");
  clear();
  await Promise.all([post(msg(111, ten(8300))), post(msg(111, ten(8400)))]);
  const accepted = dispatches().length + (await queueNow()).length;
  assert.equal(accepted, 1, "hai đợt đồng thời: chỉ một đợt lọt");
  assert.equal(await count(), "108");
  assert.ok(sent().some((c) => /Vượt giới hạn ngày/.test(c.body.text)), "đợt sau bị chặn");

  // hai đợt chuyển tiếp (2 chat, mỗi đợt 12 ảnh = 2 lượt) bấm cùng lúc khi đã dùng 98
  await fresh();
  for (const k of [...env.STATE.m.keys()]) if (k.startsWith("pending:") || k.startsWith("claimed:") || k.startsWith("fwdprompt:")) env.STATE.m.delete(k);
  doInst.clear();
  await env.STATE.put(`count:${today()}`, "98");
  const photo = (i) => {
    const FID = (n) => `AgACAgUAAxkBAAI${String(n).padStart(6, "0")}_fileid_xxxx`;
    const FU = (n) => `AQAD${String(n).padStart(5, "0")}x`;
    return [{ file_id: FID(i) + "s", file_unique_id: FU(i) + "s", file_size: 900, width: 90, height: 90 }, { file_id: FID(i), file_unique_id: FU(i), file_size: 50000, width: 1280, height: 960 }];
  };
  const fchat = (i, chat) => ({ message: { message_id: mid++, from: { id: chat }, chat: { id: chat, type: "private" }, date: 1, photo: photo(i),
    forward_origin: { type: "user", sender_user: { id: 5 }, date: 1 }, caption: "" } });
  await Promise.all(Array.from({ length: 12 }, (_, k) => post(fchat(9000 + k, 111))));
  await Promise.all(Array.from({ length: 12 }, (_, k) => post(fchat(9100 + k, 222))));
  await fireAlarms();
  const asks = sent().filter((c) => /Lưu 12 ảnh\/video này vào đâu\?/.test(c.body.text));
  assert.equal(asks.length, 2, "hai đợt hỏi nơi lưu, chưa tính lượt");
  assert.equal(await count(), "98");
  const pressChat = (data, messageId, chat) => post({ callback_query: { id: "cbq" + uid++, from: { id: chat }, data, message: { message_id: messageId, chat: { id: chat, type: "private" } } } });
  const btn = (m, suf) => m.body.reply_markup.inline_keyboard.map((r) => r[0]).find((b) => b.callback_data.endsWith(suf));
  clear();
  await Promise.all([
    pressChat(btn(asks[0], ":n").callback_data, asks[0].body && 4242, asks[0].body.chat_id),
    pressChat(btn(asks[1], ":n").callback_data, 4242, asks[1].body.chat_id),
  ]);
  const got = dispatches().length + (await queueNow()).length;
  assert.equal(got, 1, "hai đợt chuyển tiếp đồng thời: chỉ một đợt xếp hàng");
  assert.equal(await count(), "100", "98+2 lượt (12 ảnh), đợt kia bị chặn");
  assert.ok([...sent(), ...edits()].some((c) => /Vượt giới hạn ngày/.test(c.body.text)));
}


console.log("tests ok");
