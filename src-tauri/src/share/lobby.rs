//! Where WebSockets wait that have not shown a valid token. A full lobby makes room by dropping
//! whoever has been there longest, so somebody who only opens sockets and says nothing cannot
//! keep out a guest, who sends the token at once.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::oneshot;

pub struct Lobby {
    seats: usize,
    taken: Mutex<Taken>,
}

#[derive(Default)]
struct Taken {
    next_id: u64,
    /// Oldest first. Dropping the sender tells the socket to go.
    seats: VecDeque<(u64, oneshot::Sender<()>)>,
}

impl Lobby {
    pub fn new(seats: usize) -> Arc<Self> {
        Arc::new(Self { seats, taken: Mutex::default() })
    }

    fn lock(&self) -> MutexGuard<'_, Taken> {
        self.taken.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Always gets a seat; dropping it leaves.
    pub fn enter(self: &Arc<Self>) -> Seat {
        let (stay, lost) = oneshot::channel();
        let mut taken = self.lock();
        while taken.seats.len() >= self.seats.max(1) {
            taken.seats.pop_front();
        }
        taken.next_id += 1;
        let id = taken.next_id;
        taken.seats.push_back((id, stay));
        Seat { lobby: self.clone(), id, lost, is_lost: false }
    }
}

pub struct Seat {
    lobby: Arc<Lobby>,
    id: u64,
    lost: oneshot::Receiver<()>,
    is_lost: bool,
}

impl Seat {
    /// Resolves when somebody else got the seat. The socket must go at once then.
    pub async fn lost(&mut self) {
        // A receiver may not be asked again once it has answered.
        if !self.is_lost {
            let _ = (&mut self.lost).await;
            self.is_lost = true;
        }
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        self.lobby.lock().seats.retain(|(id, _)| *id != self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt as _;

    #[test]
    fn a_full_lobby_drops_the_oldest() {
        let lobby = Lobby::new(2);
        let gone = |seat: &mut Seat| seat.lost().now_or_never().is_some();
        let (mut a, mut b) = (lobby.enter(), lobby.enter());
        assert!(!gone(&mut a) && !gone(&mut b));
        let mut c = lobby.enter();
        assert!(gone(&mut a) && gone(&mut a) && !gone(&mut b) && !gone(&mut c));
        drop(a);
        assert_eq!(lobby.lock().seats.len(), 2);
        // Somebody who left makes room without anybody being dropped.
        drop(b);
        let mut d = lobby.enter();
        assert!(!gone(&mut c) && !gone(&mut d));
        drop((c, d));
        assert!(lobby.lock().seats.is_empty());
    }
}
