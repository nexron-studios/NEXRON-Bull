// Included by agentd's build script and by the app's (`include!`), so both name a build alike:
// the server says it in `hello`, the app knows it of the agentd it ships, and an older one in
// `hello` means a server from before the app's update still runs.

/// `<seconds>.<hash>`: when agentd's newest source file last changed, then a fingerprint of all
/// of them. The hash tells two builds apart; the time orders them, so a newer server (from a dev
/// build beside the installed app) is not taken for an old one. Only `.rs` files and the
/// manifests count, so an editor's backup or a Finder `.DS_Store` changes nothing. Carriage
/// returns are left out: a Windows checkout (CRLF) and the release workflow (LF) agree.
fn agentd_build_id(agentd_dir: &std::path::Path) -> String {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut files = vec![agentd_dir.join("Cargo.toml"), agentd_dir.join("Cargo.lock")];
    collect_rust_files(&agentd_dir.join("src"), &mut files);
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
    let mut newest = 0;
    for (relative, file) in named {
        newest = newest.max(changed_at(&file));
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
    format!("{newest}.{hash:016x}")
}

/// Seconds since 1970 of the file's last change.
fn changed_at(file: &std::path::Path) -> u64 {
    std::fs::metadata(file)
        .and_then(|meta| meta.modified())
        .expect("cannot read when an agentd source file changed")
        .duration_since(std::time::UNIX_EPOCH)
        .expect("agentd source changed before 1970")
        .as_secs()
}

fn collect_rust_files(dir: &std::path::Path, files: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("cannot list agentd's sources") {
        let path = entry.expect("cannot read an agentd source entry").path();
        if path.is_dir() {
            collect_rust_files(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}
