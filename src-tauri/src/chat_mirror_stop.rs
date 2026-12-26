//! Discord and Slack channels whose mirror was stopped with the Stop button
//! (src/terminal/chatMirror.ts), until the app starts again. Kept in this process and nowhere else:
//! reloading the page does not lose a stop, ending the app does. There is no command to remove one.

use std::collections::BTreeSet;
use std::sync::Mutex;

static STOPPED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

#[tauri::command(async)]
pub fn chat_mirror_stop(service: String, channel_id: String) -> Result<(), String> {
    STOPPED.lock().map_err(|e| e.to_string())?.insert(format!("{service}:{channel_id}"));
    Ok(())
}

/// Every stop as `service:channel`. An error means unknown, and the page then mirrors nothing.
#[tauri::command(async)]
pub fn chat_mirror_stopped() -> Result<Vec<String>, String> {
    Ok(STOPPED.lock().map_err(|e| e.to_string())?.iter().cloned().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_mirror_stops_are_kept_once_each() {
        assert_eq!(chat_mirror_stopped().unwrap(), Vec::<String>::new());
        chat_mirror_stop("slack".into(), "C0000001".into()).unwrap();
        chat_mirror_stop("discord".into(), "100000000000000001".into()).unwrap();
        chat_mirror_stop("slack".into(), "C0000001".into()).unwrap();
        assert_eq!(chat_mirror_stopped().unwrap(), ["discord:100000000000000001", "slack:C0000001"]);
    }
}
