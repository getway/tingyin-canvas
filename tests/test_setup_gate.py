# -*- coding: utf-8 -*-
"""首次设置闸 + 数据根指针（app/home_pointer.py、app/setup_guard.py、app/routes_setup.py）。

这组用例只防三类事故，都跟「远程用户第一次进来」有关：

1. **数据根优先级被写反**：`.env` / 真实环境变量钉死后，界面还能改就等于「设了不用」，
   用户以为搬完家了，重启却还在旧目录。所以优先级要能从外部验证（起子进程读常量）。
2. **闸门开错人**：本机必须零配置直进（clone 即用是立身方式），远程必须拦；拦的时候
   页面收到的是向导（302），接口收到的是 428 —— 不是 403/401。
3. **设置做一半就算完成**：没有管理员密码的远程部署正是这道闸存在的理由，
   `finish` 必须先校验密码再落状态。

数据隔离：`config.DATA_DIR` 在每个用例里指向临时目录（setup.json / auth.json 都住在
那里），结束后原样恢复；指针靠 `SIMPLE_CONFIG_HOME` 指到临时目录。
"""
from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

from fastapi.testclient import TestClient

from app import auth_guard, config, home_pointer, main, net_config, setup_guard
from app.main import app

ROOT = pathlib.Path(__file__).resolve().parents[1]


class PointerTests(unittest.TestCase):
    """指针文件的读写：编码三种都认，写入 UTF-16LE + BOM（与安装器/桌面壳同一种）。"""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="home-pointer-"))
        self._env = mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.tmp)})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_write_then_read_roundtrip(self):
        target = self.tmp / "数据 目录"            # 中文与空格都要原样回来
        file = home_pointer.write(target)
        self.assertTrue(file.is_file())
        self.assertEqual(file.name, home_pointer.POINTER_FILE)
        self.assertEqual(file.read_bytes()[:2], b"\xff\xfe", "必须是 UTF-16LE + BOM")
        self.assertEqual(home_pointer.read(), target)
        self.assertTrue(home_pointer.status()["exists"])

    def test_reads_utf8_and_plain_text(self):
        """用户手改过：UTF-8（带/不带 BOM）都得认，不能退化成「没设置过」。"""
        file = home_pointer.pointer_path()
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(str(self.tmp / "a").encode("utf-8"))
        self.assertEqual(home_pointer.read(), self.tmp / "a")
        file.write_bytes(b"\xef\xbb\xbf" + str(self.tmp / "b").encode("utf-8"))
        self.assertEqual(home_pointer.read(), self.tmp / "b")

    def test_empty_or_missing_is_none(self):
        self.assertIsNone(home_pointer.read())
        file = home_pointer.pointer_path()
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"")
        self.assertIsNone(home_pointer.read())
        file.write_bytes(b"\xff\xfe" + "  \n".encode("utf-16-le"))
        self.assertIsNone(home_pointer.read())

    def test_strips_quotes_and_crlf(self):
        """编辑器里存成带引号 + CRLF 也要能用（安装器写完也留过 CRLF）。"""
        file = home_pointer.pointer_path()
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"\xff\xfe" + ('"%s"\r\n' % (self.tmp / "c")).encode("utf-16-le"))
        self.assertEqual(home_pointer.read(), self.tmp / "c")

    def test_clear(self):
        home_pointer.write(self.tmp / "x")
        self.assertTrue(home_pointer.clear())
        self.assertIsNone(home_pointer.read())
        self.assertFalse(home_pointer.clear(), "再删一次应该是「没东西可删」")


class HomePriorityTests(unittest.TestCase):
    """数据根四层优先级：真实环境变量 > .env > 指针 > 仓库默认。

    只能起子进程验：`config.HOME_ROOT` 在导入期定型，同进程里 reload 会把所有已
    import 的模块指向半新半旧的常量（测试自己会先烂掉）。
    """

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="home-prio-"))
        self.config_home = self.tmp / "cfg"
        self.pointer_target = self.tmp / "from-pointer"
        self.pointer_target.mkdir()
        self._env = mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.config_home)})
        self._env.start()
        home_pointer.write(self.pointer_target)

    def tearDown(self):
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _resolve(self, env_extra: dict) -> dict:
        """在子进程里读常量。`SIMPLE_HOME=`（空串）会挡住 `.env` 那一层：
        `_load_dotenv` 只灌「os.environ 里还没有的键」，空串也算有 —— 这样用例不受
        开发机 `.env` 的影响。"""
        env = {k: v for k, v in os.environ.items() if not k.startswith("SIMPLE_")}
        env.update({"SIMPLE_CONFIG_HOME": str(self.config_home), "SIMPLE_HOME": ""})
        env.update(env_extra)
        code = ("import json;from app import config;"
                "print(json.dumps({'root':str(config.HOME_ROOT),"
                "'source':config.HOME_SOURCE}))")
        out = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), env=env,
                             capture_output=True, text=True, timeout=120)
        self.assertEqual(out.returncode, 0, out.stderr[-2000:])
        return json.loads(out.stdout.strip().splitlines()[-1])

    def test_pointer_wins_over_repo_default(self):
        got = self._resolve({})
        self.assertEqual(got["source"], "pointer")
        self.assertEqual(pathlib.Path(got["root"]).resolve(),
                         self.pointer_target.resolve())

    def test_real_env_wins_over_pointer(self):
        target = self.tmp / "from-env"
        target.mkdir()
        got = self._resolve({"SIMPLE_HOME": str(target)})
        self.assertEqual(got["source"], "env")
        self.assertEqual(pathlib.Path(got["root"]).resolve(), target.resolve())


class SetupGuardTests(unittest.TestCase):
    """闸门的判定口径：本机不拦、没对外开监听不拦、远程且开着才拦。"""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="setup-guard-"))
        self._data = mock.patch.object(config, "DATA_DIR", self.tmp)
        self._data.start()

    def tearDown(self):
        self._data.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _req(host: str) -> SimpleNamespace:
        return SimpleNamespace(client=SimpleNamespace(host=host))

    def test_loopback_variants(self):
        for host in ("127.0.0.1", "127.0.0.5", "::1", "[::1]", "::ffff:127.0.0.1",
                     "localhost", "LOCALHOST"):
            self.assertTrue(setup_guard.is_loopback(host), host)
        for host in ("192.168.1.9", "10.0.0.2", "8.8.8.8", "testclient"):
            self.assertFalse(setup_guard.is_loopback(host), host)

    def test_wizard_off_never_requires(self):
        """**默认形态**：向导关着时，连远程也不拦 —— clone 即用、零配置能进。"""
        with mock.patch.object(config, "SETUP_WIZARD", False), \
                mock.patch.object(config, "ALLOW_REMOTE", True):
            self.assertFalse(setup_guard.required(self._req("192.168.1.9")))
            self.assertFalse(setup_guard.required(self._req("8.8.8.8")))

    def test_not_required_when_remote_listen_is_closed(self):
        """开关开着、但只绑回环：远程请求在 Host 闸就被挡了，这一层不该再拦。"""
        with mock.patch.object(config, "SETUP_WIZARD", True), \
                mock.patch.object(config, "ALLOW_REMOTE", False), \
                mock.patch.object(net_config, "external_listen", return_value=False):
            self.assertFalse(setup_guard.required(self._req("192.168.1.9")))

    def test_required_only_for_remote_client(self):
        with mock.patch.object(config, "SETUP_WIZARD", True), \
                mock.patch.object(config, "ALLOW_REMOTE", True):
            self.assertTrue(setup_guard.required(self._req("192.168.1.9")))
            self.assertFalse(setup_guard.required(self._req("127.0.0.1")))

    def test_done_turns_it_off(self):
        with mock.patch.object(config, "SETUP_WIZARD", True), \
                mock.patch.object(config, "ALLOW_REMOTE", True):
            setup_guard.mark_done(by="test")
            self.assertTrue(setup_guard.done())
            self.assertFalse(setup_guard.required(self._req("192.168.1.9")))
            setup_guard.reset()
            self.assertFalse(setup_guard.done())

    def test_auth_state_tells_set_from_skipped(self):
        self.assertEqual(setup_guard.auth_state(), "none")
        setup_guard.mark_done(by="test", auth="skipped")
        self.assertEqual(setup_guard.auth_state(), "skipped")
        setup_guard.mark_done(by="test", auth="set")
        self.assertEqual(setup_guard.auth_state(), "set")

    def test_state_survives_in_data_dir(self):
        setup_guard.mark_done(by="test")
        file = self.tmp / "setup.json"
        self.assertTrue(file.is_file(), "状态必须落在数据目录（随数据搬家）")
        self.assertTrue(json.loads(file.read_text(encoding="utf-8"))["done"])

    def test_corrupt_state_reads_as_not_set_up(self):
        (self.tmp / "setup.json").write_text("{ 不是 json", encoding="utf-8")
        self.assertFalse(setup_guard.done())

    def test_unauthenticated_allowed_matrix(self):
        """免鉴权只有一格：向导开 + 未完成 + 尚无密码（P0-1 收紧口径）。"""
        auth_guard.reset()
        try:
            with mock.patch.object(config, "SETUP_WIZARD", False):
                self.assertFalse(setup_guard.unauthenticated_allowed(),
                                 "向导关着永远不免鉴权")
            with mock.patch.object(config, "SETUP_WIZARD", True):
                self.assertTrue(setup_guard.unauthenticated_allowed(),
                                "全新部署走向导不能被鉴权挡住")
                auth_guard.update({"username": "admin", "password": "tingyin-2026",
                                   "enabled": True})
                self.assertFalse(setup_guard.unauthenticated_allowed(),
                                 "已有密码就回归鉴权")
                setup_guard.mark_done(by="test", auth="set")
                self.assertFalse(setup_guard.unauthenticated_allowed())
        finally:
            auth_guard.reset()
            setup_guard.reset()

    def test_finish_token_is_one_time(self):
        token = setup_guard.issue_finish_token()
        self.assertTrue(setup_guard.finish_token_ok(token))
        setup_guard.consume_finish_token(token)
        self.assertFalse(setup_guard.finish_token_ok(token), "用过一次就作废")
        self.assertFalse(setup_guard.finish_token_ok(""))
        self.assertFalse(setup_guard.finish_token_ok("not-a-token"))

    def test_can_move_follows_home_source(self):
        for source, expect in (("default", True), ("pointer", True),
                               ("dotenv", False), ("env", False)):
            with mock.patch.object(config, "HOME_SOURCE", source):
                self.assertEqual(setup_guard.can_move(), expect, source)
                self.assertEqual(bool(setup_guard.pinned_reason()), not expect, source)


class SetupRouteTests(unittest.TestCase):
    """HTTP 层：页面 302 / 接口 428 / 三步流程 / 密码可跳过。"""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="setup-route-"))
        self._patches = [
            mock.patch.object(config, "DATA_DIR", self.tmp),
            mock.patch.object(config, "ALLOW_REMOTE", True),
            mock.patch.object(config, "SETUP_WIZARD", True),
            mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.tmp / "cfg")}),
        ]
        for item in self._patches:
            item.start()
        auth_guard.reset()
        auth_guard.throttle_reset()
        setup_guard.reset()
        # TestClient 的 source 是 `testclient`（非回环）→ 正好模拟「远程第一次进来」；
        # Host 用回环名，免得在 Host 闸（421）就先被挡。
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self):
        auth_guard.reset()
        auth_guard.throttle_reset()
        setup_guard.reset()
        for item in reversed(self._patches):
            item.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _basic(self, user: str, password: str) -> dict:
        import base64

        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        return {"Authorization": "Basic " + token}

    def test_page_redirects_to_setup_and_api_gets_428(self):
        # follow_redirects=False：默认会跟到 /setup，那样就看不到 302 本身了
        page = self.client.get("/", headers={"Accept": "text/html"}, follow_redirects=False)
        self.assertEqual(page.status_code, 302)
        self.assertEqual(page.headers["location"], "/setup")
        api = self.client.get("/api/status")
        self.assertEqual(api.status_code, 428)
        self.assertEqual(api.json()["setup_url"], "/setup")

    def test_auth_enabled_still_goes_to_wizard_first(self):
        """鉴权开着但还没设置过：先给向导，不是 401 登录框。

        全新镜像里一个凭据都没有，401 是死路（浏览器弹原生框，输什么都没用）。
        所以这道闸排在鉴权**前面**；设置完成之后才轮到鉴权（`required()` 恒 False）。
        """
        auth_guard.update({"username": "admin", "password": "abcdef", "enabled": True})
        page = self.client.get("/", headers={"Accept": "text/html"}, follow_redirects=False)
        self.assertEqual(page.status_code, 302)
        self.assertEqual(page.headers["location"], "/setup")
        api = self.client.get("/api/status")
        self.assertEqual(api.status_code, 428)      # 不是 401：缺的是「先设置」，不是凭据
        self.assertTrue(auth_guard.enabled(), "顺序改坏会把鉴权顺手关掉")

    def test_setup_page_renders_without_global_widgets(self):
        res = self.client.get("/setup")
        self.assertEqual(res.status_code, 200)
        html = res.text
        self.assertIn("首次设置", html)
        # 全局挂件（AI 助手 / 消息铃铛）在这一步会被 428 打一脸，出口不注入它们
        self.assertNotIn("global-agent.js", html)
        self.assertNotIn("message-bell.js", html)
        # lib/api.js 必须还在：页面的 fetch 走它
        self.assertIn("lib/api.js", html)

    def test_snapshot_reports_required_for_remote(self):
        data = self.client.get("/api/setup").json()
        self.assertFalse(data["done"])
        self.assertTrue(data["wizard"])
        self.assertTrue(data["required"])
        self.assertEqual(data["auth_state"], "none")
        self.assertFalse(data["loopback"])
        self.assertEqual(data["home"], str(config.HOME_ROOT))
        # 只回状态，不回凭据：派生值、盐、明文,一个字段都不许有
        self.assertEqual(set(data["auth"]) - {"enabled", "has_password", "username",
                                              "min_password"}, set())
        blob = json.dumps(data)
        for secret in ("hash", "salt", "PBKDF2", "tingyin-2026"):
            self.assertNotIn(secret, blob, secret)

    def test_account_rejects_bad_password(self):
        short = self.client.post("/api/setup/account",
                                 json={"username": "admin", "password": "1", "confirm": "1"})
        self.assertEqual(short.status_code, 400)
        mismatch = self.client.post("/api/setup/account",
                                    json={"username": "admin", "password": "12345",
                                          "confirm": "54321"})
        self.assertEqual(mismatch.status_code, 400)
        self.assertFalse(auth_guard.enabled())

    def test_skip_is_allowed_and_records_skipped(self):
        """密码那步可以跳过：`skip=true` 一步都不改，收尾照样算完成。"""
        res = self.client.post("/api/setup/account", json={"skip": True})
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.json()["skipped"])
        self.assertFalse(res.json()["auth_enabled"])
        self.assertFalse(auth_guard.view()["has_password"], "跳过不许写空密码")
        self.assertIn("没有登录密码", res.json()["note"])

        fin = self.client.post("/api/setup/finish")
        self.assertEqual(fin.status_code, 200)
        self.assertTrue(setup_guard.done())
        self.assertEqual(fin.json()["auth_state"], "skipped")
        self.assertIn("没有管理员密码", fin.json()["note"])
        # 跳过后没有凭据，也没有登录框：带不带凭据都进得去（这是用户的选择）
        self.assertEqual(self.client.get("/", headers={"Accept": "text/html"}).status_code, 200)
        self.assertEqual(self.client.get("/api/status").status_code, 200)

    def test_skip_keeps_existing_password(self):
        """本来有密码的部署重新走向导：跳过**不能**把密码抹掉。

        P0-1 之后这一步先要过鉴权（已有密码就不再免鉴权）：无凭据 401，
        带原凭据才走得通，且跳过不动现有密码。
        """
        auth_guard.update({"username": "admin", "password": "tingyin-2026", "enabled": True})
        denied = self.client.post("/api/setup/account", json={"skip": True})
        self.assertEqual(denied.status_code, 401)
        res = self.client.post("/api/setup/account", json={"skip": True},
                               headers=self._basic("admin", "tingyin-2026"))
        self.assertEqual(res.status_code, 200)
        self.assertTrue(auth_guard.enabled())
        self.assertTrue(auth_guard.view()["has_password"])
        self.assertIn("保持不变", res.json()["note"])

    def test_skip_and_password_together_is_rejected(self):
        res = self.client.post("/api/setup/account",
                               json={"skip": True, "password": "abcdef", "confirm": "abcdef"})
        self.assertEqual(res.status_code, 400)

    def test_finish_with_password_reports_set(self):
        ok = self.client.post("/api/setup/account",
                              json={"username": "admin", "password": "tingyin-2026",
                                    "confirm": "tingyin-2026"})
        self.assertEqual(ok.status_code, 200)
        fin = self.client.post("/api/setup/finish")
        self.assertEqual(fin.status_code, 200)
        self.assertEqual(fin.json()["auth_state"], "set")
        self.assertEqual(setup_guard.auth_state(), "set")

    def test_full_flow_unlocks_remote_access(self):
        ok = self.client.post("/api/setup/account",
                              json={"username": "admin", "password": "tingyin-2026",
                                    "confirm": "tingyin-2026"})
        self.assertEqual(ok.status_code, 200)
        self.assertTrue(ok.json()["auth_enabled"])
        self.assertTrue(auth_guard.check_any("Basic " + __import__("base64").b64encode(
            b"admin:tingyin-2026").decode(), ""))

        fin = self.client.post("/api/setup/finish")
        self.assertEqual(fin.status_code, 200)
        self.assertTrue(setup_guard.done())

        # 设置完成 → 闸门关掉：带凭据就能进首页（不带凭据是 401，不再被送去向导）
        authed = self.client.get("/", headers={"Accept": "text/html",
                                              **self._basic("admin", "tingyin-2026")})
        self.assertEqual(authed.status_code, 200)
        self.assertEqual(self.client.get("/api/status").status_code, 401)

    def test_finish_after_account_needs_the_same_browser(self):
        """设完密码 → finish 靠一次性 cookie 衔接，不靠免鉴权窗口。

        同一个浏览器（TestClient 的 cookie 罐）能收尾；另一个无凭据的
        客户端抢先 finish 必须 401——否则局域网里谁都能替部署方收尾。
        """
        ok = self.client.post("/api/setup/account",
                              json={"username": "admin", "password": "tingyin-2026",
                                    "confirm": "tingyin-2026"})
        self.assertEqual(ok.status_code, 200)
        self.assertIn(setup_guard.FINISH_COOKIE, ok.headers.get("set-cookie", ""))

        stranger = TestClient(app, base_url="http://127.0.0.1")
        denied = stranger.post("/api/setup/finish")
        self.assertEqual(denied.status_code, 401)
        self.assertFalse(setup_guard.done(), "被拒的 finish 不能落状态")

        fin = self.client.post("/api/setup/finish")
        self.assertEqual(fin.status_code, 200)
        self.assertTrue(setup_guard.done())

    def test_existing_password_setup_requires_credentials(self):
        """向导开着但已有密码：setup 页与接口都回归鉴权，GET 不泄露路径/用户名。"""
        auth_guard.update({"username": "boss", "password": "tingyin-2026",
                           "enabled": True})
        for res in (self.client.get("/setup"),
                    self.client.get("/api/setup"),
                    self.client.post("/api/setup/finish"),
                    self.client.post("/api/setup/home",
                                     json={"target": str(self.tmp / "x"),
                                           "migrate": False})):
            self.assertEqual(res.status_code, 401, res.request.url)
            self.assertNotIn(str(config.HOME_ROOT), res.text)
            self.assertNotIn("boss", res.text)
        self.assertFalse(setup_guard.done())

        # 带对凭据就照常：快照全量、finish 能收尾
        snap = self.client.get("/api/setup",
                               headers=self._basic("boss", "tingyin-2026"))
        self.assertEqual(snap.status_code, 200)
        self.assertEqual(snap.json()["home"], str(config.HOME_ROOT))
        self.assertEqual(snap.json()["auth"]["username"], "boss")
        fin = self.client.post("/api/setup/finish",
                               headers=self._basic("boss", "tingyin-2026"))
        self.assertEqual(fin.status_code, 200)
        self.assertTrue(setup_guard.done())

    def test_password_set_but_auth_off_still_protects_setup(self):
        """设过密码但鉴权开关关着：全站照常开，唯独改密码这步不白送。"""
        auth_guard.update({"username": "boss", "password": "tingyin-2026",
                           "enabled": False})
        self.assertFalse(auth_guard.enabled())
        res = self.client.post("/api/setup/account",
                               json={"username": "evil", "password": "takeover-1",
                                     "confirm": "takeover-1"})
        self.assertEqual(res.status_code, 401)
        snap = self.client.get("/api/setup")
        self.assertEqual(snap.status_code, 401)
        self.assertNotIn(str(config.HOME_ROOT), snap.text)
        self.assertNotIn("boss", snap.text)
        # 原密码没被换掉
        self.assertTrue(auth_guard.check_any(
            self._basic("boss", "tingyin-2026")["Authorization"], ""))

    def test_home_step_refused_when_pinned(self):
        with mock.patch.object(config, "HOME_SOURCE", "env"):
            res = self.client.post("/api/setup/home", json={"target": str(self.tmp / "x")})
        self.assertEqual(res.status_code, 400)
        self.assertIn("SIMPLE_HOME", res.json()["detail"])
        self.assertFalse((self.tmp / "x").exists(), "被拒时不能偷偷建目录")

    def test_home_step_preview_does_not_write_pointer(self):
        target = self.tmp / "newhome"
        with mock.patch.object(config, "HOME_SOURCE", "pointer"):
            res = self.client.post("/api/setup/home",
                                   json={"target": str(target), "migrate": False})
            self.assertEqual(res.status_code, 200)
            self.assertFalse(res.json()["migrated"])
            self.assertFalse(target.exists(), "预检不许建目录")
            self.assertFalse(home_pointer.pointer_path().is_file(), "预检不许写指针")


class PendingHomeTests(unittest.TestCase):
    """改完数据目录之后，账号与「已完成」必须落在**重启后真正会读**的根。

    踩过的坑（远程镜像实测）：`POST /api/setup/home` 写完指针只回 `restart_needed`，
    而 `auth.json` / `setup.json` 仍按 `config.DATA_DIR`（旧根）落盘。用户一次配完
    → 重启 → 新根是空的 → 向导重来、刚设的密码不见了。他要的「配过就不再出现」
    正好被这一处吃掉，且现场看不出是路径落错了。
    """

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="pending-home-"))
        self.old = self.tmp / "oldhome"
        self.new = self.tmp / "newhome"
        (self.old / "data").mkdir(parents=True)
        self._patches = [
            mock.patch.object(config, "DATA_DIR", self.old / "data"),
            mock.patch.object(config, "HOME_ROOT", self.old),
            mock.patch.object(config, "HOME_SOURCE", "default"),
            mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.tmp / "cfg"),
                                         "SIMPLE_DATA_DIR": "", "SIMPLE_HOME": ""}),
        ]
        for item in self._patches:
            item.start()
        auth_guard.reset()
        setup_guard.reset()

    def tearDown(self):
        auth_guard.reset()
        setup_guard.reset()
        for item in reversed(self._patches):
            item.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_no_pointer_stays_in_current_data_dir(self):
        self.assertEqual(config.pending_data_dir(), self.old / "data")
        self.assertEqual(config.pending_home_root(), self.old)

    def test_pointer_moves_the_pending_root(self):
        home_pointer.write(self.new)
        self.assertEqual(config.pending_data_dir(), self.new / "data")
        self.assertEqual(config.pending_home_root(), self.new)

    def test_pinned_sources_ignore_the_pointer(self):
        """`SIMPLE_HOME` 来自环境变量 / `.env` 时，指针不生效 —— 落盘也得跟当前根。"""
        home_pointer.write(self.new)
        for source in ("env", "dotenv"):
            with mock.patch.object(config, "HOME_SOURCE", source):
                self.assertEqual(config.pending_data_dir(), self.old / "data",
                                 f"{source} 钉死的数据根不该被指针推翻")

    def test_explicit_data_dir_ignores_the_pointer(self):
        """`SIMPLE_DATA_DIR` 单点钉死（不是 `data/` 时尤其）—— 一律不挪。"""
        home_pointer.write(self.new)
        with mock.patch.object(config, "HOME_SOURCE", "default"):
            with mock.patch.dict(os.environ, {"SIMPLE_DATA_DIR": str(self.tmp / "pin")}):
                self.assertEqual(config.pending_data_dir(), self.old / "data")

    def test_account_and_finish_follow_the_new_root(self):
        """端到端：写完指针再设账号、点完成 → 两份文件都在新根，旧根一个都不留。"""
        home_pointer.write(self.new)
        (self.new / "data").mkdir(parents=True, exist_ok=True)
        auth_guard.update({"username": "admin", "password": "abcdef", "enabled": True})
        setup_guard.mark_done(by="setup", auth="set")

        self.assertTrue((self.new / "data" / "auth.json").is_file(), "账号要落在新根")
        self.assertTrue((self.new / "data" / "setup.json").is_file(), "完成标记要落在新根")
        self.assertFalse((self.old / "data" / "auth.json").exists(), "旧根不该再写账号")
        self.assertFalse((self.old / "data" / "setup.json").exists(), "旧根不该再写标记")
        # 记录的数据根也必须是「下一次启动会用的」，不是当前进程的旧值
        record = json.loads((self.new / "data" / "setup.json").read_text(encoding="utf-8"))
        self.assertEqual(record["home"], str(self.new))


class WizardOffTests(unittest.TestCase):
    """默认形态（`SIMPLE_SETUP_WIZARD=0`）：远程、未设置、开了监听 —— 也一律直通。

    这是这条契约最容易改坏的地方：把开关删掉、或 `required()` 忘了先看开关，
    默认部署就会突然多出一步填表，本机/局域网用户直接被挡。
    """

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="setup-off-"))
        self._patches = [
            mock.patch.object(config, "DATA_DIR", self.tmp),
            mock.patch.object(config, "ALLOW_REMOTE", True),
            mock.patch.object(config, "SETUP_WIZARD", False),
            mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.tmp / "cfg")}),
        ]
        for item in self._patches:
            item.start()
        auth_guard.reset()
        setup_guard.reset()
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self):
        auth_guard.reset()
        setup_guard.reset()
        for item in reversed(self._patches):
            item.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_remote_client_passes_through(self):
        page = self.client.get("/", headers={"Accept": "text/html"}, follow_redirects=False)
        self.assertEqual(page.status_code, 200)
        self.assertEqual(self.client.get("/api/status").status_code, 200)
        self.assertFalse(self.client.get("/api/setup").json()["required"])

    def test_setup_page_still_reachable_manually(self):
        """不主动拦，但手打 `/setup` 仍能进（想设的人有条路）。"""
        res = self.client.get("/setup")
        self.assertEqual(res.status_code, 200)
        self.assertIn("首次设置", res.text)


class WizardOffWithPasswordTests(unittest.TestCase):
    """P0-1 本体：向导关（默认）+ 未完成设置 + 已设密码开鉴权。

    这是绝大多数真实部署的形态（`setup.json` 永远不存在）：以前 setup
    接口在此形态下永久免鉴权，局域网无凭据即可 POST account 接管管理员、
    POST home 复制数据、GET 读走数据目录与用户名。现在一律 401。
    """

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="setup-p0-"))
        self._patches = [
            mock.patch.object(config, "DATA_DIR", self.tmp),
            mock.patch.object(config, "ALLOW_REMOTE", True),
            mock.patch.object(config, "SETUP_WIZARD", False),
            mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.tmp / "cfg")}),
        ]
        for item in self._patches:
            item.start()
        auth_guard.reset()
        auth_guard.throttle_reset()
        setup_guard.reset()
        auth_guard.update({"username": "boss", "password": "tingyin-2026",
                           "enabled": True})
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self):
        auth_guard.reset()
        auth_guard.throttle_reset()
        setup_guard.reset()
        for item in reversed(self._patches):
            item.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _basic(user: str, password: str) -> dict:
        import base64

        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        return {"Authorization": "Basic " + token}

    def test_unauthenticated_takeover_is_rejected(self):
        res = self.client.post("/api/setup/account",
                               json={"username": "evil", "password": "takeover-1",
                                     "confirm": "takeover-1"})
        self.assertEqual(res.status_code, 401)
        # 管理员没被换掉：原凭据仍有效，攻击者的凭据无效
        self.assertTrue(auth_guard.check_any(
            self._basic("boss", "tingyin-2026")["Authorization"], ""))
        self.assertFalse(auth_guard.check_any(
            self._basic("evil", "takeover-1")["Authorization"], ""))

    def test_unauthenticated_home_and_finish_are_rejected(self):
        home = self.client.post("/api/setup/home",
                                json={"target": str(self.tmp / "stolen")})
        self.assertEqual(home.status_code, 401)
        self.assertFalse((self.tmp / "stolen").exists())
        fin = self.client.post("/api/setup/finish")
        self.assertEqual(fin.status_code, 401)
        self.assertFalse(setup_guard.done())
        page = self.client.get("/setup")
        self.assertEqual(page.status_code, 401)

    def test_unauthenticated_snapshot_leaks_nothing(self):
        res = self.client.get("/api/setup")
        self.assertEqual(res.status_code, 401)
        self.assertNotIn(str(config.HOME_ROOT), res.text)
        self.assertNotIn("boss", res.text)

    def test_authorized_snapshot_is_full(self):
        res = self.client.get("/api/setup",
                              headers=self._basic("boss", "tingyin-2026"))
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertFalse(data["done"])
        self.assertFalse(data["required"])
        self.assertEqual(data["home"], str(config.HOME_ROOT))
        self.assertEqual(data["auth"]["username"], "boss")


class HostGatePageTests(unittest.TestCase):
    """421：浏览器拿到的是能读的说明页，接口拿到的是 JSON，两边关键字一致。"""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="host-gate-"))
        self._data = mock.patch.object(config, "DATA_DIR", self.tmp)
        self._data.start()
        self._remote = mock.patch.object(config, "ALLOW_REMOTE", False)
        self._remote.start()
        self._net = mock.patch.object(net_config, "external_listen", return_value=False)
        self._net.start()
        self.client = TestClient(app, base_url="http://192.168.1.9:3200")

    def tearDown(self):
        # **只删自己建的那个临时目录**。曾经这里是
        # `rmtree(config.DATA_DIR)` 写在 `item.stop()` 之后 —— 恢复完 patch，
        # `config.DATA_DIR` 就指回仓库里的 `data/`，一跑用例把真实数据目录删了。
        # 教训：清理路径必须来自 `mkdtemp` 的返回值，绝不能从「当前生效的配置」里读。
        for item in (self._net, self._remote, self._data):
            item.stop()
        self._rmtree_tmp(self.tmp)

    @staticmethod
    def _rmtree_tmp(target: pathlib.Path) -> None:
        """只允许删系统临时目录下的东西；路径不对就跳过（宁可不清理也不误删）。"""
        root = pathlib.Path(tempfile.gettempdir()).resolve()
        try:
            inside = pathlib.Path(target).resolve().is_relative_to(root)
        except (OSError, ValueError):
            inside = False
        if inside:
            shutil.rmtree(target, ignore_errors=True)

    def test_page_gets_html_with_the_same_keywords(self):
        res = self.client.get("/", headers={"Accept": "text/html"})
        self.assertEqual(res.status_code, 421)
        self.assertIn("SIMPLE_ALLOW_REMOTE", res.text)
        self.assertIn("访问鉴权", res.text)

    def test_api_gets_json(self):
        res = self.client.get("/api/status")
        self.assertEqual(res.status_code, 421)
        self.assertIn("SIMPLE_ALLOW_REMOTE", res.json()["detail"])


class AuthRequiredTests(unittest.TestCase):
    """`SIMPLE_AUTH_REQUIRED=1`（云端镜像）：必须有密码、首次设置不可跳过。

    默认 0 时完全不影响原有形态（上面各用例）；打开后：
    - 没有密码时远程先走向导（不要求另开 SETUP_WIZARD）；
    - `/api/setup/account` 拒绝 `skip=true`，`finish` 必须先有密码；
    - 设置完成后鉴权生效，且 `/api/auth/config` 不能把开关关掉；
    - 清掉 auth.json（逃生/误删）后远程重新回到向导补密码。
    """

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="auth-required-"))
        self._patches = [
            mock.patch.object(config, "DATA_DIR", self.tmp),
            mock.patch.object(config, "ALLOW_REMOTE", True),
            mock.patch.object(config, "SETUP_WIZARD", False),
            mock.patch.object(config, "AUTH_REQUIRED", True),
            mock.patch.dict(os.environ, {"SIMPLE_CONFIG_HOME": str(self.tmp / "cfg")}),
        ]
        for item in self._patches:
            item.start()
        auth_guard.reset()
        auth_guard.throttle_reset()
        setup_guard.reset()
        self.client = TestClient(app, base_url="http://127.0.0.1")

    def tearDown(self):
        auth_guard.reset()
        auth_guard.throttle_reset()
        setup_guard.reset()
        for item in reversed(self._patches):
            item.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _basic(self, user: str, password: str) -> dict:
        import base64

        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        return {"Authorization": "Basic " + token}

    def test_remote_goes_to_wizard_without_wizard_flag(self):
        page = self.client.get("/", headers={"Accept": "text/html"}, follow_redirects=False)
        self.assertEqual(page.status_code, 302)
        self.assertEqual(page.headers["location"], "/setup")
        api = self.client.get("/api/status")
        self.assertEqual(api.status_code, 428)
        self.assertEqual(api.json()["setup_url"], "/setup")
        data = self.client.get("/api/setup").json()
        self.assertTrue(data["auth_required"])
        self.assertTrue(data["required"])
        self.assertFalse(data["done"])

    def test_loopback_not_blocked_by_auth_required(self):
        req = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
        self.assertFalse(setup_guard.required(req))
        self.assertTrue(setup_guard.required(
            SimpleNamespace(client=SimpleNamespace(host="192.168.1.9"))))

    def test_skip_is_rejected(self):
        res = self.client.post("/api/setup/account", json={"skip": True})
        self.assertEqual(res.status_code, 400)
        self.assertIn("SIMPLE_AUTH_REQUIRED", res.json()["detail"])
        self.assertFalse(auth_guard.view()["has_password"])
        self.assertFalse(auth_guard.enabled())

    def test_finish_without_password_is_rejected(self):
        res = self.client.post("/api/setup/finish")
        self.assertEqual(res.status_code, 400)
        self.assertIn("管理员密码", res.json()["detail"])
        self.assertFalse(setup_guard.done())

    def test_password_flow_then_login_required(self):
        res = self.client.post("/api/setup/account",
                               json={"username": "admin", "password": "abcdef",
                                     "confirm": "abcdef"})
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.json()["auth_enabled"])
        self.assertTrue(auth_guard.enabled())

        # 设完密码还没收尾：带一次性 cookie 令牌走 finish，再记下完成
        fin = self.client.post("/api/setup/finish")
        self.assertEqual(fin.status_code, 200)
        self.assertEqual(fin.json()["auth_state"], "set")
        self.assertTrue(setup_guard.done())

        # 之后全站要登录：无凭据 401（带 WWW-Authenticate），带凭据 200
        denied = self.client.get("/", headers={"Accept": "text/html"})
        self.assertEqual(denied.status_code, 401)
        self.assertTrue(denied.headers.get("www-authenticate"))
        self.assertEqual(self.client.get("/api/status").status_code, 401)
        ok = self.client.get("/", headers=self._basic("admin", "abcdef"))
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(self.client.get("/api/status",
                                         headers=self._basic("admin", "abcdef")).status_code, 200)

    def test_auth_cannot_be_disabled_when_required(self):
        auth_guard.update({"username": "admin", "password": "abcdef", "enabled": True})
        setup_guard.mark_done(by="test", auth="set")
        headers = self._basic("admin", "abcdef")
        res = self.client.post("/api/auth/config", json={"enabled": False}, headers=headers)
        self.assertEqual(res.status_code, 400)
        self.assertIn("SIMPLE_AUTH_REQUIRED", res.json()["detail"])
        self.assertTrue(auth_guard.enabled(), "被拒绝的关闭不能把开关改成 false")

    def test_deleted_password_returns_remote_to_wizard(self):
        auth_guard.update({"username": "admin", "password": "abcdef", "enabled": True})
        setup_guard.mark_done(by="test", auth="set")
        auth_guard.reset()
        page = self.client.get("/", headers={"Accept": "text/html"}, follow_redirects=False)
        self.assertEqual(page.status_code, 302)
        self.assertEqual(page.headers["location"], "/setup")
        # 无密码状态可重新设置（免鉴权格子）
        res = self.client.post("/api/setup/account",
                               json={"username": "admin", "password": "newpass",
                                     "confirm": "newpass"})
        self.assertEqual(res.status_code, 200)
        self.assertTrue(auth_guard.enabled())


if __name__ == "__main__":
    unittest.main()
