import { AudioTier } from '../core/constants';
import { AudioEngine } from './audio-engine';
import { createFaxDemodulator, createFaxModulator } from './modem-fax';
import { OFDM_ROOM_PROFILE, OFDM_WIDE_PROFILE, OfdmDemodulator, OfdmModulator } from './modem-ofdm';

export interface AudioDataPacketEvent {
  tier: AudioTier;
  payload: Uint8Array;
  snrDb: number;
  chirpScore: number;
}

export function modulateAudioTierPacket(
  tier: AudioTier,
  payload: Uint8Array,
  sampleRate: number
): Float32Array {
  switch (tier) {
    case 'ofdm-wide':
      return new OfdmModulator(OFDM_WIDE_PROFILE).modulate(payload, sampleRate);
    case 'ofdm-room':
      return new OfdmModulator(OFDM_ROOM_PROFILE).modulate(payload, sampleRate);
    case 'mfsk-safe':
    case 'fsk-robust':
      return createFaxModulator(tier).modulate(payload, sampleRate);
  }
}

export class AudioDataReceiver {
  private readonly sampleRate: number;
  private readonly onPacket: (ev: AudioDataPacketEvent) => void;
  private demodWide: OfdmDemodulator;
  private demodRoom: OfdmDemodulator;
  private demodMfsk: ReturnType<typeof createFaxDemodulator>;
  private demodRobust: ReturnType<typeof createFaxDemodulator>;
  private activeFilter: AudioTier | 'all' = 'all';

  constructor(sampleRate: number, onPacket: (ev: AudioDataPacketEvent) => void) {
    this.sampleRate = sampleRate;
    this.onPacket = onPacket;
    this.demodWide = new OfdmDemodulator(OFDM_WIDE_PROFILE, sampleRate, (pkt) =>
      this.onPacket({ tier: 'ofdm-wide', ...pkt })
    );
    this.demodRoom = new OfdmDemodulator(OFDM_ROOM_PROFILE, sampleRate, (pkt) =>
      this.onPacket({ tier: 'ofdm-room', ...pkt })
    );
    this.demodMfsk = createFaxDemodulator('mfsk-safe', sampleRate, (pkt) =>
      this.onPacket({ tier: 'mfsk-safe', ...pkt })
    );
    this.demodRobust = createFaxDemodulator('fsk-robust', sampleRate, (pkt) =>
      this.onPacket({ tier: 'fsk-robust', ...pkt })
    );
  }

  setActiveTier(tier: AudioTier | 'all'): void {
    this.activeFilter = tier;
  }

  push(samples: Float32Array): void {
    if (this.activeFilter === 'all' || this.activeFilter === 'ofdm-wide') {
      if (this.sampleRate >= 22000) this.demodWide.push(samples);
    }
    if (this.activeFilter === 'all' || this.activeFilter === 'ofdm-room') {
      this.demodRoom.push(samples);
    }
    if (this.activeFilter === 'all' || this.activeFilter === 'mfsk-safe') {
      this.demodMfsk.push(samples);
    }
    if (this.activeFilter === 'all' || this.activeFilter === 'fsk-robust') {
      this.demodRobust.push(samples);
    }
  }

  flush(): void {
    if (this.activeFilter === 'all' || this.activeFilter === 'ofdm-wide') this.demodWide.flush();
    if (this.activeFilter === 'all' || this.activeFilter === 'ofdm-room') this.demodRoom.flush();
    if (this.activeFilter === 'all' || this.activeFilter === 'mfsk-safe') this.demodMfsk.flush();
    if (this.activeFilter === 'all' || this.activeFilter === 'fsk-robust') this.demodRobust.flush();
  }
}

export class AudioDataSender {
  private readonly engine: AudioEngine;
  private tier: AudioTier = 'ofdm-wide';
  private stopped = false;

  constructor(engine: AudioEngine, initialTier: AudioTier = 'ofdm-wide') {
    this.engine = engine;
    this.tier = initialTier;
  }

  setTier(tier: AudioTier): void {
    this.tier = tier;
  }

  getTier(): AudioTier {
    return this.tier;
  }

  async sendPacket(payload: Uint8Array): Promise<void> {
    if (this.stopped) return;
    // Mute local mic capture during local speaker playback to prevent self-saturation
    this.engine.setHalfDuplexMute(true);
    try {
      const pcm = modulateAudioTierPacket(this.tier, payload, this.engine.sampleRate);
      await this.engine.play(pcm);
    } finally {
      // Short acoustic tail delay before reopening mic for TDD ACK listening
      await new Promise((r) => setTimeout(r, 45));
      this.engine.setHalfDuplexMute(false);
    }
  }

  async listenWindow(ms = 400): Promise<void> {
    this.engine.setHalfDuplexMute(false);
    await new Promise((r) => setTimeout(r, ms));
  }

  stop(): void {
    this.stopped = true;
    this.engine.clearTx();
    this.engine.setHalfDuplexMute(false);
  }
}
