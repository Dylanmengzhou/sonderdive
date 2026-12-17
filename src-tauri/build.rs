use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=../desktop");
    let assets = PathBuf::from("../desktop/assets");
    fs::create_dir_all(&assets).unwrap();
    for (source, target) in [
        ("icons/icon.png", "icon.png"),
        ("../mac/app/PermissionArt.png", "permissions.png"),
    ] {
        println!("cargo:rerun-if-changed={source}");
        let dst = assets.join(target);
        let data = fs::read(source).unwrap();
        if fs::read(&dst).ok().as_ref() != Some(&data) {
            fs::write(dst, data).unwrap();
        }
    }
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos" {
        for dir in ["../mac", "../mac/app"] {
            for entry in fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.extension().is_some_and(|s| s == "swift") {
                    println!("cargo:rerun-if-changed={}", path.display());
                }
            }
        }
        println!("cargo:rerun-if-changed=../mac/build-platform.sh");
        // mac/run.sh also starts the release binary outside an app bundle.
        // Give it the same microphone purpose string as the Finder launch.
        if env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some() {
            let plist = PathBuf::from("../mac/app/Info.plist")
                .canonicalize()
                .unwrap();
            println!("cargo:rerun-if-changed={}", plist.display());
            println!(
                "cargo:rustc-link-arg-bin=terra-desktop=-Wl,-sectcreate,__TEXT,__info_plist,{}",
                plist.display()
            );
        }
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        // Cargo has used both build/pkg-hash/out and build/pkg/hash/out.
        let target = out
            .ancestors()
            .find(|p| p.ends_with("build"))
            .and_then(|p| p.parent())
            .expect("Cargo target directory");
        let status = Command::new("bash")
            .arg("../mac/build-platform.sh")
            .arg(target.join("libTerraPlatform.dylib"))
            .status()
            .expect("需要 macOS Swift 编译器");
        assert!(status.success(), "无法构建 Terra 的 Mac 原生层");
        println!("cargo:rustc-link-search=native={}", target.display());
        println!("cargo:rustc-link-lib=dylib=TerraPlatform");
        for dir in ["../Frameworks", ".", ".."] {
            println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/{dir}");
        }
    }
    tauri_build::build()
}
