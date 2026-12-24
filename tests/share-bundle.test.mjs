// The page for guests of a shared terminal (vite.share.config.ts) is served to other people
// under a strict CSP, so what ends up in it is checked on the built files.
import assert from 'node:assert/strict';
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
  const modules = Object.keys(output.find(file => file.type === 'chunk').modules)
    .map(id => id.replaceAll('\\', '/').replaceAll('\0', ''));
  const root = repoRoot.replaceAll('\\', '/');
  const own = modules.filter(id => id.startsWith(`${root}src/`)).map(id => id.slice(root.length));
  assert.ok(own.includes('src/share/guest/main.tsx'));
  assert.deepEqual(own.filter(id => !id.startsWith('src/share/')), []);
  assert.deepEqual(own.filter(id => /\/dev\.tsx|Fixture/.test(id)), []);
  assert.deepEqual(modules.filter(id => id.includes('@tauri-apps')), []);
  assert.doesNotMatch(text['share.js'], /@tauri-apps|__TAURI/);
});

test('no code is made from text, which the CSP forbids', () => {
  assert.doesNotMatch(text['share.js'], /\beval\(|new Function\b/);
});
