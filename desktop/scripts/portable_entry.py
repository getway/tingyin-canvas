"""本机试用包入口。使用独立数据根，启动后只打开自己启动的服务。"""
import os
import secrets
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

import backend_entry


def open_ready(port, token):
    url = f"http://127.0.0.1:{port}"
    for _ in range(90):
        try:
            with urllib.request.urlopen(url + "/api/gen/native", timeout=2) as response:
                if response.headers.get("X-Portable-Instance") == token:
                    webbrowser.open(url)
                    return
        except OSError:
            pass
        time.sleep(1)


if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()
    home = Path(sys.executable).resolve().parent / "workspace"
    home.mkdir(parents=True, exist_ok=True)
    os.environ.update(SIMPLE_HOME=str(home), SIMPLE_HOST="127.0.0.1", SIMPLE_ALLOW_REMOTE="0")
    for name in ("DATA", "ASSET", "LOG"):
        os.environ["SIMPLE_" + name + "_DIR"] = str(home / name.lower())
    from app import procutil
    port = next(p for p in range(3270, 3370) if procutil.port_free("127.0.0.1", p))
    os.environ["SIMPLE_PORT"] = str(port)
    from app.main import app
    token = secrets.token_hex(16)

    @app.middleware("http")
    async def instance_header(request, call_next):
        response = await call_next(request)
        if request.url.path == "/api/gen/native":
            response.headers["X-Portable-Instance"] = token
        return response

    if "--no-browser" not in sys.argv:
        threading.Thread(target=open_ready, args=(port, token), daemon=True).start()
    raise SystemExit(backend_entry.main(["--port", str(port)]))
