// The switches of automatic approval (terminal/autoApproveHost.ts): the one for all tabs in the
// "Approval requests" tab, the one of a tab in the terminal's button strip, and the mark of a row.
import { useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Shield, ShieldCheck, ShieldOff } from 'lucide-react';
import { useTranslation } from '../i18n';
import { isMainWindow } from '../mainWindow';
import { ShareConfirm } from '../share/host/ShareConfirm';
import { nextChoice } from '../terminal/autoApprove';
import * as autoApproveHost from '../terminal/autoApproveHost';
import { autoApprove, useAutoApproveTab } from '../terminal/autoApproveHost';
import type { ForeignReason } from '../terminal/foreignWork';
import { isInteractiveAgentTerminal } from '../terminal/terminalSubmit';
import { isUserClick } from './userClick';

const ON_COLOR = '#f59e0b';

/**
 * Goes on only after a question; off at once. `data-hint="off"`: a hint label clicks by script, which
 * `isUserClick` does not take.
 */
export function AutoApproveGlobalSwitch() {
  const { t } = useTranslation();
  const isOn = useSyncExternalStore(autoApprove.subscribe, autoApprove.isGlobalOn);
  const { approved, left } = useSyncExternalStore(autoApprove.subscribe, autoApprove.totals);
  /** Where the open question is shown: out of the panel, but inside the element with the theme. */
  const [askingIn, setAskingIn] = useState<Element | null>(null);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px 6px', fontSize: 11, flexWrap: 'wrap' }}>
      {askingIn && createPortal(
        <ShareConfirm
          userOnly
          title={t('autoApprove.confirm.title')}
          message={t('autoApprove.confirm.text')}
          confirmLabel={t('autoApprove.confirm.yes')}
          cancelLabel={t('common.cancel')}
          onCancel={() => setAskingIn(null)}
          onConfirm={() => { setAskingIn(null); autoApprove.setGlobal(true); }}
        />,
        askingIn,
      )}
      <button
        type="button"
        role="switch"
        aria-checked={isOn}
        data-guide="auto-approve"
        data-hint="off"
        title={t('autoApprove.globalTip')}
        onClick={(e) => {
          if (!isUserClick(e)) return;
          if (isOn) { autoApprove.setGlobal(false); return; }
          // A click does not focus a button in WebKit, and the question gives the focus back to what had it.
          e.currentTarget.focus({ preventScroll: true });
          setAskingIn(e.currentTarget.closest('.terminal-app') ?? document.body);
        }}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 7px', cursor: 'pointer',
          fontSize: 11, fontWeight: 600, borderRadius: 'var(--brutal-radius)',
          border: `1px solid ${isOn ? ON_COLOR : 'rgba(255,255,255,0.25)'}`,
          background: isOn ? ON_COLOR : 'none', color: isOn ? '#000' : 'rgba(255,255,255,0.85)',
        }}
      >
        {isOn ? <ShieldCheck size={12} /> : <Shield size={12} />}
        {t('autoApprove.global')}
      </button>
      {(isOn || approved + left > 0) && (
        <span data-auto-approve-totals style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)' }}>
          {t('autoApprove.totals').replace('{approved}', String(approved)).replace('{left}', String(left))}
        </span>
      )}
    </div>
  );
}

/** In the row of a waiting tab. */
export function AutoApproveMark({ terminalId }: { terminalId: string }) {
  const { t } = useTranslation();
  if (!useAutoApproveTab(terminalId).applies) return null;
  return (
    <span
      data-auto-approve-mark
      title={t('autoApprove.markTip')}
      style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, padding: '0 4px', borderRadius: 3, color: ON_COLOR, border: `1px solid ${ON_COLOR}` }}
    >
      {t('autoApprove.mark')}
    </span>
  );
}

/** Somebody else gave the tab work, and nobody but the user can do so now: the user decides. */
async function askToAllowAgain(terminalId: string, reason: ForeignReason, t: ReturnType<typeof useTranslation>['t']) {
  const { ask } = await import('@tauri-apps/plugin-dialog');
  // Asked again when more work came while the dialog was open: the answer was not about that.
  for (let revision = -1; revision !== autoApproveHost.workRevision(terminalId);) {
    revision = autoApproveHost.workRevision(terminalId);
    const isAllowed = await ask(`${t(`autoApprove.gave.${reason}`)}\n\n${t('autoApprove.allow.text')}`, {
      title: 'BBARIT Terminal', kind: 'warning', okLabel: t('autoApprove.allow.yes'), cancelLabel: t('autoApprove.allow.no'),
    });
    if (!isAllowed) { autoApprove.setChoice(terminalId, 'off'); return; }
    // Somebody can give it work right now: refused in any case.
    if (autoApproveHost.allowAgain(terminalId, revision) || !autoApproveHost.isOnlyMarked(terminalId)) return;
  }
}

/**
 * Each click goes to the next of the three choices. A refused tab can be switched off, and back to
 * following the switch for all tabs. Nothing in a plain shell or a popped-out window.
 */
export function AutoApproveTabButton({ terminalId, cliType, style, onMouseDown }: {
  terminalId: string;
  cliType: string | undefined;
  /** Of the other buttons in the strip. */
  style: CSSProperties;
  onMouseDown: (e: MouseEvent) => void;
}) {
  const { t } = useTranslation();
  const { choice, applies, refusal, isOnlyMarked, count, globalOn } = useAutoApproveTab(terminalId);
  // In a shell tab, only while an agent that was started by hand reports.
  if (!isMainWindow() || (!isInteractiveAgentTerminal(cliType) && refusal === 'noReport')) return null;

  /** What the user can allow again. */
  const reason = isOnlyMarked && refusal && refusal !== 'noReport' && refusal !== 'starting' ? refusal : null;
  const next = !refusal ? nextChoice(choice, globalOn) : choice === 'off' ? 'follow' : 'off';
  const state = refusal && choice !== 'off' ? t('autoApprove.tab.refused')
    : t(choice === 'follow' ? (globalOn ? 'autoApprove.tab.followOn' : 'autoApprove.tab.followOff') : `autoApprove.tab.${choice}`);
  const title = [
    state,
    ...(applies && count > 0 ? [t('autoApprove.tab.count').replace('{count}', String(count))] : []),
    ...(refusal ? [t(reason ? `autoApprove.gave.${reason}` : `autoApprove.why.${refusal}`)] : []),
    t(reason ? 'autoApprove.next.ask' : `autoApprove.next.${next}`),
  ].join('\n');
  const Icon = applies ? ShieldCheck : choice === 'off' ? ShieldOff : Shield;
  return (
    <button
      type="button"
      data-auto-approve={refusal ? 'refused' : choice}
      data-hint="off"
      title={title}
      aria-label={title.replace(/\n/g, '. ')}
      onMouseDown={onMouseDown}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isUserClick(e)) return;
        // Without a dialog nothing changes, so the tab stays refused.
        if (reason) void askToAllowAgain(terminalId, reason, t).catch(() => {});
        else autoApprove.setChoice(terminalId, next);
      }}
      style={{
        ...style,
        ...(applies ? { background: ON_COLOR, borderColor: ON_COLOR, color: '#000' } : {}),
        // A choice of this tab's own has a ring around it.
        ...(choice !== 'follow' ? { outline: `1px solid ${applies ? ON_COLOR : 'currentColor'}`, outlineOffset: 1 } : {}),
        ...(refusal ? { opacity: 0.4 } : {}),
        ...(applies && count > 0 ? { height: 30, flexDirection: 'column', gap: 1 } : {}),
      }}
    >
      <Icon size={10} />
      {applies && count > 0 && <span style={{ fontSize: 8, fontWeight: 700, lineHeight: 1 }}>{count > 99 ? '99+' : count}</span>}
    </button>
  );
}
