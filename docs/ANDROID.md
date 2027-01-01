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

### 通道一：GitHub Actions（推荐，无需本地环境）

仓库 Actions 页手动跑 `android` workflow，或推 `android-v*` tag。
产物是 debug APK（artifact `tingyin-canvas-android-debug`），可直接侧载安装验证。

### 通道二：本地构建

前置：JDK 17、Android SDK + NDK 26、Rust（`rustup target add aarch64-linux-android
armv7-linux-androideabi x86_64-linux-android i686-linux-android`）、Node 22。

```bash
cd desktop
npm install
npm run android:init    # tauri android init + 打听音 overlay（幂等）
npm run android:build   # 出 APK，产物在 src-tauri/gen/android/app/build/outputs/apk/
npm run android:dev     # 连真机/模拟器调试
```

工程结构说明：

- `desktop/connect/`：连接页（打包进 App 的本地静态页，安卓专属 frontendDist）。
- `desktop/src-tauri/tauri.android.conf.json`：安卓覆盖配置（应用名「听音 Canvas」、
  minSdk 24、frontendDist 指向 connect）；包名沿用 `com.tingyin.canvas`。
- `desktop/src-tauri/gen/android/`：`tauri android init` 生成，**不入库**；
  听音的差异（应用名、明文 http、权限最小化、图标）由
  `desktop/scripts/android_overlay.py` + `desktop/android-overlay/` 在 init 后打上。
- Rust 入口 `lib.rs::run_mobile`（`#[cfg(mobile)]`）：不拉起本机后端，
  单实例/自动更新插件只在桌面编译，Windows 桌面构建不受影响。
- 图标 PNG 不入库：`android_overlay.py` 在 init 时由 `static/images/logo.png`
  现场生成各密度 mipmap（需 Pillow，CI 已装）；也可手动跑
  `python desktop/scripts/make_android_icons.py` 预生成。

### release 签名

debug APK 只能侧载验证，正式分发要 release 签名：

```bash
keytool -genkeypair -v -keystore tingyin-release.keystore -alias tingyin \
  -keyalg RSA -keysize 2048 -validity 10000
```

keystore 绝不入库。CI 里配置 secrets：`ANDROID_KEYSTORE_BASE64`（文件 base64）、
`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`，
再按 `.github/workflows/android.yml` 末尾注释启用签名步骤，
给 `gen/android/app/build.gradle.kts` 加 `signingConfig` 读环境变量。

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
