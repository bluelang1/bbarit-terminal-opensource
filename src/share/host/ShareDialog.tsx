// "Share this tab": invite people to watch one terminal, and end that again. View only.
// Tokens are in this component's state while it is open, and nowhere else in the window.
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { useDialogFocus } from '../../a11y/dialogFocus';
import { focusActiveTerminalSoon, keepKeyboardInDialog, noteTerminalNavigation } from '../../a11y/regions';
import { CloudflaredInstall, type InstallHost } from './CloudflaredInstall';
import { copyText } from './copyText';
import { CustomCertificate } from './CustomCertificate';
import { cleanName, guestNameProblem, NAME_MAX, nameLength } from './guestName';
import { protectionToUse } from './ProtectionChoice';
import { addressToUse, ReachChoice, usePrivateAddresses } from './ReachChoice';
import {
  linkWithToken, wayOf, type Reach, type ShareApi, type SharedTab, type ShareError, type ShareErrorCode, type ShareHostView,
  type ShareInviteView, type ShareWay,
} from './shareApi';
import { isRevoked, shareStore, useAgentProblem, useShareForTerminal, useShareHostView, type ShareStore } from './shareStore';
import { ShareConfirm } from './ShareConfirm';
import { errorText, fill, privateAddressText, reachBadge, useShareStrings, type ShareStringKey, type ShareStrings } from './strings';
import { useBriefly, useShareAction } from './useShareAction';
import './share-host.css';

/** localStorage, like the other notices that are shown once per installed app. */
export const SHARE_WARNING_SEEN_KEY = 'bbarit-share-warning-seen';
const COPIED_MS = 2_000;
const CLOUDFLARED_DOWNLOADS = 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

function warningSeen(): boolean {
  try { return localStorage.getItem(SHARE_WARNING_SEEN_KEY) === '1'; } catch { return false; }
}

function markWarningSeen(): void {
  try { localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1'); } catch { /* shown again next time */ }
}

export interface ShareDialogProps {
  terminalId: string;
  tabName: string;
  /** `claude`, `codex` …; the Rust side refuses a plain shell. */
  cliType: string;
  /** The app's language setting. */
  language: string;
  /** The saved display name; empty until the user has set one. */
  hostName: string;
  /** To save it. The dialog itself tells the Rust side. */
  onHostNameChange(name: string): void;
  onClose(): void;
  /** Without it the dialog does not offer to install cloudflared. */
  installer?: InstallHost;
  store?: ShareStore;
}

export function ShareDialog(props: ShareDialogProps) {
  const { tabName, language, onClose } = props;
  const s = useShareStrings(language);
  const [warned, setWarned] = useState(warningSeen);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const guestNameRef = useRef<HTMLInputElement | null>(null);
  const beforeConfirm = useRef<Element | null>(null);
  const id = useId();

  const close = () => {
    // Escape does not leave the field first, which is what saves a name that was being typed.
    if (document.activeElement instanceof HTMLElement && rootRef.current?.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    onClose();
  };
  const ask = (next: Confirm) => {
    beforeConfirm.current = document.activeElement;
    setConfirm(next);
  };

  // One keyboard owner for the dialog and the question on top of it: what is under the question is
  // inert, so Tab does not go there.
  const firstField = () => (guestNameRef.current?.disabled === false ? guestNameRef.current : closeRef.current);
  useDialogFocus(rootRef, true, {
    initialFocus: () => (warned ? firstField() : cancelRef.current),
    onEscape: () => { if (confirm) setConfirm(null); else close(); },
    restoreFocus: () => !installed.current,
  });
  // The tab that installs cloudflared opens behind this dialog. What is typed here must not go
  // there; after the dialog it may.
  const installed = useRef(false);
  useLayoutEffect(() => {
    const release = keepKeyboardInDialog();
    return () => {
      release();
      if (installed.current) {
        // Also for someone who came here with F6 or Tab: the install tab is what they want next.
        noteTerminalNavigation();
        focusActiveTerminalSoon(0);
      }
    };
  }, []);
  useEffect(() => {
    if (confirm || !beforeConfirm.current) return;
    const back = beforeConfirm.current;
    beforeConfirm.current = null;
    (back instanceof HTMLElement && back.isConnected ? back : closeRef.current)?.focus();
  }, [confirm]);

  const accept = () => { markWarningSeen(); setWarned(true); };
  const wasWarned = useRef(warned);
  useEffect(() => {
    if (warned && !wasWarned.current) firstField()?.focus();
    wasWarned.current = warned;
  }, [warned]);

  const share = useShareForTerminal(props.terminalId, props.store ?? shareStore);
  const shareId = share?.shareId;
  const state = share?.state;
  // A question about a share that is gone by now has no answer.
  const askedAbout = useRef(shareId);
  useEffect(() => {
    if (askedAbout.current && askedAbout.current !== shareId) setConfirm(null);
    askedAbout.current = shareId;
  }, [shareId]);
  // What had the focus may be disabled or gone now: the field when the share stops, the button of
  // the last invite when the share ends with it.
  useEffect(() => {
    const at = document.activeElement;
    if (at === document.body || (at === guestNameRef.current && guestNameRef.current?.disabled)) firstField()?.focus();
  }, [state, shareId]);

  return (
    <div
      ref={rootRef}
      className="panel-modal-overlay share-host-overlay"
      data-kbd-region="panel"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        className="panel-modal-container share-host-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        inert={!!confirm}
      >
        <div className="panel-modal-header">
          <div className="share-host-heading">
            <span id={`${id}-title`} className="panel-modal-title">{s.title}</span>
            <span className="share-host-tab">{tabName}</span>
          </div>
          <button ref={closeRef} type="button" className="modal-close-btn" onClick={close} title={`${s.close} (Esc)`} aria-label={s.close}>
            <X size={16} />
          </button>
        </div>
        {warned
          ? <ShareSettings {...props} s={s} guestNameRef={guestNameRef} onAsk={ask} onInstall={() => { installed.current = true; }} />
          : (
            <div className="share-host-body">
              <h3>{s.warningTitle}</h3>
              <ul className="share-host-warning">
                <li>{s.warningAll}</li>
                <li>{s.warningPast}</li>
                <li>{s.warningViewOnly}</li>
                <li>{s.warningShell}</li>
              </ul>
              <div className="share-host-row share-host-end">
                <button ref={cancelRef} type="button" className="ui-button" onClick={close}>{s.cancel}</button>
                <button type="button" className="ui-button ui-button-primary" onClick={accept}>{s.warningContinue}</button>
              </div>
            </div>
          )}
      </div>
      {confirm && (
        <ShareConfirm
          {...confirm}
          cancelLabel={s.cancel}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { setConfirm(null); confirm.onConfirm(); }}
        />
      )}
    </div>
  );
}

interface Confirm {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm(): void;
}

interface ShareSettingsProps extends ShareDialogProps {
  s: ShareStrings;
  guestNameRef: React.RefObject<HTMLInputElement | null>;
  onAsk(confirm: Confirm): void;
  /** A terminal tab is about to be opened for cloudflared. */
  onInstall(): void;
}

/** The invite made last, with its token. The store hears about the invite on its own. */
interface MadeInvite extends ShareInviteView {
  link: string;
  token: string;
}

function ShareSettings({
  terminalId, tabName, cliType, language, hostName, onHostNameChange, onClose, installer, store = shareStore, s, guestNameRef, onAsk, onInstall,
}: ShareSettingsProps) {
  const { api } = store;
  const askedShell = useRef(false);
  const tunnelRef = useRef<HTMLInputElement | null>(null);
  const view = useShareHostView(store);
  const share = useShareForTerminal(terminalId, store);
  // Said before anybody tries. The store refuses all the same, but only a start: a live share takes
  // more invites.
  const cannotStart = useAgentProblem(terminalId);
  const agentProblem = share?.state === 'live' ? null : cannotStart;
  const [made, setMade] = useState<MadeInvite | null>(null);
  const [guestName, setGuestName] = useState('');
  const [nameProblem, setNameProblem] = useState<ShareStringKey | null>(null);
  /** null: as the share is, or over the internet for a tab that is not shared. */
  const [choice, setChoice] = useState<ShareWay | null>(null);
  // Getting a tunnel takes seconds; cutting somebody off must not wait for it.
  const opening = useShareAction();
  const cutting = useShareAction();
  const id = useId();

  // The share ended, here or somewhere else (the bar, the tab): the invite made last is worth
  // nothing now. The next share does not go to the internet just because this one is gone.
  const before = useRef(share);
  useEffect(() => {
    const ended = before.current;
    before.current = share;
    if (!ended || ended.shareId === share?.shareId) return;
    setMade(null);
    setChoice(share ? null : wayOf(ended));
  }, [share]);

  const live = share?.state === 'live';
  // Guests have the link of a live share, so another invite cannot change where it is open. Only
  // one that nobody else can reach may be opened.
  const fixed = live && share.reach !== 'local';
  const now: ShareWay = share ? wayOf(share) : { reach: 'tunnel' };
  const wanted = fixed ? now : choice ?? now;
  const choosesAddress = wanted.reach === 'private' && !fixed;
  const addresses = usePrivateAddresses(api, choosesAddress);
  const chosen = wanted.privateAddress ?? share?.privateAddress ?? null;
  const address = choosesAddress ? addressToUse(chosen, addresses) : null;
  const at = addresses.found?.find((a) => a.address === address);
  const way: ShareWay = address && at
    ? { reach: 'private', privateAddress: address, privateTls: protectionToUse(choice?.privateTls, share, at) }
    : wanted;
  const canStart = !agentProblem && (!choosesAddress || !!address);
  const canInvite = !share || live;
  /** Asks first when `go` opens the share to more people than now, with its earlier invites. */
  const orAsk = (go: () => void) => {
    const unprotects = share?.reach === 'private' && share.privateTls !== 'off' && way.privateTls === 'off';
    if (share && share.reach !== 'tunnel' && way.reach === 'tunnel') {
      const message = share.reach === 'private' ? s.goPublicPrivateText : s.goPublicText;
      onAsk({ title: s.goPublic, message, confirmLabel: s.goPublicOk, onConfirm: go });
    } else if (share?.reach === 'local' && way.reach === 'private') {
      const message = fill(s.goPrivateText, { address: address ?? '' });
      onAsk({ title: s.goPrivate, message, confirmLabel: s.goPrivateOk, onConfirm: go });
    } else if (share?.reach === 'private' && way.reach === 'private' && way.privateAddress !== share.privateAddress) {
      // Other people may be in the network of the other address.
      const ownName = share.privateTls === 'custom' && way.privateTls === 'custom';
      const moves = fill(ownName ? s.movePrivateOwnNameText : s.movePrivateText, { old: share.privateAddress ?? '', address: address ?? '' });
      const message = unprotects ? `${moves} ${s.goUnprotectedText}` : moves;
      onAsk({ title: s.movePrivate, message, confirmLabel: s.movePrivateOk, onConfirm: go });
    } else if (unprotects) {
      onAsk({ title: s.goUnprotected, message: s.goUnprotectedText, confirmLabel: s.goUnprotectedOk, onConfirm: go });
    } else go();
  };

  const listed = share?.invites ?? [];
  const invites = [...listed, ...(made && !listed.some((i) => i.id === made.id) ? [made] : [])]
    .sort((a, b) => Number(isRevoked(a)) - Number(isRevoked(b)) || b.createdAt - a.createdAt);
  const cloudflaredMissing = opening.problem?.code === 'tunnelMissing';
  const openProblem = cloudflaredMissing
    ? <CloudflaredHelp s={s} api={api} installable={!!installer} />
    : <Problem problem={opening.problem} s={s} starting={fixed ? undefined : way.reach} />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = cleanName(guestName);
    const problem = guestNameProblem(name, invites);
    setNameProblem(problem);
    if (!problem && canInvite && canStart && view.ready) orAsk(() => { void create(name); });
  };
  const create = async (name: string) => {
    const done = await opening.run(() => api.inviteCreate({ terminalId, tabName, cliType, guestName: name, ...way }));
    if (!done) return;
    const { inviteId, link, token } = done.value;
    setMade({ id: inviteId, name, link, token, createdAt: Date.now(), revokedAt: null, connected: false });
    setGuestName('');
  };

  const resume = () => {
    if (!share) return;
    orAsk(() => { void opening.run(() => api.resume({ shareId: share.shareId, tabName, cliType, ...way })); });
  };

  const revoke = ({ id: inviteId, name }: ShareInviteView) => onAsk({
    title: fill(s.revokeConfirm, { name }),
    message: invites.some((i) => i.id !== inviteId && !isRevoked(i)) ? s.revokeConfirmText : s.revokeLastText,
    confirmLabel: s.revoke,
    onConfirm: () => {
      void cutting.run(() => api.inviteRevoke({ inviteId })).then((done) => {
        if (done) setMade((m) => (m?.id === inviteId ? null : m));
      });
    },
  });

  const end = (shareId: string) => onAsk({
    title: s.endConfirm,
    message: s.endConfirmText,
    confirmLabel: s.end,
    onConfirm: () => { void cutting.run(() => api.end({ shareId })).then((done) => { if (done) onClose(); }); },
  });

  return (
    <div className="share-host-body">
      {!view.ready && <p className="share-host-note" role="status">{s.loading}</p>}
      {agentProblem && <p className="share-host-note share-host-warn" role="status">{errorText(agentProblem, s)}</p>}
      {share && <StateLine share={share} view={view} s={s} busy={opening.busy} canResume={canStart} onResume={resume} />}
      {!canInvite && openProblem}
      {view.unsaved && <p className="share-host-note share-host-warn" role="status">{s.unsaved}</p>}
      <Problem problem={cutting.problem} s={s} />

      <HostName s={s} saved={hostName} onSave={(name) => {
        onHostNameChange(name);
        void api.setHostName({ name: name || s.hostFallback }).catch(() => { console.error('[Share] share_set_host_name failed'); });
      }} />

      <div className="share-host-section">
        {/* Without the choices below: Enter in a field of theirs must not make an invite. */}
        <form className="share-host-section" onSubmit={submit}>
          <label className="share-host-label" htmlFor={`${id}-guest`}>{s.invite}</label>
          <div className="share-host-row">
            <input
              ref={guestNameRef}
              id={`${id}-guest`}
              type="text"
              className="share-host-input"
              value={guestName}
              placeholder={s.guestName}
              autoComplete="off"
              spellCheck={false}
              disabled={!canInvite}
              aria-invalid={!!nameProblem}
              aria-describedby={`${id}-guest-hint`}
              onChange={(e) => { setGuestName(e.target.value); setNameProblem(null); }}
            />
            <button type="submit" className="ui-button ui-button-primary" disabled={!canInvite || !canStart || !view.ready || opening.busy}>{s.inviteCreate}</button>
          </div>
          <p id={`${id}-guest-hint`} className={`share-host-note ${nameProblem ? 'share-host-bad' : ''}`} role={nameProblem ? 'alert' : undefined}>
            {nameProblem ? fill(s[nameProblem], { max: NAME_MAX })
              : !canInvite ? s.inviteNeedsLive
                : !opening.busy ? s.guestNameHint
                  : way.reach === 'tunnel' ? s.inviteCreating : s.working}
          </p>
        </form>
        <ReachChoice
          s={s}
          way={way}
          fixed={fixed}
          disabled={opening.busy}
          addresses={addresses}
          chosen={chosen}
          picked={choice?.privateTls}
          fingerprint={share?.certFingerprint ?? null}
          ownCertificate={(
            <CustomCertificate
              s={s}
              api={api}
              language={language}
              address={address ?? ''}
              disabled={opening.busy}
              onSaved={opening.clearProblem}
            />
          )}
          tunnelRef={tunnelRef}
          // Before that, a share that is on the internet already looks like none.
          tunnelNeeds={installer && view.ready && (
            <CloudflaredInstall
              s={s}
              api={api}
              host={installer}
              page={CLOUDFLARED_DOWNLOADS}
              failed={cloudflaredMissing}
              askedShell={askedShell}
              onRun={onInstall}
              onFound={(hadFocus) => {
                if (cloudflaredMissing) opening.clearProblem();
                // A paused share takes no names: the field is disabled then.
                if (hadFocus) (canInvite ? guestNameRef : tunnelRef).current?.focus();
              }}
            />
          )}
          onChange={(next) => { setChoice(next); opening.clearProblem(); }}
        />
        {canInvite && openProblem}
      </div>

      <section className="share-host-section" aria-labelledby={`${id}-invites`}>
        <h3 id={`${id}-invites`} className="share-host-label">{s.invites}</h3>
        {invites.length === 0 ? <p className="share-host-note">{s.invitesEmpty}</p> : (
          <>
            <ul className="share-host-invites">
              {invites.map((invite) => {
                const mine = made?.id === invite.id ? made : null;
                return (
                  <InviteRow
                    key={invite.id}
                    s={s}
                    api={api}
                    invite={invite}
                    // A new address after a restart of the tunnel replaces the one it was made with.
                    link={share ? share.link : mine?.link ?? null}
                    token={mine?.token ?? null}
                    busy={cutting.busy}
                    onRevoke={() => revoke(invite)}
                  />
                );
              })}
            </ul>
            <p className="share-host-note">{s.copyHint}</p>
          </>
        )}
      </section>

      {share && (
        <div className="share-host-row share-host-end">
          <button type="button" className="ui-button ui-button-danger" disabled={cutting.busy} onClick={() => end(share.shareId)}>{s.end}</button>
        </div>
      )}
    </div>
  );
}

/** Errors whose English message says more than the sentence does. */
const WITH_DETAIL: readonly ShareErrorCode[] = ['internal', 'invalid', 'tunnelFailed', 'tlsFailed'];

function Problem({ problem, s, starting }: { problem: ShareError | null; s: ShareStrings; starting?: Reach }) {
  if (!problem) return null;
  const { code, message } = problem;
  // Somebody stopped it on purpose: nothing went wrong.
  if (code === 'cancelled') return <p className="share-host-note" role="status">{s.errorCancelled}</p>;
  return (
    <p className="share-host-note share-host-bad" role="alert">
      {errorText(code, s, starting)}{message && WITH_DETAIL.includes(code) && <small>{message}</small>}
    </p>
  );
}

interface StateLineProps {
  share: SharedTab;
  view: ShareHostView;
  s: ShareStrings;
  busy: boolean;
  canResume: boolean;
  onResume(): void;
}

function StateLine({ share, view: { linkBase }, s, busy, canResume, onResume }: StateLineProps) {
  const { state, pausedBy, reach, privateAddress, privateTls } = share;
  const lost = state === 'lost';
  const badge = reachBadge(reach, s);
  const address = reach === 'tunnel' ? fill(s.addressOn, { address: linkBase ?? '' })
    : reach === 'local' ? s.addressLocal : privateAddressText(share, s);
  const label = lost ? s.stateLost : state === 'paused' ? s.statePaused : s.stateLive;
  const why = pausedBy === 'agentQuit' ? s.pausedQuitText
    : pausedBy === 'agentUnknown' ? s.pausedUnknownText
      : pausedBy === 'restart' ? s.pausedRestartText
        : pausedBy === 'addressGone' ? fill(s.pausedAddressText, { address: privateAddress ?? '' })
          : pausedBy === 'host' ? s.pausedHostText : s.pausedText;
  // A tunnel has a new address each time. The name of the host's own certificate is in the link, and
  // may be changed until sharing starts again, also in the dialog of another tab.
  const link = reach === 'tunnel' ? s.pausedNewLink : privateTls === 'custom' ? s.pausedOwnNameLink : s.pausedSameLink;
  const pausedText = `${why} ${link}`;
  const detail = lost ? s.lostText
    : state === 'paused' ? pausedText
      : address;
  return (
    <div className="share-host-state" data-state={state}>
      <div role="status">
        <strong>{label}{badge && <span className="share-host-badge">{badge}</span>}</strong>
        <span>{detail}</span>
      </div>
      {state !== 'live' && (
        <button type="button" className="ui-button ui-button-primary" disabled={busy || !canResume} onClick={onResume}>
          {busy ? s.working : lost ? s.reconnect : s.resume}
        </button>
      )}
    </div>
  );
}

function HostName({ s, saved, onSave }: { s: ShareStrings; saved: string; onSave(name: string): void }) {
  const [draft, setDraft] = useState(saved);
  const id = useId();
  const tooLong = nameLength(cleanName(draft)) > NAME_MAX;
  const save = () => {
    const name = cleanName(draft);
    if (tooLong) return;
    setDraft(name);
    if (name !== saved) onSave(name);
  };
  return (
    <form className="share-host-section" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <label className="share-host-label" htmlFor={id}>{s.hostName}</label>
      <input
        id={id}
        type="text"
        className="share-host-input"
        value={draft}
        placeholder={s.hostFallback}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={tooLong}
        aria-describedby={`${id}-hint`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
      />
      <p id={`${id}-hint`} className={`share-host-note ${tooLong ? 'share-host-bad' : ''}`} role={tooLong ? 'alert' : undefined}>
        {tooLong ? fill(s.nameTooLong, { max: NAME_MAX }) : s.hostNameHint}
      </p>
    </form>
  );
}

interface InviteRowProps {
  s: ShareStrings;
  api: ShareApi;
  invite: ShareInviteView;
  /** null while the share has no working address. */
  link: string | null;
  /** Shown as text for the invite that was just made; any other is asked for when it is copied. */
  token: string | null;
  busy: boolean;
  onRevoke(): void;
}

function InviteRow({ s, api, invite, link, token, busy, onRevoke }: InviteRowProps) {
  const [copied, setCopied] = useBriefly<'link' | 'token' | 'both'>(COPIED_MS);
  const [copyFailed, setCopyFailed] = useState(false);
  const { id: inviteId, name, connected } = invite;
  const revoked = isRevoked(invite);

  // Is its token still there? Only the answer is kept: the token is asked for again when copied.
  const [secretGone, setSecretGone] = useState(false);
  const ask = !revoked && !token;
  useEffect(() => {
    if (!ask) return;
    let left = false;
    // Without an answer the buttons stay, and copying says what is wrong.
    api.inviteSecret({ inviteId }).then((secret) => { if (!left) setSecretGone(!secret); }).catch(() => {});
    return () => { left = true; };
  }, [api, inviteId, ask]);

  const copy = async (what: 'link' | 'token' | 'both') => {
    setCopyFailed(false);
    let text = link ?? '';
    if (what !== 'link') {
      let secret = token;
      if (!secret) {
        try {
          const answer = await api.inviteSecret({ inviteId });
          if (!answer) { setSecretGone(true); return; }
          secret = answer.token;
        } catch { setCopyFailed(true); return; }
      }
      text = what === 'token' ? secret : linkWithToken(text, secret);
    }
    if (await copyText(text)) setCopied(what); else setCopyFailed(true);
  };
  const button = (what: 'link' | 'token' | 'both', label: string) => (
    <button
      type="button"
      className="ui-button"
      disabled={what !== 'token' && !link}
      onClick={() => { void copy(what); }}
    >
      {copied === what ? s.copied : label}
    </button>
  );

  return (
    <li className="share-host-invite" data-state={revoked ? 'revoked' : connected ? 'connected' : 'waiting'}>
      <div className="share-host-row">
        <span className="share-host-name">{name}</span>
        <span className="share-host-chip">{revoked ? s.revoked : connected ? s.connected : s.notConnected}</span>
        {!revoked && (
          <button type="button" className="ui-button ui-button-danger" disabled={busy} aria-label={`${name}: ${s.revoke}`} onClick={onRevoke}>{s.revoke}</button>
        )}
      </div>
      {!revoked && (
        <>
          {token && (
            <dl className="share-host-secret">
              {link && <><dt>{s.link}</dt><dd>{link}</dd></>}
              <dt>{s.token}</dt><dd>{token}</dd>
            </dl>
          )}
          <div className="share-host-row share-host-copy" role="group" aria-label={name}>
            {button('link', s.copyLink)}
            {!secretGone && button('token', s.copyToken)}
            {!secretGone && button('both', s.copyBoth)}
          </div>
          {secretGone && <p className="share-host-note">{s.secretGone}</p>}
          {copyFailed && <p className="share-host-note share-host-bad" role="alert">{s.copyFailed}</p>}
        </>
      )}
    </li>
  );
}

const isMac = () => /mac/i.test(navigator.platform);

/** `installable`: CloudflaredInstall, under the internet link, says how. Two ways would contradict. */
function CloudflaredHelp({ s, api, installable }: { s: ShareStrings; api: ShareApi; installable: boolean }) {
  const [found, setFound] = useState<boolean | null>(null);
  const checking = useShareAction();
  const check = async () => {
    setFound(null);
    const done = await checking.run(() => api.tunnelCheck());
    setFound(done?.value.installed ?? false);
  };
  return (
    <div className="share-host-missing" role="alert">
      <strong>{s.missingTitle}</strong>
      <p>{s.missingText}</p>
      <p>{installable ? s.missingInstall : isMac() ? s.missingMac : s.missingOther}</p>
      {!installable && <code>{isMac() ? 'brew install cloudflared' : CLOUDFLARED_DOWNLOADS}</code>}
      <div className="share-host-row">
        <button type="button" className="ui-button" disabled={checking.busy} onClick={() => { void check(); }}>
          {checking.busy ? s.working : s.missingCheck}
        </button>
        {found !== null && <span>{found ? s.missingFound : s.missingStill}</span>}
      </div>
    </div>
  );
}
