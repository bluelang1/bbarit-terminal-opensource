//! Paths printed in a terminal: an existence check, so the right-click menu offers file
//! items only for something that is really there, and opening a picture, PDF, sound, video
//! or office document with the system's default application. The text is program output:
//! it is checked as text first, and the default application is only started for a fixed
//! list of types, because "opening" an app, script or archive would run or unpack it.

use std::path::{Path, PathBuf};

const MAX_PATH_LENGTH: usize = 4096;

/// Types handed to the default application. Mirrors `DEFAULT_APP_EXTS` in
/// src/terminal/openTerminalPath.ts (a test there compares the two).
/// Left out on purpose: svg and html (the default app is a browser, which runs their
/// scripts), doc/xls/ppt, odt/ods/odp and the *m formats (may carry macros), archives, disk
/// images, fonts, and everything that runs.
const DEFAULT_APP_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "heic", "heif", "avif",
    "pdf",
    "mp4", "m4v", "mov", "avi", "mkv", "webm",
    "mp3", "m4a", "aac", "wav", "flac", "ogg", "aif", "aiff",
    "docx", "xlsx", "pptx",
];

// Two leading slashes of either kind name another computer on Windows; only looking
// would connect to it.
fn is_plain_local_path(path: &str) -> bool {
    let slash = |b: Option<&u8>| matches!(b, Some(b'/' | b'\\'));
    let remote = slash(path.as_bytes().first()) && slash(path.as_bytes().get(1));
    path.len() <= MAX_PATH_LENGTH && !path.chars().any(char::is_control) && !remote && Path::new(path).is_absolute()
}

fn path_kind(path: &str) -> &'static str {
    if !is_plain_local_path(path) {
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

fn opens_with_default_app(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| DEFAULT_APP_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

/// The real file to open, or the reason it is refused: "missing" or "type".
fn default_app_target(path: &str) -> Result<PathBuf, &'static str> {
    if !is_plain_local_path(path) {
        return Err("missing");
    }
    // On Windows "app.exe:x.png" names a hidden stream of app.exe.
    if cfg!(windows) && path.get(2..).is_some_and(|rest| rest.contains(':')) {
        return Err("type");
    }
    if !opens_with_default_app(Path::new(path)) {
        return Err("type");
    }
    let real = std::fs::canonicalize(path).map_err(|_| "missing")?;
    let real = without_verbatim_prefix(real).ok_or("missing")?;
    if !std::fs::metadata(&real).is_ok_and(|meta| meta.is_file()) {
        return Err("missing");
    }
    // A link named photo.png may lead to a script.
    if !opens_with_default_app(&real) {
        return Err("type");
    }
    Ok(real)
}

/// Windows canonicalizes to `\\?\C:\...`, which Explorer does not understand; the same
/// form for a file on another computer (`\\?\UNC\...`) is refused.
fn without_verbatim_prefix(path: PathBuf) -> Option<PathBuf> {
    if !cfg!(windows) {
        return Some(path);
    }
    let text = path.to_str()?;
    let plain = text.strip_prefix(r"\\?\").unwrap_or(text);
    is_plain_local_path(plain).then(|| PathBuf::from(plain))
}

/// Open a document, picture, sound or video with the system's default application.
/// The error is "missing", "type" (not on the list above) or what the system said.
#[tauri::command(async)]
pub fn open_path_with_default_app(path: String) -> Result<(), String> {
    let target = default_app_target(&path)?;
    start_default_app(&target)
}

#[cfg(target_os = "macos")]
fn start_default_app(target: &Path) -> Result<(), String> {
    let output = std::process::Command::new("/usr/bin/open")
        .arg("--")
        .arg(target)
        .output()
        .map_err(|e| format!("Could not run open: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

#[cfg(target_os = "windows")]
fn start_default_app(target: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // Quoted by hand as in reveal_in_explorer (main.rs); a file name cannot contain quotes.
    // Explorer's exit code says nothing, so only a failed start is reported.
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("\"{}\"", target.display()))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not run Explorer: {e}"))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn start_default_app(target: &Path) -> Result<(), String> {
    // The path is absolute, so it cannot be read as an option.
    let mut child = std::process::Command::new("xdg-open")
        .arg(target)
        .spawn()
        .map_err(|e| format!("Could not run xdg-open: {e}"))?;
    // Some desktops keep xdg-open running as long as the application.
    std::thread::spawn(move || { let _ = child.wait(); });
    Ok(())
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

    // These stop at `default_app_target`, so no application is ever started.

    #[test]
    fn default_app_opens_only_existing_files_of_listed_types() {
        let root = std::env::temp_dir().join(format!("bbarit-default-app-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("folder.png")).unwrap();
        let names = [
            "a b.PNG", "r.pdf", "s.docx",
            "x.command", "x.sh", "x.terminal", "x.workflow", "x.app", "x.jar", "x.exe", "x.lnk", "x.desktop",
            "x.html", "x.svg", "x.zip", "x.dmg", "x.docm", "x.xls", "x.odt", "x.ods", "x.odp","x.webloc", "png", ".png", "x.png.command",
        ];
        for name in names {
            std::fs::write(root.join(name), "x").unwrap();
        }
        let result = |name: &str| default_app_target(root.join(name).to_str().unwrap()).map(|p| p.file_name().unwrap().to_owned());
        let opened: Vec<_> = names[..3].iter().map(|n| result(n)).collect();
        let refused: Vec<_> = names[3..].iter().map(|n| (*n, result(n))).collect();
        let (folder, missing) = (result("folder.png"), result("nope.png"));
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(opened, [Ok("a b.PNG".into()), Ok("r.pdf".into()), Ok("s.docx".into())]);
        for (name, got) in refused {
            assert_eq!(got, Err("type"), "{name}");
        }
        assert_eq!(folder, Err("missing"));
        assert_eq!(missing, Err("missing"));
    }

    #[test]
    fn default_app_refuses_text_that_is_not_a_plain_absolute_path() {
        for bad in ["", "a.png", "~/a.png", "-a.png", "//server/a.png", "\\\\server\\a.png", "/tmp/\na.png", "https://a.b/c.png"] {
            assert_eq!(default_app_target(bad), Err("missing"), "{bad:?}");
        }
        // The command passes the reason on.
        assert_eq!(open_path_with_default_app("//server/a.png".into()), Err("missing".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn default_app_follows_links_before_judging_the_type() {
        let root = std::env::temp_dir().join(format!("bbarit-default-app-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("run.command"), "x").unwrap();
        std::fs::write(root.join("real.png"), "x").unwrap();
        std::os::unix::fs::symlink(root.join("run.command"), root.join("photo.png")).unwrap();
        std::os::unix::fs::symlink(root.join("real.png"), root.join("link.png")).unwrap();
        std::os::unix::fs::symlink("/dev/null", root.join("null.png")).unwrap();
        let result = |name: &str| default_app_target(root.join(name).to_str().unwrap()).map(|p| p.file_name().unwrap().to_owned());
        let got = [result("photo.png"), result("link.png"), result("null.png")];
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(got, [Err("type"), Ok("real.png".into()), Err("missing")]);
    }
}
