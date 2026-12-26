// The bar under a terminal whose automatic input waits because text may be in the input box
// (src/share/host/CollabHoldNotice.tsx, docs/AGENT_INPUT_GATE.md). Merged into the app's tables in
// index.ts. Says why it waits, and what the button does.
const table = (waiting: string, isEmpty: string) => ({ 'terminal.inputHold.waiting': waiting, 'terminal.inputHold.isEmpty': isEmpty });

export type InputHoldTextKey = keyof ReturnType<typeof table>;

export const inputHold = {
  en: table('Automatic input is waiting ({count}): your own text may be in the input box. If the box is empty, press the button and it is typed', 'The input box is empty'),
  ko: table('자동 입력 {count}건이 기다리는 중입니다. 입력창에 쓰던 글이 있을 수 있습니다. 비어 있으면 버튼을 누르세요. 그러면 바로 입력합니다', '입력창이 비어 있음'),
  ja: table('自動入力が待機中です（{count}件）。入力欄に書きかけの文字があるかもしれません。空ならボタンを押すと入力されます', '入力欄は空です'),
  zh: table('自动输入正在等待（{count} 条）：输入框中可能有您正在写的文字。如果输入框是空的，请按按钮，随后就会输入', '输入框是空的'),
  fr: table('Saisie automatique en attente ({count}) : votre propre texte est peut-être dans la zone de saisie. Si elle est vide, appuyez sur le bouton pour lancer la saisie', 'La zone de saisie est vide'),
  de: table('Automatische Eingabe wartet ({count}): Im Eingabefeld steht möglicherweise Ihr eigener Text. Ist es leer, drücken Sie die Schaltfläche, dann wird sie eingegeben', 'Das Eingabefeld ist leer'),
  it: table('Input automatico in attesa ({count}): nel campo di immissione potrebbe esserci il tuo testo. Se è vuoto, premi il pulsante e verrà digitato', 'Il campo di immissione è vuoto'),
  es: table('Hay entrada automática en espera ({count}): puede haber texto tuyo en el cuadro de entrada. Si está vacío, pulsa el botón y se escribirá', 'El cuadro de entrada está vacío'),
};
