import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScheduledJob } from '../scheduler/scheduler';
import { setAgentPresenceHost } from './agentPresence';
import { scheduleOrigin } from '../scheduler/scheduleCtl';
import {
  autoApprove, autoApproveRefusal, dropAutoApproveTab, isOnlyMarked, noteForeignWork, noteReading, noteRelayWork, setAutoApproveTerminals,
} from './autoApproveHost';
import type { ChatDrivenConfig } from './chatDriven';
import { useAutoApproveHost } from './useAutoApproveHost';

// What App hands over (projects, config, scheduled jobs, relay links) up to the answer for a tab.
const chats: ChatDrivenConfig = {
  telegramEnabled: true, telegramRemoteControl: true, telegramAllowGroups: false,
  telegramAllowedChats: [{ chatId: '7', commands: true }],
  discordEnabled: false, discordRemoteControl: false, discordAllowedChannels: [],
  slackEnabled: false, slackRemoteControl: false, slackAllowedChannels: [],
} as unknown as ChatDrivenConfig;
const projects = (telegramChatId?: string) => [
  { terminals: [{ id: 'a', telegramChatId }, { id: 'b' }] }, { terminals: [{ id: 'c' }] },
];
const job = { id: 'j', command: 'x', enabled: true, terminalId: 'c', bySecretary: true } as unknown as ScheduledJob;
const base = {
  projects: projects(), chats, jobs: [] as ScheduledJob[], isLoaded: () => true, parentOf: (id: string) => (id === 'b' ? 'a' : undefined),
};
const answers = () => ['a', 'b', 'c'].map((id) => autoApproveRefusal(id));

beforeEach(() => {
  setAgentPresenceHost(() => 'running');
  setAutoApproveTerminals({ live: () => undefined, readScreen: () => null, isClaude: () => true });
});
afterEach(() => {
  cleanup();
  ['a', 'b', 'c'].forEach(dropAutoApproveTab);
  setAutoApproveTerminals(null);
  setAgentPresenceHost(() => undefined);
});

describe('useAutoApproveHost', () => {
  it('hands over the linked chats, and the mark stays when a link goes', () => {
    const { rerender } = renderHook(useAutoApproveHost, { initialProps: base });
    expect(answers()).toEqual([null, null, null]);
    rerender({ ...base, projects: projects('7') });
    expect(answers()).toEqual(['chat', 'relay', null]);
    rerender({ ...base, projects: projects('8') });
    expect(answers()).toEqual(['chat', 'relay', null]);
  });

  it('goes by the switch of the chats', () => {
    renderHook(useAutoApproveHost, { initialProps: { ...base, projects: projects('7'), chats: { ...chats, telegramRemoteControl: false } } });
    expect(answers()).toEqual([null, null, null]);
  });

  it('hands over the jobs of the secretary and the relay links', () => {
    const { rerender } = renderHook(useAutoApproveHost, { initialProps: { ...base, jobs: [job] } });
    expect(answers()).toEqual([null, null, 'secretary']);
    noteForeignWork('a', 'guests');
    rerender(base);
    expect(answers()).toEqual(['guests', 'relay', null]);
  });

  it('forgets the marks of tabs that are gone once the projects are there, and keeps the others', () => {
    ['a', 'closed'].forEach((id) => noteForeignWork(id, 'guests'));
    const isMarked = () => ['a', 'closed'].map((id) => isOnlyMarked(id));
    // Not loaded yet, and loaded without a project: that says nothing about the tabs.
    const { rerender, unmount } = renderHook(useAutoApproveHost, { initialProps: { ...base, projects: projects().slice(2), isLoaded: (): boolean => false } });
    rerender({ ...base, projects: projects().slice(1), isLoaded: () => false });
    expect(isMarked()).toEqual([true, true]);
    rerender({ ...base, projects: projects('8') });
    expect(isMarked()).toEqual([true, false]);
    // Only once: a tab that comes later is not judged.
    noteForeignWork('closed', 'guests');
    rerender({ ...base, projects: projects('9') });
    expect(isMarked()).toEqual([true, true]);
    unmount();
    const second = renderHook(useAutoApproveHost, { initialProps: { ...base, projects: projects().slice(2) } });
    second.rerender(base);
    expect(isMarked()).toEqual([true, true]);
    dropAutoApproveTab('closed');
    expect(localStorage.getItem('octo-foreign-work')).not.toContain('closed');
  });

  it('counts a command from a tab that is closed as from somebody else', () => {
    const { rerender } = renderHook(useAutoApproveHost, { initialProps: base });
    noteRelayWork('a', 'c');
    expect(answers()).toEqual([null, null, null]);
    // The last mark goes with its tab, and a process of that tab still has its token.
    noteForeignWork('a', 'guests');
    dropAutoApproveTab('a');
    rerender({ ...base, projects: projects().slice(1) });
    expect(scheduleOrigin(false, 'a')).toEqual({ fromMarked: true });
    noteRelayWork('a', 'c');
    expect(autoApproveRefusal('c')).toBe('relay');
  });

  it('marks a tab that reads one with a mark, unless it is closed or not known', () => {
    const { rerender } = renderHook(useAutoApproveHost, { initialProps: base });
    noteReading('c', 'a');
    expect(answers()).toEqual([null, null, null]);
    noteForeignWork('a', 'guests');
    noteReading(undefined, 'a');
    noteReading('a', 'a');
    noteReading('c', 'b');
    // b was started by a.
    expect(answers()).toEqual(['guests', 'relay', 'relay']);
    dropAutoApproveTab('c');
    rerender({ ...base, projects: projects().slice(0, 1) });
    noteReading('c', 'a');
    expect(autoApproveRefusal('c')).toBeNull();
  });

  it('switches everything off and refuses when it stops', () => {
    const { unmount } = renderHook(useAutoApproveHost, { initialProps: base });
    autoApprove.setGlobal(true);
    unmount();
    expect(autoApprove.isGlobalOn()).toBe(false);
    expect(answers()).toEqual(['starting', 'starting', 'starting']);
  });
});
