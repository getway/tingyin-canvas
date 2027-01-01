# 容器 / 远程镜像：首次配置、云存储与忘记密码

这份文档讲**把听音打包成镜像发给别人**这一种形态：别人开容器第一次进来会看到
首次设置向导，配完就不再出现；数据放哪、密码忘了怎么办也都在这里。

浏览画布、工作流、插件这些功能本身见 `docs/QUICKSTART.md`，接口见 `docs/API.md`。

---

## 1. 镜像里放了什么、第一次打开会怎样

镜像里的代码是完整的，但**运行数据是空的**：没有 `data/setup.json`、没有
`data/auth.json`、没有画布和素材。所以第一次从远程地址进来会发生三件事：

| 顺序 | 谁在拦 | 看到什么 |
| --- | --- | --- |
| 1 | 首次设置闸（`SIMPLE_SETUP_WIZARD=1` 或 `SIMPLE_AUTH_REQUIRED=1` 时才有） | 被送去 `/setup`：确认数据目录（镜像里已固定）→ 设管理员密码（默认可跳过；`SIMPLE_AUTH_REQUIRED=1` 时必设）→ 完成 |
| 2 | 访问鉴权（`data/auth.json`） | 设过密码后，所有页面和接口都要 HTTP Basic 登录 |
| 3 | 跨站写闸（常开） | 写操作要求 `Origin` 与服务同源，或命中 `SIMPLE_ALLOW_ORIGINS` 白名单 |

配置完成的那一刻，`setup.json` 记下 `done=true`，之后**重启容器不会再出现向导**。
这是「配置过一次就没了」的全部机制 —— 没有隐藏状态、没有许可证文件。

想重新走一遍向导：删掉数据目录里的 `setup.json` 再刷新。注意这一步**只重开向导**，
不会清空画布；而且**已经设过密码的部署，改密码那一步仍然要登录**
（`account` / `home` 两条接口不再免鉴权）。

### 谁来拉起服务

镜像里不放常驻进程，服务靠两条路启动，互为备份：

| 路径 | 何时触发 | 在哪 |
| --- | --- | --- |
| 平台开机入口 | 容器启动时 `/scripts/start.sh` 遍历 `/scripts/start.d/*` | `/scripts/start.d/tingyin.sh` |
| 登录 shell | 有人开终端 / SSH / Jupyter（都是 login shell，会读 `/etc/profile.d`） | `/etc/profile.d/tingyin-autostart.sh` |

两条都只是调 `./ops.sh start`，而它**自带「已在运行就跳过」**，所以先登录后开机也不会起两份。
`/scripts/start.sh` 本身是平台的只读挂载，`start.d` 目录不是 —— 所以那份脚本跟镜像一起走；
万一平台换镜像时把 `start.d` 重置了，登录 shell 那条照样把服务拉起来。

> **`/etc/profile.d/*` 里一个 `exit` 都不能写**（`[ -x ... ] || exit 0` 也算）。
> 它是被 login shell **source** 进来的，不是子进程：`exit` 会把调用它的登录 shell 一起结束，
> 结果就是所有 `bash -l -c "...` 静默不执行任何命令（**rc=0、零输出**，看起来像没配错）。
> 代价很具体：平台自带的 `/scripts/start.d/comfyui.sh` 正是
> `screen ... bash -l -c 'conda activate comfyui; python main.py ...'`，
> 于是 ComfyUI 一次都没起来过，`/tmp/sd.log` 恒为 0 字节，平台侧表现为 **8188 端口 502**；
> 浏览器里的 Jupyter 终端也会「一开就关」（它的 terminado 也用 `bash -l`）。
> 守卫一律写 `if`，收尾什么都不写。已踩过一次，见下方「常见坑」。

打包前**先停服**（`./ops.sh stop`）再清运行时状态，让每个新实例自己生成密钥：

```bash
./ops.sh stop
rm -rf data/plugins data/plugin-data          # 厂商插件产物，首次启动自动重装
rm -f data/channel_plugins.json data/live_bridge.json data/.instance.lock logs/*.log
```

`data/plugin-data/*/plugin.env` 里是插件注册密钥。留着它 = 所有克隆出来的人共用一把，
清掉之后每个实例首次启动各自生成（实测三次冷启动三把不同密钥，厂商插件仍全部装回）。

---

## 2. 数据目录固定成 `/root/cloud/tingyin-data`

镜像把数据目录**写死在 `.env` 的 `SIMPLE_HOME=/root/cloud/tingyin-data`**，向导第一步
只展示这个路径、不提供输入框。画布、素材、素材库索引全在它下面，所以这块位置到底
持不持久，决定了「下次打开还在」还是「一切归零重配」：

| 这台实例 | 结果 |
|---|---|
| 云存储挂到了 `/root/cloud` | 销毁 / 重建 / 换镜像后数据还在，下次打开直接进登录 |
| **没挂** | 数据落容器根分区，重建即丢；下次打开就是全新，走一遍向导重新配置 |

容器的根分区（`/`、`/root`、`/opt`）会随实例销毁重建一起消失，平台挂进来的云存储不会。
这是唯一会导致「数据全丢」的开关，所以向导第一步会直接判定并说出来。

### 为什么还要多一层 `tingyin-data`

云存储根（`/root/cloud`）不是只给我们用的：ComfyUI 的 `models` / `workflows`、别人
自己的文件都可能摆在那儿。数据收进一个固定名字的子目录，好处是——

- 一眼能认出哪些是听音的数据，清理 / 搬迁只动这一个目录；
- 云存储根换用途、加东西都不会撞到画布和素材库；
- 备份 / 迁移直接 `tar` 这一个目录就完整。

### 向导第一步你会看到什么

- 绿色「当前目录在一块独立盘上（/root/cloud）」→ 安全，不用动；
- 黄色「当前目录在容器根分区上…」+ 一句挂载提示 → 先去平台控制台挂云存储，回来刷新。

两种情况都**只有「下一步」**，没有输入框、没有「检查这个位置」——位置由部署定，
不给用户填错的机会。

判定放在 `app/setup_volumes.py`：读 `/proc/mounts` + `statvfs`，只认**设备号与根分区
不同**的可写目录，所以盘叫什么、挂在哪一层都认得出来。数据目录是挂载点的子目录时
（本例 `/root/cloud/tingyin-data` 在 `/root/cloud` 下）同样判为「在独立盘上」。

### 要换位置

改 `.env` 那一行再重启，界面上改不动：

```bash
SIMPLE_HOME=/root/cloud/tingyin-data   # 镜像出厂值；换成 /mnt/xxx/tingyin-data 也行
```

**改哪一份**：数据根下那份 `<数据根>/.env` 优先级最高，项目目录的
`/root/tingyin-canvas/.env` 只是兜底（详见第 8 节）。`SIMPLE_HOME` 例外——
它必须写在项目目录那份或真环境变量里，因为「数据根在哪」这个答案本身不能由数据
根里的文件给（先有鸡才有蛋）。

平台特定的操作路径由一个环境变量补进提示文案，代码里不点名任何平台：

```bash
SIMPLE_STORAGE_HINT="在控制台「云存储 / 数据盘」里挂一块盘，挂载点通常显示为 /mnt/xxx"
```

---

## 3. 忘记密码：命令行重置（不用重装、不丢数据）

登录框只有 HTTP Basic 那一条路，忘了密码就进不去界面 —— 而改密码的入口在界面里。
所以留了一条命令，在容器里执行即可：

```bash
cd /root/tingyin-canvas           # 代码目录，按你的实际部署位置

# 1) 看现在是什么状态（数据目录、账号、鉴权开没开）
.venv/bin/python -m app.cli_auth

# 2) 改账号 + 密码（交互输入，不回显、不进 shell 历史）
.venv/bin/python -m app.cli_auth passwd --user admin

# 3) 只改密码也行（账号沿用原来那个）
.venv/bin/python -m app.cli_auth passwd
```

其它几条：

| 命令 | 作用 | 注意 |
| --- | --- | --- |
| `passwd` | 改账号/密码并**打开**鉴权 | 新密码立即生效；旧密码最多还能用 2 分钟（服务端校验结果有短缓存） |
| `off` | 关闭鉴权，密码保留 | 关掉后这台部署谁拿到地址都能进 |
| `clear` | 删掉 `auth.json`：账号、密码、API Key 全清 | 等于回到出厂，之后要重新 `passwd` |
| `status` | 只读状态，不写任何文件 | — |

镜像里数据目录固定是 `/root/cloud/tingyin-data`，上面三条命令**不用带任何参数**，
默认就落在那儿。
只有你改过 `.env` 的 `SIMPLE_HOME`（或临时指到别处）才需要跟着走：

```bash
SIMPLE_HOME=/mnt/disk/tingyin .venv/bin/python -m app.cli_auth passwd
# 或者
.venv/bin/python -m app.cli_auth --home /mnt/disk/tingyin passwd
```

密码下限 4 位（只防手滑，不是强度策略），上限 200 位；只存 PBKDF2 派生值，
`auth.json` 里看不到明文。

---

## 4. 备份与恢复

要备份的就两样东西，都在数据根下面：

```bash
cd /root/tingyin-canvas
tar czf /mnt/disk/backup-$(date +%Y%m%d-%H%M).tgz data assets .env
```

恢复：停服务 → 解包覆盖 → 起服务。

```bash
./ops.sh stop
tar xzf backup-20261214-1010.tgz -C /root/tingyin-canvas
./ops.sh start
```

`data/library.db` 是资产库索引，文件本身才是真相：库丢了只是索引要重建，
`assets/` 下的原文件不会因此消失。反过来 `assets/` 丢了才是真的丢素材。

**别用 rsync 的 `--delete` / `robocopy /MIR` 做备份**：目标目录多出来的东西会被
一起删掉，备份就变成了第二个删除源。

---

## 5. 更新代码

容器里的代码目录（`/root/tingyin-canvas`）是可写层的一部分，**重建实例会一起没**。
因此有两种活法，选一种并写进你自己的操作手册：

1. **镜像里烧一份**：每次发版重新导出并替换代码，重启服务。
2. **放数据盘上**：代码目录本身就在云存储里，重建后重新挂盘即可继续用。

更新完必须**重启服务**才生效（`./ops.sh restart`）：进程里跑的是启动那一刻的代码，
静态资源靠版本戳自更新，Python 不会。

### 一次更新要同步哪几个目录

**少一个就少一批功能，而且界面上不会报错，只会「东西不见了」。**

| 目录 | 漏了会怎样 |
|---|---|
| `app/` | 服务起不来，或跑的还是旧逻辑 |
| `static/` | 页面与脚本是旧的（版本戳跟着 `static/` 走） |
| `workflows/_spec/` | 应用库清单、参数契约、UI 规格全缺，应用列表对不上 |
| `workflows/canvas/` | **内置应用从列表里消失**（例如 KREA2 人物 / 场景资产流） |
| `scripts/` `tests/` | 运维脚本、门禁用不了 |
| `run.py`、`requirements*.txt` | 入口与依赖声明 |

`workflows/imported/`、`custom/`、`ui/`、`comfyui/` 是**用户自己的**，永远不要覆盖
（源码部署下 `WORKFLOW_DIR` 就是 `<代码目录>/workflows`，两边混在同一个树里）。

> **实测（2026-12-14）**：远程应用库少了「KREA2人物资产流 / 场景资产流」，看着像镜像
> 策略问题，实际是那几次更新只同步了 `app static scripts tests run.py requirements*`、
> **没带 `workflows/`**。这两条是 12-13 的 `3a1e0e4` 才登记进 `builtin_apps.json` 的，
> 目标机的旧快照里自然没有——`workflow_builtin` 对缺席模板是静默跳过，界面上只会
> 表现为「应用库少了几个」，没人知道为什么。

---

## 6. 常见坑

| 现象 | 原因 / 处理 |
| --- | --- |
| 公网打开 401，输对了密码也进不去 | 触发失败节流：60 秒内失败 10 次锁 300 秒（答 429）。等 5 分钟，或用 `passwd` 确认密码 |
| 换了个域名，页面能开但点保存 403 | `Origin` 不在白名单。把 `SIMPLE_ALLOW_ORIGINS` 写成通配（如 `https://*.container.example.com`）后重启 |
| 实例重建后又要重新配置 | 云存储没挂到 `/root/cloud`，数据跟着根分区一起没了。见第 2 节：挂上它就永不再问 |
| 向导第一步说「数据目录固定为 /root/cloud/tingyin-data，界面上不提供修改」 | 这是新策略的**正常状态**：位置写死在 `.env` 的 `SIMPLE_HOME`。要换就改那一行再重启 |
| 改了 `.env`、重启却没反应 | 两份都会读，**数据根那份优先**（`$SIMPLE_HOME/.env` 覆盖项目目录那份）。看是不是写进了被覆盖的项目目录那一份；`SIMPLE_HOME` 是例外，它只认项目目录那份和真环境变量。见第 8 节 |
| `ops.sh start` 报「启动失败」但页面能打开 | 旧版探活只认 200，开了鉴权后 `/` 恒 401。新版判「HTTP 已应答」（2xx/3xx/4xx）即成功 |
| **ComfyUI 端口 502，但 3200 正常** | 先看 `ss -lntp \| grep 8188` 与 `ls -l /tmp/sd.log`：日志 0 字节 + 没进程，就是自启脚本里的 `bash -l` 被 `/etc/profile.d` 的 `exit` 截断了（详见第 1 节红框）。修好 profile.d 后 `bash -lc "echo ALIVE"` 应回显，再跑一次 `/scripts/start.d/comfyui.sh` 即可 |
| Jupyter 网页终端一开就关 | 同上：terminado 起的是 `bash -l` |

---

## 7. 交付前自检

```bash
# 0) 出厂 .env 必须在（最容易被漏掉的一条，见第 8 节）
for k in SIMPLE_HOST SIMPLE_PORT SIMPLE_ALLOW_REMOTE SIMPLE_HOME \
         SIMPLE_SETUP_WIZARD SIMPLE_ALLOW_ORIGINS SIMPLE_OPEN_BROWSER; do
  grep -q "^${k}=" .env || echo "缺失: $k"
done
# 一个都不打印才算过

# 代码在、依赖在
.venv/bin/python run.py --check

# 状态干净：没有 setup.json / auth.json / 画布
ls data/setup.json data/auth.json 2>&1 | grep -c "No such file"

# 服务起得来
./ops.sh restart && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3200/api/setup
```

最后一条回 `200` 就对了（`/api/setup` 免鉴权，专门用来探测「服务活着没有」）。

再补两条**只能从容器外测**的：

```bash
# 监听必须是 0.0.0.0（127.0.0.1 = 平台映射进不来）
ss -lntp | grep ':3200 '

# 公网入口返回 428（未配置）或 401（已开鉴权）都算正常；502 / 421 / 400 都是配置问题
curl -s -o /dev/null -w '%{http_code}\n' https://<实例前缀>-3200.container.x-gpu.com/
```

---

## 8. 出厂 `.env`：缺了它，服务和跨域一起废

**这一节是给「镜像漏了 .env」准备的恢复副本。** `.env` 被 `.gitignore` 排除，
不在仓库里，也不在 `oss_export` 产物里——它只存在于实例文件系统和整机快照中。
从 git 重建实例、或者谁手滑删了它，就会踩下面这张表。

### 实测：没有 .env 时到底会怎样

（隔离实例，端口 3299，同一份代码，只改 `.env` 有无）

| 条件 | 监听地址 | 非本机 Host | 容器域名跨域预检 |
|---|---|---|---|
| **无 .env**（全默认） | `127.0.0.1:3299` | **421** | — |
| 只补 `ALLOW_REMOTE=1`，仍无 .env | `127.0.0.1:3299` | 放行 | **400，无 ACAO** |
| 补上 `.env` 那几行 | **`0.0.0.0:3299`** | 放行 | **200，ACAO 回显** |

三件事各自独立，缺一样废一样：

- **`SIMPLE_HOST` 不设** → 只听回环。平台端口映射从容器外连，直接连不上（502）。
- **`SIMPLE_ALLOW_REMOTE` 不设** → Host 闸拦一切非本机名，公网域名全 421。
- **`SIMPLE_ALLOW_ORIGINS` 不设** → CORS 白名单只剩 `127.0.0.1` / `localhost`，
  浏览器拿到 **400**（`Disallowed CORS origin`），页面能开、接口全挂。
  这条最阴：用 `curl` 测没问题（curl 不发预检），只有真浏览器会挂。

### 两份 `.env` 谁说了算：数据根优先，项目里的当兜底

同一台机器上会读两份，口径是**用户目录为准**：

| 顺位 | 文件 | 谁维护 | 谁能改 |
|---|---|---|---|
| 1（最高） | 真环境变量 / 命令行 `-e` | 部署者 | — |
| 2 | `<数据根>/.env`（本例 `/root/cloud/tingyin-data/.env`，默认不存在） | **用户自己** | 随便改，重建还在 |
| 3 | `/root/tingyin-canvas/.env` | 镜像出厂值 | 会被升级 / 重打镜像整个换掉 |

为什么是这个顺序：项目目录跟着镜像走，用户在里头改的东西下次换镜像就没了；数据根
在云存储上、跟着账号走，那份才留得住。所以**想让某个设置长期生效、而且不被镜像
覆盖，就写进数据根那份**（手动建 `$SIMPLE_HOME/.env` 即可，格式和这份一样）。

唯一的例外是 `SIMPLE_HOME`：它被显式保护，写进数据根那份不生效——「数据根在哪」
不能由数据根里的文件回答，否则一重启就自己指到自己头上了。

### 出厂 `.env` 全文（照抄即可恢复）

这份写在**项目目录** `/root/tingyin-canvas/.env`（42 行），是兜底那一份；用户自己
那份放 `<数据根>/.env`，只写要覆盖的项就行，不必抄全。

```ini
# 听音 · 容器镜像出厂配置（第一次启动就用这份）。变量前缀统一 SIMPLE_。
# 完整清单见 docs/CONFIG.md，本机版模板见仓库里的 .env.example。
# 用户配过之后：数据目录、账号密码都存在「数据目录」里，不在这个文件里。

# 监听：容器里必须 0.0.0.0，否则平台的端口映射进不来
SIMPLE_HOST=0.0.0.0
SIMPLE_PORT=3200

# 允许非回环访问（Host 闸 421 的开关）。容器里必须开。
SIMPLE_ALLOW_REMOTE=1

# 数据根：云存储挂载点下的固定子目录，用户不用选、也改不动。
# 单开一层 tingyin-data 是为了和云存储根上别的东西（ComfyUI 的 models/workflows 等）
# 分开：备份、搬迁、清理都只动这一个目录。
SIMPLE_HOME=/root/cloud/tingyin-data

# 首次设置向导：只在「还没配置过」时出现。配完写 setup.json，之后不再拦。
# 想重走一遍：删掉数据目录里的 setup.json。
SIMPLE_SETUP_WIZARD=1

# 「这台机器没有独立持久盘」时补在警告后面的一句话。
# 平台专属操作路径写这里，代码里不点名任何厂商。
SIMPLE_STORAGE_HINT="去平台控制台 → 云存储，给这台实例挂一块数据盘；挂好后回到向导第一步，候选目录里会出现它的挂载点（一般是 /mnt/ 下面）。"

# 公网域名一族：跨站写防护 / CORS 白名单。`*` 只通配一段主机标签，
# 所以换实例前缀不用改这里；换到别的域名（不是这家平台）再加一条。
SIMPLE_ALLOW_ORIGINS=https://*.container.x-gpu.com

# 容器里没有桌面浏览器，别让它去开
SIMPLE_OPEN_BROWSER=0

# 单文件上传上限（MB）
SIMPLE_UPLOAD_MAX_MB=200

# 生成通道总开关；ComfyUI 地址与渠道都在界面里配
SIMPLE_GENERATION_ENABLED=1

# 模型占位符 → 真实文件名（工作流里只写占位符，公开仓库不带私有模型命名）。
# 这里对齐的是本镜像自带的那批权重（Krea2 人物 / 场景两条资产流共 11 个占位符）；
# 换机器或换一批权重时按 ComfyUI 里的实际文件名改，子目录用 / 分隔、整行是 JSON。
# 校验：.venv/bin/python scripts/check_model_map.py
SIMPLE_MODEL_MAP={"model-krea2-unet-raw.safetensors":"Krea2/krea2_raw_int8_convrot.safetensors","model-krea2-unet-turbo.safetensors":"Krea2/krea2_turbo_mxfp8.safetensors","model-krea2-clip-qwen3vl.safetensors":"qwen3vl_4b_fp8_scaled.safetensors","model-krea2-vae-qwenimage.safetensors":"qwen_image_vae.safetensors","model-krea2-vae-ema.safetensors":"seedvr2/ema_vae_fp16.safetensors","model-seedvr2-unet.safetensors":"seedvr2/seedvr2_7b_int8_convrot.safetensors","model-krea2-lora-textfusion.safetensors":"KREA2/Krea2_TextFusion_Refusal_Reduction.safetensors","model-krea2-lora-tianmo.safetensors":"KREA2/krea2-Cc-天魔-身材.safetensors","model-krea2-lora-fengqing.safetensors":"KREA2/krea2-Cc风情万种-风格.safetensors","model-krea2-lora-mj.safetensors":"KREA2/krea2-Cc-MJ-风格滤镜.safetensors","model-krea2-lora-afterlight.safetensors":"KREA2/Afterlight_v1.safetensors","model-continuum-clip.safetensors":"qwen3vl_32b_minimax_h3_int8_convrot.safetensors","model-kandinsky-sr2-1.safetensors":"Kandinsky-ImageSR-2.0-INT8-ConvRot.safetensors","model-kandinsky-sr2-vae.safetensors":"ae.safetensors"}
```

**这 14 条全在这台机器的 `.env` 里，仓库默认表一字未改。** 默认表
（`workflows/_spec/model_map.default.json`）是发布集的一部分，会随开源包发给所有人；
写进去就等于把「这台机器装了哪些权重、叫什么名字」公告出去——其中三个还是私有微调 LoRA。
`.env` 是部署配置（`.gitignore` 里，不进仓库），`SIMPLE_MODEL_MAP` 优先级也高于默认表，
所以这层覆盖放在这里既不破发布规范，换机器时也只改这一个文件。

**第一批 11 条：Krea2 两条资产流。** `model-krea2-*` 与 `model-seedvr2-unet` 不在随包默认表里
（默认表 27 条，全给了 H3 / Qwen2.1 / Moss / Kandinsky）。取值不是猜的：拿这台机器上跑通过的
`imported/krea2-*.json` 逐节点对出来（节点 id 与内置模板一一对应）。子目录写 `/` 而不是 `\`：
提交前 `workflow_models.normalize_to_pool()` 还会按 ComfyUI 的候选清单再对齐一次，两种写法都能纠正。

**第二批 3 条：两条 H3 / Kandinsky 模板的量化档与漏登记。** 修前 `check_model_map.py` 报「2 条对不上」：

| 占位符 | 默认表写的 | 这台机器有 | 怎么办 |
|---|---|---|---|
| `model-continuum-clip` | `qwen3vl_32b_minimax_h3_nvfp4_awq` | `qwen3vl_32b_minimax_h3_int8_convrot` | 指向 int8；`CLIPLoader` 的 32B 候选只有它，`h3-text-encoder` 本来就映射到同一个文件 |
| `model-kandinsky-sr2-1` | `Kandinsky-ImageSR-2.0-BF16-x1x2x4-single` | `Kandinsky-ImageSR-2.0-INT8-ConvRot` | 节点描述写明支持 `BF16, INT8 ConvRot, W4A8`，自带示例用的就是 int8-convrot |
| `model-kandinsky-sr2-vae` | **默认表里没有这条**（裸占位符一路传到 `VAELoader`） | `ae.safetensors` | 节点描述写「FLUX.1 VAE」，官方发布名就是 `ae.safetensors` |

改完 `check_model_map.py` 是 30 通过 / 9 自动对齐 / **0 对不上**，且不再有「模板在用却没配映射」。
反向检查（模板引用了、但映射表里查不到）是这次新加的——脚本原先只扫「表 → 机器」一个方向，
所以第三条一直静默裸奔。

### 每一项缺了会怎样

| 变量 | 缺失后果 |
|---|---|
| `SIMPLE_HOST=0.0.0.0` | 监听退回 `127.0.0.1`，平台端口映射进不来 → 502 |
| `SIMPLE_PORT=3200` | 实际端口与平台声明的对不上 → 502 |
| `SIMPLE_ALLOW_REMOTE=1` | 非本机 Host 一律 421，公网域名全被挡 |
| `SIMPLE_ALLOW_ORIGINS=https://*.…` | 跨域白名单只剩回环，**浏览器**预检 400、接口全挂（curl 测不出来） |
| `SIMPLE_HOME=/root/cloud/tingyin-data` | 数据落容器根分区，重建即丢；打开又要重走向导 |
| `SIMPLE_SETUP_WIZARD=1` | 不再拦首次访问，新用户不知道要配置，数据直接写进会被回收的层 |
| `SIMPLE_OPEN_BROWSER=0` | 容器里没有浏览器，启动白报错 |

### 换平台 / 换域名

`SIMPLE_ALLOW_ORIGINS` 里的 `*` 只吃 `[A-Za-z0-9-]+`（一段主机标签，不跨点）。
换到别的平台就加一条新的，逗号分隔：

```ini
SIMPLE_ALLOW_ORIGINS=https://*.container.x-gpu.com,https://*.your-other-host.com
```

