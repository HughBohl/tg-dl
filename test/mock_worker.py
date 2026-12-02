#!/usr/bin/env python3
"""Worker GIẢ cho selftest: kiểm tra chữ ký HMAC của /job-report và /job-state như Worker thật, lưu báo cáo ra file.
Kiêm Bot API GIẢ (getFile + tải file) cho media chuyển tiếp: file_id chứa BIG -> "file is too big", EVIL -> đường dẫn lạ."""
import hashlib, hmac, json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

TOKEN = os.environ["TG_BOT_TOKEN"].encode()
OUT = sys.argv[2]
os.makedirs(OUT, exist_ok=True)

def sig(msg: bytes) -> str:
    return hmac.new(TOKEN, msg, hashlib.sha256).hexdigest()

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body):
        b = body.encode(); self.send_response(code); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        u = urlparse(self.path); q = parse_qs(u.query)
        if u.path.startswith("/file/bot"):
            if not u.path.startswith("/file/bot" + TOKEN.decode() + "/"): return self._send(401, "unauthorized")
            name = u.path.rsplit("/", 1)[-1]
            return self._send(200, "JPEGDATA-" + name * 50)
        if u.path == "/job-state":
            job = q.get("job", [""])[0]
            if q.get("sig", [""])[0] != sig(("cancel:" + job).encode()): return self._send(403, "forbidden")
            return self._send(200, "ok")
        self._send(404, "nf")
    def do_POST(self):
        n = int(self.headers.get("content-length", "0")); raw = self.rfile.read(n)
        path = urlparse(self.path).path
        prefix = "/bot" + TOKEN.decode() + "/"
        if path.startswith("/bot"):
            if not path.startswith(prefix): return self._send(401, json.dumps({"ok": False, "description": "Unauthorized"}))
            method = path[len(prefix):]
            if method == "getFile":
                fid = parse_qs(raw.decode()).get("file_id", [""])[0]
                if "BIG" in fid: return self._send(400, json.dumps({"ok": False, "error_code": 400, "description": "Bad Request: file is too big"}))
                if "EVIL" in fid: return self._send(200, json.dumps({"ok": True, "result": {"file_path": "../../etc/passwd"}}))
                return self._send(200, json.dumps({"ok": True, "result": {"file_id": fid, "file_path": "photos/file_" + fid[-6:] + ".jpg"}}))
            if method in ("sendMessage", "editMessageText"):
                try: body = json.loads(raw.decode() or "{}")
                except Exception: body = {}
                with open(os.path.join(OUT, "tg-msgs.jsonl"), "ab") as f:
                    f.write((json.dumps({"method": method, "text": body.get("text") or ""}, ensure_ascii=False) + "\n").encode())
                return self._send(200, json.dumps({"ok": True, "result": {"message_id": 1000}}))
            return self._send(200, json.dumps({"ok": True, "result": True}))
        if urlparse(self.path).path != "/job-report": return self._send(404, "nf")
        job = json.loads(raw)["job_id"]
        if self.headers.get("x-sig", "") != sig(("report:" + job + "\n").encode() + raw): return self._send(403, "forbidden")
        with open(os.path.join(OUT, job + ".json"), "wb") as f: f.write(raw)
        self._send(200, "ok 1")

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
