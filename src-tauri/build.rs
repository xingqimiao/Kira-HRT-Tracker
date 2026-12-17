fn main() {
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
    match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
      Ok("aarch64") | Ok("x86_64") => {
        // Align ELF LOAD segments to 16KB pages for Android 15+ devices.
        println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
      }
      _ => {}
    }
  }
  tauri_build::build()
}
