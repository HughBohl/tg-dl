import { extractLinks, resolvePath } from "./src/index.js";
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
console.log("tests ok");
