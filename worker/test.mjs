import { extractLinks, resolvePath, parseOwnerIds, isOwner, firstOwner } from "./src/index.js";
import assert from "node:assert";
assert.deepEqual(extractLinks("x https://t.me/c/4357873265/1521-1523 and https://t.me/c/4357873265/1522 https://t.me/abcd_e/9"),
 ["https://t.me/c/4357873265/1521","https://t.me/c/4357873265/1522","https://t.me/c/4357873265/1523","https://t.me/abcd_e/9"]);
assert.deepEqual(extractLinks("https://t.me/c/1492447836/251015/251021"), ["https://t.me/c/1492447836/251015/251021"]);
assert.throws(()=>extractLinks("https://t.me/c/123456/1-100"));
assert.deepEqual(extractLinks("https://evil.com/c/1/2"), []);
assert.equal(resolvePath("Phim", "2026"), "Phim/2026");
assert.equal(resolvePath("Phim/2026", ".."), "Phim");
assert.equal(resolvePath("Phim", "/Nhạc"), "Nhạc");
assert.equal(resolvePath("Phim", "../../.."), "");
assert.throws(()=>resolvePath("", "a:b"));
assert.throws(()=>resolvePath("", "-x"));

assert.deepEqual(parseOwnerIds("111,222"), ["111","222"]);
assert.deepEqual(parseOwnerIds(" 111 , 222 ,111 "), ["111","222"]);
assert.deepEqual(parseOwnerIds("111"), ["111"]);
assert.deepEqual(parseOwnerIds(""), []);
assert.deepEqual(parseOwnerIds("  ,  "), []);
assert.throws(() => parseOwnerIds("111,abc"));
assert.throws(() => parseOwnerIds("111, 222x"));
assert.ok(isOwner({ OWNER_ID: "111, 222" }, 222));
assert.ok(isOwner({ OWNER_ID: "111,222" }, "111"));
assert.ok(!isOwner({ OWNER_ID: "111,222" }, "333"));
assert.ok(!isOwner({ OWNER_ID: "111,abc" }, "111"));
assert.equal(firstOwner({ OWNER_ID: " 111 , 222" }), "111");
assert.equal(firstOwner({ OWNER_ID: "" }), "");
console.log("tests ok");

