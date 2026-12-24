// Runs the shell of the release steps in fork-release.yml against a fake `gh`:
// which draft is reused, when a run stops, and that only the early step creates.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'fork-release.yml'), 'utf8');
const CHECK = 'Check the release tag before the long build';
const CREATE = 'Create the draft release before the long build';
const UPLOAD = 'Upload the assets to the draft release';
const SHA = 'commit-being-built';
const skip = process.platform === 'win32' ? 'needs bash' : false;

function stepLines(name) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`      - name: ${name}`);
  assert.notEqual(start, -1, `no step "${name}"`);
  const end = lines.findIndex((line, i) => i > start && /^ {6}- /.test(line));
  return lines.slice(start, end === -1 ? undefined : end);
}

function stepScript(name) {
  const lines = stepLines(name);
  const run = lines.indexOf('        run: |');
  assert.notEqual(run, -1, `step "${name}" has no run block`);
  return lines.slice(run + 1).map((line) => line.slice(10)).join('\n');
}

const FAKE_GH = `#!/bin/bash
printf '%s\\n' "$*" >> "$GH_CALLS"
case "$1 $2" in
  "release view")
    case "$FAKE_RELEASE" in
      none) echo "release not found" >&2; exit 1 ;;
      error) echo "HTTP 502: Bad Gateway" >&2; exit 1 ;;
    esac
    draft="\${FAKE_RELEASE%%:*}"; target="\${FAKE_RELEASE#*:}"
    case " $* " in
      *" -q "*) echo "$draft $target" ;;
      *) printf '{"isDraft":%s,"targetCommitish":"%s"}\\n' "$draft" "$target" ;;
    esac ;;
  "release create")
    if [ -n "$FAKE_CREATE_ERROR" ]; then echo "$FAKE_CREATE_ERROR" >&2; exit 1; fi ;;
esac
`;

/** release: 'none' | 'error' | '<isDraft>:<target commit>' */
function runStep(name, release, extraEnv = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fork-release-step-'));
  try {
    const bin = path.join(dir, 'bin');
    const work = path.join(dir, 'work');
    for (const sub of ['src-tauri', 'scripts', '.github/release', 'release-out']) mkdirSync(path.join(work, sub), { recursive: true });
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    writeFileSync(path.join(bin, 'git'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    writeFileSync(path.join(work, 'src-tauri', 'tauri.macos.conf.json'), '{"version":"1.2.3"}');
    writeFileSync(path.join(work, 'src-tauri', 'tauri.conf.json'), '{"version":"1.2.3"}');
    copyFileSync(path.join(repoRoot, 'scripts', 'changelog-section.mjs'), path.join(work, 'scripts', 'changelog-section.mjs'));
    writeFileSync(path.join(work, 'CHANGELOG.md'), '## [1.2.3] - 2026-12-24\n\n- entry\n');
    writeFileSync(path.join(work, '.github', 'release', 'notes-header.md'), 'install guide\n');
    writeFileSync(path.join(work, 'release-out', 'latest.json'), '{}');
    writeFileSync(path.join(dir, 'step.sh'), stepScript(name));
    writeFileSync(path.join(dir, 'calls'), '');
    writeFileSync(path.join(dir, 'output'), '');
    // The runner's default shell for `run:` is `bash -e {0}`.
    const result = spawnSync('/bin/bash', ['-e', path.join(dir, 'step.sh')], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        GH_CALLS: path.join(dir, 'calls'),
        FAKE_RELEASE: release,
        RELEASE_TAG: 'v1.2.3',
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: path.join(dir, 'output'),
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: SHA,
        GITHUB_REF_NAME: 'main',
        ...extraEnv,
      },
    });
    const notes = path.join(dir, 'release-notes.md');
    return {
      status: result.status,
      out: result.stdout + result.stderr,
      calls: readFileSync(path.join(dir, 'calls'), 'utf8'),
      output: readFileSync(path.join(dir, 'output'), 'utf8'),
      notes: existsSync(notes) ? readFileSync(notes, 'utf8') : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the draft is created after the audit and before the build, the upload comes last', () => {
  const order = [
    CHECK,
    'Block the release on known vulnerabilities in the shipped lockfile',
    CREATE,
    'Build the fork bundle (app signed with the fork certificate or ad-hoc, signed updater artifacts)',
    'Verify the app signature',
    UPLOAD,
  ].map((name) => workflow.indexOf(`      - name: ${name}\n`));
  assert.ok(order.every((at) => at !== -1), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Run once, in the create step; the other mention is in its error message.
  const creates = (text) => text.split('\n').filter((line) => line.includes('gh release create') && !/^\s*(#|echo )/.test(line)).length;
  assert.equal(creates(workflow), 1);
  assert.equal(creates(stepScript(CREATE)), 1);
  assert.ok(stepLines(CHECK).includes('        id: release'));
  assert.ok(stepLines(CREATE).includes("        if: steps.release.outputs.draft != 'true'"));
});

test('check: no release yet lets the create step run', { skip }, () => {
  const r = runStep(CHECK, 'none');
  assert.equal(r.status, 0, r.out);
  assert.equal(r.output, '');
});

test('check: a draft of the same commit is reused', { skip }, () => {
  const r = runStep(CHECK, `true:${SHA}`);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.output, 'draft=true\n');
});

test('check: another commit, a published release and an API error stop', { skip }, () => {
  for (const [release, message] of [
    ['true:other-commit', /made for commit other-commit, but this run builds commit-being-built[\s\S]*gh release delete v1\.2\.3 --yes -R o\/r/],
    [`false:${SHA}`, /already published/],
    ['error', /HTTP 502[\s\S]*Could not check whether release/],
  ]) {
    const r = runStep(CHECK, release);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, message);
    assert.equal(r.output, '');
  }
});

test('create: makes a draft on this commit, with notes and without assets', { skip }, () => {
  const r = runStep(CREATE, 'none');
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /^release create v1\.2\.3 --draft --title v1\.2\.3 .*--generate-notes --target commit-being-built --repo o\/r\n$/);
  assert.doesNotMatch(r.calls, /release-out/);
  assert.equal(r.notes, '- entry\n\ninstall guide\n');
});

test('create: a 403 fails the step and names both ways out', { skip }, () => {
  const r = runStep(CREATE, 'none', { FAKE_CREATE_ERROR: 'HTTP 403: Resource not accessible by integration' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^HTTP 403: Resource not accessible by integration$/m);
  assert.match(r.out, /::error::Could not create the draft release v1\.2\.3.*a plain re-run fails again/);
  assert.match(r.out, /::error::Either dispatch a new run from main.*gh release create v1\.2\.3 --draft .*--target commit-being-built -R o\/r/);
});

test('upload: replaces the assets of the draft of this commit', { skip }, () => {
  const r = runStep(UPLOAD, `true:${SHA}`);
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /\nrelease upload v1\.2\.3 release-out\/latest\.json --clobber --repo o\/r\n$/);
});

test('upload: a missing, unreadable, foreign or published release gets no assets', { skip }, () => {
  for (const [release, message] of [
    ['none', /Could not read the draft release/],
    ['error', /Could not read the draft release/],
    ['true:other-commit', /now targets other-commit/],
    [`false:${SHA}`, /already published/],
  ]) {
    const r = runStep(UPLOAD, release);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, message);
    assert.doesNotMatch(r.calls, /release (upload|create)/);
  }
});
