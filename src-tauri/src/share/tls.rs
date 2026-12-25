//! HTTPS for the share server's listeners at private addresses.
//!
//! The app keeps one private key and signs a certificate for each address with it. Nobody vouches
//! for such a certificate: it encrypts, but a guest knows whose it is only by comparing its
//! fingerprint with what the host reads out. Or the host names files of their own, with a
//! certificate that browsers trust for a name of theirs.
//!
//! A key stays in its file and in memory. No command, event or log line holds one.

use super::host::{ErrorCode, ShareError};
use rand::RngCore as _;
use rcgen::{CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, SanType, SerialNumber};
use rustls::client::verify_server_name;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{pem::PemObject as _, CertificateDer, PrivateKeyDer, ServerName};
use rustls::server::ParsedCertificate;
use rustls::sign::{CertifiedKey, SingleCertAndKey};
use rustls::ServerConfig;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::fs;
use std::io::{self, Read as _, Write as _};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use yasna::{ASN1Result, BERReader, BERReaderSeq};

/// Debug builds use their own, like the other files of sharing.
#[cfg(debug_assertions)]
const FOLDER: &str = "share-tls.dev";
#[cfg(not(debug_assertions))]
const FOLDER: &str = "share-tls";
const KEY_FILE: &str = "key.der";

/// Browsers refuse a certificate that is valid for longer than 398 days.
const VALID_FOR: Duration = Duration::days(396);
/// It counts from a day ago, for guests whose clock is behind.
const CLOCK_SKEW: Duration = Duration::days(1);
/// One that ends sooner than this is made anew.
const RENEW_BEFORE: Duration = Duration::days(30);

const MAX_FILE_BYTES: u64 = 256 * 1024;

/// How a private share is encrypted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PrivateTls {
    /// Plain http, for a VPN that encrypts by itself.
    Off,
    /// With a certificate the app makes.
    SelfMade,
    /// With the host's own, see [`CustomTls`].
    Custom,
}

impl PrivateTls {
    const ALL: [Self; 3] = [Self::Off, Self::SelfMade, Self::Custom];

    /// The word the app's windows know it by.
    pub fn name(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::SelfMade => "self",
            Self::Custom => "custom",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tls| tls.name() == name)
    }
}

/// The host's own certificate. Only where the files are: they are read when a listener starts, so
/// a renewed certificate is used from the next start on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTls {
    /// PEM, the certificate itself first, then those that vouch for it.
    pub cert_path: String,
    /// PEM, not encrypted.
    pub key_path: String,
    /// What links name. It has to lead to the private address; nobody checks that here.
    pub host_name: String,
}

impl CustomTls {
    /// Looks at the words only, not at the files.
    pub fn new(cert_path: &str, key_path: &str, host_name: &str) -> Result<Self, ShareError> {
        Ok(Self {
            cert_path: file_path(cert_path)?,
            key_path: file_path(key_path)?,
            host_name: dns_name(host_name)?,
        })
    }
}

fn file_path(text: &str) -> Result<String, ShareError> {
    let text = text.trim();
    let path = Path::new(text);
    let odd = |part| match part {
        Component::ParentDir => true,
        // On Windows: no devices, and no other computer that would be sent a password hash.
        Component::Prefix(prefix) => !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
        _ => false,
    };
    if text.len() > 4096 || text.contains(char::is_control) || !path.is_absolute() || path.components().any(odd) {
        return Err(ShareError::new(ErrorCode::TlsPathInvalid, "this is not the full path of a file"));
    }
    Ok(text.into())
}

/// In lower case, as browsers send it.
fn dns_name(text: &str) -> Result<String, ShareError> {
    let name = text.trim().to_ascii_lowercase();
    let label = |label: &str| {
        let inside = |c: char| c.is_ascii_alphanumeric() || c == '-';
        (1..64).contains(&label.len()) && label.chars().all(inside) && !label.starts_with('-') && !label.ends_with('-')
    };
    // Browsers take a name that ends in a number for an address.
    let last = name.rsplit('.').next().unwrap_or_default();
    let number = last.starts_with("0x") || last.chars().all(|c| c.is_ascii_digit());
    if name.len() > 253 || !name.split('.').all(label) || number {
        let why = "this is not a host name; leave out https://, the port and any *";
        return Err(ShareError::new(ErrorCode::TlsHostNameInvalid, why));
    }
    Ok(name)
}

/// What a listener shows its guests.
#[derive(Clone)]
pub struct Identity {
    pub tls: PrivateTls,
    /// What links name instead of the address.
    pub host_name: Option<String>,
    pub config: Arc<ServerConfig>,
    /// SHA-256 of the certificate. Another key means another one.
    leaf: String,
    /// The same for guests to compare, for a certificate nobody vouches for.
    pub fingerprint: Option<String>,
}

impl Identity {
    /// Guests could not tell the two apart.
    pub fn looks_like(&self, other: &Self) -> bool {
        self.leaf == other.leaf && self.host_name == other.host_name
    }
}

/// Where the certificates come from. Everything here may block.
#[derive(Clone)]
pub struct Certificates {
    /// For the app's own key. Without it there is none: a folder that others use too will not do.
    dir: Option<PathBuf>,
    now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>,
}

impl Certificates {
    pub fn new(config_dir: Option<&Path>) -> Self {
        Self { dir: config_dir.map(|dir| dir.join(FOLDER)), now: Arc::new(OffsetDateTime::now_utc) }
    }

    #[cfg(test)]
    pub fn with(dir: PathBuf, now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>) -> Self {
        Self { dir: Some(dir), now }
    }

    /// The certificate for this address, the same one as last time while it is good. The key is
    /// the same for all of them.
    pub fn self_made(&self, address: Ipv4Addr) -> Result<Identity, ShareError> {
        self.make(address)
            .map_err(|e| ShareError::new(ErrorCode::TlsFailed, format!("no certificate for this address: {e}")))
    }

    /// The host's own certificate as its files are now, and when it ends.
    pub fn custom(&self, files: &CustomTls) -> Result<(Identity, OffsetDateTime), ShareError> {
        // Once more: they may come from the saved settings.
        let files = CustomTls::new(&files.cert_path, &files.key_path, &files.host_name)?;
        let no_cert = || ShareError::new(ErrorCode::TlsNotACertificate, "the certificate file has no certificate in PEM form");
        let pem = read_file(Path::new(&files.cert_path)).map_err(|e| {
            ShareError::new(ErrorCode::TlsCertUnreadable, format!("the certificate file cannot be read: {e}"))
        })?;
        let chain = CertificateDer::pem_slice_iter(&pem).collect::<Result<Vec<_>, _>>().map_err(|_| no_cert())?;
        let leaf = chain.first().ok_or_else(no_cert)?;
        let (from, until) = validity(leaf).map_err(|_| no_cert())?;
        let print = fingerprint(leaf);
        let named = {
            let name = ServerName::try_from(files.host_name.as_str())
                .map_err(|_| ShareError::new(ErrorCode::TlsHostNameInvalid, "this is not a host name"))?;
            verify_server_name(&ParsedCertificate::try_from(leaf).map_err(|_| no_cert())?, &name).is_ok()
        };

        let pem = read_file(Path::new(&files.key_path))
            .map_err(|e| ShareError::new(ErrorCode::TlsKeyUnreadable, format!("the key file cannot be read: {e}")))?;
        let no_key = "the key file has no private key in PEM form that can be used; an encrypted one cannot";
        let key = PrivateKeyDer::from_pem_slice(&pem).map_err(|_| ShareError::new(ErrorCode::TlsNotAKey, no_key))?;
        // The certificate was fine, so any other error is about the key.
        let certified = certified(chain, key).map_err(|e| match e {
            rustls::Error::InconsistentKeys(_) => ShareError::new(
                ErrorCode::TlsKeyMismatch,
                "the key does not belong to the first certificate in the certificate file",
            ),
            _ => ShareError::new(ErrorCode::TlsNotAKey, no_key),
        })?;

        let now = (self.now)();
        if now < from {
            return Err(ShareError::new(ErrorCode::TlsNotYetValid, "the certificate is not valid yet"));
        }
        if now >= until {
            return Err(ShareError::new(ErrorCode::TlsExpired, "the certificate has expired"));
        }
        if !named {
            return Err(ShareError::new(ErrorCode::TlsNameMismatch, "the certificate is not for this host name"));
        }
        let config = config(certified).map_err(|e| ShareError::new(ErrorCode::TlsFailed, e))?;
        let host_name = Some(files.host_name);
        Ok((Identity { tls: PrivateTls::Custom, host_name, config, leaf: print, fingerprint: None }, until))
    }

    fn make(&self, address: Ipv4Addr) -> Result<Identity, String> {
        let text = |e: io::Error| e.to_string();
        let dir = self.dir.as_deref().ok_or("there is no folder for the app's settings")?;
        make_private_dir(dir).map_err(text)?;
        let found = fs::symlink_metadata(dir).map_err(text)?;
        if !found.is_dir() {
            return Err(format!("{} is a link", dir.display()));
        }
        check_private(dir, &found)?;
        let key = own_key(&dir.join(KEY_FILE))?;
        let (file, now) = (dir.join(format!("{address}.der")), (self.now)());
        let name = ServerName::IpAddress(IpAddr::V4(address).into());
        let ours = |cert: Vec<u8>| {
            let certified = certified(vec![cert.into()], PrivateKeyDer::Pkcs8(key.serialize_der().into())).ok()?;
            let leaf = certified.end_entity_cert().ok()?;
            let (from, until) = validity(leaf).ok()?;
            let named = verify_server_name(&ParsedCertificate::try_from(leaf).ok()?, &name).is_ok();
            (named && from <= now && now + RENEW_BEFORE < until).then_some(certified)
        };
        // One that cannot be read is as good as none: it holds nothing that would be lost.
        let certified = match read_file(&file).ok().and_then(ours) {
            Some(certified) => certified,
            None => {
                let cert = sign(address, &key, now).map_err(|e| e.to_string())?;
                save_private(&file, &cert).map_err(text)?;
                ours(cert).ok_or("the new certificate is not usable")?
            }
        };
        let leaf = fingerprint(certified.end_entity_cert().map_err(|e| e.to_string())?);
        let fingerprint = Some(leaf.clone());
        Ok(Identity { tls: PrivateTls::SelfMade, host_name: None, config: config(certified)?, leaf, fingerprint })
    }
}

fn own_key(file: &Path) -> Result<KeyPair, String> {
    // Only a missing or damaged one is replaced. One that cannot be read may be fine.
    match fs::symlink_metadata(file) {
        Ok(_) => {
            let (opened, found) = crate::claude_usage::open_regular(file)
                .map_err(|_| format!("{} is a link, or not a file that can be read", file.display()))?;
            check_private(file, &found)?;
            match KeyPair::try_from(read_open(opened)?) {
                Ok(key) => return Ok(key),
                Err(_) => crate::safe_eprintln!("[share] the key for HTTPS is damaged; making a new one"),
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let key = KeyPair::generate().map_err(|e| e.to_string())?;
    save_private(file, key.serialized_der()).map_err(|e| e.to_string())?;
    Ok(key)
}

/// Fails, with words the host sees, if somebody else could have read or changed it. On Windows it
/// has the permissions of the user's own folders.
fn check_private(path: &Path, found: &fs::Metadata) -> Result<(), String> {
    #[cfg(unix)]
    if let Some(why) = exposed(found, unsafe { libc::geteuid() }) {
        return Err(format!("{} {why}", path.display()));
    }
    let _ = (path, found);
    Ok(())
}

#[cfg(unix)]
fn exposed(found: &fs::Metadata, user: u32) -> Option<&'static str> {
    use std::os::unix::fs::MetadataExt as _;
    if found.uid() != user {
        return Some("belongs to another user");
    }
    (found.mode() & 0o077 != 0).then_some("is open to other users")
}

fn sign(address: Ipv4Addr, key: &KeyPair, now: OffsetDateTime) -> Result<Vec<u8>, rcgen::Error> {
    let mut params = CertificateParams::default();
    params.not_before = now - CLOCK_SKEW;
    params.not_after = now + VALID_FOR;
    params.subject_alt_names = vec![SanType::IpAddress(address.into())];
    params.distinguished_name.push(DnType::CommonName, "BBARIT Terminal tab sharing");
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    // By default it depends on the key alone, and Firefox refuses a second certificate with the
    // same issuer and number. Positive and without a leading zero.
    let mut serial = [0; 16];
    rand::rngs::OsRng.fill_bytes(&mut serial);
    serial[0] = serial[0] & 0x7f | 0x40;
    params.serial_number = Some(SerialNumber::from_slice(&serial));
    Ok(params.self_signed(key)?.der().to_vec())
}

/// Fails when the key is of no use, the first certificate cannot be read, or they do not belong
/// together.
fn certified(chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>) -> Result<CertifiedKey, rustls::Error> {
    let certified = CertifiedKey::new(chain, aws_lc_rs::default_provider().key_provider.load_private_key(key)?);
    certified.keys_match()?;
    Ok(certified)
}

fn config(certified: CertifiedKey) -> Result<Arc<ServerConfig>, String> {
    // Named here, because the app has two of them and rustls would not choose one by itself.
    let mut config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(SingleCertAndKey::from(certified)));
    // WebSockets need it, and the limits of a connection count on it.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

/// As browsers show it.
fn fingerprint(cert: &CertificateDer<'_>) -> String {
    let hash = Sha256::digest(cert);
    hash.iter().map(|byte| format!("{byte:02X}")).collect::<Vec<_>>().join(":")
}

/// From when until when a certificate is good.
fn validity(cert: &CertificateDer<'_>) -> ASN1Result<(OffsetDateTime, OffsetDateTime)> {
    fn skip_rest(fields: &mut BERReaderSeq<'_, '_>) -> ASN1Result<()> {
        while fields.read_optional(|field| field.read_der())?.is_some() {}
        Ok(())
    }
    fn moment(field: BERReader<'_, '_>) -> ASN1Result<OffsetDateTime> {
        if field.lookahead_tag()? == yasna::tags::TAG_UTCTIME {
            return Ok(*field.read_utctime()?.datetime());
        }
        Ok(*field.read_generalized_time()?.datetime())
    }
    yasna::parse_der(cert, |cert| {
        cert.read_sequence(|cert| {
            let dates = cert.next().read_sequence(|fields| {
                fields.read_optional(|version| version.read_tagged(yasna::Tag::context(0), |v| v.read_der()))?;
                // Number, algorithm, issuer.
                for _ in 0..3 {
                    fields.next().read_der()?;
                }
                let dates = fields.next().read_sequence(|dates| Ok((moment(dates.next())?, moment(dates.next())?)))?;
                skip_rest(fields)?;
                Ok(dates)
            })?;
            skip_rest(cert)?;
            Ok(dates)
        })
    })
}

/// A regular file of a sensible size. Links are followed.
fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    let (file, _) = crate::claude_usage::open_regular(&path).map_err(|_| "not a file that can be read")?;
    read_open(file)
}

fn read_open(file: fs::File) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("the file is too large".into());
    }
    Ok(bytes)
}

fn make_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

/// For this user alone from its first byte, and never half written.
fn save_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let saved = options.open(&temp).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    let saved = saved.and_then(|()| fs::rename(&temp, path));
    if saved.is_err() {
        let _ = fs::remove_file(&temp);
    }
    saved
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::sync::Mutex;

    /// A folder of its own with a clock that can be set.
    pub struct Desk {
        pub dir: PathBuf,
        pub clock: Arc<Mutex<OffsetDateTime>>,
        pub certificates: Certificates,
    }

    impl Desk {
        pub fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("bbarit-share-tls-{}", uuid::Uuid::new_v4()));
            let clock = Arc::new(Mutex::new(OffsetDateTime::now_utc()));
            let now = clock.clone();
            let certificates = Certificates::with(dir.join("own"), Arc::new(move || *now.lock().unwrap()));
            Self { dir, clock, certificates }
        }

        pub fn later(&self, by: Duration) {
            *self.clock.lock().unwrap() += by;
        }
    }

    impl Drop for Desk {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    /// Writes a certificate for these names and its key, as the host would have them, and gives the
    /// certificate back. Good from yesterday until so many days from now.
    pub fn write_pair(files: &CustomTls, names: &[&str], days: i64) -> CertificateDer<'static> {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(names.iter().map(|n| n.to_string()).collect::<Vec<_>>()).unwrap();
        params.not_before = OffsetDateTime::now_utc() - Duration::days(10);
        params.not_after = OffsetDateTime::now_utc() + Duration::days(days);
        let cert = params.self_signed(&key).unwrap().der().clone();
        fs::write(&files.cert_path, pem("CERTIFICATE", &cert)).unwrap();
        fs::write(&files.key_path, pem("PRIVATE KEY", key.serialized_der())).unwrap();
        cert
    }

    fn pem(label: &str, der: &[u8]) -> String {
        use base64::Engine as _;
        let body = base64::engine::general_purpose::STANDARD.encode(der);
        format!("-----BEGIN {label}-----\n{body}\n-----END {label}-----\n")
    }

    /// In this folder, which has to be there.
    pub fn own_files(dir: &Path, host_name: &str) -> CustomTls {
        let path = |name| dir.join(name).to_str().unwrap().to_string();
        CustomTls::new(&path("cert.pem"), &path("privkey.pem"), host_name).unwrap()
    }

    #[test]
    fn an_own_certificate_is_checked_and_every_fault_has_its_code() {
        let desk = Desk::new();
        fs::create_dir_all(&desk.dir).unwrap();
        let files = own_files(&desk.dir, "Share.Example.test");
        assert_eq!(files.host_name, "share.example.test");
        let check = |files: &CustomTls| desk.certificates.custom(files);
        let code = |files: &CustomTls| check(files).err().map(|e| e.code);

        assert_eq!(code(&files), Some(ErrorCode::TlsCertUnreadable));
        let cert = write_pair(&files, &["share.example.test"], 90);
        let (identity, until) = check(&files).unwrap();
        assert_eq!(until, validity(&cert).unwrap().1);
        assert_eq!((identity.tls, identity.host_name.as_deref()), (PrivateTls::Custom, Some("share.example.test")));
        assert_eq!(identity.fingerprint, None);
        let (good_cert, good_key) = (fs::read(&files.cert_path).unwrap(), fs::read(&files.key_path).unwrap());

        let other = CustomTls { host_name: "other.example.test".into(), ..files.clone() };
        assert_eq!(code(&other), Some(ErrorCode::TlsNameMismatch));
        write_pair(&files, &["*.example.test"], 90);
        assert_eq!(code(&other), None, "a wildcard certificate is fine");
        // The key is that of the certificate just made.
        fs::write(&files.cert_path, &good_cert).unwrap();
        assert_eq!(code(&files), Some(ErrorCode::TlsKeyMismatch));

        fs::write(&files.key_path, &good_key).unwrap();
        desk.later(Duration::days(91));
        assert_eq!(code(&files), Some(ErrorCode::TlsExpired));
        desk.later(Duration::days(-102));
        assert_eq!(code(&files), Some(ErrorCode::TlsNotYetValid));
        desk.later(Duration::days(11));
        assert_eq!(code(&files), None);

        let swapped = CustomTls { cert_path: files.key_path.clone(), ..files.clone() };
        assert_eq!(code(&swapped), Some(ErrorCode::TlsNotACertificate));
        let swapped = CustomTls { key_path: files.cert_path.clone(), ..files.clone() };
        assert_eq!(code(&swapped), Some(ErrorCode::TlsNotAKey));
        for no_cert in [String::new(), "words".into(), pem("CERTIFICATE", b"words")] {
            fs::write(&files.cert_path, &no_cert).unwrap();
            assert_eq!(code(&files), Some(ErrorCode::TlsNotACertificate), "{no_cert}");
        }
        fs::write(&files.cert_path, &good_cert).unwrap();
        fs::write(&files.key_path, pem("PRIVATE KEY", b"private words")).unwrap();
        let error = check(&files).err().unwrap();
        assert_eq!(error.code, ErrorCode::TlsNotAKey);
        assert!(!error.message.contains("words"), "{}", error.message);

        fs::write(&files.key_path, vec![b'\n'; MAX_FILE_BYTES as usize + 1]).unwrap();
        assert_eq!(code(&files), Some(ErrorCode::TlsKeyUnreadable), "too large");
        fs::remove_file(&files.key_path).unwrap();
        assert_eq!(code(&files), Some(ErrorCode::TlsKeyUnreadable));
        fs::create_dir(&files.key_path).unwrap();
        assert_eq!(code(&files), Some(ErrorCode::TlsKeyUnreadable), "a folder");
        let saved = CustomTls { key_path: "privkey.pem".into(), ..files };
        assert_eq!(code(&saved), Some(ErrorCode::TlsPathInvalid), "saved settings are looked at too");
    }

    /// Let's Encrypt has links to the newest files.
    #[cfg(unix)]
    #[test]
    fn links_to_the_files_are_followed() {
        let desk = Desk::new();
        fs::create_dir_all(desk.dir.join("live")).unwrap();
        write_pair(&own_files(&desk.dir, "a.test"), &["a.test"], 90);
        for name in ["cert.pem", "privkey.pem"] {
            std::os::unix::fs::symlink(desk.dir.join(name), desk.dir.join("live").join(name)).unwrap();
        }
        assert!(desk.certificates.custom(&own_files(&desk.dir.join("live"), "a.test")).is_ok());
    }

    #[test]
    fn paths_are_full_and_host_names_are_names() {
        let folder = std::env::temp_dir();
        let file = folder.join("cert.pem");
        let file = file.to_str().unwrap();
        let code = |path: &str, name: &str| CustomTls::new(path, file, name).err().map(|e| e.code);
        for good in ["a.test", " my-mac.tail1234.ts.net ", "xn--9n2bp8q.test", "mybox", "1.a.test"] {
            assert_eq!(code(file, good), None, "{good}");
        }
        for bad in [
            "", " ", "https://a.test", "a.test:443", "a.test/x", "*.a.test", "a..test", "a.test.", ".a.test", "-a.test",
            "a-.test", "a_b.test", "a b.test", "10.0.0.8", "::1", "[::1]", "a.0x7f", "7", "\u{ac00}.test", "a.test\r\nX: y",
            &"a".repeat(64), &"a.".repeat(130),
        ] {
            assert_eq!(code(file, bad), Some(ErrorCode::TlsHostNameInvalid), "{bad:?}");
        }
        let above = format!("{file}/../key.pem");
        let long = format!("{file}{}", "x".repeat(4096));
        for bad in ["", "cert.pem", "~/cert.pem", "./cert.pem", &above, &long, &format!("{file}\n{file}"), &format!("{file}\0")] {
            assert_eq!(code(bad, "a.test"), Some(ErrorCode::TlsPathInvalid), "{bad:?}");
        }
    }

    const ADDRESS: Ipv4Addr = Ipv4Addr::new(192, 168, 0, 5);

    #[test]
    fn a_certificate_is_for_one_address_and_kept_until_it_is_about_to_end() {
        let desk = Desk::new();
        let print = |address| desk.certificates.self_made(address).unwrap().fingerprint.unwrap();
        let first = print(ADDRESS);
        assert_eq!(first.len(), 32 * 3 - 1);
        assert!(first.split(':').all(|byte| byte.len() == 2 && u8::from_str_radix(byte, 16).is_ok()), "{first}");

        let der = fs::read(desk.dir.join("own/192.168.0.5.der")).unwrap();
        let (from, until) = validity(&der.clone().into()).unwrap();
        assert_eq!((until - from).whole_days(), 397);
        let cert = CertificateDer::from(der);
        let parsed = ParsedCertificate::try_from(&cert).unwrap();
        for (name, named) in [("192.168.0.5", true), ("192.168.0.6", false), ("localhost", false)] {
            assert_eq!(verify_server_name(&parsed, &name.try_into().unwrap()).is_ok(), named, "{name}");
        }

        desk.later(Duration::days(360));
        assert_eq!(print(ADDRESS), first);
        assert_ne!(print(Ipv4Addr::new(192, 168, 0, 6)), first);
        desk.later(Duration::days(10));
        let second = print(ADDRESS);
        assert_ne!(second, first);
        assert_eq!(print(ADDRESS), second);
        // A clock that was wrong is right again.
        desk.later(Duration::days(-300));
        assert_ne!(print(ADDRESS), second);
    }

    #[test]
    fn there_is_one_key_and_only_this_user_can_read_it() {
        let desk = Desk::new();
        let file = desk.dir.join("own").join(KEY_FILE);
        desk.certificates.self_made(ADDRESS).unwrap();
        let key = fs::read(&file).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!((mode(&file), mode(file.parent().unwrap())), (0o600, 0o700));
        }
        desk.later(Duration::days(400));
        desk.certificates.self_made(ADDRESS).unwrap();
        desk.certificates.self_made(Ipv4Addr::new(10, 0, 0, 8)).unwrap();
        assert_eq!(fs::read(&file).unwrap(), key);
        // Nothing half written stays behind.
        assert_eq!(fs::read_dir(desk.dir.join("own")).unwrap().count(), 3);
    }

    #[test]
    fn damaged_files_are_made_anew_and_a_certificate_of_another_key_is_not_used() {
        let desk = Desk::new();
        let print = || desk.certificates.self_made(ADDRESS).unwrap().fingerprint;
        let first = print();
        fs::write(desk.dir.join("own/192.168.0.5.der"), b"no certificate").unwrap();
        let second = print();
        assert_ne!(second, first);
        fs::write(desk.dir.join("own").join(KEY_FILE), b"no key").unwrap();
        assert_ne!(print(), second);
    }

    #[test]
    fn a_key_that_cannot_be_read_is_not_replaced() {
        let desk = Desk::new();
        let file = desk.dir.join("own").join(KEY_FILE);
        make_private_dir(&file).unwrap();
        assert_eq!(desk.certificates.self_made(ADDRESS).err().unwrap().code, ErrorCode::TlsFailed);
        assert!(file.is_dir());
    }

    #[test]
    fn without_a_folder_for_settings_there_is_no_key() {
        let error = Certificates::new(None).self_made(ADDRESS).err().unwrap();
        assert_eq!(error.code, ErrorCode::TlsFailed);
    }

    #[cfg(unix)]
    #[test]
    fn a_key_that_others_could_get_at_is_neither_used_nor_replaced() {
        use std::os::unix::fs::{symlink, PermissionsExt as _};
        let desk = Desk::new();
        let folder = desk.dir.join("own");
        let file = folder.join(KEY_FILE);
        // The host sees these words, so that is all there is in them.
        let refused = |path: &Path, why: &str| {
            let error = desk.certificates.self_made(ADDRESS).err().unwrap();
            assert_eq!(error.code, ErrorCode::TlsFailed);
            assert_eq!(error.message, format!("no certificate for this address: {} {why}", path.display()));
        };
        let set = |path: &Path, mode| fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        assert!(desk.certificates.self_made(ADDRESS).is_ok());
        let key = fs::read(&file).unwrap();
        for (path, mode, link) in
            [(&folder, 0o700, "is a link"), (&file, 0o600, "is a link, or not a file that can be read")]
        {
            for others in [0o040, 0o020, 0o004, 0o001] {
                set(path, mode | others);
                refused(path, "is open to other users");
            }
            set(path, mode);
            assert!(desk.certificates.self_made(ADDRESS).is_ok());
            let (found, me) = (fs::metadata(path).unwrap(), unsafe { libc::geteuid() });
            assert_eq!((exposed(&found, me), exposed(&found, me + 1)), (None, Some("belongs to another user")));

            let moved = path.with_extension("moved");
            fs::rename(path, &moved).unwrap();
            symlink(&moved, path).unwrap();
            refused(path, link);
            fs::remove_file(path).unwrap();
            fs::rename(&moved, path).unwrap();
        }
        assert_eq!(fs::read(&file).unwrap(), key);
    }

    /// A guest who trusts only this certificate.
    pub async fn encrypted_to(
        name: ServerName<'static>,
        cert: CertificateDer<'static>,
        port: u16,
    ) -> io::Result<tokio_rustls::client::TlsStream<tokio::net::TcpStream>> {
        let mut trusted = rustls::RootCertStore::empty();
        trusted.add(cert).unwrap();
        let provider = Arc::new(aws_lc_rs::default_provider());
        let config = rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().unwrap();
        let config = Arc::new(config.with_root_certificates(trusted).with_no_client_auth());
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
        tokio_rustls::TlsConnector::from(config).connect(name, tcp).await
    }
}
