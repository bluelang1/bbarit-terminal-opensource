//! Reactions to chat messages: who may react to what. What a message takes is in `chats`.

use super::chats::NoReaction;
use super::*;
use crate::share::emoji::single_emoji;
use crate::share::ReactionChange;

impl From<NoReaction> for RefusedReason {
    fn from(why: NoReaction) -> Self {
        match why {
            NoReaction::Gone => Self::Gone,
            NoReaction::Full => Self::QueueFull,
        }
    }
}

impl From<NoReaction> for TalkError {
    fn from(why: NoReaction) -> Self {
        match why {
            NoReaction::Gone => Self::MessageGone,
            NoReaction::Full => Self::ReactionsFull,
        }
    }
}

impl Registry {
    /// A guest's reaction to a message, or the end of it: `on` says how it should be. The change, and
    /// after it the answer, come through its mail.
    pub fn react(&self, connection: u64, asked_as: &str, message: &str, emoji: &str, on: bool) {
        self.react_at(connection, asked_as, message, emoji, on, Instant::now());
    }

    pub(super) fn react_at(&self, connection: u64, asked_as: &str, message: &str, emoji: &str, on: bool, now: Instant) {
        let mut inner = self.lock();
        let Some((entry, live, id)) = speaker(&mut inner, connection) else {
            return;
        };
        let room = &mut entry.room;
        let allowed = room.allow_chat;
        let checked = (|| {
            let person = room.person_mut(&id).filter(|p| allowed && !p.muted).ok_or(RefusedReason::NotAllowed)?;
            if !person.reactions.take(now) {
                return Err(RefusedReason::Rate);
            }
            let by = person.author();
            if !room.reacted.take(now) {
                return Err(RefusedReason::Rate);
            }
            if !single_emoji(emoji) {
                return Err(RefusedReason::Invalid);
            }
            // The same answer for a message in somebody else's room as for one that never was.
            let peer = room.chats.room_of(Some(&id), message).ok_or(RefusedReason::Gone)?;
            let wanted = ReactionChange { reference: message.to_string(), emoji: emoji.to_string(), on, by };
            let change = room.chats.react(peer.as_deref(), wanted)?;
            Ok(change.map(|change| (peer, change)))
        })();
        match checked {
            Err(reason) => post(live, connection, refusal(asked_as.to_string(), reason)),
            Ok(change) => {
                if let Some((peer, change)) = change {
                    self.pass_on_reaction(entry, live, peer.as_deref(), change);
                }
                post(live, connection, done(asked_as.to_string(), message.to_string()));
            }
        }
    }

    /// To those who were sent the message, or would be.
    fn pass_on_reaction(&self, entry: &Entry, live: &BTreeMap<u64, Live>, peer: Option<&str>, change: ReactionChange) {
        let share_id = &entry.share.share_id;
        deliver(live, share_id, peer, &ServerMsg::Reaction(change.clone()));
        self.emit(ShareEvent::Reaction { share_id: share_id.clone(), change });
    }

    /// The host's own reaction, in any room.
    pub fn host_react(&self, share_id: &str, message: &str, emoji: &str, on: bool) -> Result<(), TalkError> {
        let mut inner = self.lock();
        let Inner { shares, live, host_name, .. } = &mut *inner;
        let entry = shares.get_mut(share_id).ok_or(TalkError::NoShare)?;
        if entry.paused {
            return Err(TalkError::Paused);
        }
        if !entry.room.allow_chat {
            return Err(TalkError::ChatOff);
        }
        if !single_emoji(emoji) {
            return Err(TalkError::NoEmoji);
        }
        let peer = entry.room.chats.room_of(None, message).ok_or(TalkError::MessageGone)?;
        // As with a message: nothing is written to somebody who was thrown out.
        if peer.as_deref().is_some_and(|id| entry.room.person(id).is_none()) {
            return Err(TalkError::NoParticipant);
        }
        let by = host_author(host_name);
        let wanted = ReactionChange { reference: message.to_string(), emoji: emoji.to_string(), on, by };
        if let Some(change) = entry.room.chats.react(peer.as_deref(), wanted)? {
            self.pass_on_reaction(entry, live, peer.as_deref(), change);
        }
        Ok(())
    }
}
