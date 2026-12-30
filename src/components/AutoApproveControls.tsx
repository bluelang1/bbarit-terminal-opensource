// The switches of automatic approval (terminal/autoApproveHost.ts): the one for all tabs in the
// "Approval requests" tab, the one of a tab in its label, and the mark of a row.
import { useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Shield, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import { useTranslation } from '../i18n';
import { isMainWindow } from '../mainWindow';
import { ShareConfirm } from '../share/host/ShareConfirm';
import { nextChoice } from '../terminal/autoApprove';
import * as autoApproveHost from '../terminal/autoApproveHost';
import { autoApprove, useAutoApproveTab } from '../terminal/autoApproveHost';
import type { ForeignReason } from '../terminal/foreignWork';
import { isInteractiveAgentTerminal } from '../terminal/terminalSubmit';
import { isUserClick } from './userClick';

/** The green of the shield of a tab that is on (`.tab-auto-approve` in App.css). */
const ON_COLOR = '#22c55e';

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
 * How the shield of a tab looks; the colours are in App.css (`.tab-auto-approve`). The rule: filled =
 * this tab's own "on", hollow = inherited from the switch for all tabs, green = approving now, red
 * slash = switched off here. Amber and dimmed: it cannot be used in this tab.
 */
const TAB_LOOKS = {
  followOff: Shield,
  followOn: ShieldCheck,
  on: ShieldCheck,
  off: ShieldOff,
  refused: ShieldAlert,
};

/**
 * Before the name of a terminal: in the label of its tab, or in the header of its pane in the layouts
 * without the tab row. Each click goes to the next of the three choices. A refused tab can be
 * switched off, and back to following the switch for all tabs. Nothing in a plain shell or a
 * popped-out window, and in a tab that is not the viewed one only while it is on.
 */
export function AutoApproveTabButton({ terminalId, cliType, isInView }: {
  terminalId: string;
  cliType: string | undefined;
  /** The user sees the terminal: the viewed tab, and every pane. */
  isInView: boolean;
}) {
  const { t } = useTranslation();
  const { choice, applies, refusal, isOnlyMarked, count, globalOn } = useAutoApproveTab(terminalId);
  // In a shell tab, only while an agent that was started by hand reports.
  if (!isMainWindow() || (!isInteractiveAgentTerminal(cliType) && refusal === 'noReport')) return null;
  if (!isInView && !applies && choice !== 'on') return null;

  /** What the user can allow again. */
  const reason = isOnlyMarked && refusal && refusal !== 'noReport' && refusal !== 'starting' ? refusal : null;
  const next = !refusal ? nextChoice(choice, globalOn) : choice === 'off' ? 'follow' : 'off';
  const look = refusal ? 'refused' : choice !== 'follow' ? choice : globalOn ? 'followOn' : 'followOff';
  const shownCount = look === 'on' ? count : 0;
  const state = refusal
    ? t('autoApprove.tab.refused').replace('{reason}', // Only marked by past work: what may have happened, not what is linked now.
      t(reason ? `autoApprove.gave.${reason}` : `autoApprove.why.${refusal}`))
    : t(`autoApprove.tab.${look}`);
  const title = shownCount > 0 ? `${state} · ${t('autoApprove.tab.count').replace('{count}', String(shownCount))}` : state;
  const Icon = TAB_LOOKS[look];
  return (
    <button
      type="button"
      className="tab-auto-approve"
      data-auto-approve={refusal ? 'refused' : choice}
      data-look={look}
      data-hint="off"
      title={title}
      aria-label={title}
      // The tab or pane must not start a drag, and the terminal keeps the keyboard focus. What listens
      // in the capture phase asks `isAutoApproveShield`.
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      // Two quick clicks are two choices; a double click on a pane's header maximises the pane.
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isUserClick(e)) return;
        // Without a dialog nothing changes, so the tab stays refused.
        if (reason) void askToAllowAgain(terminalId, reason, t).catch(() => {});
        else autoApprove.setChoice(terminalId, next);
      }}
    >
      <Icon size={12} aria-hidden="true" />
      {shownCount > 0 && <span>{shownCount > 99 ? '99+' : shownCount}</span>}
    </button>
  );
}
