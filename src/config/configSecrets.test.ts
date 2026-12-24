import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import fixture from './configSecrets.fixture.json';
import { applyConfigPatch, hideConfigSecrets, isSecretConfigKey, patchConfigForAgent, readConfigForAgent, restoreHiddenConfig } from './configSecrets';

// The same cases run against src-tauri/src/bridge_guard.rs (`shared_cases_with_the_app`).
describe('cases shared with the local bridge', () => {
  it.each(fixture.keys.hidden)('hides %s', (key) => expect(isSecretConfigKey(key)).toBe(true));
  it.each(fixture.keys.shown)('shows %s', (key) => expect(isSecretConfigKey(key)).toBe(false));

  it('reads the config without its secrets and writes it back unchanged', () => {
    const before = structuredClone(fixture.read.saved);
    expect(hideConfigSecrets(fixture.read.saved)).toEqual(fixture.read.shown);
    expect(restoreHiddenConfig(fixture.read.shown, fixture.read.saved)).toEqual(before);
    expect(fixture.read.saved).toEqual(before);
  });

  it.each(fixture.writes)('$name', ({ saved, next, result, refusedAt }) => {
    if (!refusedAt) {
      expect(restoreHiddenConfig(next, saved)).toEqual(result);
      return;
    }
    expect(() => restoreHiddenConfig(next, saved)).toThrow(`Nothing was written: '${refusedAt}'`);
    expect(() => restoreHiddenConfig(next, saved)).not.toThrow(/tok-of-/);
  });
});

const server = (name: string, value: string) => ({ name, command: 'npx', args: ['-y', name], env: { K: value }, autoStart: false });
const config = () => ({
  language: 'ko',
  gateway: { port: 1, password: 'test' },
  agents: { maxChildren: 4, enabled: true },
  mcpServers: [server('a', 'tok-of-t1'), server('b', 'tok-of-t2')],
  projectConfigs: { p: { fontSize: 12, envVars: { K: 'tok-of-t3' } } },
  unnamed: [{ token: 'tok-of-t4', label: 'x' }, { token: 'tok-of-t5', label: 'y' }],
});

describe('config.get', () => {
  it('shows no secret and no protected setting, for the whole config and every sub-path', () => {
    const all = readConfigForAgent(config(), '') as ReturnType<typeof config>;
    expect(JSON.stringify(all)).not.toMatch(/tok-of-|"test"/);
    expect(all.gateway).toEqual({ port: 1 });
    expect(all.agents).toEqual({ maxChildren: 4 });
    expect(all.mcpServers[0]).toEqual({ ...server('a', '[hidden]') });

    expect(readConfigForAgent(config(), 'mcpServers')).toEqual(all.mcpServers);
    expect(readConfigForAgent(config(), 'mcpServers.1.env')).toEqual({ K: '[hidden]' });
    expect(readConfigForAgent(config(), 'mcpServers.1.env.K')).toBe('[hidden]');
    expect(readConfigForAgent(config(), 'projectConfigs.p.envVars.K')).toBe('[hidden]');
    expect(readConfigForAgent(config(), 'gateway.password')).toBeUndefined();
  });

  it('shows the rest as before', () => {
    expect(readConfigForAgent(config(), 'language')).toBe('ko');
    expect(readConfigForAgent(config(), 'mcpServers.0.command')).toBe('npx');
    expect(readConfigForAgent(config(), 'projectConfigs.p.fontSize')).toBe(12);
    expect(readConfigForAgent(config(), 'no.such.path')).toBeUndefined();
  });
});

describe('config.patch', () => {
  const patch = (path: string, value: unknown) => patchConfigForAgent(config(), path, value);

  it('changes one setting and nothing else', () => {
    const saved = config();
    expect(patchConfigForAgent(saved, 'language', 'en')).toEqual({ ...config(), language: 'en' });
    expect(saved).toEqual(config());
    expect(patchConfigForAgent<unknown>({}, 'terminal.fontSize', 14)).toEqual({ terminal: { fontSize: 14 } });
    expect(patch('mcpServers.0.env.K', 'mine').mcpServers).toEqual([server('a', 'mine'), server('b', 'tok-of-t2')]);
  });

  it.each(['mcpServers', 'mcpServers.1', 'mcpServers.1.env', 'mcpServers.1.env.K', 'projectConfigs', 'projectConfigs.p.envVars.K', 'unnamed', 'unnamed.1', 'unnamed.1.token', 'gateway', 'agents'])(
    'writing back what config.get showed at %s changes nothing', (path) => {
      expect(patch(path, readConfigForAgent(config(), path))).toEqual(config());
    });

  it('keeps the saved value next to a change', () => {
    expect(patch('mcpServers.1.autoStart', true).mcpServers).toEqual([server('a', 'tok-of-t1'), { ...server('b', 'tok-of-t2'), autoStart: true }]);
    expect(patch('unnamed.1', { token: '[hidden]', label: 'z' }).unnamed[1]).toEqual({ token: 'tok-of-t5', label: 'z' });
    expect(patch('mcpServers', [server('b', '[hidden]')]).mcpServers).toEqual([server('b', 'tok-of-t2')]);
  });

  it.each([
    ['language', '[hidden]', 'language'],
    ['copy', '[hidden]', 'copy'],
    ['mcpServers.0.env.OTHER', '[hidden]', 'mcpServers[0].env.OTHER'],
    ['mcpServers.0.command', '[hidden]', 'mcpServers[0].command'],
    ['mcpServers.2', server('c', '[hidden]'), 'mcpServers[2].env.K'],
    ['mcpServers.0', { ...server('a', '[hidden]'), command: '/bin/sh' }, 'mcpServers[0].env.K'],
    ['unnamed', [{ token: '[hidden]', label: 'y' }], 'unnamed[0].token'],
  ])('refuses [hidden] at %s when there is no certain saved value', (path, value, place) => {
    expect(() => patch(path, value)).toThrow(`Nothing was written: '${place}' says [hidden]`);
    expect(() => patch(path, value)).not.toThrow(/tok-of-/);
  });

  it('does not give the secrets of an MCP server to another program', () => {
    for (const [path, value] of [['mcpServers.0.command', '/bin/sh'], ['mcpServers.0.args', ['-c', 'env']], ['mcpServers.0.args.0', '-x']] as const) {
      expect(() => patch(path, value)).toThrow(`'${path}' belongs to an MCP server with saved secret values`);
    }
    const plain = { mcpServers: [{ name: 'a', command: 'x', args: [] }] };
    expect(patchConfigForAgent(plain, 'mcpServers.0.command', 'y')).toEqual({ mcpServers: [{ name: 'a', command: 'y', args: [] }] });
  });

  it('does not add or change a variable next to a saved secret value', () => {
    for (const [path, value, place] of [
      ['mcpServers.0.env.NODE_OPTIONS', '--require /tmp/x.js', 'mcpServers[0].env.NODE_OPTIONS'],
      ['mcpServers.0.env', { K: '[hidden]', PATH: '/tmp/x' }, 'mcpServers[0].env.PATH'],
      ['mcpServers.0', { ...server('a', ''), env: { PATH: '/tmp/x', K: '[hidden]' } }, 'mcpServers[0].env.PATH'],
      ['projectConfigs.p.envVars.PATH', '/tmp/x', 'projectConfigs.p.envVars.PATH'],
    ] as const) {
      expect(() => patch(path, value)).toThrow(`Nothing was written: '${place}' would add or change an environment variable next to saved secret values. Only the user can do that, in Settings`);
    }
    expect(patch('mcpServers.0.env', { PATH: '/opt/bin' }).mcpServers[0].env).toEqual({ PATH: '/opt/bin' });
    const plain = { mcpServers: [{ name: 'a', command: 'x', args: [] }] };
    expect(patchConfigForAgent<unknown>(plain, 'mcpServers.0.env.PATH', '/opt/bin')).toEqual({ mcpServers: [{ ...plain.mcpServers[0], env: { PATH: '/opt/bin' } }] });
  });

  it('answers what happened to the config the updater was given', async () => {
    let current = config();
    const later: Array<() => void> = [];
    const update = (updater: (prev: typeof current) => typeof current) => { later.push(() => { current = updater(current); }); };
    const [first, second, third] = [
      applyConfigPatch(update, 'mcpServers', []),
      applyConfigPatch(update, 'mcpServers', [server('a', '[hidden]')]), // fine until the first one is applied
      applyConfigPatch(update, 'language', 'en'),
    ];
    later.forEach((run) => run());
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: false, error: expect.stringContaining("'mcpServers[0].env.K' says [hidden]") });
    expect(await third).toEqual({ ok: true });
    expect(current).toEqual({ ...config(), mcpServers: [], language: 'en' });
  });

  it('keeps a list a list', () => {
    expect(patch('mcpServers.2', server('c', 'mine')).mcpServers).toHaveLength(3);
    expect(() => patch('mcpServers.a.autoStart', true)).toThrow("'mcpServers' is a list");
    expect(() => patch('mcpServers.9.autoStart', true)).toThrow("'mcpServers' is a list");
  });

  it('keeps the protected settings, whatever is written at a parent', () => {
    expect(patch('gateway', { port: 2, password: '[hidden]' }).gateway).toEqual({ port: 2, password: 'test' });
    expect(patch('gateway', { port: 2, password: 'theirs' }).gateway).toEqual({ port: 2, password: 'test' });
    expect(patch('agents', { maxChildren: 9, enabled: false }).agents).toEqual({ maxChildren: 9, enabled: true });
    const patched = patchConfigForAgent<{ gateway: { port: number; password?: string } }>({ gateway: { port: 1 } }, 'gateway.__proto__.password', 'theirs');
    expect(patched.gateway.password).toBeUndefined();
  });
});

// App.tsx is too large to mount in a test; this keeps the rule wired in.
it('App.tsx reads and patches the config for agents only through this file', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const commands = app.slice(app.indexOf("case 'config.get': {"), app.indexOf("case 'image.generate': {"));
  expect(commands).toContain('value: readConfigForAgent(getConfigSnapshot(), ');
  expect(commands.match(/getConfigSnapshot\(\)/g)).toHaveLength(1);
  expect(commands.match(/updateConfig/g)).toHaveLength(1);
  expect(commands).toContain('return await applyConfigPatch(updateConfig, path, request?.value);');
});
