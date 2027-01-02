// The page for guests of a shared terminal (vite.share.config.ts) is served to other people
// under a strict CSP, so what ends up in it is checked on the built files.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** Names inside React, never requested: XML namespaces and the link in its error messages. */
const HARMLESS_URLS = [
  'http://www.w3.org/1998/Math/MathML',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/XML/1998/namespace',
  'https://react.dev/errors/',
];

let output;
let text;

before(async () => {
  const result = await build({
    root: repoRoot,
    configFile: path.join(repoRoot, 'vite.share.config.ts'),
    logLevel: 'error',
    build: { write: false },
  });
  output = result.output;
  text = Object.fromEntries(output.map(file => [file.fileName, String(file.type === 'chunk' ? file.code : file.source)]));
});

test('the build that packages the app builds this page too, after the main one that empties dist', async () => {
  const json = async file => JSON.parse(await readFile(path.join(repoRoot, file), 'utf8'));
  const { build: packaging } = await json('src-tauri/tauri.conf.json');
  const { scripts } = await json('package.json');
  assert.equal(packaging.beforeBuildCommand, 'npm run build');
  assert.equal(packaging.frontendDist, '../dist');
  assert.match(scripts.build, /vite build && npm run build:share$/);
  assert.equal(scripts['build:share'], 'vite build --config vite.share.config.ts');
});

test('there is one page, one script and one stylesheet, with fixed names', () => {
  assert.deepEqual(Object.keys(text).sort(), ['share.css', 'share.html', 'share.js']);
});

test('the page has nothing inline and loads only the two fixed files', () => {
  const html = text['share.html'];
  const loaded = [...html.matchAll(/\s(?:src|href)="([^"]*)"/g)].map(m => m[1]).sort();
  assert.deepEqual(loaded, ['/share-assets/share.css', '/share-assets/share.js']);
  assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=/i);
  for (const [, attributes, body] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(attributes, /src=/);
    assert.equal(body.trim(), '');
  }
});

test('no file points at another site', () => {
  for (const [name, content] of Object.entries(text)) {
    const urls = [...content.matchAll(/(?:https?|wss?):\/\/[^\s"'`)\\]+/g)].map(m => m[0]);
    assert.deepEqual(urls.filter(url => !HARMLESS_URLS.includes(url)), [], name);
  }
  assert.doesNotMatch(text['share.css'], /url\(|@import/);
});

test('it holds only the guest module and its libraries, nothing of the app or Tauri', () => {
  const root = repoRoot.replaceAll('\\', '/');
  const packages = new Set();
  const own = [];
  for (const id of Object.keys(output.find(file => file.type === 'chunk').modules)) {
    const file = id.replaceAll('\\', '/').replaceAll('\0', '').replace(/\?.*$/, '');
    const inPackage = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file);
    if (inPackage) packages.add(inPackage[1]);
    else own.push(file.startsWith(root) ? file.slice(root.length) : file);
  }
  assert.deepEqual([...packages].sort(), ['@xterm/addon-unicode11', 'react', 'react-dom', 'scheduler', 'xterm']);
  assert.ok(own.includes('src/share/guest/main.tsx'));
  // What both sides of a share use, by name: a new file here is a decision, not an accident.
  const shared = new Set([
    'src/share/protocol.ts', 'src/share/emojiText.ts', 'src/share/chatLayout.ts', 'src/share/chatLinks.ts',
  ]);
  const allowed = id => id === 'share.html' || shared.has(id)
    || (/^src\/share\/(?:emoji|reactions)\//.test(id) && !/\.test\.tsx?$/.test(id))
    || (id.startsWith('src/share/guest/') && id !== 'src/share/guest/dev.tsx');
  assert.deepEqual(own.filter(id => !allowed(id)), []);
  assert.doesNotMatch(text['share.js'], /@tauri-apps|__TAURI/);
});

test('no code is made from text, which the CSP forbids', () => {
  assert.doesNotMatch(text['share.js'], /\beval\(|new Function\b/);
});
