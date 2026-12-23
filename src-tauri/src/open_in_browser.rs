//! "Open in <browser>" for links in a terminal (macOS).
//!
//! The URL is program output and therefore untrusted, and the caller only names a
//! browser by id: the application always comes from `BROWSERS`, and the URL must be
//! plain http/https before `/usr/bin/open` (never a shell) sees it.

use serde::Serialize;
use std::path::{Path, PathBuf};

const MAX_URL_LENGTH: usize = 8192;

struct Browser {
    id: &'static str,
    /// Name shown in the menu.
    name: &'static str,
    /// Application name: the bundle is `<app>.app`, and `open -a` gets the same name.
    app: &'static str,
}

const BROWSERS: &[Browser] = &[
    Browser { id: "safari", name: "Safari", app: "Safari" },
    Browser { id: "chrome", name: "Google Chrome", app: "Google Chrome" },
    Browser { id: "firefox", name: "Firefox", app: "Firefox" },
    Browser { id: "edge", name: "Microsoft Edge", app: "Microsoft Edge" },
    Browser { id: "brave", name: "Brave Browser", app: "Brave Browser" },
    Browser { id: "arc", name: "Arc", app: "Arc" },
    Browser { id: "whale", name: "Naver Whale", app: "Whale" },
    Browser { id: "opera", name: "Opera", app: "Opera" },
    Browser { id: "vivaldi", name: "Vivaldi", app: "Vivaldi" },
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct InstalledBrowser {
    pub id: &'static str,
    pub name: &'static str,
}

fn application_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/System/Applications"),
        // Safari lives on the cryptex volume; /Applications/Safari.app is only a firmlink.
        PathBuf::from("/System/Volumes/Preboot/Cryptexes/App/System/Applications"),
    ];
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join("Applications"));
    }
    dirs
}

fn installed_in<P: AsRef<Path>>(dirs: &[P]) -> Vec<InstalledBrowser> {
    BROWSERS
        .iter()
        .filter(|b| {
            let bundle = format!("{}.app", b.app);
            dirs.iter().any(|dir| dir.as_ref().join(&bundle).is_dir())
        })
        .map(|b| InstalledBrowser { id: b.id, name: b.name })
        .collect()
}

/// The normalized URL, or why it is refused. Mirrors `safeHttpUrl` in src/terminal/linkMenu.ts.
fn validate_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > MAX_URL_LENGTH {
        return Err("URL is empty or too long".into());
    }
    // The parser silently drops tabs and newlines, so look for control characters first.
    if raw.chars().any(char::is_control) {
        return Err("URL contains control characters".into());
    }
    let lower = raw.get(..8).unwrap_or(raw).to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("Only http and https URLs can be opened".into());
    }
    let url = tauri::Url::parse(raw).map_err(|e| format!("Invalid URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Only http and https URLs can be opened".into());
    }
    let normalized = String::from(url);
    if normalized.len() > MAX_URL_LENGTH {
        return Err("URL is empty or too long".into());
    }
    Ok(normalized)
}

/// Arguments for `/usr/bin/open`, or why the request is refused.
fn open_args(browser_id: &str, url: &str) -> Result<[String; 4], String> {
    let browser = BROWSERS
        .iter()
        .find(|b| b.id == browser_id)
        .ok_or_else(|| "Unknown browser".to_string())?;
    let url = validate_url(url)?;
    Ok(["-a".into(), browser.app.into(), "--".into(), url])
}

/// Known browsers installed on this Mac; empty on other platforms.
#[tauri::command(async)]
pub fn list_installed_browsers() -> Vec<InstalledBrowser> {
    if cfg!(target_os = "macos") {
        installed_in(&application_dirs())
    } else {
        Vec::new()
    }
}

#[tauri::command(async)]
pub fn open_url_in_browser(browser_id: String, url: String) -> Result<(), String> {
    let args = open_args(&browser_id, &url)?;
    if !cfg!(target_os = "macos") {
        return Err("Choosing a browser is only supported on macOS".into());
    }
    let output = std::process::Command::new("/usr/bin/open")
        .args(&args)
        .output()
        .map_err(|e| format!("Could not run open: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_http_and_https_only() {
        assert_eq!(
            validate_url("https://example.com/a?b=1#c").unwrap(),
            "https://example.com/a?b=1#c"
        );
        assert_eq!(validate_url("HTTP://Example.com").unwrap(), "http://example.com/");
        for bad in [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ssh://host/",
            "x-apple.systempreferences:",
            "-a",
            "--args",
            "-https://example.com",
            " https://example.com",
            "/Applications/Calculator.app",
            "https:example.com",
            "https://",
            "한글한글",
        ] {
            assert!(validate_url(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn refuses_control_characters_and_long_urls() {
        for bad in ["https://a.b/\n", "https://a.b/\tc", "https://a.b/\u{1b}[0m", "https://a.b/\0", "https://a.b/\u{9b}"] {
            assert!(validate_url(bad).is_err(), "{bad:?} must be refused");
        }
        let base = "https://a.b/";
        let longest = format!("{base}{}", "x".repeat(MAX_URL_LENGTH - base.len()));
        assert!(validate_url(&longest).is_ok());
        assert!(validate_url(&format!("{longest}x")).is_err());
        // Percent-encoding makes the normalized form longer than the input.
        let grows = format!("{base}{}", "가".repeat(2000));
        assert!(grows.len() <= MAX_URL_LENGTH && validate_url(&grows).is_err());
    }

    #[test]
    fn browser_comes_from_the_allowlist() {
        assert_eq!(
            open_args("whale", "https://example.com/x y").unwrap(),
            ["-a", "Whale", "--", "https://example.com/x%20y"]
        );
        for bad in ["", "Safari", "Calculator", "/Applications/Safari.app", "../safari"] {
            assert!(open_args(bad, "https://example.com").is_err(), "{bad:?}");
        }
        assert!(open_args("safari", "file:///etc/passwd").is_err());
        // The command itself refuses both before starting anything.
        assert!(open_url_in_browser("nope".into(), "https://example.com".into()).is_err());
        assert!(open_url_in_browser("safari".into(), "javascript:alert(1)".into()).is_err());
    }

    #[test]
    fn lists_only_installed_browsers() {
        let root = std::env::temp_dir().join(format!("bbarit-browsers-{}", std::process::id()));
        let (one, two) = (root.join("one"), root.join("two"));
        std::fs::create_dir_all(one.join("Whale.app")).unwrap();
        std::fs::create_dir_all(one.join("Calculator.app")).unwrap();
        std::fs::create_dir_all(two.join("Safari.app")).unwrap();
        std::fs::write(two.join("Arc.app"), "not a bundle").unwrap();
        let ids: Vec<_> = installed_in(&[&one, &two]).iter().map(|b| b.id).collect();
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(ids, ["safari", "whale"]);
        assert!(installed_in::<&Path>(&[]).is_empty());
    }
}
