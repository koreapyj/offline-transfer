export const PROTOCOL_VERSION = 1;
export const MAGIC_DATA = 0x4e57; // 'NW'
export const MAGIC_CTRL = 0x4e43; // 'NC'

export type ControlTier = 'ultrasonic' | 'audible' | 'qr' | 'unidirectional';

export type OpticalTier =
  | 'color-ultra'
  | 'color-fast'
  | 'multi-qr'
  | 'qr-high'
  | 'qr-safe';

export type AudioTier =
  | 'ofdm-wide'
  | 'ofdm-room'
  | 'mfsk-safe'
  | 'fsk-robust';

export type TransferMedium = 'optical' | 'audio';
export type PairingMethod = 'spake2' | 'ecdh' | 'psk';

export const OPTICAL_TIER_LADDER: readonly OpticalTier[] = [
  'color-ultra',
  'color-fast',
  'multi-qr',
  'qr-high',
  'qr-safe',
];

export const AUDIO_TIER_LADDER: readonly AudioTier[] = [
  'ofdm-wide',
  'ofdm-room',
  'mfsk-safe',
  'fsk-robust',
];

export interface OpticalTierSpec {
  tier: OpticalTier;
  label: string;
  blockSize: number;
  targetFps: number;
  segmentSize: number;
  approxBytesPerSec: number;
}

export const OPTICAL_TIER_SPECS: Record<OpticalTier, OpticalTierSpec> = {
  'color-ultra': {
    tier: 'color-ultra',
    label: '8-Color High-Speed',
    blockSize: 1024,
    targetFps: 12,
    segmentSize: 256 * 1024,
    approxBytesPerSec: 12000,
  },
  'color-fast': {
    tier: 'color-fast',
    label: '4-Color Balanced',
    blockSize: 512,
    targetFps: 12,
    segmentSize: 128 * 1024,
    approxBytesPerSec: 6000,
  },
  'multi-qr': {
    tier: 'multi-qr',
    label: '2×2 Multi-QR',
    blockSize: 220,
    targetFps: 10,
    segmentSize: 64 * 1024,
    approxBytesPerSec: 8000,
  },
  'qr-high': {
    tier: 'qr-high',
    label: 'High-Density QR',
    blockSize: 420,
    targetFps: 10,
    segmentSize: 64 * 1024,
    approxBytesPerSec: 4000,
  },
  'qr-safe': {
    tier: 'qr-safe',
    label: 'Safe QR',
    blockSize: 160,
    targetFps: 7,
    segmentSize: 32 * 1024,
    approxBytesPerSec: 1100,
  },
};

export interface AudioTierSpec {
  tier: AudioTier;
  label: string;
  blockSize: number;
  segmentSize: number;
  approxBytesPerSec: number;
}

export const AUDIO_TIER_SPECS: Record<AudioTier, AudioTierSpec> = {
  'ofdm-wide': {
    tier: 'ofdm-wide',
    label: 'Wideband OFDM',
    blockSize: 160,
    segmentSize: 8 * 1024,
    approxBytesPerSec: 900,
  },
  'ofdm-room': {
    tier: 'ofdm-room',
    label: 'Room OFDM',
    blockSize: 128,
    segmentSize: 8 * 1024,
    approxBytesPerSec: 360,
  },
  'mfsk-safe': {
    tier: 'mfsk-safe',
    label: 'Fax MFSK',
    blockSize: 64,
    segmentSize: 4 * 1024,
    approxBytesPerSec: 65,
  },
  'fsk-robust': {
    tier: 'fsk-robust',
    label: 'Robust 4-FSK',
    blockSize: 48,
    segmentSize: 2 * 1024,
    approxBytesPerSec: 22,
  },
};

export const AEAD_CHUNK_SIZE = 64 * 1024;
export const AEAD_TAG_BYTES = 16;
