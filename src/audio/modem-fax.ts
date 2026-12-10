import { FskDemodulator, FskModulator, FskPacketResult, FskProfile } from '../control/modem-fsk';

export const FAX_MFSK_PROFILE: FskProfile = {
  name: 'mfsk-safe',
  baseFreqHz: 1100,
  toneSpacingHz: 170,
  bitsPerSymbol: 4, // 16 tones: 1100 .. 3650 Hz
  chirpStartHz: 1050,
  chirpEndHz: 3900,
  chirpDurationSec: 0.08,
  preGapSec: 0.015,
  symbolSec: 0.014,
  guardSec: 0.004,
  nsymBody: 16,
  bandpassCenterHz: 2400,
  bandpassQ: 0.75,
  amplitude: 0.68,
};

export const ROBUST_4FSK_PROFILE: FskProfile = {
  name: 'fsk-robust',
  baseFreqHz: 1200,
  toneSpacingHz: 450,
  bitsPerSymbol: 2, // 4 tones: 1200, 1650, 2100, 2550 Hz
  chirpStartHz: 1100,
  chirpEndHz: 2900,
  chirpDurationSec: 0.09,
  preGapSec: 0.018,
  symbolSec: 0.022,
  guardSec: 0.006,
  nsymBody: 20,
  bandpassCenterHz: 1900,
  bandpassQ: 0.85,
  amplitude: 0.7,
};

export function createFaxModulator(tier: 'mfsk-safe' | 'fsk-robust'): FskModulator {
  return new FskModulator(tier === 'mfsk-safe' ? FAX_MFSK_PROFILE : ROBUST_4FSK_PROFILE);
}

export function createFaxDemodulator(
  tier: 'mfsk-safe' | 'fsk-robust',
  sampleRate: number,
  onPacket: (pkt: FskPacketResult) => void
): FskDemodulator {
  return new FskDemodulator(
    tier === 'mfsk-safe' ? FAX_MFSK_PROFILE : ROBUST_4FSK_PROFILE,
    sampleRate,
    onPacket
  );
}
