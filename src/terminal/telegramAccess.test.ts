import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isProtectedConfigPath, keepProtectedConfig } from './agentBoardStorage';
import {
  DEFAULT_TELEGRAM_ACCESS,
  allowTelegramChat,
  isAllowedSender,
  isTelegramChatId,
  keepTelegramAccess,
  migrateTelegramAccess,
  normalizeTelegramAllowedChats,
  saveTelegramLinkChat,
  advanceTelegramCursor,
  liveTelegramCursor,
  telegramLinkNotice,
  telegramRetryDelayMs,
  telegramCommandUpdates,
  telegramMigrationDue,
  telegramMirrorTarget,
  type TelegramAllowedChat,
} from './telegramAccess';

const priv = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '11', label: '', commands: true, ...over });
const group = (over: Partial<TelegramAllowedChat> = {}): TelegramAllowedChat => ({ chatId: '-22', label: '', commands: true, allowedUserIds: ['11'], ...over });
const NONE = { mirror: false, commands: false };

describe('isAllowedSender', () => {
  it('an unlisted chat gets nothing, whatever the type', () => {
    for (const type of ['private', 'group', 'supergroup', 'channel', null, undefined]) {
      expect(isAllowedSender([], true, 11, 11, type)).toEqual(NONE);
      expect(isAllowedSender([priv()], true, 99, 99, type)).toEqual(NONE);
    }
  });

  it('private: listed is enough to mirror; commands need the switch', () => {
    expect(isAllowedSender([priv()], false, 11, 11, 'private')).toEqual({ mirror: true, commands: true });
    expect(isAllowedSender([priv({ commands: false })], false, 11, 11, 'private')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([priv()], false, '11', null, null)).toEqual({ mirror: true, commands: true });
  });

  it('group: nothing at all while groups are off', () => {
    expect(isAllowedSender([group()], false, -22, 11, 'group')).toEqual(NONE);
    expect(isAllowedSender([group()], false, -22, 11, 'supergroup')).toEqual(NONE);
    expect(isAllowedSender([group()], false, '-22', null, null)).toEqual(NONE);
  });

  it('group: commands need the group switch, the chat switch and a listed sender', () => {
    expect(isAllowedSender([group()], true, -22, 11, 'group')).toEqual({ mirror: true, commands: true });
    expect(isAllowedSender([group()], true, -22, 33, 'supergroup')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group()], true, -22, null, 'group')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group({ commands: false })], true, -22, 11, 'group')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group({ allowedUserIds: undefined })], true, -22, 11, 'group')).toEqual({ mirror: true, commands: false });
    expect(isAllowedSender([group({ allowedUserIds: [] })], true, -22, 11, 'group')).toEqual({ mirror: true, commands: false });
  });

  it('channels, unknown types and a type that contradicts the id get nothing', () => {
    expect(isAllowedSender([group()], true, -22, 11, 'channel')).toEqual(NONE);
    expect(isAllowedSender([priv()], true, 11, 11, 'something-new')).toEqual(NONE);
    // A group must not pass as private and so skip the sender check.
    expect(isAllowedSender([group()], true, -22, 33, 'private')).toEqual(NONE);
    expect(isAllowedSender([priv()], true, 11, 11, 'group')).toEqual(NONE);
  });
});

describe('telegramCommandUpdates / telegramMirrorTarget', () => {
  const agent = { telegramAllowedChats: [priv(), group(), priv({ chatId: '12', commands: false })], telegramAllowGroups: true };

  it('keeps only the updates that may command, in order', () => {
    const updates = [
      { update_id: 1, chat_id: 99, from_id: 99, chat_type: 'private', text: '/projects' },
      { update_id: 2, chat_id: 11, from_id: 11, chat_type: 'private', text: '/project a' },
      { update_id: 3, chat_id: 12, from_id: 12, chat_type: 'private', text: '/disconnect' },
      { update_id: 4, chat_id: -22, from_id: 33, chat_type: 'group', text: '!help' },
      { update_id: 5, chat_id: -22, from_id: 11, chat_type: 'group', text: '!keys' },
      { update_id: 6, chat_id: -22, chat_type: 'group', text: 'ls' },
    ];
    expect(telegramCommandUpdates(agent, updates).map((u) => u.update_id)).toEqual([2, 5]);
    expect(telegramCommandUpdates({ telegramAllowedChats: [], telegramAllowGroups: false }, updates)).toEqual([]);
    expect(telegramCommandUpdates(agent, undefined)).toEqual([]);
  });

  it('the mirror target is the chat id, or empty (nothing is sent) when it is not allowed', () => {
    expect(telegramMirrorTarget(agent, ' 11 ')).toBe('11');
    expect(telegramMirrorTarget(agent, '12')).toBe('12');
    expect(telegramMirrorTarget(agent, '-22')).toBe('-22');
    expect(telegramMirrorTarget({ ...agent, telegramAllowGroups: false }, '-22')).toBe('');
    expect(telegramMirrorTarget(agent, '99')).toBe('');
    expect(telegramMirrorTarget(agent, '')).toBe('');
    expect(telegramMirrorTarget(agent, undefined)).toBe('');
  });
});

describe('normalizeTelegramAllowedChats', () => {
  it('keeps valid rows, drops the rest, and never turns commands on by accident', () => {
    expect(normalizeTelegramAllowedChats([
      { chatId: 11, label: 'me', commands: true },
      { chatId: '-22', commands: 'yes', allowedUserIds: [11, ' 12 ', 'x', null] },
      { chatId: '11', commands: false },
      { chatId: '@name', commands: true },
      { chatId: '0' },
      null,
      'x',
    ])).toEqual([
      { chatId: '11', label: 'me', commands: true },
      { chatId: '-22', label: '', commands: false, allowedUserIds: ['11', '12'] },
    ]);
    expect(normalizeTelegramAllowedChats({ chatId: '11' })).toEqual([]);
    expect(normalizeTelegramAllowedChats(undefined)).toEqual([]);
  });
});

describe('allowTelegramChat (the connect-chat window)', () => {
  it('adds a private chat with commands on and a group with commands off', () => {
    expect(allowTelegramChat([], '11', 'me')).toEqual([{ chatId: '11', label: 'me', commands: true }]);
    expect(allowTelegramChat([], '-22', 'team')).toEqual([{ chatId: '-22', label: 'team', commands: false }]);
  });

  it('leaves an existing row and unusable ids alone', () => {
    const list = [priv({ commands: false, label: 'kept' })];
    expect(allowTelegramChat(list, '11', 'other')).toBe(list);
    expect(allowTelegramChat(list, '', 'x')).toBe(list);
    expect(allowTelegramChat(list, '@name', 'x')).toBe(list);
  });
});

describe('migrateTelegramAccess', () => {
  const base = { ...DEFAULT_TELEGRAM_ACCESS, telegramRemoteControl: false };
  const projects = [
    { telegramChatId: '-22', terminals: [{ telegramChatId: '11' }, { telegramChatId: '' }, { telegramChatId: ' 11 ' }] },
    { terminals: [{ telegramChatId: '12' }, { telegramChatId: '@name' }] },
    {},
  ];

  it('moves tab and project chats without commands (a stranger may have linked them) and asks for a review', () => {
    const change = migrateTelegramAccess(base, projects);
    expect(change).toEqual({
      telegramAccessMigrated: true,
      telegramReviewMigratedChats: true,
      telegramAllowedChats: [
        { chatId: '-22', label: '', commands: false, needsReview: true },
        { chatId: '11', label: '', commands: false, needsReview: true },
        { chatId: '12', label: '', commands: false, needsReview: true },
      ],
    });
    const rules = { telegramAllowedChats: change!.telegramAllowedChats, telegramAllowGroups: true };
    expect(telegramCommandUpdates(rules, [{ chat_id: 11, from_id: 11, chat_type: 'private' }])).toEqual([]);
    expect(['11', '12', '-22'].map((id) => telegramMirrorTarget(rules, id))).toEqual(['', '', '']);
  });

  it('a moved chat gets nothing until the review marker is cleared, even with commands on', () => {
    expect(isAllowedSender([priv({ needsReview: true })], true, 11, 11, 'private')).toEqual(NONE);
    expect(isAllowedSender([group({ needsReview: true })], true, -22, 11, 'group')).toEqual(NONE);
    expect(isAllowedSender([priv({ needsReview: false })], true, 11, 11, 'private')).toEqual({ mirror: true, commands: true });
  });

  it('saving the connect-chat window for a moved chat does not confirm it; another id is a new entry', () => {
    const moved = migrateTelegramAccess(base, [{ telegramChatId: '11' }])!.telegramAllowedChats;
    expect(allowTelegramChat(moved, '11', 'x')).toBe(moved);
    expect(allowTelegramChat(moved, '33', 'me')).toEqual([...moved, { chatId: '33', label: 'me', commands: true }]);
  });

  it('the marker survives the config file; an odd value counts as not reviewed', () => {
    expect(normalizeTelegramAllowedChats([{ chatId: '11', needsReview: true }, { chatId: '12', needsReview: 'x' }, { chatId: '13', needsReview: false }]))
      .toEqual([
        { chatId: '11', label: '', commands: false, needsReview: true },
        { chatId: '12', label: '', commands: false, needsReview: true },
        { chatId: '13', label: '', commands: false },
      ]);
  });

  it('nothing to move: no review; remote control is left alone when it was off', () => {
    expect(migrateTelegramAccess(base, [])).toEqual({ telegramAccessMigrated: true, telegramAllowedChats: [] });
  });

  it('turning remote control off is recorded apart from the review', () => {
    expect(migrateTelegramAccess({ ...base, telegramRemoteControl: true }, []))
      .toEqual({ telegramAccessMigrated: true, telegramAllowedChats: [], telegramRemoteControl: false, telegramRemoteTurnedOff: true });
    expect(migrateTelegramAccess({ ...base, telegramRemoteControl: true }, projects))
      .toMatchObject({ telegramRemoteControl: false, telegramRemoteTurnedOff: true, telegramReviewMigratedChats: true });
  });

  it('runs only once and keeps rows the user already added', () => {
    expect(migrateTelegramAccess({ ...base, telegramAccessMigrated: true, telegramRemoteControl: true }, projects)).toBeNull();
    const kept = priv({ label: 'kept' });
    const only11 = [{ telegramChatId: '11' }];
    expect(migrateTelegramAccess({ ...base, telegramAllowedChats: [kept] }, only11)).toEqual({ telegramAccessMigrated: true, telegramAllowedChats: [kept] });
  });
});

describe('saveTelegramLinkChat (Save in the connect-chat window)', () => {
  const old = { storedChatIds: ['11', '-22'], pickedFromDetect: false, remoteControl: false };

  it('an old link that is not listed yet goes in unconfirmed: the window was filled in with it', () => {
    expect(saveTelegramLinkChat([], ' 11 ', 'x', old)).toEqual([{ chatId: '11', label: 'x', commands: false, needsReview: true }]);
    expect(saveTelegramLinkChat([], '-22', '', old)).toEqual([{ chatId: '-22', label: '', commands: false, needsReview: true }]);
    expect(telegramLinkNotice([], saveTelegramLinkChat([], '11', 'x', old), '11')).toBe('needsReview');
  });

  it('while remote control is on, a new private chat gets commands off and the window says so', () => {
    const on = { ...old, pickedFromDetect: true, remoteControl: true };
    const added = saveTelegramLinkChat([], '33', 'me', on);
    expect(added).toEqual([{ chatId: '33', label: 'me', commands: false }]);
    expect(telegramLinkNotice([], added, ' 33 ')).toBe('commandsOff');
    // Said once: the chat is listed now. An allowed one keeps its commands.
    expect(telegramLinkNotice(added, saveTelegramLinkChat(added, '33', 'me', on), '33')).toBeNull();
    expect(saveTelegramLinkChat([priv()], '11', 'x', on)).toEqual([priv()]);
    // Nothing to say with remote control off, and never about a group (always off at first).
    expect(telegramLinkNotice([], saveTelegramLinkChat([], '33', 'me', old), '33')).toBeNull();
    expect(telegramLinkNotice([], saveTelegramLinkChat([], '-44', 'team', on), '-44')).toBeNull();
  });

  it('a different id, or one picked from Detect, is a new entry with the usual defaults', () => {
    expect(saveTelegramLinkChat([], '33', 'me', old)).toEqual([{ chatId: '33', label: 'me', commands: true }]);
    expect(saveTelegramLinkChat([], '-44', 'team', old)).toEqual([{ chatId: '-44', label: 'team', commands: false }]);
    expect(saveTelegramLinkChat([], '11', 'me', { ...old, pickedFromDetect: true })).toEqual([{ chatId: '11', label: 'me', commands: true }]);
    expect(saveTelegramLinkChat([], '11', 'me', { ...old, storedChatIds: ['', undefined] })).toEqual([{ chatId: '11', label: 'me', commands: true }]);
  });

  it('a listed chat stays as it is, confirmed or not, even when picked from Detect', () => {
    const confirmed = [priv()];
    const waiting = [priv({ commands: false, needsReview: true })];
    for (const pickedFromDetect of [false, true]) {
      expect(saveTelegramLinkChat(confirmed, '11', 'x', { ...old, pickedFromDetect })).toBe(confirmed);
      expect(saveTelegramLinkChat(waiting, '11', 'x', { ...old, pickedFromDetect })).toBe(waiting);
    }
    expect(telegramLinkNotice(confirmed, confirmed, '11')).toBeNull();
    expect(telegramLinkNotice(waiting, waiting, ' 11 ')).toBe('needsReview');
    expect(telegramLinkNotice(waiting, waiting, '33')).toBeNull();
    expect(telegramLinkNotice(waiting, waiting, '')).toBeNull();
  });

  it('unlinking (an empty id) adds nothing', () => {
    const list = [priv()];
    expect(saveTelegramLinkChat(list, '', '', old)).toBe(list);
  });
});

describe('isTelegramChatId (the connect-chat window refuses anything else)', () => {
  it.each(['11', '-22', '-1000000000022', ' 11 '])('accepts %j', (id) => expect(isTelegramChatId(id)).toBe(true));
  it.each(['@name', '', '0', '-', '1.5', '+11', '11 22', 'https://t.me/name'])('refuses %j', (id) => expect(isTelegramChatId(id)).toBe(false));
});

describe('telegramMigrationDue', () => {
  const ok = { mainWindow: true, projectsLoaded: true, projectsDegraded: false, debugBuild: false, dbImport: { kind: 'none' as const, corruptBackup: null } };

  it('waits while the old database has not been moved into the new one (it is tried again on the next start)', () => {
    expect(telegramMigrationDue({ ...ok, dbImport: { kind: 'imported', corruptBackup: null } })).toBe(true);
    expect(telegramMigrationDue({ ...ok, dbImport: { kind: 'notMoved', corruptBackup: null } })).toBe(false);
    expect(telegramMigrationDue({ ...ok, dbImport: { kind: 'failed', corruptBackup: null } })).toBe(false);
    for (const kind of ['none', 'imported'] as const) {
      expect(telegramMigrationDue({ ...ok, dbImport: { kind, corruptBackup: '/x/bbarit.v4.db.corrupt-1.bak' } })).toBe(false);
    }
    // Not answered yet, the call failed, or a state this version does not know.
    expect(telegramMigrationDue({ ...ok, dbImport: null })).toBe(false);
    expect(telegramMigrationDue({ ...ok, dbImport: { kind: 'later' as never, corruptBackup: null } })).toBe(false);
  });

  it('only in the main window of a release build, on a project list that was really read', () => {
    expect(telegramMigrationDue(ok)).toBe(true);
    expect(telegramMigrationDue({ ...ok, mainWindow: false })).toBe(false);
    expect(telegramMigrationDue({ ...ok, projectsLoaded: false })).toBe(false);
    expect(telegramMigrationDue({ ...ok, projectsDegraded: true })).toBe(false);
    expect(telegramMigrationDue({ ...ok, debugBuild: true })).toBe(false);
  });
});

it('remote control waits longer after each failed read, up to 15 s, and not at all after a success', () => {
  expect([0, 1, 2, 3, 4, 5, 500].map(telegramRetryDelayMs)).toEqual([0, 1_000, 2_000, 5_000, 15_000, 15_000, 15_000]);
});

describe('the remote control cursor (null = throw the waiting messages away first)', () => {
  const at = (telegramEnabled: boolean, telegramRemoteControl: boolean) => ({ telegramEnabled, telegramRemoteControl });
  const cursor = { token: 'tok-of-t1', offset: 900 };

  it('is kept while remote control stays on for the same bot', () => {
    expect(liveTelegramCursor(cursor, at(true, true), 'tok-of-t1')).toBe(cursor);
  });

  it('is lost when either switch goes off, and turning it on does not bring it back', () => {
    for (const off of [at(false, false), at(true, false), at(false, true)]) {
      const lost = liveTelegramCursor(cursor, off, 'tok-of-t1');
      expect(lost).toBeNull();
      expect(liveTelegramCursor(lost, at(true, true), 'tok-of-t1')).toBeNull();
    }
  });

  it('is lost with another token, also when the first one loads after the app started', () => {
    expect(liveTelegramCursor(cursor, at(true, true), 'tok-of-t2')).toBeNull();
    expect(liveTelegramCursor({ token: '', offset: 5 }, at(true, true), 'tok-of-t1')).toBeNull();
  });

  it('moves only forward, and a late answer for another bot never moves it', () => {
    expect(advanceTelegramCursor(cursor, 'tok-of-t1', 901)).toEqual({ token: 'tok-of-t1', offset: 901 });
    for (const next of [900, 5, null, undefined]) expect(advanceTelegramCursor(cursor, 'tok-of-t1', next)).toBe(cursor);
    const newBot = { token: 'tok-of-t2', offset: 3 };
    expect(advanceTelegramCursor(newBot, 'tok-of-t1', 900)).toBe(newBot);
    expect(advanceTelegramCursor(null, 'tok-of-t1', 900)).toBeNull();
  });
});

describe('keepTelegramAccess (Settings saves its own copy of agent settings on close)', () => {
  it('takes the access values from the current config, everything else from the panel', () => {
    const current = { claudeModel: 'old', telegramAllowedChats: [priv()], telegramAllowGroups: false, telegramRemoteControl: false, telegramAccessMigrated: true, telegramReviewMigratedChats: true, telegramRemoteTurnedOff: true };
    const panel = { claudeModel: 'new', telegramAllowedChats: [], telegramAllowGroups: true, telegramRemoteControl: true, telegramAccessMigrated: false, telegramReviewMigratedChats: false, telegramRemoteTurnedOff: false };
    expect(keepTelegramAccess(current, panel)).toEqual({ ...current, claudeModel: 'new' });
  });
});

describe('agents cannot change any Telegram switch or notice through config.patch', () => {
  it.each([
    ...Object.keys(DEFAULT_TELEGRAM_ACCESS), 'telegramEnabled', 'telegramMirrorCommands', 'telegramMirrorOutput', 'telegramRemoteControl',
  ])('agent.%s', (key) => {
    expect(isProtectedConfigPath(`agent.${key}`)).toBe(true);
    expect(keepProtectedConfig<unknown>({ agent: { [key]: 'saved' } }, { agent: { [key]: 'patched' } })).toEqual({ agent: { [key]: 'saved' } });
  });
});

// App.tsx is too large to mount in a test; these keep the access check wired in.
describe('App.tsx wiring', () => {
  const app = readFileSync('src/App.tsx', 'utf8');

  it('the poller reads updates only through the access check', () => {
    const start = app.indexOf('// Telegram remote control (polling)');
    const end = app.indexOf('// Discord remote control (polling)');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const poller = app.slice(start, end);
    expect(poller.match(/for \(const u of /g)).toHaveLength(1);
    expect(poller).toContain('for (const u of telegramCommandUpdates(getConfigSnapshot().agent, res?.updates)) {');
    expect(poller).not.toContain('telegramAllowedChats');
  });

  it('the Broker Harness window neither polls nor migrates, and the move waits for a real project list', () => {
    const migration = app.slice(app.indexOf('// Once, after the saved projects are in place'), app.indexOf('// Telegram remote control (polling)'));
    expect(migration).toMatch(/^[^\n]*\n\s*useEffect\(\(\) => \{\n\s*if \(!telegramMigrationDue\(\{/);
    for (const arg of [
      'mainWindow: !isHarnessWindowRef.current,',
      'projectsLoaded: projectsLoadedRef.current,',
      'projectsDegraded: projectsLoadDegraded,',
      'debugBuild: hostDebugBuild(getPtyRecovery(), import.meta.env.DEV),',
      'dbImport: dbImportStatus,',
    ]) expect(migration).toContain(arg);
    // Re-runs when the import status arrives after the projects.
    expect(migration).toContain('}, [projects, dbImportStatus, updateConfig]);');
    expect(app).toContain('projectsLoadDegraded = kvKeyDegraded(STORAGE_KEY);');
    expect(app).toMatch(/invoke<DbImportStatus \| null>\('db_import_status'\)\.then\(\(status\) => \{\n\s*setDbImportStatus\(status \?\? null\);/);
    expect(app).toMatch(/\/\/ Telegram remote control \(polling\)\n\s*useEffect\(\(\) => \{\n(\s*\/\/[^\n]*\n)*\s*if \(isHarnessWindowRef\.current\) return;/);
  });

  it('after being off, the poller throws the waiting messages away before it reads any', () => {
    const poller = app.slice(app.indexOf('// Telegram remote control (polling)'), app.indexOf('// Discord remote control (polling)'));
    const check = poller.indexOf('telegramCursorRef.current = liveTelegramCursor(telegramCursorRef.current, agentSettings, telegramBotToken);');
    expect(check).toBeGreaterThan(0);
    // The cursor is dropped while it is off, so before the early returns.
    expect(check).toBeLessThan(poller.indexOf('if (!agentSettings.telegramEnabled) return;'));
    // No cursor at app start: what was sent while the app was closed is thrown away too.
    expect(app).toContain('const telegramCursorRef = useRef<TelegramCursor | null>(null);');
    // A cursor exists only after the skip succeeded, and the read uses it.
    const steps = ['if (!cursor) {', "'telegram_skip_pending_updates'", 'if (cancelled) return;', 'telegramCursorRef.current = cursor;', "'telegram_get_updates_any'", 'offset: cursor.offset }','if (cancelled || telegramCursorRef.current !== cursor) return;', 'telegramCommandUpdates('];
    let at = poller.indexOf('try {');
    for (const step of steps) {
      const next = poller.indexOf(step, at);
      expect(next, step).toBeGreaterThan(at);
      at = next;
    }
    // A replaced bot token: the new bot's old messages must not run either.
    expect(app).toMatch(/if \(next !== telegramBotTokenRef\.current\) telegramCursorRef\.current = null;\n\s*telegramBotTokenRef\.current = next;/);
  });

  it('the poller asks Telegram only through ask(), which keeps the error for Settings and delays the next try', () => {
    const poller = app.slice(app.indexOf('// Telegram remote control (polling)'), app.indexOf('// Discord remote control (polling)'));
    expect(poller.match(/\binvoke</g)).toHaveLength(1);
    expect(poller).toMatch(/note\(null\);\n\s*return res;\n\s*\} catch \(err\) \{\n\s*note\(telegramErrorText\(err, telegramBotToken\)\);\n\s*throw err;/);
    expect(poller).toContain('at: Date.now() + telegramRetryDelayMs(failures) };');
    expect(poller.indexOf('Date.now() < telegramRetryRef.current.at) return;')).toBeLessThan(poller.indexOf('telegramPollInFlightRef.current = true;'));
    expect(app).toContain('telegramReceiveError={telegramReceiveError}');
  });

  it('Detect in Settings pauses remote control and always gives the choice in the config back', () => {
    expect(app).toMatch(/onTelegramDetecting=\{\(active\) => \{\n\s*if \(active\) telegramCursorRef\.current = null;\n\s*setAgentSettingsState\(\(prev\) => \(\{ \.\.\.prev, telegramRemoteControl: !active && getConfigSnapshot\(\)\.agent\.telegramRemoteControl \}\)\);/);
  });

  it('Detect in the connect-chat window ignores an answer for a token replaced meanwhile', () => {
    const detect = app.slice(app.indexOf('const detectTelegramChatsForLink = useCallback'), app.indexOf('const sendTelegramLinkTestMessage = useCallback'));
    const guard = 'if (telegramBotTokenRef.current !== telegramBotToken) return;';
    // After each of the two reads and in the error path.
    expect(detect.split(guard)).toHaveLength(4);
    expect(detect.indexOf(guard)).toBeLessThan(detect.indexOf('advanceTelegramCursor('));
    expect(detect).not.toMatch(/telegramCursorRef\.current = (?!advanceTelegramCursor\()/);
  });

  it('the connect-chat window never shows a raw request error (its URL holds the bot token)', () => {
    const link = app.slice(app.indexOf('const detectTelegramChatsForLink = useCallback'), app.indexOf('const saveTelegramLink = useCallback'));
    expect(link.match(/telegramErrorText\(err, telegramBotToken\)/g)).toHaveLength(2);
    expect(link).not.toContain('String(err)');
  });

  it('Save in the connect-chat window refuses bad ids and tells when the chat stays off', () => {
    const save = app.slice(app.indexOf('const saveTelegramLink = useCallback'), app.indexOf('const captureProjectReorderRects'));
    expect(save.indexOf("'app.telegram.chatIdInvalid'")).toBeGreaterThan(0);
    expect(save.indexOf("'app.telegram.chatIdInvalid'")).toBeLessThan(save.indexOf('setProjects('));
    expect(save).toContain('saveTelegramLinkChat(');
    expect(save).not.toContain('allowTelegramChat(');
    expect(save).toContain("'app.telegram.chatNeedsReview'");
    expect(save).toContain("'app.telegram.chatCommandsOff'");
    expect(save).toContain('remoteControl: agent.telegramRemoteControl');
    // The notice compares with the list as it was before this save.
    expect(save.indexOf('telegramLinkNotice(')).toBeLessThan(save.indexOf('updateConfig('));
  });

  it('no terminal mirrors to a chat without the access check', () => {
    expect(app).not.toMatch(/chatId: terminal\.telegramChatId/);
    const mirrors = app.match(/telegram=\{\{/g) ?? [];
    expect(mirrors.length).toBeGreaterThan(0);
    expect(app.match(/chatId: telegramMirrorTarget\(appConfig\.agent, terminal\.telegramChatId\),/g)).toHaveLength(mirrors.length);
  });
});
