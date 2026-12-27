fn main() {
    println!("cargo:rustc-check-cfg=cfg(has_sparkle)");
    println!("cargo:rustc-check-cfg=cfg(has_native_ghostty)");
    println!("cargo:rerun-if-env-changed=AGENT_CANVAS_GHOSTTY_KIT");
    println!("cargo:rerun-if-env-changed=GHOSTTY_SOURCE_DIR");
    println!("cargo:rerun-if-changed=../../../scripts/build-ghostty-native.sh");
    println!("cargo:rerun-if-changed=../../control/src/components/terminal/ghostty/vendor/VERSION");
    println!("cargo:rerun-if-changed=native/ghostty.m");
    println!("cargo:rerun-if-env-changed=SPARKLE_FRAMEWORK_PATH");
    println!("cargo:rerun-if-changed=native/platform.m");
    println!("cargo:rerun-if-changed=native/speech.m");
    // Tauri embeds these icons; its generated cache doesn't track the source files.
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/icon.icns");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let mut build = cc::Build::new();
        build
            .file("native/platform.m")
            .file("native/speech.m")
            .flag("-fobjc-arc")
            .flag("-fblocks");
        // Native rendering is required in macOS builds, never an opt-in flag.
        {
            let repo = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap())
                .ancestors()
                .nth(3)
                .unwrap()
                .to_path_buf();
            let revision = std::fs::read_to_string(
                repo.join("packages/control/src/components/terminal/ghostty/vendor/VERSION"),
            )
            .unwrap();
            let revision = revision.trim();
            let source = std::env::var_os("GHOSTTY_SOURCE_DIR")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| {
                    std::path::PathBuf::from(std::env::var_os("HOME").expect("HOME is missing"))
                        .join(format!(
                            ".cache/agent-canvas/ghostty-native-{}",
                            &revision[..8]
                        ))
                });
            let kit = std::env::var_os("AGENT_CANVAS_GHOSTTY_KIT")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| source.join("macos/GhosttyKit.xcframework"));
            if std::env::var_os("AGENT_CANVAS_GHOSTTY_KIT").is_none() {
                assert!(
                    std::process::Command::new("bash")
                        .arg(repo.join("scripts/build-ghostty-native.sh"))
                        .arg("--ensure")
                        .status()
                        .expect("Could not build GhosttyKit")
                        .success(),
                    "Pinned GhosttyKit build failed"
                );
            }
            assert_eq!(
                std::fs::read_to_string(kit.join("agent-canvas-revision"))
                    .unwrap()
                    .trim(),
                revision,
                "GhosttyKit revision does not match the browser VT library"
            );
            let resources = kit
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("zig-out/share/ghostty");
            assert!(
                resources.join("themes").is_dir(),
                "Ghostty resources are missing"
            );
            println!(
                "cargo:rustc-env=AGENT_CANVAS_GHOSTTY_RESOURCES={}",
                resources.display()
            );
            println!(
                "cargo:rerun-if-changed={}",
                kit.join("agent-canvas-revision").display()
            );
            let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
                Ok("aarch64") => "macos-arm64",
                Ok("x86_64") => "macos-x86_64",
                _ => panic!("Unsupported native Ghostty architecture"),
            };
            let root = std::path::Path::new(&kit).join(arch);
            assert!(
                root.join("Headers/ghostty.h").is_file(),
                "Missing pinned GhosttyKit headers"
            );
            assert!(
                root.join("libghostty-internal-fat.a").is_file(),
                "Missing native GhosttyKit archive"
            );
            build.file("native/ghostty.m").include(root.join("Headers"));
            println!("cargo:rustc-link-search=native={}", root.display());
            println!("cargo:rustc-link-lib=static=ghostty-internal-fat");
            println!("cargo:rustc-link-lib=c++");
            for framework in [
                "Metal",
                "QuartzCore",
                "CoreText",
                "CoreGraphics",
                "Carbon",
                "IOSurface",
            ] {
                println!("cargo:rustc-link-lib=framework={framework}");
            }
            println!("cargo:rustc-cfg=has_native_ghostty");
        }
        if let Ok(path) = std::env::var("SPARKLE_FRAMEWORK_PATH") {
            assert!(
                std::path::Path::new(&path)
                    .join("Sparkle.framework")
                    .exists(),
                "Sparkle.framework is missing"
            );
            build
                .flag(format!("-F{path}"))
                .define("AC_HAS_SPARKLE", None);
            println!("cargo:rustc-link-search=framework={path}");
            println!("cargo:rustc-link-lib=framework=Sparkle");
            println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
            println!("cargo:rustc-cfg=has_sparkle");
        }
        build.compile("agent_canvas_platform");
        for framework in [
            "Foundation",
            "AppKit",
            "ServiceManagement",
            "UserNotifications",
            "AVFoundation",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_status",
            "desktop_activity",
            "desktop_set_notifications",
            "desktop_initialize",
            "desktop_open_control",
            "desktop_open_logs",
            "desktop_set_login",
            "desktop_check_updates",
            "desktop_enable_notifications",
            "desktop_notify_session",
            "desktop_pending_session",
            "desktop_show_startup",
            "desktop_kokoro_prepare",
            "desktop_speech_voices",
            "desktop_speech_speak",
            "desktop_speech_control",
            "desktop_write_clipboard",
            "desktop_native_terminal_status",
            "desktop_native_terminal_prepare",
            "desktop_native_terminal_layout",
        ]),
    ))
    .expect("Tauri build failed");
}
