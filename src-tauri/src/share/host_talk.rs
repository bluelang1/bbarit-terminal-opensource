//! What the host decides about the common token, the guests' requests and the chat.
//! Nothing here types: a request goes to the window, which asks the gate before it does.

use super::super::talk::{GateReason, Kicked, RequestsFrom, TalkError};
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

impl From<TalkError> for ShareError {
    fn from(error: TalkError) -> Self {
        let (code, message) = match error {
            TalkError::NoShare => return Self::not_found(),
            TalkError::Cancelled => return Self::cancelled(),
            TalkError::Paused => (ErrorCode::Paused, "this share is not live"),
            TalkError::NoParticipant => (ErrorCode::ParticipantNotFound, "there is no such guest"),
            TalkError::ChatOff => (ErrorCode::ChatOff, "chat is off in this share"),
            TalkError::Text(TextFault::Invalid) => (ErrorCode::TextInvalid, "the text is empty or has control characters"),
            TalkError::Text(TextFault::TooLong) => (ErrorCode::TextTooLong, "the text is too long"),
            TalkError::NoEmoji => (ErrorCode::Invalid, "a reaction is one emoji"),
            TalkError::MessageGone => (ErrorCode::MessageGone, "this message is not kept any more"),
            TalkError::ReactionsFull => (ErrorCode::ReactionsFull, "there is no room for more reactions"),
            TalkError::Random => (ErrorCode::Internal, "the system gave no random bytes"),
        };
        Self::new(code, message)
    }
}

fn common_off() -> ShareError {
    ShareError::new(ErrorCode::CommonOff, "this share has no common token")
}

/// The process group in front of a tab, and why no guest's text may be typed there.
pub(super) type Seen = (Option<i32>, Option<GateReason>);

/// The program that requests are allowed for.
pub(super) fn program((front, fault): Seen) -> Result<i32, ShareError> {
    match (front, fault) {
        (_, Some(GateReason::Shell)) => Err(ShareError::new(ErrorCode::NoAgent, "no agent runs in this tab")),
        (Some(front), None) => Ok(front),
        _ => Err(ShareError::new(ErrorCode::NoLook, "the system does not say what runs in this tab")),
    }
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

    /// Whether people we do not know get in. It closes by itself when somebody is thrown out.
    pub async fn set_common_open(&self, share_id: &str, open: bool) -> Result<(), ShareError> {
        self.loaded().await?;
        self.share(share_id)?;
        if !self.registry.set_common_open(share_id, open) {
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

    pub async fn mute(&self, share_id: &str, participant: &str, muted: bool) -> Result<(), ShareError> {
        self.loaded().await?;
        self.registry.mute(share_id, participant, muted)?;
        // It may have closed the common token to new people.
        self.save().await;
        Ok(())
    }

    /// On: only for the program that is in front of the tab now. `from` counts only then.
    pub async fn allow_requests(&self, share_id: &str, on: bool, from: RequestsFrom) -> Result<(), ShareError> {
        if !on {
            return Ok(self.registry.forbid_requests(share_id)?);
        }
        let Some(stops) = self.registry.before_allowing(share_id, from)? else {
            return Ok(());
        };
        let terminal_id = self.share(share_id)?.terminal_id;
        if self.runs(&terminal_id).await == Some(false) {
            return Err(ShareError::new(ErrorCode::TerminalGone, "this terminal does not run"));
        }
        let front = program(self.seen(&terminal_id).await)?;
        Ok(self.registry.allow_requests_of(share_id, from, front, stops)?)
    }

    pub fn allow_chat(&self, share_id: &str, on: bool) -> Result<(), ShareError> {
        Ok(self.registry.allow_chat(share_id, on)?)
    }

    pub fn allow_nudge(&self, share_id: &str, on: bool) -> Result<(), ShareError> {
        Ok(self.registry.allow_nudge(share_id, on)?)
    }

    /// The window's answer to a request. False: too late, it must never be typed.
    pub fn answer_request(&self, request_id: &str, refused: Option<RefusedReason>) -> bool {
        self.registry.answer_request(request_id, refused)
    }

    /// It was typed or given up: the guest may ask for the next one.
    pub fn request_done(&self, request_id: &str, refused: Option<RefusedReason>) {
        self.registry.request_done(request_id, refused);
    }

    /// The window's answer to a guest who wanted to cancel or send. False: too late.
    pub fn answer_order(&self, order_id: &str, refused: Option<RefusedReason>) -> bool {
        self.registry.answer_order(order_id, refused)
    }

    /// The requests that wait, for the guests. False when the tab is not shared.
    pub fn publish_queue(&self, terminal_id: &str, queue: super::super::Queue) -> bool {
        self.registry.publish_queue(terminal_id, queue)
    }

    /// The window starts anew: what it had taken before is over.
    pub fn free_taken_requests(&self) {
        self.registry.free_taken_requests();
    }

    /// Asked right before a guest's text is typed.
    pub async fn request_gate(&self, share_id: &str, request_id: &str) -> Gate {
        self.gate(share_id, || self.registry.shut(share_id, request_id)).await
    }

    /// The same before a text that the host has put into the line.
    pub async fn own_gate(&self, share_id: &str) -> Gate {
        self.gate(share_id, || self.registry.shut_for_host(share_id)).await
    }

    async fn gate(&self, share_id: &str, shut: impl Fn() -> Option<GateReason>) -> Gate {
        let reason = match (shut(), self.share(share_id)) {
            (None, Ok(share)) => {
                let (front, fault) = self.seen(&share.terminal_id).await;
                let changed = || front.is_some_and(|front| self.registry.front_changed(share_id, front));
                // Again: the look takes a while, and the host may have stopped it meanwhile. What
                // he allowed after that is not for this look to judge.
                shut().or_else(|| changed().then_some(GateReason::Changed)).or(fault)
            }
            (reason, _) => reason.or(Some(GateReason::Paused)),
        };
        Gate { ok: reason.is_none(), reason }
    }

    /// A look of its own: the one of `watch_agents` may be a second old.
    pub(super) async fn seen(&self, terminal_id: &str) -> Seen {
        if self.runs(terminal_id).await != Some(true) {
            return (None, Some(GateReason::Unknown));
        }
        let (foreground, id) = (self.parts.foreground.clone(), terminal_id.to_string());
        let look = tokio::task::spawn_blocking(move || {
            // The group first: a program that starts after it is another one at the next look.
            let front = foreground.front_group(&id);
            let shell = foreground.shell_in_foreground(&id);
            // Out of reach only counts as the shell, and nobody knows.
            (front, shell.filter(|shell| !*shell || !foreground.out_of_reach(&id)))
        });
        let (front, shell) = timeout(LOOK_PATIENCE, look).await.ok().and_then(Result::ok).unwrap_or_default();
        let fault = match (front, shell) {
            (_, Some(true)) => Some(GateReason::Shell),
            (Some(_), Some(false)) => None,
            _ => Some(GateReason::Unknown),
        };
        (front, fault)
    }

    /// `to`: one guest; `None` for everybody.
    pub fn chat(&self, share_id: &str, to: Option<&str>, text: &str) -> Result<HostChatItem, ShareError> {
        Ok(self.registry.host_chat(share_id, to, text)?)
    }

    /// `on` says how it should be. The change comes back as news, like everybody else's.
    pub fn react(&self, share_id: &str, message: &str, emoji: &str, on: bool) -> Result<(), ShareError> {
        Ok(self.registry.host_react(share_id, message, emoji, on)?)
    }

    pub fn chats(&self, share_id: &str) -> Result<Vec<HostChatItem>, ShareError> {
        Ok(self.registry.chats(share_id)?)
    }
}
