// The words of one chat message on the guest page. A link opens in a new tab, and that page learns
// nothing about this one.
import { useMemo } from 'react';
import { chatParts } from '../chatLinks';

export function ChatText({ text }: { text: string }) {
  const parts = useMemo(() => chatParts(text), [text]);
  return (
    <div className="share-chat-words">
      {parts.map(({ text: words, href }, i) => (href === undefined ? words : (
        <a key={i} className="share-chat-link" href={href} target="_blank" rel="noopener noreferrer nofollow">{words}</a>
      )))}
    </div>
  );
}
