# 安卓 App

听音 Canvas 的安卓 App 是**客户端壳**：Python 后端与 ComfyUI 不在手机上跑，
App 连接你自己的听音服务器（仙宫云实例 / 局域网电脑 / 自有域名），
WebView 加载服务器上的画布。移动 Web 适配保证触摸操作可用；
手机起稿、电脑精修，同一台服务器天然同步，不需要云端账号。

与同类云端画布 App 的差异：数据与算力都在你自己的服务器上，
App 只保存服务器地址列表。无限画布装进口袋（双击新建、单指拉线、
双指捏合、双击节点全屏查看）、对话创作、灵感模板一键复刻、
多端项目接力——这些交互在移动 Web 层实现，App 壳负责连接与分发。

## 使用

1. 安装 APK 后打开，先看到连接页。
2. 填服务器地址：
   - 仙宫云：实例面板打开「听音画布」，复制地址栏域名，
     形如 `https://<实例ID>-3200.container.x-gpu.com`；
   - 局域网：电脑启动画布后填 `http://<电脑局域网IP>:3200`
     （手机与电脑同一 Wi-Fi，电脑防火墙放行端口）；
   - 自有域名：`https://canvas.example.com`。
3. 点「保存并连接」：先健康检查 `GET /api/status`，通过后进入画布。
   可保存多个服务器，列表按最近连接排序，可编辑/删除。
4. 连不上时停留在连接页并给出原因，不会白屏。

没有 App 时的轻量路径：安卓 Chrome 打开服务器地址 → 菜单「添加到主屏幕」，
PWA（`static/manifest.webmanifest`）会以全屏独立窗口打开。

## 构建

安卓客户端源码在 [android-shell](../android-shell/)，入口为 [MainActivity.java](../android-shell/src/com/tingyin/canvas/MainActivity.java)。连接页和权限声明分别见 [index.html](../android-shell/assets/index.html) 和 [AndroidManifest.xml](../android-shell/AndroidManifest.xml)。

[build.sh](../android-shell/build.sh) 记录了本地构建步骤。运行前需准备 JDK、Android SDK 平台 34 和 Build Tools 34.0.0。先核对脚本中的工具链环境文件、源码根目录和输出路径，并准备启动图标与调试签名文件。调试签名仅供本地验证。发布时使用自己的正式签名，并将密钥与口令保存在仓库外。

## 安全注意

- 局域网 http 明文是显式放行的（`network_security_config.xml`）：只连可信网络。
- 公网地址（仙宫云/域名）务必在服务器开启访问鉴权，并优先 https。
- App 权限只有 `INTERNET`；上传图片走 WebView 系统文件选择器，
  不需要相机/相册权限。扫码添加、生成完成通知、保存到相册/一键分享
  是下一步（分别对应相机插件、本地通知插件、分享插件位），本版未接。
- 远程画布页不授予桌面壳命令权限（capability 只放行回环源），
  连任意服务器不会把本机文件能力暴露给它。

## FAQ

- **连接页说连不上**：先在手机浏览器打开同一地址确认服务器在跑；
  局域网查同一 Wi-Fi 与电脑防火墙；仙宫云查实例是否已销毁/关机。
- **能离线用吗**：不能。画布数据与生成都在服务器上，离线只显示连接页。
- **和桌面版什么关系**：同一套 Tauri 壳工程，桌面版拉起本机后端，
  安卓版连接远程服务器；画布本体是同一份 Web 前端。
- **iOS**：Tauri 同工程可加 iOS 目标，本批先安卓，iOS 需 macOS + 开发者账号。
