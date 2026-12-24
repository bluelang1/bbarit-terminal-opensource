//! The app's terminals as the share server sees them.

use super::server::{ScreenSource, ScreenWatch};
use crate::pty_backend::{OutputWatch, PtyBackend};
use std::sync::Arc;

/// Nothing is translated or pumped: `ScreenEvent` is the backends' own `WatchEvent`, so the
/// server reads the terminal's channel itself, `Lagged` included. `PtyBackend::watch` copies
/// its buffer under the terminal's lock and does no IO; no lock is held here.
pub struct PtyScreens(pub Arc<dyn PtyBackend>);

impl ScreenSource for PtyScreens {
    fn watch(&self, terminal_id: &str) -> Result<ScreenWatch, String> {
        let OutputWatch { snapshot, modes_at_start, cols, rows, rx } = self.0.watch(terminal_id)?;
        // The kitty keyboard flags stay behind: a guest has no keyboard here.
        Ok(ScreenWatch { snapshot, modes: modes_at_start.decset, cols, rows, events: rx })
    }
}

#[cfg(test)]
mod tests {
    use super::super::server::ScreenEvent;
    use super::*;
    use crate::pty_backend::{SpawnRequest, TerminalInfo};
    use crate::pty_modes::Modes;
    use tokio::sync::broadcast::{self, error::TryRecvError};

    /// Only `watch` works.
    struct FakeBackend(broadcast::Sender<ScreenEvent>);

    impl PtyBackend for FakeBackend {
        fn watch(&self, id: &str) -> Result<OutputWatch, String> {
            if id != "t1" {
                return Err("PTY not found".into());
            }
            Ok(OutputWatch {
                snapshot: "screen".into(),
                modes_at_start: Modes { decset: vec![1006, 1049], kitty_keyboard: 5 },
                cols: 100,
                rows: 30,
                rx: self.0.subscribe(),
            })
        }
        fn spawn(&self, _: SpawnRequest) -> Result<(), String> {
            unreachable!()
        }
        fn read(&self, _: &str) -> Result<Option<String>, String> {
            unreachable!()
        }
        fn write(&self, _: &str, _: &str) -> Result<(), String> {
            unreachable!("guests only watch")
        }
        fn resize(&self, _: &str, _: u16, _: u16) -> Result<(), String> {
            unreachable!("guests only watch")
        }
        fn close(&self, _: &str) -> Result<(), String> {
            unreachable!()
        }
        fn alive(&self, _: &str) -> bool {
            unreachable!()
        }
        fn tail(&self, _: &str) -> Result<String, String> {
            unreachable!()
        }
        fn attach_snapshot(&self, _: &str) -> Result<String, String> {
            unreachable!("that would take output away from the app's own screen")
        }
        fn idle_ms(&self, _: &str) -> Result<u64, String> {
            unreachable!()
        }
        fn pid(&self, _: &str) -> Result<Option<u32>, String> {
            unreachable!()
        }
        fn list(&self) -> Vec<TerminalInfo> {
            unreachable!()
        }
    }

    #[test]
    fn a_watch_carries_size_modes_snapshot_and_every_event() {
        let events = broadcast::channel(4).0;
        let screens = PtyScreens(Arc::new(FakeBackend(events.clone())));
        assert_eq!(screens.watch("t2").err().as_deref(), Some("PTY not found"));

        let mut watch = screens.watch("t1").unwrap();
        assert_eq!((watch.cols, watch.rows, watch.snapshot.as_str()), (100, 30, "screen"));
        assert_eq!(watch.modes, [1006, 1049]);
        let sent =
            [ScreenEvent::Output("a".into()), ScreenEvent::Size(80, 24), ScreenEvent::Exited, ScreenEvent::Lost];
        for event in &sent {
            events.send(event.clone()).unwrap();
        }
        for event in &sent {
            assert_eq!(watch.events.try_recv().as_ref(), Ok(event));
        }
        // Falling behind reaches the server as it is; there it means "a new snapshot".
        for _ in 0..5 {
            events.send(ScreenEvent::Output("x".into())).unwrap();
        }
        assert_eq!(watch.events.try_recv(), Err(TryRecvError::Lagged(1)));
    }
}
