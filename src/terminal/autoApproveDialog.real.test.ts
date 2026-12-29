import { describe, expect, it } from 'vitest';
import { readPermissionDialog } from './autoApproveDialog';

/**
 * Screens copied from a running Claude Code 2.1.358 (155 columns, 2026-12-27). The dialog takes the
 * place of the input box, and its question stands right below a dotted line.
 */
const WIDE = '╌'.repeat(155);
const TOP = '─'.repeat(155);

const bash = (command: string[], second: string) => [
  '',
  '  Creating empty file probe3.txt',
  '  ⎿  $ touch probe3.txt',
  '',
  TOP,
  ' Bash command',
  ' Create empty file probe3.txt',
  WIDE,
  ...command,
  WIDE,
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  `   2. ${second}`,
  '   3. Yes, and switch to auto mode · auto mode handles these prompts for you',
  '   4. No',
  '',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
].join('\n');

const edit = [
  '',
  '⏺ Update(README.md)',
  '',
  TOP,
  ' Edit file',
  ' README.md',
  WIDE,
  ' 1 -alpha',
  ' 1 +beta',
  WIDE,
  ' Do you want to make this edit to README.md?',
  ' ❯ 1. Yes',
  '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)',
  '   3. No',
  '',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
].join('\n');

const fetch = [
  '',
  '⏺ Fetch(https://example.com)',
  '',
  TOP,
  ' Fetch                                                                 ctrl+x r to report unwanted prompt',
  ' Claude wants to fetch content from example.com',
  WIDE,
  ' url: https://example.com/',
  ' prompt: title',
  WIDE,
  ' Do you want to allow Claude to fetch this content?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for example.com",
  '   3. No, and tell Claude what to do differently',
  '',
  ' enter to confirm · esc to cancel',
].join('\n');

/** Its text was copied without empty rows and lines; those are as in the edit dialog. */
const create = [
  '',
  '⏺ Write(new.txt)',
  '',
  TOP,
  ' Create file',
  ' new.txt',
  WIDE,
  '  1 hello',
  WIDE,
  ' Do you want to create new.txt?',
  ' ❯ 1. Yes',
  '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)',
  '   3. No',
  '',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
].join('\n');

describe('readPermissionDialog on screens of a running Claude Code', () => {
  it('knows the Bash dialog, with one command row and with two', () => {
    expect(readPermissionDialog(bash([' touch probe3.txt'], 'Yes, and always allow access to /private/tmp/proj from this project')))
      .toMatchObject({ question: 'Do you want to proceed?' });
    expect(readPermissionDialog(bash([' │ touch probe5.txt', ' │ touch probe6.txt'], "Yes, and don't ask again for touch probe5.txt and touch probe6.txt commands in /private/tmp/proj")))
      .toMatchObject({ question: 'Do you want to proceed?' });
  });

  it('knows the edit dialog', () => {
    expect(readPermissionDialog(edit)).toMatchObject({ question: 'Do you want to make this edit to README.md?' });
  });

  it('knows the fetch dialog', () => {
    expect(readPermissionDialog(fetch)).toMatchObject({ question: 'Do you want to allow Claude to fetch this content?' });
  });

  it('leaves the dialog of a new file to the user, for its question alone', () => {
    expect(readPermissionDialog(create)).toBeNull();
    expect(readPermissionDialog(create.replace('create new.txt', 'make this edit to new.txt'))).not.toBeNull();
  });
});
