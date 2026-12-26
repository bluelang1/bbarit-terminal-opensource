// The bar under a terminal whose automatic input waits because text may be in the input box
// (src/share/host/CollabHoldNotice.tsx, docs/AGENT_INPUT_GATE.md). Merged into the app's tables in
// index.ts. All languages are here together: the bar is also there in tabs that are not shared, so it
// cannot use the texts of share.ts, which has two languages.
const table = (waiting: string, isEmpty: string) => ({ 'terminal.inputHold.waiting': waiting, 'terminal.inputHold.isEmpty': isEmpty });

export type InputHoldTextKey = keyof ReturnType<typeof table>;

export const inputHold = {
  en: table('Automatic input is waiting ({count}): text may be in the input box', 'The input box is empty'),
  ko: table('자동 입력 {count}건이 기다리는 중입니다. 입력창에 글이 있을 수 있습니다', '입력창이 비어 있음'),
  ja: table('自動入力が待機中です（{count}件）。入力欄に文字が残っている可能性があります', '入力欄は空です'),
  zh: table('自动输入正在等待（{count} 条）：输入框中可能有文字', '输入框是空的'),
  fr: table('Saisie automatique en attente ({count}) : la zone de saisie contient peut-être du texte', 'La zone de saisie est vide'),
  de: table('Automatische Eingabe wartet ({count}): Im Eingabefeld steht möglicherweise Text', 'Das Eingabefeld ist leer'),
  it: table('Input automatico in attesa ({count}): nel campo di immissione potrebbe esserci del testo', 'Il campo di immissione è vuoto'),
  es: table('Hay entrada automática en espera ({count}): puede haber texto en el cuadro de entrada', 'El cuadro de entrada está vacío'),
};
