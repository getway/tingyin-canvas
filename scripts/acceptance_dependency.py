"""离线依赖夹具：只绑定回环，任何请求都快速返回503，不接受生成任务。"""
from __future__ import annotations

import contextlib
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class UnavailableHandler(BaseHTTPRequestHandler):
    def reply(self):
        body = b'{"detail":"offline acceptance fixture: executor unavailable"}'
        self.send_response(503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = reply
    do_POST = reply
    do_PUT = reply
    do_DELETE = reply

    def log_message(self, *_args):
        pass


@contextlib.contextmanager
def unavailable_executor():
    server = ThreadingHTTPServer(("127.0.0.1", 0), UnavailableHandler)  # hardcode-ok: 隔离夹具仅回环
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"  # hardcode-ok: 本轮临时依赖地址
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
