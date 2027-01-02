// In the bar under a terminal: why the requests of guests, or any automatic input, stand still, and the
// button that ends it.
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getTranslation, type Locale } from '../../i18n';
import { queueButtonInput } from '../../terminal/buttonInput';
import { confirmInputBoxEmpty, inputBoxMayHoldText, isStashUsed, leftoverOf, subscribeInputBox, wasPoppedOut } from '../../terminal/inputBox';
import { isSubmitKeyElsewhere, subscribeWaitingInput, waitingInputCount } from '../../terminal/inputGate';
import { collabHoldOf, setCollabHold, subscribeCollabHold } from './collabHold';
import { fill, shownName, useShareStrings } from './strings';

interface NoticeProps {
  terminalId: string;
  /** The app's language setting. */
  language: string;
}

const useLeftover = (terminalId: string) => useSyncExternalStore(subscribeInputBox, () => leftoverOf(terminalId));

/** It depends on the mark, too. */
const subscribeWaiting = (fn: () => void) => {
  const stops = [subscribeInputBox(fn), subscribeWaitingInput(fn)];
  return () => { stops.forEach((stop) => stop()); };
};
const useWaiting = (terminalId: string) => useSyncExternalStore(subscribeWaiting, () => waitingInputCount(terminalId));

export function CollabHoldNotice({ terminalId, language }: NoticeProps) {
  const s = useShareStrings(language);
  const leftover = useLeftover(terminalId);
  const boxInUse = useSyncExternalStore(subscribeInputBox, () => inputBoxMayHoldText(terminalId));
  const hold = useSyncExternalStore(subscribeCollabHold, () => collabHoldOf(terminalId));
  const waiting = useWaiting(terminalId);
  const [clearing, setClearing] = useState(false);
  const holdText = (key: 'waiting' | 'isEmpty' | 'poppedOut' | 'stashUsed' | 'otherWindow') => getTranslation(language as Locale, `terminal.inputHold.${key}`);
  /** Sending the text ends the mark elsewhere, but not in such a tab (`onlyButtonEnds`). Ctrl+S asks for more. */
  const why = useSyncExternalStore(subscribeInputBox, () => (isStashUsed(terminalId) ? 'stashUsed' : wasPoppedOut(terminalId) ? 'poppedOut' : null));
  const onlyButton = why ? holdText(why) : undefined;
  const notice = (text: string, button: string, onClick: () => void, { disabled = false, hint }: { disabled?: boolean; hint?: string } = {}) => (
    <>
      <span className="share-bar-label share-host-bad" role="alert" title={hint ? `${text}\n${hint}` : text}>{text}</span>
      <button type="button" onClick={onClick} disabled={disabled} title={hint}>{button}</button>
    </>
  );
  const onEmpty = () => confirmInputBoxEmpty(terminalId);
  if (leftover) {
    // Without a name there is nothing that somebody could have chosen.
    const name = shownName(leftover.name, leftover.common && !!leftover.name, s);
    // Ctrl+U. The input gate presses it as often as the text needs, which takes up to 5 seconds. A second
    // click meanwhile would take what the host writes next.
    const clear = notice(fill(s.holdLeftover, { name }), s.holdClear, () => {
      setClearing(true);
      void queueButtonInput(terminalId, '\x15', { submit: false }).finally(() => setClearing(false));
    }, { disabled: clearing });
    // Always there, and never off: only the host, who sees the box, can say it, also after Clear.
    return <>{clear}<button type="button" onClick={onEmpty} title={onlyButton}>{s.holdBoxEmpty}</button></>;
  }
  if (hold?.kind === 'noReaction') return notice(s.holdNoReaction, s.holdGoOn, hold.goOn);
  if (hold?.kind === 'noSubmitKey') return notice(s.holdNoSubmitKey, s.holdSeen, () => setCollabHold(terminalId, null));
  if (hold?.kind === 'box' && boxInUse) return notice(s.holdBox, s.holdBoxEmpty, onEmpty, { hint: onlyButton });
  // The button would not let it go: only Bring Back does, right above this.
  if (waiting > 0 && isSubmitKeyElsewhere(terminalId)) {
    const text = fill(holdText('otherWindow'), { count: waiting });
    return <span className="share-bar-label share-host-bad" role="alert" title={text}>{text}</span>;
  }
  if (waiting > 0) return notice(fill(holdText('waiting'), { count: waiting }), holdText('isEmpty'), onEmpty, { hint: onlyButton });
  return null;
}

/**
 * For a tab that is not shared: what a guest left in its input box, or a text of the host, keeps
 * automatic input waiting there, and nothing else would say why.
 */
export function LeftoverBar({ height, ...props }: NoticeProps & { height: number }) {
  const isLeft = useLeftover(props.terminalId) !== undefined;
  const shown = useWaiting(props.terminalId) > 0 || isLeft;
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
