#!/usr/bin/env python3
"""Worker GIẢ cho selftest: kiểm tra chữ ký HMAC của /job-report và /job-state như Worker thật, lưu báo cáo ra file."""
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
        if u.path == "/job-state":
            job = q.get("job", [""])[0]
            if q.get("sig", [""])[0] != sig(("cancel:" + job).encode()): return self._send(403, "forbidden")
            return self._send(200, "ok")
        self._send(404, "nf")
    def do_POST(self):
        n = int(self.headers.get("content-length", "0")); raw = self.rfile.read(n)
        if urlparse(self.path).path != "/job-report": return self._send(404, "nf")
        job = json.loads(raw)["job_id"]
        if self.headers.get("x-sig", "") != sig(("report:" + job + "\n").encode() + raw): return self._send(403, "forbidden")
        with open(os.path.join(OUT, job + ".json"), "wb") as f: f.write(raw)
        self._send(200, "ok 1")

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
