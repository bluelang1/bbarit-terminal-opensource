// "Are you sure" for ending a share or an invite, and for automatic approval in all tabs. The same
// look and keys as the app's confirm dialog (App.tsx, renderConfirmModal), which only App.tsx can open.
import { useId, useRef } from 'react';
import { useDialogFocus } from '../../a11y/dialogFocus';
import { isUserClick } from '../../components/userClick';
import './share-host.css';

export interface ShareConfirmProps {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm(): void;
  onCancel(): void;
  /** A choice that belongs to the question, between the message and the buttons. */
  children?: React.ReactNode;
  /** Only the person at this computer can confirm: a click by a script does nothing, and there is no hint label. */
  userOnly?: boolean;
}

export function ShareConfirm({ title, message, confirmLabel, cancelLabel, onConfirm, onCancel, children, userOnly = false }: ShareConfirmProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  useDialogFocus(boxRef, true, { initialFocus: () => cancelRef.current, onEscape: onCancel });
  return (
    <div className="confirm-overlay share-host-confirm" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div ref={boxRef} className="confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`}>
        <div id={`${id}-title`} className="confirm-title">{title}</div>
        <p id={`${id}-text`} className="confirm-message">{message}</p>
        {children}
        <div className="confirm-actions">
          <button ref={cancelRef} type="button" className="confirm-cancel" onClick={onCancel}>{cancelLabel}</button>
          <button
            type="button"
            className="confirm-ok danger"
            data-hint={userOnly ? 'off' : undefined}
            onClick={(e) => { if (!userOnly || isUserClick(e)) onConfirm(); }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
