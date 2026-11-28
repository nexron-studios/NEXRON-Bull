// Included by agentd's build script and by the app's (`include!`), so both name a build alike:
// the server says it in `hello`, the app knows it of the agentd it ships, and a difference means
// an older server still runs.

/// A fingerprint of agentd's sources. Carriage returns are left out, so a Windows checkout
/// (CRLF) and the release workflow (LF) agree on the same commit.
fn agentd_build_id(agentd_dir: &std::path::Path) -> String {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut files = vec![agentd_dir.join("Cargo.toml"), agentd_dir.join("Cargo.lock")];
    collect_source_files(&agentd_dir.join("src"), &mut files);
    let mut named: Vec<(String, std::path::PathBuf)> = files
        .into_iter()
        .map(|file| {
            let relative = file
                .strip_prefix(agentd_dir)
                .expect("agentd file lies in agentd")
                .to_string_lossy()
                .replace('\\', "/");
            (relative, file)
        })
        .collect();
    named.sort();
    let mut hash = FNV_OFFSET;
    for (relative, file) in named {
        let content = std::fs::read(&file).expect("cannot read an agentd source file");
        let bytes = relative
            .into_bytes()
            .into_iter()
            .chain([0])
            .chain(content.into_iter().filter(|byte| *byte != b'\r'))
            .chain([0]);
        for byte in bytes {
            hash = (hash ^ u64::from(byte)).wrapping_mul(FNV_PRIME);
        }
    }
    format!("{hash:016x}")
}

fn collect_source_files(dir: &std::path::Path, files: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("cannot list agentd's sources") {
        let path = entry.expect("cannot read an agentd source entry").path();
        if path.is_dir() {
            collect_source_files(&path, files);
        } else {
            files.push(path);
        }
    }
}
