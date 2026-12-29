// What the host reads about a tab whose agent does not report its state, before and while it is shared.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getTranslation } from '../../i18n';
import { AGENT_STATUS_EVENT } from '../../terminal/agentAlert';
import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import { submitKeyForTerminal } from '../../terminal/claudeSubmitKey';
import { resetInputGate, setInputGateSubmitKeyResolver } from '../../terminal/inputGate';
import { CollabBar, MANUAL_NOTICE_HEIGHT } from './CollabBar';
import { createFakeShareApi, fakeShare } from './fakeShareApi';
import type { SharedTab } from './shareApi';
import { SHARE_WARNING_SEEN_KEY, ShareDialog } from './ShareDialog';
import { createShareStore } from './shareStore';

const NOTICE = '이 탭은 앱이 상태를 알 수 없습니다. 화면이 그대로 보이고, 요청은 직접 보내야 합니다.';
const NOTICE_EN = "The app cannot see this tab's state. Its screen is shown as it is, and requests must be sent by hand.";
let presence: AgentPresence = 'left';
let cliType = 'codex';

beforeEach(() => {
  presence = 'left'; cliType = 'codex';
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
  setAgentPresenceHost(() => presence);
  setInputGateSubmitKeyResolver(() => submitKeyForTerminal({ cliType, agentRunning: presence === 'running' }));
});
afterEach(() => { cleanup(); resetInputGate(); setAgentPresenceHost(() => undefined); localStorage.clear(); });

const reports = (now: AgentPresence) => act(async () => {
  presence = now;
  window.dispatchEvent(new CustomEvent(AGENT_STATUS_EVENT, { detail: { terminalId: 't1', state: 'idle' } }));
});
async function bar(share: Partial<SharedTab> = {}, language = 'ko') {
  const store = createShareStore(createFakeShareApi({ shares: [fakeShare({ cliType, ...share })] }));
  const { container } = render(<CollabBar terminalId="t1" tabName="Tab" cliType={cliType} language={language} onManage={() => {}} store={store} />);
  await act(async () => {});
  return container.querySelector<HTMLElement>('.share-manual-notice');
}
async function dialog(shares: SharedTab[] = []) {
  const store = createShareStore(createFakeShareApi({ shares }));
  render(<ShareDialog terminalId="t1" tabName="Tab" cliType={cliType} language="ko" hostName="" onHostNameChange={() => {}} onClose={() => {}} store={store} />);
  await act(async () => {});
}

it('has the same words in both languages', () => {
  expect([getTranslation('ko', 'share.manualTab.notice'), getTranslation('en', 'share.manualTab.notice')]).toEqual([NOTICE, NOTICE_EN]);
});

it.each<[string, Partial<SharedTab>]>([
  ['live', {}], ['live with requests', { allowRequests: true }], ['paused', { state: 'paused' }],
])('stands below the bar for as long as the tab is shared: %s', async (_, share) => {
  const row = await bar(share);
  expect([row?.textContent, row?.title, row?.style.height]).toEqual([NOTICE, NOTICE, `${MANUAL_NOTICE_HEIGHT}px`]);
  // The terminal gives way to the bar because that one comes right after it.
  expect(row!.previousElementSibling!.className).toBe('share-bar');
});

it('keeps its height, without the words, while an agent reports there: the terminal is not resized', async () => {
  const row = await bar();
  await reports('running');
  expect([row!.isConnected, row!.textContent, row!.title, row!.style.height]).toEqual([true, '', '', `${MANUAL_NOTICE_HEIGHT}px`]);
  await reports('unknown');
  expect(row!.textContent).toBe(NOTICE);
});

it('speaks the language of the app', async () => {
  expect((await bar({}, 'en'))!.textContent).toBe(NOTICE_EN);
});

it.each(['claude', 'shell'])('is not there in another tab: %s', async (kind) => {
  cliType = kind;
  expect(await bar()).toBeNull();
  await dialog();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it.each<[string, () => SharedTab[]]>([['shared', () => []], ['shared again', () => [fakeShare({ cliType, state: 'paused' })]]])(
  'is in the dialog before the tab is %s', async (_, shares) => {
    await dialog(shares());
    const RISK = '에이전트가 꺼져 셸이 된 뒤 [보내기]를 누르면 줄에 있는 글(손님 글과 내 글)이 명령으로 실행될 수 있습니다.';
    expect([screen.getByText(NOTICE), screen.getByText(RISK)]).toHaveLength(2);
    expect(getTranslation('en', 'share.manualTab.risk')).toBe("If the agent has quit to a shell, pressing Send can run the text in the line (a guest's or yours) as a command.");
    // It does not say so of a tab that cannot be shared now, nor of one that reports.
    await reports('shell');
    expect([screen.queryByText(NOTICE), screen.queryByText(RISK)]).toEqual([null, null]);
    await reports('running');
    expect(screen.queryByText(NOTICE)).toBeNull();
  },
);
