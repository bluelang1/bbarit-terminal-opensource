//! Where shares survive a restart of the app: one entry of the kv store, holding token hashes
//! and never a token.

use super::registry::{KickedKeys, Share};
use super::tls::CustomTls;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use surrealdb::{Connection, Surreal};

/// Only this module touches the entry: the kv commands refuse it for the app's windows
/// (`bridge_guard::refuse_host_only_kv_key`), and the bridges for everybody else.
pub const KV_KEY: &str = "octo-share-registry";

const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
struct Saved {
    v: u32,
    shares: Vec<Share>,
    /// Read by [`decode_custom_tls`], so that no fault in it costs the invites.
    #[serde(rename = "customTls", skip_deserializing, skip_serializing_if = "Option::is_none")]
    custom_tls: Option<CustomTls>,
    /// By share id. Read by [`decode_host_paused`], for the same reason.
    #[serde(rename = "hostPaused", skip_deserializing, skip_serializing_if = "Vec::is_empty")]
    host_paused: Vec<String>,
}

/// Same shares, same text, whatever their order. Revoked invites are left out, and so are shares
/// nobody could use any more: what is not saved cannot come back. `host_paused`: the ids of those
/// their host paused, which only decides what is said about them.
pub fn encode(shares: Vec<Share>, custom_tls: Option<CustomTls>, mut host_paused: Vec<String>) -> String {
    let mut shares = usable(shares);
    shares.sort_by(|a, b| a.share_id.cmp(&b.share_id));
    host_paused.retain(|id| shares.iter().any(|s| s.share_id == *id));
    host_paused.sort();
    serde_json::to_string(&Saved { v: VERSION, shares, custom_tls, host_paused }).unwrap_or_default()
}

/// Which shares their host had paused. Empty for an entry of an older version.
pub fn decode_host_paused(text: &str) -> Vec<String> {
    let saved = serde_json::from_str::<serde_json::Value>(text).unwrap_or_default();
    let ids = saved["hostPaused"].as_array().filter(|_| saved["v"] == VERSION);
    ids.into_iter().flatten().filter_map(|id| id.as_str()).map(str::to_string).collect()
}

/// Where the host's own certificate is, `None` also when that cannot be read.
pub fn decode_custom_tls(text: &str) -> Option<CustomTls> {
    let mut saved = serde_json::from_str::<serde_json::Value>(text).ok()?;
    (saved["v"] == VERSION).then(|| serde_json::from_value(saved["customTls"].take()).ok())?
}

/// An entry that cannot be read counts as empty: the guests need new invites then.
pub fn decode(text: &str) -> Vec<Share> {
    let saved = serde_json::from_str(text).map(without_lost_kicks).and_then(serde_json::from_value::<Saved>);
    match saved {
        Ok(saved) if saved.v == VERSION => usable(saved.shares),
        _ => {
            crate::safe_eprintln!("[share] the saved invites cannot be read; starting without them");
            Vec::new()
        }
    }
}

/// Where it cannot be read who was thrown out, the common token goes: it would let them in again.
/// The personal invites stay.
fn without_lost_kicks(mut saved: serde_json::Value) -> serde_json::Value {
    let shares = saved.get_mut("shares").and_then(|shares| shares.as_array_mut());
    for share in shares.into_iter().flatten().filter_map(|share| share.as_object_mut()) {
        let lost = |kicked: &serde_json::Value| KickedKeys::deserialize(kicked).is_err();
        if share.get("kicked").is_some_and(lost) {
            share.remove("kicked");
            share.remove("common");
        }
    }
    saved
}

fn usable(mut shares: Vec<Share>) -> Vec<Share> {
    for share in &mut shares {
        share.invites.retain(|i| i.revoked_at.is_none());
    }
    shares.retain(|s| !s.invites.is_empty() || s.common.is_some());
    shares
}

pub trait Store: Send + Sync + 'static {
    /// `None` when nothing was saved yet.
    fn load(&self) -> BoxFuture<'_, Result<Option<String>, String>>;
    fn save(&self, text: String) -> BoxFuture<'_, Result<(), String>>;
}

/// The app's own database.
pub struct KvStore;

impl Store for KvStore {
    fn load(&self) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async { load_from(&*crate::kv_ensure_schema().await?).await })
    }

    fn save(&self, text: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { save_to(&*crate::kv_ensure_schema().await?, text).await })
    }
}

async fn load_from<C: Connection>(db: &Surreal<C>) -> Result<Option<String>, String> {
    let mut result = db
        .query("SELECT `value` FROM `kv_store` WHERE `key` = $key LIMIT 1")
        .bind(("key", KV_KEY))
        .await
        .map_err(|e| format!("reading the saved invites: {e}"))?;
    let rows: Vec<serde_json::Value> =
        result.take(0).map_err(|e| format!("reading the saved invites: {e}"))?;
    Ok(rows.first().and_then(|r| r["value"].as_str()).map(str::to_string))
}

/// In one transaction, so a crash leaves the old entry or the new one.
async fn save_to<C: Connection>(db: &Surreal<C>, text: String) -> Result<(), String> {
    db.query(
        "BEGIN;
         DELETE `kv_store` WHERE `key` = $key;
         CREATE `kv_store` CONTENT { `key`: $key, `value`: $value, updated_at: <string> time::now() };
         COMMIT;",
    )
    .bind(("key", KV_KEY))
    .bind(("value", text))
    .await
    .and_then(|r| r.check())
    .map(|_| ())
    .map_err(|e| format!("saving the invites: {e}"))
}

#[cfg(test)]
mod tests {
    use super::super::registry::{NewShare, Reach, Registry};
    use super::super::tls::PrivateTls;
    use super::*;
    use surrealdb::engine::local::SurrealKv;

    fn invite(registry: &Registry, terminal_id: &str) -> super::super::registry::NewInvite {
        let new =
            NewShare { terminal_id, tab_name: "api", cli_type: "claude", guest_name: "Mina", reach: Reach::Tunnel };
        registry.create(new).unwrap()
    }

    #[test]
    fn the_common_token_is_saved_as_a_hash_and_costs_no_invite() {
        let registry = Registry::new();
        invite(&registry, "t1");
        let new =
            NewShare { terminal_id: "t1", tab_name: "api", cli_type: "claude", guest_name: "", reach: Reach::Tunnel };
        let (_, token) = registry.create_common(new, Some(5)).unwrap();
        let text = encode(registry.stored(), None, Vec::new());
        assert!(!text.contains(token.expose()) && !text.contains("bbg_"));
        let saved = serde_json::from_str::<serde_json::Value>(&text).unwrap();
        assert_eq!(saved["shares"][0]["common"]["max"], 5);
        let back = decode(&text).remove(0);
        assert!(back.common.is_some() && back.invites.len() == 1);

        // An older version saved neither, and what cannot be read counts as not there.
        let mut older = saved.clone();
        let share = older["shares"][0].as_object_mut().unwrap();
        share.remove("common");
        share.remove("kicked");
        let mut odd = saved;
        odd["shares"][0]["common"] = "x".into();
        for text in [older.to_string(), odd.to_string()] {
            let back = decode(&text).remove(0);
            assert!(back.common.is_none() && back.invites.len() == 1, "{text}");
        }
    }

    #[test]
    fn the_reach_is_saved_and_never_read_as_a_wider_one() {
        let registry = Registry::new();
        invite(&registry, "t1");
        let share = registry.stored().remove(0);
        let private = |tls| Reach::Private("100.64.0.7".parse().unwrap(), tls);
        for (reach, word, address, tls, local_only) in [
            (Reach::Tunnel, "tunnel", None, None, false),
            (private(PrivateTls::Off), "private", Some("100.64.0.7"), Some("off"), true),
            (private(PrivateTls::SelfMade), "private", Some("100.64.0.7"), Some("self"), true),
            (Reach::Local, "local", None, None, true),
        ] {
            let text = encode(vec![Share { reach, ..share.clone() }], None, Vec::new());
            assert!(decode_custom_tls(&text).is_none() && !text.contains("customTls"));
            assert!(decode_host_paused(&text).is_empty() && !text.contains("hostPaused"));
            let saved = &serde_json::from_str::<serde_json::Value>(&text).unwrap()["shares"][0];
            assert_eq!(saved["reach"], word);
            assert_eq!((saved["privateAddress"].as_str(), saved["privateTls"].as_str()), (address, tls));
            // For older versions of the app, which open whatever is not local to the internet.
            assert_eq!(saved["localOnly"], local_only);
            assert_eq!(decode(&text)[0].reach, reach);
        }

        let mut saved = serde_json::to_value(&share).unwrap();
        for (reach, address, tls, local_only, expected) in [
            // Saved by an older version.
            (None, None, None, Some(true), Reach::Local),
            (None, None, None, Some(false), Reach::Tunnel),
            (None, None, None, None, Reach::Tunnel),
            (Some("private"), Some("100.64.0.7"), None, Some(true), private(PrivateTls::Off)),
            (Some("private"), None, Some("off"), Some(false), Reach::Local),
            (Some("private"), Some("nowhere"), Some("off"), Some(false), Reach::Local),
            // Never without HTTPS because the word for it is not known.
            (Some("private"), Some("100.64.0.7"), Some("better"), Some(false), Reach::Local),
            (Some("satellite"), Some("100.64.0.7"), None, Some(false), Reach::Local),
        ] {
            let share = saved.as_object_mut().unwrap();
            for (key, value) in [
                ("reach", reach.into()),
                ("privateAddress", address.into()),
                ("privateTls", tls.into()),
                ("localOnly", local_only.into()),
            ] {
                let value: serde_json::Value = value;
                if value.is_null() { share.remove(key) } else { share.insert(key.into(), value) };
            }
            let text = serde_json::json!({ "v": VERSION, "shares": [share] }).to_string();
            let shares = decode(&text);
            assert_eq!(shares.first().map(|s| s.reach), Some(expected), "{reach:?} {address:?} {local_only:?}");
        }
    }

    #[test]
    fn a_fault_in_the_own_certificate_does_not_cost_the_invites() {
        let registry = Registry::new();
        invite(&registry, "t1");
        let own = CustomTls { cert_path: "/a/cert.pem".into(), key_path: "/a/key.pem".into(), host_name: "a.test".into() };
        let text = encode(registry.stored(), Some(own.clone()), Vec::new());
        assert_eq!((decode_custom_tls(&text), decode(&text).len()), (Some(own), 1));
        let broken = text.replace("\"certPath\"", "\"path\"");
        assert_eq!((decode_custom_tls(&broken), decode(&broken).len()), (None, 1));
        assert_eq!(decode_custom_tls("no json"), None);
    }

    #[test]
    fn it_is_known_which_shares_the_host_paused_and_a_fault_there_costs_nothing() {
        let registry = Registry::new();
        let ids = ["t1", "t2"].map(|id| invite(&registry, id).share_id);
        let text = encode(registry.stored(), None, vec!["gone".into(), ids[1].clone()]);
        assert_eq!((decode_host_paused(&text), decode(&text).len()), (vec![ids[1].clone()], 2));
        let list = format!("[\"{}\"]", ids[1]);
        for (broken, left) in [("7", 0), ("[7]", 0), ("[7,\"x\"]", 1)] {
            let text = text.replace(&list, broken);
            assert_eq!((decode_host_paused(&text).len(), decode(&text).len()), (left, 2), "{broken}");
        }
        // Saved by an older version, or a newer one, or not readable.
        let old = encode(registry.stored(), None, Vec::new());
        assert_eq!((decode_host_paused(&old).len(), decode(&old).len()), (0, 2));
        assert!(decode_host_paused(&text.replace("\"v\":1", "\"v\":2")).is_empty());
        assert!(decode_host_paused("no json").is_empty());
    }

    #[test]
    fn a_saved_share_comes_back_paused_with_working_tokens() {
        let before = Registry::new();
        let (kept, revoked) = (invite(&before, "t1"), invite(&before, "t1"));
        let ended = invite(&before, "t2");
        let empty = invite(&before, "t3");
        assert!(before.revoke(&revoked.share_id, &revoked.invite_id));
        assert!(before.revoke(&empty.share_id, &empty.invite_id));
        assert!(before.end(&ended.share_id));
        let text = encode(before.stored(), None, Vec::new());
        for invite in [&kept, &revoked, &ended, &empty] {
            assert!(!text.contains(invite.token.expose()));
        }
        assert_eq!(text, encode(before.stored(), None, Vec::new()));

        let after = Registry::new();
        after.load(decode(&text));
        let states = after.states();
        assert_eq!(states.len(), 1, "{states:?}");
        assert!(states[0].paused);
        assert_eq!(states[0].invites.len(), 1, "the revoked one is gone for good");
        assert!(after.token(&kept.invite_id).is_none(), "only the hash was saved");
        assert!(after.resume(&kept.share_id));
        assert!(after.authenticate(&kept.share_id, kept.token.expose()).is_ok());
        assert!(after.authenticate(&kept.share_id, revoked.token.expose()).is_err());
    }

    #[test]
    fn unreadable_entries_are_empty_ones() {
        for text in ["", "nonsense", "{}", r#"{"v":2,"shares":[]}"#, r#"{"v":1,"shares":[{}]}"#] {
            assert!(decode(text).is_empty(), "{text}");
        }
    }

    #[tokio::test]
    async fn the_database_keeps_one_entry() {
        let dir = std::env::temp_dir().join(format!("bbarit-share-store-{}", uuid::Uuid::new_v4()));
        let db = Surreal::new::<SurrealKv>(dir.as_path()).await.unwrap();
        db.use_ns("octo").use_db("orchestra").await.unwrap();
        db.query(crate::KV_SCHEMA_SQL).await.unwrap().check().unwrap();

        assert_eq!(load_from(&db).await.unwrap(), None);
        for text in ["first", "second"] {
            save_to(&db, text.into()).await.unwrap();
            assert_eq!(load_from(&db).await.unwrap().as_deref(), Some(text));
        }
        let mut result = db.query("SELECT `key` FROM `kv_store`").await.unwrap();
        let rows: Vec<serde_json::Value> = result.take(0).unwrap();
        assert_eq!(rows, [serde_json::json!({ "key": KV_KEY })]);

        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }
}
