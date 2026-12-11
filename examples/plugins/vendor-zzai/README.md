# ZZ AI 厂商插件（示例）

把原来写在 `workflows/_spec/vendors.json` 里的 `zzai` 条目迁成插件包。
新增厂商不再改主代码：站点、鉴权方式、只读探测、三份接口契约与候选型号都在这个 zip 里。

## 打包与安装

```bat
python scripts\pack_plugin.py examples\plugins\vendor-zzai
```

把生成的 zip 拖进 `/plugins` → 预览（appid / 厂商 / 契约数 / 型号数 / 权限 / SHA-256）→ 确认导入 → 启用。
启用后到「模型接入 → 新建连接」，厂商下拉里直接有 **ZZ AI**；站点与 Bearer 前缀已预填，
用户只需填自己的 Key，再点「测连接」打 `/v1/models`（只读、不生成、不扣费）。

## 包内有什么

- `manifest.json`：`profile=vendor`、`vendor_preset`（原内置条目）、`contracts` 三份：
  `videos-metadata`（`/v1/videos`，成片在 `metadata.url`）、
  `task-video`（`/v1/video/generations`，成片在 `data.result_url`）、
  `task-image`（`/v1/image/generations`）。
- `config/defaults.json`：出厂连接配置，**不含任何 Key**。
- `manifest.models`：厂商剖面 v1 的目录条目，**唯一一份型号清单**（主代码校验、目录、导入面板
  与价格全读它）。以前这里还放过一份 `config/models/catalog.json` 的可读副本，两处会走偏
  （改了一处忘了另一处），2026-12-11 删掉——要看型号清单直接看 manifest。
- `ui/`：沙箱界面，只经 `config.read` / `gen.models.read` 读自己的出厂配置与主项目模型目录，不发网络请求。

## 边界

- `vendor_preset`、`contracts`、`profile`、`models` 四段都已被主代码消费：
  启用后厂商进下拉、契约进协议库、型号进目录（`capabilities.ops` 决定界面上的模式，
  `maxImageReferences` 等决定画布能挂几张素材）。字段规范见
  [PROVIDER-PLUGIN-SPEC.md](../../../docs/PROVIDER-PLUGIN-SPEC.md)。
- `config/models/catalog.json`（已删）那份可读副本不再存在；型号清单与 `tier` / `family` /
  `description` / `cost_estimate` 全写在 `manifest.models` 里，插件里可以写死具体型号，
  但只写一处。供应商信息也只写这一份。
- 包内没有 Python、没有后端入口、没有明文 Key、没有外链脚本。
- 卸载插件后厂商从下拉消失；用户已保存的连接记录与 Key 不删，重装即恢复。
- 候选型号标 `static_unverified`；以远端目录或实际生成结果为准，不冒充已验证。
