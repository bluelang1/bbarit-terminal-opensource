//! What the app's own windows can ask for, and how sharing is tied into the app.
//!
//! Only `share_invite_create`, `share_invite_secret`, `share_common_create` and
//! `share_common_secret` answer with a token. The events go to every window of the app that
//! listens, popped-out terminals included, and never hold one; `share-request` goes to the main
//! window only. A web page in the browser panel cannot listen: Tauri lets a remote page do so
//! only through a capability with a `remote` entry, and there is none.

use super::assets::GuestPage;
use super::host::host_talk::{CommonInvitation, Gate};
use super::host::{
    CustomTlsCheck, ErrorCode, HostView, Invitation, NewGuest, News, Parts, PausedBy, Resume, Resumed, Secret, ShareError,
    ShareHost,
};
use super::foreground::TabShells;
use super::install::{self, InstallPlan};
use super::network::{private_addresses, PrivateAddress};
use super::registry::{Reach, Registry, COMMON_MAX, MAX_NAME_CHARS};
use super::source::PtyScreens;
use super::store::KvStore;
use super::talk::{HostChatItem, RequestsFrom};
use super::tls::{Certificates, CustomTls, PrivateTls};
use super::tunnel::{Launcher, Look, TunnelCheck};
use super::words::is_message_id;
use super::{HistoryItem, Queue, QueueHead, RefusedReason, RequestState, Status};
use crate::pty_backend::PtySelection;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter as _, Manager as _, State};

const MAX_ID_CHARS: usize = 128;
const MAX_TAB_NAME_CHARS: usize = 120;
const MAIN_WINDOW: &str = "main";

type Host<'a> = State<'a, Arc<ShareHost>>;

/// Called once, in the app's setup, before any terminal can start.
pub fn setup(app: &AppHandle, terminals: Arc<PtySelection>) {
    let registry = Registry::new();
    let started = registry.clone();
    terminals.on_terminal_started(move |id| {
        started.terminal_started(id);
    });

    let (assets, windows) = (app.clone(), app.clone());
    let exists = terminals.clone();
    // Beside config.json. Not in run/, whose permissions the PTY holder is strict about.
    let config = crate::config_file_path().ok();
    let dir = config.as_deref().and_then(std::path::Path::parent);
    // The key for HTTPS is kept in no other folder.
    let certificates = Certificates::new(dir);
    let launcher = Launcher::new(dir.map_or_else(std::env::temp_dir, Into::into));
    let host = ShareHost::new(
        registry,
        Parts {
            foreground: Arc::new(TabShells(terminals.clone())),
            look_every: Duration::from_secs(1),
            source: Arc::new(PtyScreens(terminals)),
            // Resolved first: right after the start of the app the terminals a holder kept are
            // not known yet, and would look as if they did not run.
            terminal_exists: Arc::new(move |id| exists.resolve().pid(id).is_ok()),
            page: Arc::new(move || {
                GuestPage::load(|path| assets.asset_resolver().get(path.into()).map(|file| file.bytes))
            }),
            store: Arc::new(KvStore),
            save_retry: Duration::from_secs(30),
            certificates,
            launcher,
            bind: Arc::new(|| Box::pin(super::server::bind())),
            bind_private: Arc::new(|address| Box::pin(super::server::bind_private(address))),
            private_addresses: Arc::new(private_addresses),
            tell: Box::new(move |news| {
                let _ = match news {
                    News::State(state) => windows.emit("share-state", state),
                    News::Notice(notice) => windows.emit("share-notice", notice),
                    // To one window, so that nothing is typed twice. A second answer is refused too.
                    News::Request(request) => windows.emit_to(MAIN_WINDOW, "share-request", request),
                    News::Withdrawn(gone) => windows.emit_to(MAIN_WINDOW, "share-request-withdrawn", gone),
                    News::Order(order) => windows.emit_to(MAIN_WINDOW, "share-request-order", order),
                    News::Typing(typing) => windows.emit("share-typing", typing),
                    News::Chat(chat) => windows.emit("share-chat", chat),
                    News::Nudge(nudge) => windows.emit_to(MAIN_WINDOW, "share-nudge", nudge),
                };
            }),
        },
    );
    app.manage(host.clone());
    tauri::async_runtime::spawn(host.work());
}

/// For every way the app can end, a relaunch for an update included.
pub fn close(app: &AppHandle) {
    if let Some(host) = app.try_state::<Arc<ShareHost>>() {
        host.close();
    }
}

#[tauri::command(async)]
pub fn share_state(host: Host<'_>) -> HostView {
    host.state()
}

#[tauri::command]
pub async fn share_invite_create(
    host: Host<'_>,
    terminal_id: String,
    tab_name: String,
    cli_type: String,
    guest_name: String,
    reach: String,
    private_address: Option<String>,
    private_tls: Option<String>,
    share_id: Option<String>,
) -> Result<Invitation, ShareError> {
    let new = NewGuest {
        terminal_id: id(terminal_id, "terminalId")?,
        tab_name: name(&tab_name, MAX_TAB_NAME_CHARS),
        cli_type: cli(cli_type)?,
        guest_name: some_name(&guest_name)?,
        reach: wanted_reach(&reach, private_address.as_deref(), private_tls.as_deref())?,
        only_into: share_id.map(|share_id| id(share_id, "shareId")).transpose()?,
    };
    host.invite(new).await
}

#[tauri::command(async)]
pub fn share_invite_secret(host: Host<'_>, invite_id: String) -> Result<Option<Secret>, ShareError> {
    Ok(host.secret(&id(invite_id, "inviteId")?))
}

#[tauri::command]
pub async fn share_invite_revoke(host: Host<'_>, invite_id: String) -> Result<(), ShareError> {
    host.revoke(&id(invite_id, "inviteId")?).await
}

#[tauri::command]
pub async fn share_resume(
    host: Host<'_>,
    share_id: String,
    tab_name: String,
    cli_type: String,
    reach: String,
    private_address: Option<String>,
    private_tls: Option<String>,
) -> Result<Resumed, ShareError> {
    let again = Resume {
        share_id: id(share_id, "shareId")?,
        tab_name: name(&tab_name, MAX_TAB_NAME_CHARS),
        cli_type: cli(cli_type)?,
        reach: wanted_reach(&reach, private_address.as_deref(), private_tls.as_deref())?,
    };
    host.resume(again).await
}

/// `agent_quit`: the window saw the agent quit. `agent_unknown`: no agent reports there, so the
/// window cannot tell. Every window is told of both with a notice.
#[tauri::command]
pub async fn share_pause(
    host: Host<'_>,
    share_id: String,
    agent_quit: Option<bool>,
    agent_unknown: Option<bool>,
) -> Result<(), ShareError> {
    let share_id = id(share_id, "shareId")?;
    if agent_quit == Some(true) {
        return host.pause_by(&share_id, PausedBy::AgentQuit).await;
    }
    if agent_unknown == Some(true) {
        return host.pause_by(&share_id, PausedBy::AgentUnknown).await;
    }
    host.pause(&share_id).await
}

#[tauri::command]
pub async fn share_end(host: Host<'_>, share_id: String) -> Result<(), ShareError> {
    host.end(&id(share_id, "shareId")?).await
}

#[tauri::command]
pub async fn share_end_for_terminal(host: Host<'_>, terminal_id: String) -> Result<bool, ShareError> {
    host.end_for_terminal(&id(terminal_id, "terminalId")?).await
}

/// `{ terminalId, status?, history? }`. The raw request, because named arguments cannot tell a
/// `status` of null (clear it) from one that is left out (keep it).
#[tauri::command(async)]
pub fn share_publish(host: Host<'_>, request: Request<'_>) -> Result<bool, ShareError> {
    let InvokeBody::Json(args) = request.body() else {
        return Err(invalid("the arguments are not JSON"));
    };
    let news = Published::parse(args)?;
    Ok(host.publish(&news.terminal_id, news.status, news.history))
}

#[tauri::command(async)]
pub fn share_set_host_name(host: Host<'_>, name: String) -> Result<(), ShareError> {
    host.set_host_name(some_name(&name)?);
    Ok(())
}

/// Refused unless the share is live and an agent is in front of the tab. `who`: `personal`, which
/// it is without a word, or `all`. Off takes back every request that waits.
#[tauri::command]
pub async fn share_allow_requests(
    host: Host<'_>,
    share_id: String,
    on: bool,
    who: Option<String>,
) -> Result<(), ShareError> {
    host.allow_requests(&id(share_id, "shareId")?, on, requests_from(who)?).await
}

fn requests_from(who: Option<String>) -> Result<RequestsFrom, ShareError> {
    let from = who.map(|word| RequestsFrom::deserialize(serde_json::Value::from(word))).transpose();
    Ok(from.map_err(|_| invalid("who is not personal or all"))?.unwrap_or_default())
}

#[tauri::command(async)]
pub fn share_allow_chat(host: Host<'_>, share_id: String, on: bool) -> Result<(), ShareError> {
    host.allow_chat(&id(share_id, "shareId")?, on)
}

/// Whether guests may call the host while the agent waits for an answer.
#[tauri::command(async)]
pub fn share_allow_nudge(host: Host<'_>, share_id: String, on: bool) -> Result<(), ShareError> {
    host.allow_nudge(&id(share_id, "shareId")?, on)
}

#[tauri::command]
pub async fn share_participant_mute(
    host: Host<'_>,
    share_id: String,
    participant_id: String,
    muted: bool,
) -> Result<(), ShareError> {
    host.mute(&id(share_id, "shareId")?, &id(participant_id, "participantId")?, muted).await
}

#[tauri::command]
pub async fn share_participant_kick(
    host: Host<'_>,
    share_id: String,
    participant_id: String,
) -> Result<(), ShareError> {
    host.kick(&id(share_id, "shareId")?, &id(participant_id, "participantId")?).await
}

/// Again: a new token. The one before stops working and its guests are cut.
#[tauri::command]
pub async fn share_common_create(
    host: Host<'_>,
    terminal_id: String,
    tab_name: String,
    cli_type: String,
    reach: String,
    max: Option<i64>,
    private_address: Option<String>,
    private_tls: Option<String>,
    share_id: Option<String>,
) -> Result<CommonInvitation, ShareError> {
    let new = NewGuest {
        terminal_id: id(terminal_id, "terminalId")?,
        tab_name: name(&tab_name, MAX_TAB_NAME_CHARS),
        cli_type: cli(cli_type)?,
        // They choose their own.
        guest_name: String::new(),
        reach: wanted_reach(&reach, private_address.as_deref(), private_tls.as_deref())?,
        only_into: share_id.map(|share_id| id(share_id, "shareId")).transpose()?,
    };
    host.create_common(new, max.map(common_max).transpose()?).await
}

#[tauri::command(async)]
pub fn share_common_secret(host: Host<'_>, share_id: String) -> Result<Option<Secret>, ShareError> {
    host.common_secret(&id(share_id, "shareId")?)
}

#[tauri::command]
pub async fn share_common_set_max(host: Host<'_>, share_id: String, max: i64) -> Result<(), ShareError> {
    host.set_common_max(&id(share_id, "shareId")?, common_max(max)?).await
}

#[tauri::command]
pub async fn share_common_off(host: Host<'_>, share_id: String) -> Result<(), ShareError> {
    host.end_common(&id(share_id, "shareId")?).await
}

/// False: too late, the guest was told already that nobody typed it. It must be dropped then.
#[tauri::command(async)]
pub fn share_request_ack(
    host: Host<'_>,
    request_id: String,
    accepted: bool,
    reason: Option<String>,
) -> Result<bool, ShareError> {
    let refused = refusal(accepted, reason)?;
    Ok(host.answer_request(&id(request_id, "requestId")?, refused))
}

/// The guest is told how it ended. The history that the window publishes may have no row of it.
#[tauri::command(async)]
pub fn share_request_done(
    host: Host<'_>,
    request_id: String,
    status: String,
    reason: Option<String>,
) -> Result<(), ShareError> {
    let sent = match status.as_str() {
        "sent" => true,
        "refused" => false,
        _ => return Err(invalid("status is not sent or refused")),
    };
    let refused = refusal(sent, reason)?;
    host.request_done(&id(request_id, "requestId")?, refused);
    Ok(())
}

/// The answer to a `share-request-order`: done, or why not. False: too late, the guest was told
/// already that nobody answered.
#[tauri::command(async)]
pub fn share_order_answer(
    host: Host<'_>,
    order_id: String,
    ok: bool,
    reason: Option<String>,
) -> Result<bool, ShareError> {
    let refused = refusal(ok, reason)?;
    Ok(host.answer_order(&id(order_id, "orderId")?, refused))
}

/// The requests that wait in this tab, in their order, and whether the author of the first one
/// could send it now. False when the tab is not shared.
#[tauri::command(async)]
pub fn share_queue_publish(
    host: Host<'_>,
    terminal_id: String,
    ids: Vec<String>,
    author_can_send: bool,
) -> Result<bool, ShareError> {
    let queue = queue(ids, author_can_send)?;
    Ok(host.publish_queue(&id(terminal_id, "terminalId")?, queue))
}

fn queue(ids: Vec<String>, author_can_send: bool) -> Result<Queue, ShareError> {
    /// More than all places of a line.
    const MAX_IDS: usize = 64;
    if ids.len() > MAX_IDS {
        return Err(invalid("there are too many ids"));
    }
    let ids: Vec<String> = ids.into_iter().map(|request| id(request, "ids")).collect::<Result<_, _>>()?;
    let head = ids.first().map(|first| QueueHead { reference: first.clone(), author_can_send });
    Ok(Queue { ids, head })
}

/// Once when the main window starts its line, before it takes a request: after a reload it knows
/// nothing of those it had taken, and their guests could send nothing until the slots end.
#[tauri::command(async)]
pub fn share_requests_reset(host: Host<'_>) {
    host.free_taken_requests();
}

/// Asked right before a guest's text is typed, and once more before Enter.
#[tauri::command]
pub async fn share_request_gate(host: Host<'_>, share_id: String, request_id: String) -> Result<Gate, ShareError> {
    Ok(host.request_gate(&id(share_id, "shareId")?, &id(request_id, "requestId")?).await)
}

/// The same for a text that the host has put into the line. It has no request here.
#[tauri::command]
pub async fn share_own_gate(host: Host<'_>, share_id: String) -> Result<Gate, ShareError> {
    Ok(host.own_gate(&id(share_id, "shareId")?).await)
}

#[tauri::command(async)]
pub fn share_chat_send(
    host: Host<'_>,
    share_id: String,
    room: String,
    participant_id: Option<String>,
    text: String,
) -> Result<HostChatItem, ShareError> {
    let to = addressee(&room, participant_id)?;
    host.chat(&id(share_id, "shareId")?, to.as_deref(), &text)
}

/// Answers with nothing: the change comes as `share-chat` with a `reaction`.
#[tauri::command(async)]
pub fn share_chat_react(
    host: Host<'_>,
    share_id: String,
    message_id: String,
    emoji: String,
    on: bool,
) -> Result<(), ShareError> {
    host.react(&id(share_id, "shareId")?, &id(message_id, "messageId")?, &emoji, on)
}

#[tauri::command(async)]
pub fn share_chat_list(host: Host<'_>, share_id: String) -> Result<Vec<HostChatItem>, ShareError> {
    host.chats(&id(share_id, "shareId")?)
}

fn common_max(max: i64) -> Result<usize, ShareError> {
    let max = usize::try_from(max).ok().filter(|max| COMMON_MAX.contains(max));
    max.ok_or_else(|| invalid("max is not from 2 to 50"))
}

/// `None` when it was accepted. A refusal without a reason: nobody types it.
fn refusal(accepted: bool, reason: Option<String>) -> Result<Option<RefusedReason>, ShareError> {
    let reason = reason.map(|word| RefusedReason::deserialize(serde_json::Value::from(word)));
    let reason = reason.transpose().map_err(|_| invalid("there is no such reason"))?;
    Ok((!accepted).then(|| reason.unwrap_or(RefusedReason::NoWriter)))
}

/// A message for one guest must never go to all of them, so nothing is guessed.
fn addressee(room: &str, participant_id: Option<String>) -> Result<Option<String>, ShareError> {
    match (room, participant_id) {
        ("all", None) => Ok(None),
        ("direct", Some(participant)) => id(participant, "participantId").map(Some),
        _ => Err(invalid("room is not all, or direct with a participantId")),
    }
}

/// `quick`: for looking again and again. It does not ask the login shell.
#[tauri::command]
pub async fn share_tunnel_check(host: Host<'_>, quick: Option<bool>) -> Result<TunnelCheck, ShareError> {
    let look = if quick == Some(true) { Look::Quick } else { Look::Thorough };
    Ok(host.check_tunnel(look).await)
}

/// What installs cloudflared here. Runs nothing: the window types it into a new terminal tab.
#[tauri::command(async)]
pub fn share_tunnel_install_plan(app: AppHandle) -> InstallPlan {
    install::plan(install_script(&app).as_deref())
}

/// The bundled script; in a debug build the one of the checkout it was built from. Tauri puts
/// what is bundled from `../` under `_up_`.
fn install_script(app: &AppHandle) -> Option<PathBuf> {
    const SCRIPT: &str = "scripts/install-cloudflared.sh";
    let bundled = app.path().resource_dir().ok().map(|dir| dir.join("_up_").join(SCRIPT));
    #[cfg(debug_assertions)]
    let source = Some(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/..")).join(SCRIPT));
    #[cfg(not(debug_assertions))]
    let source = None;
    [source, bundled].into_iter().flatten().find(|file| file.is_file())
}

/// The addresses a share with `reach: "private"` can use now, VPNs first.
/// Empty when the system does not answer in time: the dialog then offers nothing and a refresh,
/// and a lookup that hangs holds a blocking thread, not a worker of the runtime.
#[tauri::command]
pub async fn share_private_addresses() -> Vec<PrivateAddress> {
    let lookup = tokio::task::spawn_blocking(private_addresses);
    match tokio::time::timeout(ADDRESS_LIST_PATIENCE, lookup).await {
        Ok(Ok(found)) => found,
        _ => Vec::new(),
    }
}

const ADDRESS_LIST_PATIENCE: std::time::Duration = std::time::Duration::from_secs(2);

/// The files and the name for `privateTls: "custom"`. Never what is in the files.
#[tauri::command]
pub async fn share_custom_tls_get(host: Host<'_>) -> Result<Option<CustomTls>, ShareError> {
    host.custom_tls().await
}

/// Changes nothing. Every fault has a code of its own, see [`ErrorCode`].
#[tauri::command]
pub async fn share_custom_tls_check(
    host: Host<'_>,
    cert_path: String,
    key_path: String,
    host_name: String,
) -> Result<CustomTlsCheck, ShareError> {
    host.check_custom_tls(CustomTls::new(&cert_path, &key_path, &host_name)?).await
}

/// Checks them too, and keeps them only when they are fine. A share that is live at a
/// private address keeps the certificate and the link it has until it is paused or ended. Until
/// then another tab cannot be shared there with a certificate of one's own (`tlsEarlierInUse`).
#[tauri::command]
pub async fn share_custom_tls_set(
    host: Host<'_>,
    cert_path: String,
    key_path: String,
    host_name: String,
) -> Result<CustomTlsCheck, ShareError> {
    host.set_custom_tls(CustomTls::new(&cert_path, &key_path, &host_name)?).await
}

#[tauri::command]
pub async fn share_custom_tls_clear(host: Host<'_>) -> Result<(), ShareError> {
    host.clear_custom_tls().await
}

/// Nothing is guessed: a missing or misspelt way must never open a share wider than asked. The
/// host checks whether this computer has the address. The other two arguments are for `private`.
fn wanted_reach(reach: &str, address: Option<&str>, tls: Option<&str>) -> Result<Reach, ShareError> {
    match reach {
        "tunnel" => Ok(Reach::Tunnel),
        "local" => Ok(Reach::Local),
        "private" => {
            let address = address.and_then(|text| text.parse().ok());
            let address = address.ok_or_else(|| invalid("privateAddress is not an IPv4 address"))?;
            let tls = tls.and_then(PrivateTls::named).ok_or_else(|| invalid("privateTls is not off, self or custom"))?;
            Ok(Reach::Private(address, tls))
        }
        _ => Err(invalid("reach is not tunnel, private or local")),
    }
}

/// Empty means a shell, which the host refuses with a better message.
fn cli(cli_type: String) -> Result<String, ShareError> {
    if cli_type.trim().is_empty() {
        return Ok(cli_type);
    }
    id(cli_type, "cliType")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Published {
    terminal_id: String,
    #[serde(default, deserialize_with = "given")]
    status: Option<Option<Status>>,
    #[serde(default, deserialize_with = "known_items")]
    history: Option<Vec<HistoryItem>>,
}

/// An item whose status or reason we do not know is left out, and so is one with a reason that
/// was not refused: guests must not read it wrong. The same for a `from` that is no guest's id,
/// and for one of the host that has anything only guests' items have. Any other fault refuses the
/// whole list.
fn known_items<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Vec<HistoryItem>>, D::Error> {
    let Some(items) = Option::<Vec<serde_json::Value>>::deserialize(value)? else {
        return Ok(None);
    };
    let known = items.into_iter().filter(|item| {
        let (status, reason) = (&item["status"], &item["reason"]);
        let status_known = !status.is_string() || RequestState::deserialize(status).is_ok();
        let reason_known = !reason.is_string() || (RefusedReason::deserialize(reason).is_ok() && status == "refused");
        let from_known = item["from"].as_str().is_none_or(|id| is_message_id(id) && id.len() <= 32 && id != "host");
        // One of the host's own that was sent says nothing of it. One that waits in the line does.
        let guests_only = ["from", "common"].iter().any(|key| !item[*key].is_null()) || status == "sent";
        status_known && reason_known && from_known && !(item["host"] == true && guests_only)
    });
    known.map(HistoryItem::deserialize).collect::<Result<_, _>>().map(Some).map_err(D::Error::custom)
}

impl Published {
    fn parse(args: &serde_json::Value) -> Result<Self, ShareError> {
        // Serde's message could quote a request from the history.
        let mut news = Self::deserialize(args).map_err(|_| invalid("status or history has a wrong shape"))?;
        news.terminal_id = id(news.terminal_id, "terminalId")?;
        Ok(news)
    }
}

/// Only runs for a field that is there, so null becomes `Some(None)`.
fn given<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Option<Status>>, D::Error> {
    Option::deserialize(value).map(Some)
}

fn invalid(message: impl Into<String>) -> ShareError {
    ShareError::new(ErrorCode::Invalid, message)
}

/// Ids are short words of the app's making.
fn id(id: String, what: &str) -> Result<String, ShareError> {
    let ok = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':');
    if id.is_empty() || id.len() > MAX_ID_CHARS || !id.chars().all(ok) {
        return Err(invalid(format!("{what} is not an id")));
    }
    Ok(id)
}

/// One line of at most `max` characters, without anything that could make it read differently
/// from what it is.
fn name(text: &str, max: usize) -> String {
    let turns_text = |c: char| matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let clean: String = text.chars().filter(|c| !c.is_control() && !turns_text(*c)).collect();
    clean.trim().chars().take(max).collect::<String>().trim_end().to_string()
}

/// After a kick only people who were there before get in with the common token. `open: true` lets
/// new ones in again, and so does a new token.
#[tauri::command]
pub async fn share_common_open(host: Host<'_>, share_id: String, open: bool) -> Result<(), ShareError> {
    host.set_common_open(&id(share_id, "shareId")?, open).await
}

/// Of a guest or the host, so without what makes two names look the same.
fn some_name(text: &str) -> Result<String, ShareError> {
    let name = name(&super::words::without_hidden(text), MAX_NAME_CHARS);
    if name.is_empty() {
        return Err(invalid("the name is empty"));
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::super::StatusKind;
    use super::*;
    use serde_json::json;

    /// The other ways to ask the app for something: the local bridge, the MCP server, and the
    /// commands of bbarit-ctl, which are also those a remote secretary can be allowed.
    #[test]
    fn no_other_way_in_knows_the_share_commands() {
        for (file, text) in [
            ("browser_bridge.rs", include_str!("../browser_bridge.rs")),
            ("mcp-octo-server.mjs", include_str!("../../../scripts/mcp-octo-server.mjs")),
            ("bbarit-ctl.mjs", include_str!("../../../scripts/bbarit-ctl.mjs")),
            ("gatewayUiCommands.ts", include_str!("../../../src/gatewayUiCommands.ts")),
        ] {
            for prefix in ["share_", "'share.", "\"share."] {
                assert!(!text.contains(prefix), "{file} has {prefix}");
            }
        }
    }

    #[test]
    fn the_line_for_the_guests_has_at_most_64_ids_and_its_head_is_the_first() {
        let ids = |count: usize| (0..count).map(|i| format!("rq{i}")).collect::<Vec<_>>();
        for can_send in [true, false] {
            let line = queue(ids(64), can_send).unwrap();
            assert_eq!(line, Queue { ids: ids(64), head: Some(QueueHead { reference: "rq0".into(), author_can_send: can_send }) });
        }
        assert_eq!(queue(Vec::new(), true).unwrap(), Queue { ids: Vec::new(), head: None });
        assert_eq!(queue(ids(65), true).unwrap_err().code, ErrorCode::Invalid);
        for bad in [String::new(), "a b".into(), "<b>".into(), "x".repeat(MAX_ID_CHARS + 1)] {
            let error = queue(vec!["rq0".into(), bad.clone()], true).unwrap_err();
            assert_eq!(error.code, ErrorCode::Invalid, "{bad}");
        }
    }

    #[test]
    fn every_command_is_registered() {
        let main = include_str!("../main.rs");
        let commands = include_str!("commands.rs").lines().filter_map(|line| {
            let line = line.strip_prefix("pub async fn ").or_else(|| line.strip_prefix("pub fn "))?;
            line.starts_with("share_").then(|| line.split('(').next().unwrap())
        });
        let missing: Vec<_> = commands.filter(|c| !main.contains(&format!("share::commands::{c},"))).collect();
        assert!(missing.is_empty(), "{missing:?}");
    }

    #[test]
    fn answers_and_rooms_are_named_and_nothing_is_guessed() {
        let some = |word: &str| Some(word.to_string());
        assert_eq!(refusal(true, None).unwrap(), None);
        assert_eq!(refusal(false, None).unwrap(), Some(RefusedReason::NoWriter));
        assert_eq!(refusal(false, some("queue-full")).unwrap(), Some(RefusedReason::QueueFull));
        for accepted in [true, false] {
            assert_eq!(refusal(accepted, some("because")).unwrap_err().code, ErrorCode::Invalid);
        }

        assert_eq!(addressee("all", None).unwrap(), None);
        assert_eq!(addressee("direct", some("p1")).unwrap(), some("p1"));
        for (room, to) in [("all", some("p1")), ("direct", None), ("direct", some("")), ("", None), ("host", some("p1"))] {
            assert_eq!(addressee(room, to).unwrap_err().code, ErrorCode::Invalid, "{room}");
        }

        assert_eq!((common_max(2).unwrap(), common_max(50).unwrap()), (2, 50));
        for bad in [i64::MIN, -1, 0, 1, 51, i64::MAX] {
            assert_eq!(common_max(bad).unwrap_err().code, ErrorCode::Invalid);
        }
    }

    #[test]
    fn a_history_item_we_cannot_read_right_is_not_passed_on() {
        let item = |id: &str, more: serde_json::Value| {
            let mut item = json!({ "id": id, "at": 1, "name": "Mina", "host": false, "text": "run it" });
            item.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            item
        };
        let parse = |items: Vec<serde_json::Value>| Published::parse(&json!({ "terminalId": "t1", "history": items }));
        let news = parse(vec![
            item("old", json!({})),
            item("queued", json!({ "status": "queued", "from": "p1", "common": true })),
            item("refused", json!({ "status": "refused", "reason": "queue-full" })),
            item("x1", json!({ "status": "lost" })),
            item("x2", json!({ "status": "refused", "reason": "because" })),
            item("x3", json!({ "status": "sent", "reason": "queue-full" })),
            item("x4", json!({ "reason": "queue-full" })),
            item("host", json!({ "host": true, "automatic": true })),
            item("x5", json!({ "from": "host" })),
            item("x6", json!({ "from": "p".repeat(33) })),
            item("x7", json!({ "from": "p 1" })),
            item("x8", json!({ "host": true, "from": "p1" })),
            item("x9", json!({ "host": true, "common": true })),
            item("x10", json!({ "host": true, "status": "sent" })),
            item("x11", json!({ "host": true, "status": "queued", "from": "p1" })),
            item("host-queued", json!({ "host": true, "status": "queued" })),
            item("host-refused", json!({ "host": true, "status": "refused", "reason": "cancelled" })),
        ]);
        let ids: Vec<_> = news.unwrap().history.unwrap().into_iter().map(|i| i.id).collect();
        assert_eq!(ids, ["old", "queued", "refused", "host", "host-queued", "host-refused"]);

        let who = |word: &str| requests_from(Some(word.into())).map_err(|e| e.code);
        assert_eq!(requests_from(None).unwrap(), RequestsFrom::Personal);
        assert_eq!((who("personal"), who("all")), (Ok(RequestsFrom::Personal), Ok(RequestsFrom::All)));
        for bad in ["", "All", "common"] {
            assert_eq!(who(bad), Err(ErrorCode::Invalid), "{bad}");
        }
        for bad in [json!({ "status": 1 }), json!({ "from": 1 }), json!({ "at": "now" })] {
            let error = parse(vec![item("bad", bad)]).err().unwrap();
            assert_eq!(error.code, ErrorCode::Invalid);
            assert!(!error.message.contains("run it"));
        }
    }

    /// The events hold guest names and go to all webviews that listen.
    #[test]
    fn no_remote_page_can_listen_to_events() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
        let files: Vec<_> = std::fs::read_dir(dir).unwrap().map(|file| file.unwrap().path()).collect();
        assert!(!files.is_empty());
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            assert!(!text.contains("\"remote\""), "{} lets a remote page in", file.display());
        }
    }

    #[test]
    fn ids_are_short_ascii_words() {
        for good in ["t1", "1766567890123", "term-3f_2.a:b", &"x".repeat(128)] {
            assert_eq!(id(good.into(), "terminalId").unwrap(), good);
        }
        for bad in ["", "a b", "a/b", "a\n", "é", "' OR 1", &"x".repeat(129)] {
            let error = id(bad.into(), "terminalId").unwrap_err();
            assert_eq!(error.code, ErrorCode::Invalid);
            assert!(!error.message.contains(' ') || error.message == "terminalId is not an id");
        }
    }

    #[test]
    fn the_way_is_named_and_nothing_is_guessed() {
        let private = |tls| Reach::Private("100.64.0.7".parse().unwrap(), tls);
        for (reach, address, tls, expected) in [
            ("tunnel", None, None, Reach::Tunnel),
            ("local", Some("100.64.0.7"), Some("self"), Reach::Local),
            ("private", Some("100.64.0.7"), Some("off"), private(PrivateTls::Off)),
            ("private", Some("100.64.0.7"), Some("self"), private(PrivateTls::SelfMade)),
            ("private", Some("100.64.0.7"), Some("custom"), private(PrivateTls::Custom)),
        ] {
            assert_eq!(wanted_reach(reach, address, tls).unwrap(), expected, "{reach:?} {tls:?}");
        }
        for (reach, address, tls) in [
            ("", None, None),
            ("", Some("100.64.0.7"), Some("off")),
            ("Private", Some("100.64.0.7"), Some("off")),
            ("private", None, Some("off")),
            ("private", Some(""), Some("off")),
            ("private", Some("100.64.0.7:80"), Some("off")),
            ("private", Some("::1"), Some("off")),
            ("private", Some("my-computer.local"), Some("off")),
            ("private", Some("100.64.0.7"), None),
            ("private", Some("100.64.0.7"), Some("")),
            ("private", Some("100.64.0.7"), Some("Self")),
            ("private", Some("100.64.0.7"), Some("true")),
        ] {
            let error = wanted_reach(reach, address, tls).unwrap_err();
            assert_eq!(error.code, ErrorCode::Invalid, "{reach:?} {address:?} {tls:?}");
        }
    }

    #[test]
    fn names_lose_control_characters_and_their_tail() {
        assert_eq!(name("  Mi\u{1b}[2Jna\r\n ", 60), "Mi[2Jna");
        assert_eq!(name("a\u{202e}b\u{2066}", 60), "ab");
        assert_eq!(name("민수와 지영", 4), "민수와");
        assert_eq!(some_name(&"가".repeat(100)).unwrap().chars().count(), MAX_NAME_CHARS);
        for empty in ["", "  ", "\u{7}\n"] {
            assert_eq!(some_name(empty).unwrap_err().code, ErrorCode::Invalid);
        }
    }

    #[test]
    fn publish_tells_a_null_status_from_none_at_all() {
        let parse = |args| Published::parse(&args);
        let kept = parse(json!({ "terminalId": "t1" })).unwrap();
        assert!(kept.status.is_none() && kept.history.is_none());
        let cleared = parse(json!({ "terminalId": "t1", "status": null, "history": [] })).unwrap();
        assert_eq!((cleared.status, cleared.history), (Some(None), Some(vec![])));
        let set = parse(json!({ "terminalId": "t1", "status": { "state": "working" } })).unwrap();
        assert_eq!(set.status, Some(Some(Status { state: StatusKind::Working, kind: None })));

        for bad in [
            json!({}),
            json!({ "terminalId": "a b" }),
            json!({ "terminalId": "t1", "status": { "state": "private words" } }),
            json!({ "terminalId": "t1", "history": [{ "text": "private words" }] }),
        ] {
            let error = parse(bad).err().unwrap();
            assert_eq!(error.code, ErrorCode::Invalid);
            assert!(!error.message.contains("private words"));
        }
    }
}
