// An address from the chat is opened only after the reader has seen all of it.

import { useEffect, useId, useRef } from 'react';
import type { GuestStrings } from './strings';

export function LinkDialog({ url, strings, onClose }: { url: URL; strings: GuestStrings; onClose(): void }) {
  const titleId = useId();
  const textId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const from = document.activeElement;
    // Enter must not open it right away.
    ref.current?.querySelector('button')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation(); // the sheet under it stays open
        closeRef.current();
      }
      if (event.key !== 'Tab' || !ref.current) return;
      const [first, last] = [ref.current.querySelector<HTMLElement>('a')!, ref.current.querySelector<HTMLElement>('button')!];
      const at = document.activeElement;
      event.preventDefault();
      (at === last ? first : last).focus();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (from instanceof HTMLElement && from.isConnected) from.focus();
    };
  }, []);

  return (
    <div className="share-dialog-back" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="share-dialog" ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={textId}>
        <h2 id={titleId}>{strings.linkTitle}</h2>
        <div id={textId}>
          {/* As the browser reads it: letters of other alphabets that look like ours show as xn--. */}
          <p className="share-address">{url.href}</p>
          <p className="share-address-host">{strings.linkHost(url.host)}</p>
          <p>{strings.linkWarning}</p>
        </div>
        <div className="share-dialog-buttons">
          <a href={url.href} target="_blank" rel="noopener noreferrer" onClick={() => setTimeout(onClose) /* once the browser has followed it */}>{strings.linkOpen}</a>
          <button type="button" onClick={onClose}>{strings.cancel}</button>
        </div>
      </div>
    </div>
  );
}
