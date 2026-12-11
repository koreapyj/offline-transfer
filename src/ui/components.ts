import {
  AUDIO_TIER_LADDER,
  AUDIO_TIER_SPECS,
  OPTICAL_TIER_LADDER,
  OPTICAL_TIER_SPECS,
  TransferMedium,
} from '../core/constants';
import { EMOJI_PALETTE } from '../core/emoji';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return 'Calculating';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

export function renderHeader(role: 'send' | 'receive'): string {
  return `
    <header class="nw-header">
      <div class="nw-brand">
        <img class="nw-brand-mark" src="./icon.svg" alt="NearWave" width="38" height="38" />
        <div class="nw-brand-text">
          <h1>NearWave</h1>
          <p>Encrypted file transfer over screen and sound <span id="build-id" style="opacity:.55">· build ${__NW_BUILD__}</span></p>
        </div>
      </div>
      <nav class="nw-segmented" aria-label="Transfer direction">
        <button id="mode-send" type="button" class="nw-seg-btn ${role === 'send' ? 'is-active' : ''}">
          Send
        </button>
        <button id="mode-receive" type="button" class="nw-seg-btn ${role === 'receive' ? 'is-active' : ''}">
          Receive
        </button>
      </nav>
    </header>
  `;
}

export function renderEmojiPickerGrid(selectedIds: number[]): string {
  return EMOJI_PALETTE.map((item) => {
    const selected = selectedIds.includes(item.id);
    return `
      <button
        type="button"
        class="nw-emoji-cell ${selected ? 'is-selected' : ''}"
        data-emoji-id="${item.id}"
        title="${item.label}"
      >
        <span class="nw-emoji-cell-glyph">${item.glyph}</span>
        <span class="nw-emoji-cell-label">${item.label}</span>
      </button>
    `;
  }).join('');
}

export function renderEmojiSlots(selectedIds: number[]): string {
  return [0, 1, 2, 3]
    .map((slotIdx) => {
      const id = selectedIds[slotIdx];
      const item = id !== undefined ? EMOJI_PALETTE[id] : undefined;
      return `
        <div class="nw-emoji-slot" data-slot="${slotIdx}">
          <span class="nw-emoji-slot-glyph">${item ? item.glyph : '·'}</span>
          <span class="nw-emoji-slot-label">${item ? item.label : `Slot ${slotIdx + 1}`}</span>
        </div>
      `;
    })
    .join('');
}

export function renderTierSelectOptions(medium: TransferMedium, currentTier: string): string {
  if (medium === 'optical') {
    return OPTICAL_TIER_LADDER.map((tier) => {
      const spec = OPTICAL_TIER_SPECS[tier];
      return `<option value="${tier}" ${tier === currentTier ? 'selected' : ''}>${spec.label}</option>`;
    }).join('');
  }
  return AUDIO_TIER_LADDER.map((tier) => {
    const spec = AUDIO_TIER_SPECS[tier];
    return `<option value="${tier}" ${tier === currentTier ? 'selected' : ''}>${spec.label}</option>`;
  }).join('');
}
