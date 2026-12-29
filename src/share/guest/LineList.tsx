// The requests of everybody that wait for the agent, in the order they go in. Names and texts are the
// same as in the history. What the buttons may do is for the server to check, not for this page.

import { PersonName } from './Names';
import type { LineRow, OrderNote } from './requests';
import type { GuestStrings } from './strings';

/** Why it was not done. Empty while there is nothing to say. */
export const orderText = (note: OrderNote | undefined, strings: GuestStrings): string => {
  if (note?.state !== 'refused') return '';
  const { reason } = note;
  return reason && reason in strings.orderRefused ? strings.orderRefused[reason as keyof GuestStrings['orderRefused']] : strings.orderFailed;
};

export function LineList({ rows, strings, onOrder }: {
  rows: readonly LineRow[];
  strings: GuestStrings;
  /** Left out: this guest can do nothing with them now. */
  onOrder?(what: 'cancel' | 'send', ref: string): void;
}) {
  if (rows.length === 0) return null;
  return (
    <ol className="share-own share-line" aria-label={strings.line}>
      {rows.map(({ id, name, host, common, own, text, canSend, note }, before) => {
        // Until the answer is there, and after a yes until the line is without it.
        const isAsked = note !== undefined && note.state !== 'refused';
        return (
          <li key={id} data-own={own || undefined}>
            <span className="share-state">{before + 1}</span>
            <PersonName name={name} host={host} common={common} you={own} strings={strings} />
            <span className="share-own-text" title={text}>{text}</span>
            {own && <span className="share-line-place">{before === 0 ? strings.lineNext : strings.lineBefore(before)}</span>}
            {own && canSend && onOrder && (
              <button type="button" aria-label={strings.sendOwn} title={strings.sendOwn} disabled={isAsked} onClick={() => onOrder('send', id)}>{strings.send}</button>
            )}
            {own && onOrder && (
              <button type="button" className="share-dismiss" aria-label={strings.cancelOwn} title={strings.cancelOwn} disabled={isAsked} onClick={() => onOrder('cancel', id)}>✕</button>
            )}
            {own && orderText(note, strings) && <span className="share-own-reason">{orderText(note, strings)}</span>}
          </li>
        );
      })}
    </ol>
  );
}
