// In the bar under a terminal: why the requests of guests stand still, and the button that ends it.
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { queueButtonInput } from '../../terminal/buttonInput';
import {
  confirmInputBoxEmpty, endLeftover, inputBoxMayHoldText, leftoverOf, subscribeInputBox, type Leftover,
} from '../../terminal/inputBox';
import { collabHoldOf, setCollabHold, subscribeCollabHold } from './collabHold';
import { fill, shownName, useShareStrings } from './strings';

interface NoticeProps {
  terminalId: string;
  /** The app's language setting. */
  language: string;
}

const useLeftover = (terminalId: string) => useSyncExternalStore(subscribeInputBox, () => leftoverOf(terminalId));

export function CollabHoldNotice({ terminalId, language }: NoticeProps) {
  const s = useShareStrings(language);
  const leftover = useLeftover(terminalId);
  const boxInUse = useSyncExternalStore(subscribeInputBox, () => inputBoxMayHoldText(terminalId));
  const hold = useSyncExternalStore(subscribeCollabHold, () => collabHoldOf(terminalId));
  const [clearing, setClearing] = useState(false);
  /** The text that was still marked after Clear. */
  const [kept, setKept] = useState<Leftover>();
  const notice = (text: string, button: string, onClick: () => void, disabled = false) => (
    <>
      <span className="share-bar-label share-host-bad" role="alert" title={text}>{text}</span>
      <button type="button" onClick={onClick} disabled={disabled}>{button}</button>
    </>
  );
  if (leftover) {
    // Without a name there is nothing that somebody could have chosen.
    const name = shownName(leftover.name, leftover.common && !!leftover.name, s);
    // Ctrl+U. The input gate presses it as often as the text needs, which takes up to 5 seconds, and
    // ends the mark after that. A second click meanwhile would take what the host writes next.
    const clear = notice(fill(s.holdLeftover, { name }), s.holdClear, () => {
      setClearing(true);
      void queueButtonInput(terminalId, '\x15', { submit: false }).finally(() => {
        setClearing(false);
        setKept(leftoverOf(terminalId));
      });
    }, clearing);
    // The app may never be sure (the cursor was moved, the agent does not report): the host looks.
    const onEmpty = () => { endLeftover(terminalId); confirmInputBoxEmpty(terminalId); };
    return <>{clear}{kept === leftover && !clearing && <button type="button" onClick={onEmpty}>{s.holdBoxEmpty}</button>}</>;
  }
  if (hold?.kind === 'noReaction') return notice(s.holdNoReaction, s.holdGoOn, hold.goOn);
  if (hold?.kind === 'noSubmitKey') return notice(s.holdNoSubmitKey, s.holdSeen, () => setCollabHold(terminalId, null));
  if (hold?.kind === 'box' && boxInUse) return notice(s.holdBox, s.holdBoxEmpty, () => confirmInputBoxEmpty(terminalId));
  return null;
}

/**
 * For a tab that is not shared any more: what a guest left in its input box still keeps every
 * automatic input waiting, and nothing else would say why.
 */
export function LeftoverBar({ height, ...props }: NoticeProps & { height: number }) {
  const shown = useLeftover(props.terminalId) !== undefined;
  const ref = useRef<HTMLDivElement | null>(null);
  // Like the bar of a shared tab (CollabBar).
  useLayoutEffect(() => {
    const terminal = shown ? ref.current?.previousElementSibling : null;
    if (!terminal?.matches('[data-terminal-scope]')) return undefined;
    terminal.classList.add('has-share-bar');
    return () => terminal.classList.remove('has-share-bar');
  }, [shown]);
  if (!shown) return null;
  return <div ref={ref} className="share-bar" data-state="paused" style={{ height }}><CollabHoldNotice {...props} /></div>;
}
