// 版本就是程式內容的指紋：內容一樣，在每種系統上建出來的版本都一樣。
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

fn main() {
    let mut files: Vec<PathBuf> = fs::read_dir("src").unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "rs")).collect();
    files.push("Cargo.lock".into());
    files.sort();
    let mut hash = Sha256::new();
    for file in &files {
        hash.update(file.file_name().unwrap().to_str().unwrap());
        hash.update(fs::read_to_string(file).unwrap_or_default().replace('\r', ""));
    }
    let hex: String = hash.finalize().iter().take(6).map(|b| format!("{b:02x}")).collect();
    println!("cargo:rustc-env=WALL_VERSION={hex}");
    println!("cargo:rustc-env=WALL_TARGET={}-{}", os(), arch());
    println!("cargo:rerun-if-changed=src");
    println!("cargo:rerun-if-changed=Cargo.lock");
}

fn os() -> String {
    match std::env::var("CARGO_CFG_TARGET_OS").unwrap().as_str() {
        "macos" => "mac".into(),
        other => other.into(),
    }
}
fn arch() -> &'static str {
    if std::env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "aarch64" { "arm64" } else { "x64" }
}
