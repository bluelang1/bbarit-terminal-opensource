//! Existence check for path-like text in a terminal, so the right-click menu offers
//! file items only for something that is really there. The text is program output:
//! it is checked as text first, and nothing but the kind of the entry is returned.

use std::path::Path;

const MAX_PATH_LENGTH: usize = 4096;

fn path_kind(path: &str) -> &'static str {
    // Two leading slashes of either kind name another computer on Windows; only looking
    // would connect to it.
    let slash = |b: Option<&u8>| matches!(b, Some(b'/' | b'\\'));
    let remote = slash(path.as_bytes().first()) && slash(path.as_bytes().get(1));
    if path.len() > MAX_PATH_LENGTH || path.chars().any(char::is_control) || remote || !Path::new(path).is_absolute() {
        return "missing";
    }
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => "dir",
        Ok(meta) if meta.is_file() => "file",
        _ => "missing", // also devices, sockets and pipes
    }
}

/// "file", "dir" or "missing" for an absolute path.
#[tauri::command(async)]
pub fn terminal_path_kind(path: String) -> &'static str {
    path_kind(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_files_folders_and_missing_apart() {
        let root = std::env::temp_dir().join(format!("bbarit-path-kind-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("a b.txt");
        std::fs::write(&file, "x").unwrap();
        let kinds = [&root, &file, &root.join("nope")].map(|p| path_kind(p.to_str().unwrap()));
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(kinds, ["dir", "file", "missing"]);
    }

    #[test]
    fn refuses_text_that_is_not_a_plain_absolute_path() {
        let long = format!("/{}", "x".repeat(MAX_PATH_LENGTH));
        for bad in ["", ".", "Cargo.toml", "~/", "-R", "//server/share", "\\\\server\\share", "/tmp\n", "/tmp\0", long.as_str()] {
            assert_eq!(path_kind(bad), "missing", "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_every_mix_of_two_leading_slashes() {
        // "//tmp" is the existing folder /tmp here, so only the prefix rule can refuse it.
        assert_eq!(path_kind("/tmp"), "dir");
        for bad in ["//tmp", "/\\server\\share", "\\/server/share", "\\\\server\\share"] {
            assert_eq!(path_kind(bad), "missing", "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn devices_are_not_files() {
        assert_eq!(path_kind("/dev/null"), "missing");
    }
}
