// Runs scripts/install-cloudflared.sh with a fake `curl` and `uname` first on PATH, so nothing is
// downloaded, and always with --dest or a made-up HOME. docs/TAB_SHARING.md
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(__dirname, '../../../scripts/install-cloudflared.sh');
const PROGRAM = '#!/bin/sh\necho "cloudflared version made-up"\n';

describe.skipIf(process.platform === 'win32')('install-cloudflared.sh', () => {
  let dir = '';
  let dest = '';
  const fake = (name: string, script: string) => {
    writeFileSync(path.join(dir, 'bin', name), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(dir, 'bin', name), 0o755);
  };
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bbarit-cf-install-'));
    dest = path.join(dir, 'a folder', 'bin');
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'served'), PROGRAM);
    fake('uname', '[ "$1" = -s ] && echo Linux || echo x86_64');
    fake('curl', `for a in "$@"; do echo "$a" >>"${dir}/curl.log"; [ "$last" = --output ] && cp "${dir}/served" "$a"; last=$a; done; true`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string, args = ['--dest', dest]) => spawnSync('/bin/sh', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: `${dir}/bin:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: path.join(dir, 'home') },
  });
  /** The script as it would be if the made-up program were the pinned release. */
  const pinned = () => {
    const sum = createHash('sha256').update(PROGRAM).digest('hex');
    const copy = path.join(dir, 'pinned.sh');
    writeFileSync(copy, readFileSync(SCRIPT, 'utf8').replace(/^(SHA256_LINUX_AMD64)=.*$/m, `$1=${sum}`));
    return copy;
  };

  it('should_install_the_pinned_release_when_the_sum_is_right', () => {
    const res = run(pinned());
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(readdirSync(dest)).toEqual(['cloudflared']);
    expect(readFileSync(path.join(dest, 'cloudflared'), 'utf8')).toBe(PROGRAM);
    expect(statSync(path.join(dest, 'cloudflared')).mode & 0o777).toBe(0o755);
    const version = /^VERSION=(.+)$/m.exec(readFileSync(SCRIPT, 'utf8'))![1];
    const asked = readFileSync(path.join(dir, 'curl.log'), 'utf8').trim().split('\n');
    expect(asked).toContain(`https://github.com/cloudflare/cloudflared/releases/download/${version}/cloudflared-linux-amd64`);
  });

  it('should_refuse_another_file_and_keep_what_is_there', () => {
    mkdirSync(dest, { recursive: true });
    writeFileSync(path.join(dest, 'cloudflared'), 'the old one');
    const res = run(SCRIPT);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not the expected file; nothing was installed');
    expect(readdirSync(dest)).toEqual(['cloudflared']);
    expect(readFileSync(path.join(dest, 'cloudflared'), 'utf8')).toBe('the old one');
  });

  it('should_leave_nothing_behind_when_the_download_fails', () => {
    fake('curl', 'exit 22');
    const res = run(SCRIPT);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the download failed');
    expect(readdirSync(dest)).toEqual([]);
  });

  it('should_refuse_an_unknown_computer_or_folder_before_any_download', () => {
    expect(run(SCRIPT, ['--dest', 'relative']).status).toBe(1);
    expect(run(SCRIPT, ['--help']).status).toBe(1);
    fake('uname', '[ "$1" = -s ] && echo Linux || echo riscv64');
    expect(run(SCRIPT).stderr).toContain('no download for Linux on riscv64');
    expect(existsSync(path.join(dir, 'curl.log'))).toBe(false);
    expect(existsSync(dest)).toBe(false);
  });

  it('should_unpack_only_the_program_on_a_mac', () => {
    fake('uname', '[ "$1" = -s ] && echo Darwin || echo arm64');
    const packed = path.join(dir, 'packed');
    mkdirSync(packed);
    writeFileSync(path.join(packed, 'cloudflared'), PROGRAM);
    writeFileSync(path.join(packed, 'extra'), 'not wanted');
    expect(spawnSync('tar', ['-czf', path.join(dir, 'served'), '-C', packed, 'cloudflared', 'extra']).status).toBe(0);
    const sum = createHash('sha256').update(readFileSync(path.join(dir, 'served'))).digest('hex');
    const copy = path.join(dir, 'pinned-mac.sh');
    writeFileSync(copy, readFileSync(SCRIPT, 'utf8').replace(/^(SHA256_DARWIN_ARM64)=.*$/m, `$1=${sum}`));
    const res = run(copy);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(readdirSync(dest)).toEqual(['cloudflared']);
    expect(readFileSync(path.join(dest, 'cloudflared'), 'utf8')).toBe(PROGRAM);
    expect(statSync(path.join(dest, 'cloudflared')).mode & 0o777).toBe(0o755);
    expect(readFileSync(path.join(dir, 'curl.log'), 'utf8')).toContain('/cloudflared-darwin-arm64.tgz');
  });

  it('should_install_into_the_folder_the_app_looks_in_and_close_it_to_others', () => {
    const octo = path.join(dir, 'home/.config/octo');
    mkdirSync(octo, { recursive: true });
    chmodSync(octo, 0o775);
    expect(run(pinned(), []).status).toBe(0);
    expect(readdirSync(path.join(octo, 'bin'))).toEqual(['cloudflared']);
    for (const folder of [octo, path.join(octo, 'bin')]) expect(statSync(folder).mode & 0o777).toBe(0o755);
  });

  it('should_refuse_a_linked_folder_which_the_app_would_not_use', () => {
    mkdirSync(path.join(dir, 'elsewhere'));
    mkdirSync(path.join(dir, 'home/.config'), { recursive: true });
    symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'home/.config/octo'));
    const res = run(pinned(), []);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('is a link');
    expect(readdirSync(path.join(dir, 'elsewhere'))).toEqual([]);
    expect(existsSync(path.join(dir, 'curl.log'))).toBe(false);
  });
});
