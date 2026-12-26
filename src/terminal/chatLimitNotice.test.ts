import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { de } from '../i18n/de';
import { en } from '../i18n/en';
import { es } from '../i18n/es';
import { fr } from '../i18n/fr';
import { it as italian } from '../i18n/it';
import { ja } from '../i18n/ja';
import { ko } from '../i18n/ko';
import { zh } from '../i18n/zh';
import { chatLimitToast, onChatLimitNotice, reportChatReadHeld, type ChatLimitNotice } from './chatLimitNotice';

afterEach(() => { vi.restoreAllMocks(); });

const READ: ChatLimitNotice = { kind: 'read', service: 'slack', waitMs: 170_000, all: true };

it('is a plain notice, not a finished task', () => {
  const toast = chatLimitToast({ kind: 'send', service: 'discord' }, (key) => en[key]);
  expect(toast).toMatchObject({ id: 'chat-limit:send:discord', kind: 'info', terminalId: '', duration: '', title: 'A message to Discord was not sent' });
  expect(chatLimitToast(READ, (key) => en[key])).toMatchObject({ id: 'chat-limit:read:slack', kind: 'info' });
});

it('says which service, about how long, and the 2-minute rule, in every language', () => {
  for (const words of [de, en, es, fr, italian, ja, ko, zh]) {
    const { title, prompt } = chatLimitToast(READ, (key) => words[key]);
    expect(title).toContain('Slack');
    expect(prompt).toMatch(/3.*2/);
    const some = chatLimitToast({ ...READ, all: false }, (key) => words[key]);
    expect(some.title).toContain('Slack');
    expect(some.title).not.toBe(title);
    expect(some.prompt).toBe(prompt);
    const send = chatLimitToast({ kind: 'send', service: 'slack' }, (key) => words[key]);
    expect(title + prompt + some.title + send.title + send.prompt).not.toMatch(/[{}]/);
  }
  expect(chatLimitToast({ ...READ, all: false }, (key) => en[key]).title).toBe('Commands from some Slack channels are not read for a while');
});

it('a held read is logged and shown', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: ChatLimitNotice[] = [];
  const off = onChatLimitNotice((notice) => seen.push(notice));
  reportChatReadHeld('slack', 170_000, true);
  off();
  reportChatReadHeld('discord', 170_000, false);
  expect(seen).toEqual([READ]);
  expect(warn.mock.calls).toEqual([
    ['[slack] rate limit: commands are not read for about 170 s'],
    ['[discord] rate limit: commands from some channels are not read for about 170 s'],
  ]);
});

// App.tsx is too large to mount in a test.
it('App.tsx shows the toast as it is made here, and hides the "Task complete" label on it', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const start = app.indexOf('useEffect(() => onChatLimitNotice((notice) => {');
  expect(start).toBeGreaterThan(0);
  const handler = app.slice(start, app.indexOf('[dismissTaskToast]);', start));
  expect(handler).toContain('const { showMs, ...toast } = chatLimitToast(notice, tLatestRef.current);');
  expect(handler).toContain('.filter((t) => t.id !== toast.id), toast]');
  expect(app).toContain(`{toast.kind !== 'info' && <span className="task-bubble-done">`);
  for (const service of ['discord', 'slack']) expect(app).toContain(`chatPacerByToken('${service}', reportChatReadHeld,`);
});

it('App.tsx offers to go to a project only on a toast that has one', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const start = app.indexOf('{taskToasts.map((toast) => (');
  const bubble = app.slice(start, app.indexOf('className="task-bubble-close"', start));
  expect(bubble).toContain(`title={!(toast.projectId || toast.terminalId) ? undefined : toast.kind === 'blocked' ? 'Go to waiting agent' : 'Go to completed project'}`);
  expect(bubble).toMatch(/\{\(toast\.projectId \|\| toast\.terminalId\) && \(\s*<button\s*className="task-bubble-jump"/);
});
