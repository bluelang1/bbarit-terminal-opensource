// The emoji of the picker, drawn by the system's own font. None is newer than Emoji 12 (2019), and
// there are no flags of countries: Windows shows those as two letters.

export type EmojiCategory = 'smileys' | 'people' | 'nature' | 'food' | 'activities' | 'objects' | 'symbols';

/** Texts of the button and the picker: `emoji` of the guest page's strings, `emojiStrings` of the host's. */
export interface EmojiStrings {
  /** Name of the button and of the panel it opens. */
  title: string;
  recent: string;
  category: Record<EmojiCategory, string>;
}

const list = (text: string): readonly string[] => text.trim().split(/\s+/);

/** In the order of the tabs. The first one of each is on its tab. */
export const EMOJI: Readonly<Record<EmojiCategory, readonly string[]>> = {
  smileys: list(`
    😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰
    😘 😋 😛 😜 🤪 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏
    😒 🙄 😬 😴 😪 😔 😷 🤒 🤕 🤢 🤧 🥵 🥶 😵 🤯 🤠
    🥳 😎 🤓 🧐 😕 🙁 😮 😲 😳 🥺 😨 😰 😢 😭 😱 😩
    😤 😡 🤬 😈 💀 💩 👻 👽 🤖
  `),
  people: list(`
    👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🖐️ 👋
    👏 🙌 🤲 🤝 🙏 ✊ 👊 ✍️ 💪 👀 👂 🧠 👶 👦 👧 👨
    👩 👴 👵 👮 👷 🕵️ 👨‍💻 👩‍💻 👨‍👩‍👧 👨‍👩‍👧‍👦 🙋 🙅 🙆 🤦 🤷 🙇
    🏃 🚶 💃 🕺
  `),
  nature: list(`
    🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈
    🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦉 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍
    🐙 🦀 🐠 🐬 🐳 🐘 🌵 🌲 🌴 🌱 🍀 🍁 🌸 🌹 🌻 🌷
  `),
  food: list(`
    🍎 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍑 🍍 🍅 🥑 🥕 🌽 🌶️ 🍞
    🥐 🧀 🥚 🍳 🍔 🍟 🍕 🌭 🥪 🌮 🥗 🍝 🍜 🍣 🍱 🍚
    🍦 🍰 🎂 🍫 🍪 🍩 🍿 ☕ 🍵 🥤 🍺 🍻 🥂 🍷
  `),
  activities: list(`
    ⚽ 🏀 🏈 ⚾ 🎾 🏐 🏓 🏸 ⛳ 🎣 🥊 🎿 🏆 🥇 🥈 🥉
    🎯 🎮 🎲 🧩 🎨 🎬 🎤 🎧 🎵 🎸 🎹 🥁 🎉 🎊 🎁 🎈
    🎄
  `),
  objects: list(`
    🚗 🚕 🚌 🚑 🚲 🚂 ✈️ 🚀 🚢 🏠 🏢 🏥 ⛰️ 🏖️ 🌍 🌙
    ⭐ ☀️ ⛅ 🌧️ 🌈 ❄️ ⛄ 🔥 💧 🌊 ⏰ ⌛ 📱 💻 ⌨️ 🖥️
    📷 🔋 💡 🔧 🔨 🔑 🔒 🔓 📌 📎 ✂️ 📝 📚 📅 📈 📉
    📦 📧 🔔 🔍 🗑️ 💰 💣 💊
  `),
  symbols: list(`
    ❤️ 🧡 💛 💚 💙 💜 🖤 💔 💕 💯 💢 💥 💦 💤 💬 ✨
    ⚡ ✅ ❌ ❓ ❗ ⚠️ 🚫 ⛔ ⭕ ✔️ ➕ ➖ ♻️ ➡️ ⬅️ ⬆️
    ⬇️ 🔄 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 1️⃣ 2️⃣ 3️⃣ 🆗 🆕 🏁
    🚩 🏳️‍🌈
  `),
};

export const CATEGORIES = Object.keys(EMOJI) as EmojiCategory[];

const categories = new Map(CATEGORIES.flatMap(category => EMOJI[category].map(emoji => [emoji, category] as const)));

/** undefined: not an emoji of the picker. */
export const categoryOf = (emoji: string): EmojiCategory | undefined => categories.get(emoji);
