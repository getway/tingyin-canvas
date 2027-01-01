//! 除了常规的 tauri 构建，这里把壳自己的原生命令声明成「内联插件 desktop」。
//!
//! 为什么必须声明：Tauri 2 的 ACL 对非本地来源（我们的窗口加载的是
//! http://127.0.0.1:<port>，属于 remote 来源）会强制校验命令白名单，
//! 没在 capability 里登记的自定义命令一律拒绝。把命令做成插件后，
//! 就能用标准的 `desktop:default` 权限在 capabilities/*.json 里授权，
//! 与官方插件同一套写法。

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().plugin(
            "desktop",
            tauri_build::InlinedPlugin::new()
                .commands(&[
                    "desktop_info",
                    "desktop_ping",
                    "desktop_window_size",
                    "reveal_path",
                    "pick_files",
                    "save_text_as",
                    "open_external",
                    "check_update",
                    "install_update",
                ])
                .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
        ),
    )
    .expect("tauri-build 失败");

    // Windows 资源兜底：tauri-build 正常会在 OUT_DIR 生成 resource.lib（VERSIONINFO +
    // 图标 + Common-Controls v6 清单）；若它没落地，再把 build-res/resource.res 作为链接
    // 输入补上，避免主程序缺清单启动报「无法定位程序输入点 TaskDialogIndirect」。
    // 两者不能同时进链接，否则 CVT1100 报 VERSION 资源重复。
    // 重新生成：rc.exe /nologo /fo build-res/resource.res build-res/resource.rc
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let out = std::env::var("OUT_DIR").map(std::path::PathBuf::from).unwrap_or_default();
        if !out.join("resource.lib").is_file() {
            let dir = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default())
                .join("build-res");
            let resf = dir.join("resource.res");
            if resf.is_file() {
                println!("cargo:rerun-if-changed=build-res/resource.res");
                println!("cargo:rerun-if-changed=build-res/resource.rc");
                println!("cargo:rustc-link-arg-bins={}", resf.display());
            }
        }
    }
}


