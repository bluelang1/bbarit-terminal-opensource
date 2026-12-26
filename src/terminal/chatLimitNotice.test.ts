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

const READ: ChatLimitNotice = { kind: 'read', service: 'slack', waitMs: 170_000 };

it('is a plain notice, not a finished task', () => {
  const toast = chatLimitToast({ kind: 'send', service: 'discord' }, (key) => en[key]);
  expect(toast).toMatchObject({ id: 'chat-limit:send:discord', kind: 'info', terminalId: '', duration: '', title: 'A message to Discord was not sent' });
  expect(chatLimitToast(READ, (key) => en[key])).toMatchObject({ id: 'chat-limit:read:slack', kind: 'info' });
});

it('says which service, about how long, and the 2-minute rule, in every language', () => {
  for (const words of [de, en, es, fr, italian, ja, ko, zh]) {
    const { title, prompt } = chatLimitToast(READ, (key) => words[key]);
    expect(title + prompt).toContain('Slack');
    expect(prompt).toMatch(/3.*2/);
    const send = chatLimitToast({ kind: 'send', service: 'slack' }, (key) => words[key]);
    expect(title + prompt + send.title + send.prompt).not.toMatch(/[{}]/);
  }
});

it('a held read is logged and shown', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: ChatLimitNotice[] = [];
  const off = onChatLimitNotice((notice) => seen.push(notice));
  reportChatReadHeld('slack', 170_000);
  off();
  reportChatReadHeld('slack', 170_000);
  expect(seen).toEqual([READ]);
  expect(warn).toHaveBeenCalledWith('[slack] rate limit: asked to wait 170 s before reading again');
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
  for (const service of ['discord', 'slack']) expect(app).toContain(`chatPacerByToken('${service}', reportChatReadHeld)`);
});
