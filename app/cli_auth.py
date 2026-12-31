# -*- coding: utf-8 -*-
"""命令行管理管理员账号与访问鉴权：忘了密码、进不去界面时的最后一条路。

为什么必须有这个：鉴权打开后，改密码只有「设置 → 常规」一条界面路径，而进界面
本身要先登录 —— 忘了密码就成了死锁，唯一出路是删 `auth.json`（账号名也跟着没了）。
这里把那条出路做成一条明确的命令，并把「删掉会怎样」当场说清楚。

用法（用跑服务的那台机器、那个 Python）：

    python -m app.cli_auth                      # 看状态
    python -m app.cli_auth passwd               # 交互改账号/密码（不回显、不进历史）
    python -m app.cli_auth passwd --user me     # 只改密码，账号沿用或指定
    echo '新密码' | python -m app.cli_auth passwd --password-stdin
    python -m app.cli_auth off                  # 关闭鉴权（密码保留）
    python -m app.cli_auth clear                # 删掉全部凭据（回到出厂）

数据目录跟服务走**同一套优先级**（`SIMPLE_HOME` > `.env` > 指针 > 仓库内，实现在
`app/config.py`）；数据根不在默认位置时，要么先设 `SIMPLE_HOME`，要么带 `--home`。
`--home` 必须在导入 `config` **之前**落进环境变量，所以下面的导入是延迟的。

不重启也能生效：`auth_guard._load()` 每次读文件，新密码立刻可用；旧密码最多
还能用 2 分钟（服务端校验结果有 120 秒短缓存）。
"""
from __future__ import annotations

import argparse
import getpass
import os
import sys


def _parse(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="python -m app.cli_auth",
        description="听音：命令行管理管理员账号与访问鉴权",
    )
    parser.add_argument("--home", default="",
                        help="数据根目录（默认按 SIMPLE_HOME / .env / 指针 / 仓库内 的优先级）")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("status", help="看当前状态（不写任何文件）")

    pwd = sub.add_parser("passwd", help="改账号 / 密码，同时打开鉴权")
    pwd.add_argument("--user", default="", help="账号名（默认沿用已存的，没有就用 admin）")
    pwd.add_argument("--password", default="",
                     help="密码（会留在 shell 历史里，建议不写这项，改成交互输入）")
    pwd.add_argument("--password-stdin", action="store_true",
                     help="从标准输入读一行当密码（脚本/管道用）")

    sub.add_parser("off", help="关闭访问鉴权（密码保留）")
    sub.add_parser("clear", help="删掉 auth.json，清空账号、密码与 API Key")
    return parser.parse_args(argv)


def _read_password(args: argparse.Namespace) -> str:
    """拿新密码：管道 > 命令行参数（会警告） > 交互（推荐）。"""
    if args.password_stdin:
        return sys.stdin.readline().rstrip("\r\n")
    if args.password:
        print("提示：`--password` 会把密码留在 shell 历史里，交互输入更安全。", file=sys.stderr)
        return args.password
    first = getpass.getpass("新密码：")
    again = getpass.getpass("再输一次：")
    if first != again:
        raise SystemExit("两次输入不一致，什么都没改。")
    return first


def _cmd_status(auth_guard, config) -> None:
    view = auth_guard.view()
    if view["enabled"]:
        state = "已开启"
    elif view["forced_off"]:
        state = "已关闭（被 SIMPLE_AUTH_DISABLED 强制关掉）"
    else:
        state = "已关闭"
    print(f"数据目录 : {config.DATA_DIR}    （来源：{config.HOME_SOURCE}）")
    print(f"配置文件 : {view['config_path']}")
    print(f"访问鉴权 : {state}")
    print(f"账号     : {view['username'] if view['has_password'] else '未设密码'}")
    print(f"API Key  : {view['api_key_count']} 个")
    print(f"密码下限 : {view['min_password']} 位")
    if not view["enabled"]:
        print("\n这台部署现在不需要登录。要设密码：python -m app.cli_auth passwd")


def _cmd_passwd(auth_guard, args: argparse.Namespace) -> None:
    view = auth_guard.view()
    user = (args.user or view["username"] or "admin").strip() or "admin"
    password = _read_password(args)
    try:
        auth_guard.update({"username": user, "password": password, "enabled": True})
    except auth_guard.ConfigError as err:
        raise SystemExit(f"没改成功：{err}") from err
    print(f"已更新账号：{user}（访问鉴权已开启）")
    print("新密码立即生效；旧密码最多还能用 2 分钟（校验结果有短缓存）。")
    print(f"写进：{auth_guard.path()}")


def _cmd_off(auth_guard) -> None:
    try:
        auth_guard.update({"enabled": False})
    except auth_guard.ConfigError as err:
        raise SystemExit(f"没关成功：{err}") from err
    print("已关闭访问鉴权。账号密码留着，下次打开时还是原来那套。")
    print("（若是环境变量 SIMPLE_AUTH_DISABLED=1 强制关的，这条命令改不了它。）")


def _cmd_clear(auth_guard) -> None:
    auth_guard.reset()
    print("已删掉 auth.json：账号、密码、API Key 全部清空，回到「没有凭据」的状态。")
    print("这台部署现在谁拿到地址都能进 —— 记得重新设一个："
          "python -m app.cli_auth passwd")


def main(argv: list[str] | None = None) -> int:
    args = _parse(argv)
    if args.home:
        # 必须在 import config 之前：config 在导入时就把数据根定死了。
        os.environ["SIMPLE_HOME"] = os.path.abspath(os.path.expanduser(args.home))
    from . import auth_guard, config      # noqa: PLC0415 - 顺序即语义

    if args.cmd == "passwd":
        _cmd_passwd(auth_guard, args)
    elif args.cmd == "off":
        _cmd_off(auth_guard)
    elif args.cmd == "clear":
        _cmd_clear(auth_guard)
    else:
        _cmd_status(auth_guard, config)
    return 0


if __name__ == "__main__":
    sys.exit(main())
