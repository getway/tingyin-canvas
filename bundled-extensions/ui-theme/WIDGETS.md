# 主页组件规范（Home Widgets Spec v1）

主页「我的工作台」组件墙的接入规范。目标：任何人按本规范写一个 JS 文件，
就能把自己的日历、时钟、音乐播放器等休闲/效率组件放上主页，
增删、排序、改大小都由工作台统一管理，主题自动跟随。

## 1. 组件 manifest

```js
window.TingyinWidgets.register({
  id: 'my-widget',            // 必填，小写 slug，全局唯一
  name: '我的组件',            // 必填，组件库与卡片标题
  icon: '🧩',                 // emoji 或单字图标
  sizes: ['s', 'm', 'l', 'w'],// 支持的尺寸档位：s/m=1列，l=2列，w=整行
  defaultSize: 'm',
  slot: 'home',               // 位置槽位，目前只有 home（主页组件墙）
  refreshMs: 60000,           // 可选，定时调用 factory 返回的 refresh()，页面隐藏自动暂停
  permissions: ['storage'],   // 见 §4，未声明的能力一律拒绝
  description: '一句话说明',   // 组件库里展示
  // render: 'iframe', src: 'https://…'  // 外部组件沙箱模式，见 §5
}, function (ctx) {
  // 在 ctx.el 里渲染；返回 { refresh(), destroy() } 均可选
  ctx.el.textContent = 'hello';
  return {};
});
```

校验规则：`id` 须匹配 `^[a-z][a-z0-9-]{1,40}$`，重复 id 拒绝注册，
`sizes` 只接受 s/m/l/w，`refreshMs` 上限 1 小时。不合规只打 console 警告，不拖垮主页。

## 2. factory 与 ctx

| ctx 字段 | 说明 |
|---|---|
| `ctx.el` | 组件卡片 body 容器，内容自己渲染，禁止改卡片外 DOM |
| `ctx.config` | 该组件的持久化配置（布局文件内），首次为 `{}` |
| `ctx.saveConfig(obj)` | 保存配置，刷新/重排后恢复 |
| `ctx.fetchJSON(path)` | 只允许同源 `/api/` 且须在 permissions 声明 `fetch:/api/前缀` |

返回对象可选 `refresh()`（配合 `refreshMs`）与 `destroy()`
（隐藏/重排/卸载时调用，务必清定时器、停音频、释放 ObjectURL）。

## 3. 布局与编辑模式

- 布局存 `localStorage['tingyin-home-widgets-v1']`：
  `[{id, size, hidden, config}]`，顺序即展示顺序。
- 主页点「自定义工作台」进编辑模式：组件库勾选增删、
  卡片拖拽排序（或 ←/→ 微调）、⤢ 循环切换尺寸档位、✕ 隐藏、
  「恢复默认布局」一键还原；点「完成」锁定。
- 默认布局：时钟 m / 日历 m / 音乐 l / 便签 s / 倒计时 s；
  示例组件 hello-widget 默认隐藏，在组件库勾选即可体验。
- 网格：桌面 4 列，≤1100px 2 列，≤640px 单列，组件不用自己写响应式。

## 4. 权限与安全

- `storage`：可用 `ctx.config/saveConfig` 持久化（布局文件内，不单独开存储）。
- `audio`：可用浏览器音频 API（本地文件 ObjectURL 播放等）。
- `fetch:/api/xxx`：声明后 `ctx.fetchJSON` 才能请求该前缀的同源接口。
- 组件**拿不到任何密钥**：API Key、渠道凭据、仙宫云令牌都不进前端组件层；
  需要数据的组件只能读已声明的只读 `/api/` 接口。
- 组件 JS 与主页同源运行，只装自己信任的组件；不信任的走 §5 沙箱。

## 5. 外部组件沙箱（iframe）

```js
window.TingyinWidgets.register({
  id: 'ext-weather', name: '天气', icon: '🌤', sizes: ['m'],
  render: 'iframe', src: 'https://example.com/widget.html'
});
```

以 `<iframe sandbox="allow-scripts">` 嵌入：无同源权限、拿不到 localStorage 与登录态，
适合第三方托管的小组件。高度固定 220px，主题不自动跟随（页面内自理）。

## 6. 主题跟随

组件样式只用主题 token 变量，禁止硬编码颜色：

`--ui-text` 文字 / `--ui-muted` 次要文字 / `--ui-accent` 强调色 /
`--ui-surface` 卡面 / `--ui-border` 边框 / `--ui-radius` 圆角 / `--ui-shadow` 阴影。

简约深 / 简约浅 / 二次元与自定义强调色切换时组件自动跟随。
动效尊重 `prefers-reduced-motion`。

## 7. 内置组件

| id | 名称 | 说明 |
|---|---|---|
| `clock` | 时钟 | 数字 / 模拟 / 番茄钟三模式，模式记忆 |
| `calendar` | 日历 | 月视图、周一起始、今日高亮、翻月 |
| `music` | 音乐播放器 | 添加本地音频、播放列表、进度/音量/切歌 |
| `note` | 便签 | 自动保存 |
| `countdown` | 倒计时 | 目标日 + 名称记忆 |
| `hello-widget` | 示例组件 | 第三方接入示例，见 `examples/hello-widget/` |

## 8. 第三方接入三步

1. 按 `examples/hello-widget/hello-widget.js` 写组件文件；
2. 在主页加载该 JS（插件 `ctx.script(...)` 注入，或自托管后 iframe 模式）；
3. 打开主页 →「自定义工作台」→ 组件库勾选，拖到想要的位置，点「完成」。
