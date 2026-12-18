fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    if target_os == "windows" && target_env == "gnu" {
        // napi-sys >= 2.4 resolves all N-API symbols dynamically from node.exe via libloading
        // (`Library::this()`), so linking against libnode.dll is unnecessary on Windows GNU
        // unless LIBNODE_PATH is explicitly provided.
        println!("cargo::rustc-check-cfg=cfg(napi_wasi_threads)");
        println!("cargo::rustc-check-cfg=cfg(napi_wasi_no_heap_sync)");
        if std::env::var_os("LIBNODE_PATH").is_some() {
            napi_build::setup();
        }
        return;
    }

    napi_build::setup();
}
