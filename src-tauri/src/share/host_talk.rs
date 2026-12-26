//! What the host decides about the common token, the guests' requests and the chat.
//! Nothing here types: a request goes to the window, which asks the gate before it does.

use super::super::talk::{Kicked, TalkError};
use super::super::words::TextFault;
use super::super::RefusedReason;
use super::*;

/// The link and the one token for everybody who should get in without an invite of his own.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonInvitation {
    pub share_id: String,
    pub link: String,
    pub token: String,
}

/// Whether a guest's text may be typed right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Gate {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<GateReason>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GateReason {
    /// Not live, or no such share any more.
    Paused,
    NotAllowed,
    Shell,
    /// The system should know what runs there and does not say.
    Unknown,
}

impl From<TalkError> for ShareError {
    fn from(error: TalkError) -> Self {
        let (code, message) = match error {
            TalkError::NoShare => return Self::not_found(),
            TalkError::Paused => (ErrorCode::Paused, "this share is not live"),
            TalkError::NoParticipant => (ErrorCode::ParticipantNotFound, "there is no such guest"),
            TalkError::ChatOff => (ErrorCode::ChatOff, "chat is off in this share"),
            TalkError::Text(TextFault::Invalid) => (ErrorCode::TextInvalid, "the text is empty or has control characters"),
            TalkError::Text(TextFault::TooLong) => (ErrorCode::TextTooLong, "the text is too long"),
            TalkError::Random => (ErrorCode::Internal, "the system gave no random bytes"),
        };
        Self::new(code, message)
    }
}

fn common_off() -> ShareError {
    ShareError::new(ErrorCode::CommonOff, "this share has no common token")
}

impl ShareHost {
    /// Starts sharing the tab if it is not shared yet. Again: a new token, and the guests of the
    /// one before are cut. The guest name in `new` counts for nothing.
    pub async fn create_common(
        self: &Arc<Self>,
        new: NewGuest,
        max: Option<usize>,
    ) -> Result<CommonInvitation, ShareError> {
        let (share_id, token) = self.let_in(&new, |share| self.registry.create_common(share, max)).await?;
        // The old token must not come back after a crash.
        self.save().await;
        let link = self.link(&share_id).ok_or_else(ShareError::not_found)?;
        Ok(CommonInvitation { share_id, link, token: token.expose().to_string() })
    }

    /// `None` when the token is from an earlier run: only its hash was saved.
    pub fn common_secret(&self, share_id: &str) -> Result<Option<Secret>, ShareError> {
        self.share(share_id)?.common.ok_or_else(common_off)?;
        let token = self.registry.common_token(share_id);
        Ok(token.map(|token| Secret { link: self.link(share_id), token: token.expose().to_string() }))
    }

    pub async fn set_common_max(&self, share_id: &str, max: usize) -> Result<(), ShareError> {
        self.loaded().await?;
        self.share(share_id)?;
        if !self.registry.set_common_max(share_id, max) {
            return Err(common_off());
        }
        self.save().await;
        Ok(())
    }

    /// Without a personal invite the share ends too, see [`Self::revoke`].
    pub async fn end_common(self: &Arc<Self>, share_id: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        let share = self.share(share_id)?;
        if !self.end_common_now(&share) {
            return Err(common_off());
        }
        self.save().await;
        if self.share(share_id).is_err() {
            self.settle().await;
        }
        Ok(())
    }

    /// Like `revoke_now`.
    fn end_common_now(&self, share: &ShareView) -> bool {
        let starts = locked(&self.starts);
        let ended = self.registry.end_common(&share.share_id);
        if ended && self.share(&share.share_id).is_err() {
            cancel(&starts, &share.terminal_id);
        }
        ended
    }

    /// Throws somebody out for good.
    pub async fn kick(self: &Arc<Self>, share_id: &str, participant: &str) -> Result<(), ShareError> {
        self.loaded().await?;
        match self.registry.kick(share_id, participant)? {
            // The invite's id is the participant's too.
            Kicked::Personal => self.revoke(participant).await,
            Kicked::Common => {
                self.save().await;
                Ok(())
            }
        }
    }

    pub fn mute(&self, share_id: &str, participant: &str, muted: bool) -> Result<(), ShareError> {
        Ok(self.registry.mute(share_id, participant, muted)?)
    }

    pub fn allow_requests(&self, share_id: &str, on: bool) -> Result<(), ShareError> {
        Ok(self.registry.allow_requests(share_id, on)?)
    }

    pub fn allow_chat(&self, share_id: &str, on: bool) -> Result<(), ShareError> {
        Ok(self.registry.allow_chat(share_id, on)?)
    }

    /// The window's answer to a request. False: too late, it must never be typed.
    pub fn answer_request(&self, request_id: &str, refused: Option<RefusedReason>) -> bool {
        self.registry.answer_request(request_id, refused)
    }

    /// It was typed or given up: the guest may ask for the next one.
    pub fn request_done(&self, request_id: &str) {
        self.registry.request_done(request_id);
    }

    /// Asked right before a guest's text is typed.
    pub async fn request_gate(&self, share_id: &str) -> Gate {
        let shut = || match self.registry.takes_requests(share_id) {
            None => Some(GateReason::Paused),
            Some(false) => Some(GateReason::NotAllowed),
            Some(true) => None,
        };
        let reason = match (shut(), self.share(share_id)) {
            (None, Ok(share)) => {
                let front = self.not_an_agent(&share.terminal_id).await;
                // Again: the look takes a while, and the host may have stopped it meanwhile.
                shut().or(front)
            }
            (reason, _) => reason.or(Some(GateReason::Paused)),
        };
        Gate { ok: reason.is_none(), reason }
    }

    /// A look of its own: the one of `watch_agents` may be a second old. Where the system cannot
    /// look, the window's own signals decide.
    pub(super) async fn not_an_agent(&self, terminal_id: &str) -> Option<GateReason> {
        if self.runs(terminal_id).await != Some(true) {
            return Some(GateReason::Unknown);
        }
        match self.look(terminal_id).await {
            (Some(true), false) => Some(GateReason::Shell),
            (Some(true), true) => Some(GateReason::Unknown),
            (None, _) if self.parts.foreground.can_tell() => Some(GateReason::Unknown),
            _ => None,
        }
    }

    /// `to`: one guest; `None` for everybody.
    pub fn chat(&self, share_id: &str, to: Option<&str>, text: &str) -> Result<HostChatItem, ShareError> {
        Ok(self.registry.host_chat(share_id, to, text)?)
    }

    pub fn chats(&self, share_id: &str) -> Result<Vec<HostChatItem>, ShareError> {
        Ok(self.registry.chats(share_id)?)
    }
}
