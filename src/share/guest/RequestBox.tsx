// The box under the terminal: requests for the agent, which the host's app types into the terminal.
// Chat has another place and another look (ChatPanel.tsx), so that nobody mixes them up.

import { useId, useState, type RefObject } from 'react';
import { MAX_REQUEST_CHARS, MAX_WAITING, type Person } from '../protocol';
import { Composer } from './Composer';
import type { Draft } from './draft';
import { LineList, orderText } from './LineList';
import { PersonName, TypingNote } from './Names';
import { isWaiting, type LineRow, type Orders, type OwnRequest } from './requests';
import type { GuestStrings } from './strings';

export interface RequestBoxProps {
  strings: GuestStrings;
  hidden: boolean;
  /** Connected, and the picture is live. */
  live: boolean;
  /** The host allows requests. */
  allowed: boolean;
  /** This guest, once the host has said the name. */
  me: { name: string; common?: boolean } | null;
  rows: readonly OwnRequest[];
  /** Everybody's requests that wait, in their order. */
  line: readonly LineRow[];
  orders: Orders;
  /** Left out: this guest can neither cancel nor send now. */
  onOrder?(what: 'cancel' | 'send', ref: string): void;
  writers: readonly Person[];
  draft: Draft;
  onDraft(next: Draft): void;
  onSend(): void;
  onLeave(): void;
  onWriting(on: boolean): void;
  onPutBack(row: OwnRequest): void;
  onDismiss(row: OwnRequest): void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
}

export const reasonOf = ({ state, reason }: Pick<OwnRequest, 'state' | 'reason'>, strings: GuestStrings): string => {
  if (state === 'lost') return strings.lostHint;
  if (state !== 'refused') return '';
  return reason ? strings.refused[reason] : strings.refusedUnknown;
};

export const stateName = (state: OwnRequest['state'], strings: GuestStrings): string => {
  if (state === 'sending') return strings.requestSending;
  return state === 'lost' ? strings.lost : strings.requestState[state];
};

export function RequestBox({
  strings, hidden, live, allowed, me, rows, line, orders, onOrder, writers, draft, onDraft, onSend, onLeave, onWriting, onPutBack, onDismiss,
  fieldRef,
}: RequestBoxProps) {
  const noteId = useId();
  const open = live && allowed;
  // Who only watches gets one line. Once it was open the field stays, with the text and the focus.
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const waiting = rows.filter(isWaiting).length;
  const full = waiting >= MAX_WAITING;
  const locked = opened && !live ? strings.notConnected : me?.common ? strings.requestLockedCommon : strings.requestLocked;
  const asTyped = open && <p className="share-ask-hint" id={`${noteId}-typed`}>{strings.requestAsTyped}</p>;
  // Those in the line are shown there.
  const others = rows.filter(row => !isWaiting(row) || !line.some(({ id }) => id === row.ref));

  return (
    <section className="share-ask" data-locked={!open || undefined} aria-label={strings.requestLabel} hidden={hidden}>
      <LineList rows={line} strings={strings} onOrder={onOrder} />
      {others.length > 0 && (
        <ul className="share-own" aria-label={strings.myRequests}>
          {others.map(row => {
            const said = orderText(row.ref === undefined ? undefined : orders[row.ref], strings);
            return (
              <li key={row.key} data-state={row.state}>
                <span className="share-state">{stateName(row.state, strings)}</span>
                <span className="share-own-text" title={row.text}>{row.text}</span>
                {(row.state === 'refused' || row.state === 'lost') && (
                  <>
                    <button type="button" onClick={() => onPutBack(row)}>{strings.putBack}</button>
                    <button type="button" className="share-dismiss" aria-label={strings.dismiss} title={strings.dismiss} onClick={() => onDismiss(row)}>×</button>
                    <span className="share-own-reason">{reasonOf(row, strings)}</span>
                  </>
                )}
                {said && <span className="share-own-reason">{said}</span>}
              </li>
            );
          })}
        </ul>
      )}
      <TypingNote writers={writers} strings={strings} />
      {opened && (
        <Composer
          label={strings.requestLabel} placeholder={strings.requestPlaceholder} max={MAX_REQUEST_CHARS}
          describedBy={open ? `${noteId} ${noteId}-typed` : noteId}
          draft={draft} onDraft={onDraft} locked={!open} full={full}
          onSend={onSend} onLeave={onLeave} onWriting={onWriting} fieldRef={fieldRef} strings={strings}
        />
      )}
      {asTyped}
      <p className="share-ask-note" id={noteId} aria-live="polite">
        {!open && <svg className="share-lock" viewBox="0 0 16 18" width="14" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.500" strokeLinejoin="round"><path d="M2 8.500 14 8l-.5 8L2.500 16.500ZM4.500 8c-.5-8 7-8 6.500 0" /></svg>}
        {/* The name as the host has it: a number can have been added to it. */}
        {!open && me?.common && <><PersonName {...me} you strings={strings} />{' · '}</>}
        {open ? (full ? strings.waitingFull(MAX_WAITING) : me && strings.sendAs(me.name)) : locked}
        {open && !full && me?.common && <> <span className="share-common" title={strings.commonHint}>{strings.commonMark}</span></>}
        {open && waiting > 0 && !full && ` · ${strings.waitingNow(waiting, MAX_WAITING)}`}
        {open && !full && <span className="share-send-keys">{` · ${strings.sendKeys}`}</span>}
      </p>
    </section>
  );
}
