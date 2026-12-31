# 发布

打包 Windows 安装包、CI 自动打包、发布门禁。

---

## 两个仓库：内部版 / 开源版

同一份代码有两种形态，分别进两个仓库 —— 明细与硬规矩见 `AGENTS.md` §4.5，这里只放操作：

| remote | 仓库 | 装什么 | 推法 |
| --- | --- | --- | --- |
| `private` | 私有库 | 内部版全集（豆包 + 网页助手 + 视频生成预览） | `git push`（`dev` 的上游，默认路径） |
| `origin` | 公共库 | 开源版：内部版模块整块不存在 | 只推 `oss_export.py` 导出的树 |

**内部版**（日常就是这条，不需要额外动作）：

```bash
git push                      # 落 private/dev
python desktop/scripts/build_backend.py --edition internal --check
```

**开源版**（发布时才做，先自验再导出）：

```bash
python scripts/oss_export.py --check --worktree   # 提交前自验：剔除生效 + 服务照常起
python scripts/oss_export.py --check --ref dev    # 发布前验提交
python scripts/oss_export.py --out <仓库外目录>    # 导出（别导出到仓库里，见 §4.8）
```

导出的树自带 `.gitignore`，直接提交并推公共库：

```bash
cd <仓库外目录>
git init -b dev
git remote add origin git@github.com:getway/tingyin-canvas.git
git add -A && git commit -m "release: <版本> 开源版"
git push --force origin dev        # 强推：公共库历史里不许留内部代码
```

`pre-push` 会替你再查一遍：树里有内部路径、或**这段历史**里出现过内部路径，都会拒推
（`ALLOW_ORIGIN_INTERNAL=1` 只给重写历史那一次用，并在提交信息里写明理由）。

> `dev` 现在是单主干：豆包 / 网页助手等内部能力在独立扩展仓 `tingyin-ext`，不在主干树里；
> 发布仍按上面的导出流程打干净树，并用 `scripts/oss_export.py --check --ref dev` 验无私有扩展残留。

---

## 发布前

### Windows 安装包（一键）

```powershell
python desktop/scripts/build_winexe.py                 # 常规 NSIS 安装包
python desktop/scripts/build_winexe.py --updater --notes "这一版改了什么"
python desktop/scripts/build_winexe.py --check-only    # 只跑发布门禁不构建
```

它把发布链路串成一条命令：第三方声明 → 冻结后端（PyInstaller，带自检）→
`npx tauri build`（NSIS）→ `release_check` 门禁。`--updater` 额外产出
`.sig` 签名与 `latest.json` 更新清单（需要 minisign 私钥，见 `desktop/README.md`）。
依赖没变时加 `--skip-notices` 可以省时间。

> **`--skip-backend` 只给「一行 Rust 改动」用。** 它直接复用
> `desktop/src-tauri/resources/backend/` 里**上一份**冻结产物，`app/` 与 `static/`
> 的改动一条都不会进包 —— 装完还是旧界面、旧接口，而版本号已经是新的。
> 判断方法只有一个：`resources/backend/tingyin-canvas-backend.exe` 的 mtime
> **必须晚于**最后一次改 `app/` 或 `static/` 的提交时间。别用安装包时间戳判断，
> NSIS 每打一次都是新的。

### 版本号五处一起改

只升一处的话，`release_check` 会红，安装包的「关于」页还会显示旧号：

```
app/__init__.py                                     __version__ = "x.y.z"
desktop/src-tauri/tauri.conf.json                   "version": "x.y.z"
desktop/src-tauri/Cargo.toml                        version = "x.y.z"
desktop/src-tauri/Cargo.lock                        自身包（tingyin-canvas-desktop）的 version
desktop/src-tauri/resources/legal/THIRD-PARTY-LICENSES.txt   适用版本：x.y.z
```

### 发完包必须做的一步

`build_winexe.py` 只产出安装包，**不会**更新下载清单：

```powershell
python scripts/dist_check.py --write --upload
```

它写仓库里的 `data/distribution.json`（latest + 归档 + sha256 + 大小），把安装包复制到
发布目录（`--share-dir` 记忆在 `data/publish.json`），再上传网盘。

**桌面版读的是另一份**：`<桌面数据根>\data\distribution.json`。两套不是同一个文件，
改完要同步，否则设置页的「前往下载页」还指向旧版本：

```powershell
$dst = "$env:LOCALAPPDATA\TingyinCanvas\TingyinCanvasData\data\distribution.json"
Copy-Item data\distribution.json $dst -Force
```

---

### 自动打包（CI）

推 `v*` tag（或手动 workflow_dispatch）触发 `.github/workflows/build-winexe.yml`：
开源合规（release 档）→ 冻结后端 → Tauri 构建 → 发布门禁 → 上传 artifact /
GitHub Release。仓库 Secrets 配 `TAURI_SIGNING_PRIVATE_KEY`（+
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）后自动更新包生效；Vars 配
`UPDATES_BASE_URL` 后 CI 顺带产出 `latest.json`。

### 发布门禁

一条命令替代四处翻：

```bash
python scripts/release_check.py          # 版本号 / 声明 / 内置应用 / 自动更新 / 硬编码 / 合规 / 后端 / 安装包
python scripts/release_check.py --full    # 额外起一次冻结后端自检
python scripts/release_check.py --json    # CI 用
```

退出码 0 可发，1 有阻断项，2 只有提醒（例如「安装包还没签名」—— 内部测试包可以先发，
对外下载前必须处理）。它内部串的就是 `hardcode_audit.py` 与 `open_source_check.py --tier release`，
不会另立一套标准。

发布集里的四份声明，缺一不可：

| 文件 | 说明 |
| --- | --- |
| `LICENSE` | Apache-2.0 全文（`examples/` 是 MIT，见 `LICENSING.md`） |
| `NOTICE` | 版权与第三方组件归属 |
| `LICENSING.md` | 哪一部分适用哪份许可、为什么这么分 |
| `PRIVACY.md` | 数据存在哪、什么时候联网、密钥怎么存、怎么彻底删除 |

---

## 发一个包：从改完代码到能下载

按顺序走，跳步就会出「装了新版还是旧行为」这类问题。

1. **`python -m unittest tests.test_core`、`python tests/test_e2e.py`** 全绿
2. **`python scripts/open_source_check.py`** P0 / P1 均为 0；
   改过 `static/` 再跑 **`cache_bust_check.py`**
3. **版本号五处同步**（见上）
4. **`python desktop/scripts/build_winexe.py`**（`app/` 或 `static/` 改过就**不许** `--skip-backend`）
5. **包内核对**：冻结前端在 `desktop/src-tauri/resources/backend/_internal/static/`，
   壳在 `desktop/src-tauri/target/release/*.exe`，各 `grep` 一个本版才有的字符串
6. **`python scripts/dist_check.py --write --upload`**：写 `data/distribution.json`、
   复制到发布目录、上传网盘。**同时生成 `data/update-manifest.json`** —— 把它原样
   上传成更新服务的 `/v1/latest`（服务器只放这份 JSON，不放包；契约见 AGENTS §20.5.1）。
   清单里的 `version` / `size` / `sha256` 与网盘那份包同源，客户端据此判断有没有新版、
   并在取回包后核对是不是同一份。
7. **同步桌面数据目录那份 `distribution.json`**（见上，两套不是同一个文件）
8. **确认 `tauri.conf.json` 的 diff 只有 version 一行** —— `identifier` / `productName`
   一改，升级就变成另装一套，用户的画布「消失」了
9. 提交到 `dev`，别直接推 `master`；**内部版提交只推 `private`**（裸 `git push` 就是），
   开源版另走上面的导出轨道 —— 别把 `dev` 推给 `origin`

