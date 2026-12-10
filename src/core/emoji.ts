export interface EmojiItem {
  id: number;
  glyph: string;
  label: string;
}

const RAW_EMOJIS: ReadonlyArray<[string, string]> = [
  ['🍎', 'Apple'],
  ['🍋', 'Lemon'],
  ['🍇', 'Grape'],
  ['🍉', 'Melon'],
  ['🍓', 'Berry'],
  ['🥕', 'Carrot'],
  ['🌽', 'Corn'],
  ['🍄', 'Mushroom'],
  ['🐶', 'Dog'],
  ['🐱', 'Cat'],
  ['🦊', 'Fox'],
  ['🐻', 'Bear'],
  ['🐼', 'Panda'],
  ['🐸', 'Frog'],
  ['🦁', 'Lion'],
  ['🐙', 'Octopus'],
  ['🐳', 'Whale'],
  ['🐢', 'Turtle'],
  ['🦋', 'Butterfly'],
  ['🐝', 'Bee'],
  ['🦉', 'Owl'],
  ['🐧', 'Penguin'],
  ['🌵', 'Cactus'],
  ['🌲', 'Pine'],
  ['🌻', 'Sunflwr'],
  ['🍁', 'Maple'],
  ['☀️', 'Sun'],
  ['🌙', 'Moon'],
  ['⭐', 'Star'],
  ['⚡', 'Bolt'],
  ['❄️', 'Snow'],
  ['🔥', 'Fire'],
  ['💧', 'Drop'],
  ['🌈', 'Rainbow'],
  ['⛰️', 'Peak'],
  ['🌊', 'Wave'],
  ['🚀', 'Rocket'],
  ['✈️', 'Plane'],
  ['⛵', 'Sail'],
  ['🚂', 'Train'],
  ['🚲', 'Bike'],
  ['🚗', 'Car'],
  ['🏠', 'House'],
  ['⛺', 'Tent'],
  ['🔑', 'Key'],
  ['🔒', 'Lock'],
  ['🔔', 'Bell'],
  ['🧭', 'Compass'],
  ['⚓', 'Anchor'],
  ['💎', 'Gem'],
  ['👑', 'Crown'],
  ['🎁', 'Gift'],
  ['🎈', 'Balloon'],
  ['🎸', 'Guitar'],
  ['🥁', 'Drum'],
  ['🎺', 'Trumpet'],
  ['📷', 'Camera'],
  ['💡', 'Bulb'],
  ['⏰', 'Clock'],
  ['📚', 'Books'],
  ['✏️', 'Pencil'],
  ['✂️', 'Scissors'],
  ['⚽', 'Soccer'],
  ['🎯', 'Target'],
];

export const EMOJI_PALETTE: readonly EmojiItem[] = RAW_EMOJIS.map(([glyph, label], id) => ({
  id,
  glyph,
  label,
}));

export function encodeEmojiSecret(ids: readonly number[]): Uint8Array {
  if (ids.length === 0) {
    throw new Error('At least one emoji must be selected');
  }
  const out = new Uint8Array(ids.length + 2);
  out[0] = 0x45; // 'E' domain prefix
  out[1] = ids.length & 0xff;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!Number.isInteger(id) || id < 0 || id >= EMOJI_PALETTE.length) {
      throw new Error(`Invalid emoji ID: ${id}`);
    }
    out[i + 2] = id;
  }
  return out;
}

export function encodePasswordSecret(password: string): Uint8Array {
  const normalized = password.normalize('NFKC').trim();
  if (normalized.length === 0) {
    throw new Error('Password cannot be empty');
  }
  const textBytes = new TextEncoder().encode(normalized);
  const out = new Uint8Array(textBytes.length + 1);
  out[0] = 0x50; // 'P' domain prefix
  out.set(textBytes, 1);
  return out;
}

export function deriveSasEmojis(sasBytes: Uint8Array, count = 4): EmojiItem[] {
  const items: EmojiItem[] = [];
  for (let i = 0; i < count; i++) {
    const byte = sasBytes[i % sasBytes.length];
    items.push(EMOJI_PALETTE[byte & 63]);
  }
  return items;
}

export function randomEmojiIds(count = 4): number[] {
  const picked: number[] = [];
  const seen = new Set<number>();
  const bytes = new Uint8Array(Math.max(count * 3, 16));
  while (picked.length < Math.min(count, EMOJI_PALETTE.length)) {
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length && picked.length < count; i++) {
      const id = bytes[i] & 63;
      if (!seen.has(id)) {
        seen.add(id);
        picked.push(id);
      }
    }
  }
  return picked;
}
