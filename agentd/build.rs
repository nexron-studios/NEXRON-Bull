//! Stamps agentd with the fingerprint of its sources (`AGENTD_BUILD`), which `hello` reports.

use std::env;
use std::path::PathBuf;

include!("build_id.rs");

fn main() {
    for watched in ["src", "Cargo.toml", "Cargo.lock", "build_id.rs"] {
        println!("cargo:rerun-if-changed={watched}");
    }
    let dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    println!("cargo:rustc-env=AGENTD_BUILD={}", agentd_build_id(&dir));
}
