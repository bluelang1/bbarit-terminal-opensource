//! The guest page out of the app's own frontend files (`npm run build:share` puts it there).

use super::server::{ShareAssets, ShareFile};

pub struct GuestPage {
    page: Vec<u8>,
    script: Vec<u8>,
    style: Vec<u8>,
}

impl GuestPage {
    /// `get` is Tauri's asset resolver: files built into the app, or read from dist/ in a debug
    /// build. For a file that is not there it answers with index.html, which must never be what
    /// guests get.
    pub fn load(get: impl Fn(&str) -> Option<Vec<u8>>) -> Result<Self, String> {
        let index = get("index.html");
        let file = |name: &str| {
            get(&format!("share-assets/{name}"))
                .filter(|bytes| !bytes.is_empty() && Some(bytes) != index.as_ref())
                .ok_or_else(|| {
                    format!("The page for guests is missing ({name}). In a development build, run `npm run build:share` first.")
                })
        };
        Ok(Self { page: file("share.html")?, script: file("share.js")?, style: file("share.css")? })
    }
}

impl ShareAssets for GuestPage {
    fn read(&self, file: ShareFile) -> Option<Vec<u8>> {
        Some(match file {
            ShareFile::Page => self.page.clone(),
            ShareFile::Script => self.script.clone(),
            ShareFile::Style => self.style.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_file_is_an_error_and_never_the_apps_own_page() {
        let built = |name: &str| Some(format!("content of {name}").into_bytes());
        let page = GuestPage::load(built).unwrap();
        assert_eq!(page.read(ShareFile::Script).unwrap(), b"content of share-assets/share.js");
        assert_eq!(page.read(ShareFile::Page).unwrap(), b"content of share-assets/share.html");
        assert_eq!(page.read(ShareFile::Style).unwrap(), b"content of share-assets/share.css");

        for missing in ["share.html", "share.js", "share.css"] {
            let path = format!("share-assets/{missing}");
            // Nothing there at all, and the resolver's fallback.
            let none = GuestPage::load(|name| if name == path { None } else { built(name) });
            let index = GuestPage::load(|name| built(if name == path { "index.html" } else { name }));
            for error in [none.err().unwrap(), index.err().unwrap()] {
                assert!(error.contains(missing) && error.contains("npm run build:share"), "{error}");
            }
        }
    }
}
