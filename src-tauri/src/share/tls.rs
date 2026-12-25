//! HTTPS for the share server's listeners at private addresses.
//!
//! The app keeps one private key and signs a certificate for each address with it. Nobody vouches
//! for such a certificate: it encrypts, but a guest knows whose it is only by comparing its
//! fingerprint with what the host reads out.
//!
//! The key stays in its file and in memory. No command, event or log line holds it.

use super::host::{ErrorCode, ShareError};
use rand::RngCore as _;
use rcgen::{CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, SanType, SerialNumber};
use rustls::client::verify_server_name;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::server::ParsedCertificate;
use rustls::sign::{CertifiedKey, SingleCertAndKey};
use rustls::ServerConfig;
use sha2::{Digest as _, Sha256};
use std::fs;
use std::io::{self, Read as _, Write as _};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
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
}

impl PrivateTls {
    const ALL: [Self; 2] = [Self::Off, Self::SelfMade];

    /// The word the app's windows know it by.
    pub fn name(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::SelfMade => "self",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tls| tls.name() == name)
    }
}

/// What a listener shows its guests.
#[derive(Clone)]
pub struct Identity {
    pub config: Arc<ServerConfig>,
    /// SHA-256 of the certificate, for a certificate nobody vouches for.
    pub fingerprint: Option<String>,
}

/// Where the certificates come from. Everything here may block.
#[derive(Clone)]
pub struct Certificates {
    dir: PathBuf,
    now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>,
}

impl Certificates {
    pub fn new(config_dir: &Path) -> Self {
        Self::with(config_dir.join(FOLDER), Arc::new(OffsetDateTime::now_utc))
    }

    pub fn with(dir: PathBuf, now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>) -> Self {
        Self { dir, now }
    }

    /// The certificate for this address, the same one as last time while it is good. The key is
    /// the same for all of them.
    pub fn self_made(&self, address: Ipv4Addr) -> Result<Identity, ShareError> {
        self.make(address)
            .map_err(|e| ShareError::new(ErrorCode::TlsFailed, format!("no certificate for this address: {e}")))
    }

    fn make(&self, address: Ipv4Addr) -> Result<Identity, String> {
        let text = |e: io::Error| e.to_string();
        make_private_dir(&self.dir).map_err(text)?;
        let key = self.key()?;
        let (file, now) = (self.dir.join(format!("{address}.der")), (self.now)());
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
        let fingerprint = Some(fingerprint(certified.end_entity_cert().map_err(|e| e.to_string())?));
        Ok(Identity { config: config(certified)?, fingerprint })
    }

    fn key(&self) -> Result<KeyPair, String> {
        let file = self.dir.join(KEY_FILE);
        // Only a missing or damaged one is replaced. One that cannot be read may be fine.
        if file.try_exists().map_err(|e| e.to_string())? {
            match KeyPair::try_from(read_file(&file)?) {
                Ok(key) => return Ok(key),
                Err(_) => crate::safe_eprintln!("[share] the key for HTTPS is damaged; making a new one"),
            }
        }
        let key = KeyPair::generate().map_err(|e| e.to_string())?;
        save_private(&file, key.serialized_der()).map_err(|e| e.to_string())?;
        Ok(key)
    }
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
        fs::create_dir_all(&file).unwrap();
        assert_eq!(desk.certificates.self_made(ADDRESS).err().unwrap().code, ErrorCode::TlsFailed);
        assert!(file.is_dir());
    }
}
