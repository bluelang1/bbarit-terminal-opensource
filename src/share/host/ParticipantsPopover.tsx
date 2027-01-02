// Everybody who was in the share, above the button in the row under the terminal: who is there now,
// whose requests wait, and the two things the host can do about one person.
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useDialogFocus } from '../../a11y/dialogFocus';
import type { ShareParticipant, SharedTab } from './shareApi';
import { CalledMark } from './guestCalls';
import { ShareConfirm } from './ShareConfirm';
import { activeInvites, type ShareStore } from './shareStore';
import { errorText, fill, useShareStrings } from './strings';
import { useShareAction } from './useShareAction';

export interface ParticipantsPopoverProps {
  share: SharedTab;
  store: ShareStore;
  language: string;
  anchor: RefObject<HTMLElement | null>;
  onClose(): void;
}

/** Above the button, with the right edges in line, and never past the left edge of the window. */
function placeAbove(anchor: HTMLElement | null): CSSProperties {
  const at = anchor?.getBoundingClientRect();
  if (!at) return {};
  return { right: Math.max(8, window.innerWidth - at.right), bottom: window.innerHeight - at.top + 4, maxHeight: Math.max(120, at.top - 16) };
}

export function ParticipantsPopover({ share, store, language, anchor, onClose }: ParticipantsPopoverProps) {
  const s = useShareStrings(language);
  const { shareId, participants } = share;
  // By id: a name can change while the question is open, and the person can be gone by then.
  const [removingId, setRemovingId] = useState<string | null>(null);
  const removing = participants.find((p) => p.id === removingId) ?? null;
  const setRemoving = (person: ShareParticipant | null) => setRemovingId(person?.id ?? null);
  const [place] = useState(() => placeAbove(anchor.current));
  const { busy, problem, run } = useShareAction();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  // As in ShareDialog: one keyboard owner for the list and the question on top of it. Closing it
  // gives the focus back to the button.
  useDialogFocus(rootRef, true, {
    initialFocus: () => boxRef.current?.querySelector<HTMLElement>('button') ?? boxRef.current,
    onEscape: () => { if (removing) setRemoving(null); else onClose(); },
  });
  // The button that was pressed goes away with the person, and is inert under the question.
  const ids = participants.map((p) => p.id).join(' ');
  const asked = !!removing;
  useEffect(() => {
    if (!asked && !boxRef.current?.contains(document.activeElement)) boxRef.current?.focus();
  }, [ids, asked]);

  const isLast = (p: ShareParticipant) => !share.common && !activeInvites(share).some((i) => i.id !== p.inviteId);
  const removeText = (p: ShareParticipant) => {
    if (p.invite === 'common') return s.removeCommonPerson;
    if (isLast(p)) return s.revokeLastText;
    return share.common?.open ? `${s.removePersonalText} ${s.closesDoor}` : s.removePersonalText;
  };
  /** Blocking anybody closes the common invite to new people; letting go does not open it. */
  const blockHint = (p: ShareParticipant) =>
    (!p.chatMuted && share.common?.open ?`${s.blockInputHint}\n${s.closesDoor}` : s.blockInputHint);

  return (
    <div ref={rootRef} className="share-people-layer" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={boxRef} className="share-people" role="dialog" aria-label={s.peopleTitle} tabIndex={-1} style={place} inert={!!removing}>
        <strong>{s.peopleTitle}</strong>
        {problem && <p className="share-host-bad" role="alert">{errorText(problem.code, s)}</p>}
        <ul>
          {participants.map((p) => (
            <li key={p.id} data-connected={p.connected}>
              <span className="share-people-name">{p.name}</span>
              {p.invite === 'common' && <span className="share-host-badge" title={s.commonHint}>{s.chosenName}</span>}
              <span className="share-people-state">
                {p.connected ? s.connected : s.notConnected}{p.waiting > 0 && ` · ${fill(s.waiting, { count: p.waiting })}`}
                <CalledMark shareId={shareId} participantId={p.id} s={s} />
              </span>
              <button
                type="button"
                className="ui-button"
                aria-pressed={p.chatMuted}
                aria-label={`${p.name}: ${s.blockInput}`}
                title={blockHint(p)}
                disabled={busy}
                onClick={() => { void run(() => store.api.participantMute({ shareId, participantId: p.id, muted: !p.chatMuted })); }}
              >
                {p.chatMuted && '✓ '}{s.blockInput}
              </button>
              <button type="button" className="ui-button ui-button-danger" aria-label={`${p.name}: ${s.remove}`} disabled={busy} onClick={() => setRemoving(p)}>
                {s.remove}
              </button>
            </li>
          ))}
        </ul>
      </div>
      {removing && (
        <ShareConfirm
          title={fill(s.removeConfirm, { name: removing.name })}
          message={removeText(removing)}
          confirmLabel={s.remove}
          cancelLabel={s.cancel}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void run(() => store.api.participantKick({ shareId, participantId: removing.id }));
          }}
        />
      )}
    </div>
  );
}
