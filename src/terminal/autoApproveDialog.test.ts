import { describe, expect, it } from 'vitest';
import { readPermissionDialog } from './autoApproveDialog';

const RULE = '─'.repeat(80);

const BASH = `
⏺ Bash(npm run test:run)
  ⎿  Running…

${RULE}
 Bash command

   npm run test:run -- src/terminal
   Run the terminal tests

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for: npm run test:run:*
   3. No

 Esc to cancel · Tab to amend · ctrl+e to explain
`;

const BASH_TWO_OPTIONS = `
 Bash command

   rm build/out.txt
   Remove the old output

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend
`;

const BASH_WRAPPED = `
 Bash command

   npm run test:run

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm run test:run commands in
      /Users/me/projects/a-rather-long-folder-name/worktrees/one
   3. No, and tell Claude what to do differently
`;

const EDIT = `
${RULE}
 Edit file
 src/a.ts
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 1 -const a = 1;
 1 +const a = 2;
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to make this edit to a.ts?
 ❯ 1. Yes
   2. Yes, allow all edits during this session (shift+tab)
   3. No

 Esc to cancel · Tab to amend
`;

const FETCH = `
 Fetch

   https://example.com/docs
   Claude wants to fetch content from example.com

 Do you want to allow Claude to fetch this content?
 ❯ 1. Yes
   2. Yes, and don't ask again for example.com
   3. No, and tell Claude what to do differently
`;

const BOXED = `
╭──────────────────────────────────────────────────────────────╮
│ Bash command                                                 │
│                                                              │
│   git status                                                 │
│                                                              │
│ Do you want to proceed?                                      │
│ ❯ 1. Yes                                                     │
│   2. Yes, and don't ask again for git status commands        │
│   3. No, and tell Claude what to do differently        │
│                                                              │
╰──────────────────────────────────────────────────────────────╯
`;

describe('readPermissionDialog', () => {
  it.each([
    ['a Bash command', BASH, 'Do you want to proceed?'],
    ['only Yes and No', BASH_TWO_OPTIONS, 'Do you want to proceed?'],
    ['an option that wraps', BASH_WRAPPED, 'Do you want to proceed?'],
    ['a file edit', EDIT, 'Do you want to make this edit to a.ts?'],
    ['a fetch', FETCH, 'Do you want to allow Claude to fetch this content?'],
    ['the older box', BOXED, 'Do you want to proceed?'],
  ])('knows %s', (_name, screen, question) => {
    expect(readPermissionDialog(screen)).toMatchObject({ question });
  });

  it.each([
    ['an empty screen', ''],
    ['the marker on another option', BASH.replace(' ❯ 1. Yes', '   1. Yes').replace('   3. No', ' ❯ 3. No')],
    ['the marker on "don\'t ask again"', BASH.replace(' ❯ 1. Yes', '   1. Yes').replace('   2. Yes', ' ❯ 2. Yes')],
    ['no marker', BASH.replace('❯', ' ')],
    ['two markers', BASH.replace('   3. No', ' ❯ 3. No')],
    ['no "No" option', BASH.replace('   3. No\n', '')],
    ['a first option that grants more', BASH.replace('1. Yes\n', '1. Yes, and auto-accept edits\n')],
    ['a first option with text typed into it', BASH.replace('1. Yes\n', '1. Yes, and then push it\n')],
    ['an option in between that is neither', BASH.replace("2. Yes, and don't ask again for: npm run test:run:*", '2. Something else')],
    ['numbers that skip', BASH.replace('   3. No', '   4. No')],
    ['options in the wrong order', BASH.replace('1. Yes\n', '1. No\n').replace('3. No', '3. Yes')],
    ['no question above', BASH.replace(' Do you want to proceed?\n', '')],
    ['another question', BASH.replace('Do you want to proceed?', 'Which database should I use?')],
    ['text below the options', `${BASH}\n> write the tests first\n`],
    ['the top cut off by a small window', ' ❯ 1. Yes\n   2. No\n'],
    ['a question with other answers', `
 Which library should we use?
 ❯ 1. Zod
   2. Valibot
   3. Type something.
`],
    ['a plan to accept', `
 Would you like to proceed?
 ❯ 1. Yes, and auto-accept edits
   2. Yes, and manually approve edits
   3. No, keep planning
`],
    ['the trust question of a new folder', `
 Do you trust the files in this folder?
 ❯ 1. Yes, proceed
   2. No, exit
`],
  ])('leaves %s alone', (_name, screen) => {
    expect(readPermissionDialog(screen)).toBeNull();
  });

  const asks = (question: string) => BASH_TWO_OPTIONS.replace('Do you want to proceed?', question);
  it.each([
    ['clearing the conversation', asks('Do you want to clear the conversation?')],
    ['trusting a folder', asks('Do you want to trust the files in this folder?')],
    ['a connection from the sandbox', asks('Do you want to allow this connection?')],
    ['an API key', asks('Do you want to use this API key?')],
    ['a subscription', asks('Do you want to allow Claude to subscribe to x?')],
    ['a prefix from the row above', asks('Do you want to list files\n Delete the production database?')],
    ['a known question with a row below it', asks('Do you want to proceed?\n Delete the production database?')],
    ['a question that goes on after its mark', asks('Do you want to make this edit to a.ts? Delete everything?')],
    ['a new file', asks('Do you want to create a.ts?')],
    ['another ending of "No"', BASH_TWO_OPTIONS.replace('2. No\n', '2. No, and tell Claude what to do differently (esc)\n')],
    ['a question over two rows', asks('Do you want to make this edit to a-long-name\n of-a-file.ts?')],
    ['a new file whose name ends like a known question', asks('Do you want to create a-long-name-of-a-file\n Do you want to proceed?')],
    ['a question whose start is cut off by a small window', ' Do you want to proceed?\n ❯ 1. Yes\n   2. No\n'],
    ['an empty row below the question',asks('Do you want to proceed?\n')],
    ['a row between the options', BASH.replace('   3. No', '      ❯ Accept all\n   3. No')],
    ['a marked row below "No"', BASH_TWO_OPTIONS.replace('2. No\n', '2. No\n     ❯ Accept all\n')],
    ['rows below "No"', BASH_TWO_OPTIONS.replace('2. No\n', '2. No\n     Accept all\n')],
    ['another "No"', BASH_TWO_OPTIONS.replace('2. No\n', '2. No, exit\n')],
    ['another marker in the rest of an option', BASH_WRAPPED.replace('      /Users', '      › /Users')],
  ])('leaves %s to the user', (_name, screen) => {
    expect(readPermissionDialog(screen)).toBeNull();
  });

  it.each([
    ['"No" in a narrow window', BASH_WRAPPED.replace('differently', '\n      differently'), 'Do you want to proceed?'],
  ])('knows %s', (_name, screen, question) => {
    expect(readPermissionDialog(screen)).toMatchObject({ question });
  });

  it('has the rows of the dialog alone, dotted lines within it included', () => {
    const { text } = readPermissionDialog(EDIT)!;
    expect(text.split('\n')[0]).toBe(RULE);
    expect(text).toContain(' 1 +const a = 2;');
    const scrolled = BASH.replace('⏺ Bash(npm run test:run)\n', '');
    expect(readPermissionDialog(scrolled)).toEqual(readPermissionDialog(BASH));
    expect(readPermissionDialog(BASH.replace('src/terminal', 'src'))).not.toEqual(readPermissionDialog(BASH));
  });

  it('goes by the dialog, not by a command that shows the text of one', () => {
    const fake = `
 Bash command

   cat <<'X'
 Do you want to proceed?
 ❯ 1. Yes
   2. No
   X

 Do you want to proceed?
   1. Yes
 ❯ 2. No
`;
    expect(readPermissionDialog(fake)).toBeNull();
  });
});
