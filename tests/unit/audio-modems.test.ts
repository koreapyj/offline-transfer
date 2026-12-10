import { describe, expect, it } from 'vitest';
import { AudioDataReceiver, modulateAudioTierPacket } from '../../src/audio/audio-transfer';
import { ControlPlane } from '../../src/control/control-plane';
import {
  AUDIBLE_CTRL_PROFILE,
  FskDemodulator,
  FskModulator,
  ULTRASONIC_CTRL_PROFILE,
} from '../../src/control/modem-fsk';
import { CtrlMsgType, encodeCtrlMessage } from '../../src/core/protocol';

function addAwgn(samples: Float32Array, sigma: number): Float32Array {
  let seed = 424242;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296 - 0.5) * 2 + (seed / 4294967296 - 0.5) * 2;
  };
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] + sigma * rand();
  }
  return out;
}

function applyRoomReverb(samples: Float32Array, sampleRate: number): Float32Array {
  // Multi-tap indoor impulse response (delays up to 2.2 ms, well within room OFDM CP and FSK guard)
  const taps: Array<[number, number]> = [
    [0, 0.85],
    [Math.round(0.0005 * sampleRate), 0.32],
    [Math.round(0.0012 * sampleRate), -0.18],
    [Math.round(0.0021 * sampleRate), 0.11],
  ];
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let acc = 0;
    for (const [d, g] of taps) {
      if (i >= d) acc += samples[i - d] * g;
    }
    out[i] = acc;
  }
  return out;
}

function applyClockDrift(samples: Float32Array, ppm: number): Float32Array {
  const ratio = 1 + ppm * 1e-6;
  const outLen = Math.floor((samples.length - 1) / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    out[i] = samples[idx] * (1 - frac) + samples[idx + 1] * frac;
  }
  return out;
}

function lowpass15k(samples: Float32Array, sampleRate: number): Float32Array {
  // 65-tap Hamming windowed-sinc low-pass at 10.5 kHz (>50 dB stopband above 16 kHz, 0 dB < 5 kHz)
  const taps = 65;
  const half = (taps - 1) / 2;
  const fc = 10500 / sampleRate;
  const kernel = new Float32Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - half;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const win = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1));
    kernel[i] = sinc * win;
    sum += kernel[i];
  }
  for (let i = 0; i < taps; i++) kernel[i] /= sum;

  const filtered = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let acc = 0;
    const maxK = Math.min(taps - 1, i);
    for (let k = 0; k <= maxK; k++) {
      acc += kernel[k] * samples[i - k];
    }
    filtered[i] = acc;
  }
  return addAwgn(filtered, 0.015);
}

function wrapSilence(pcm: Float32Array, sampleRate: number): Float32Array {
  const lead = Math.round(0.05 * sampleRate);
  const tail = Math.round(0.25 * sampleRate);
  const out = new Float32Array(lead + pcm.length + tail);
  out.set(pcm, lead);
  return out;
}

describe('Acoustic Control & Data Modems', () => {
  const SR = 48000;

  it('decodes Ultrasonic and Audible Control FSK under AWGN and clock drift', () => {
    const msg = encodeCtrlMessage({
      type: CtrlMsgType.SPAKE2_B,
      seq: 7,
      point: new Uint8Array(32).fill(0x3c),
      confirmB: new Uint8Array(16).fill(0xa9),
    });

    for (const profile of [ULTRASONIC_CTRL_PROFILE, AUDIBLE_CTRL_PROFILE]) {
      const mod = new FskModulator(profile);
      let channel = wrapSilence(mod.modulate(msg, SR), SR);
      channel = applyClockDrift(channel, 95); // +95 ppm drift
      channel = addAwgn(channel, 0.04);

      const received: Uint8Array[] = [];
      const demod = new FskDemodulator(profile, SR, (pkt) => received.push(pkt.payload));
      // Stream in realistic 1024-sample AudioWorklet chunks
      for (let i = 0; i < channel.length; i += 1024) {
        demod.push(channel.subarray(i, Math.min(channel.length, i + 1024)));
      }
      demod.flush();

      expect(received.length).toBe(1);
      expect(received[0]).toEqual(msg);
    }
  });

  it('decodes all 4 Audio Data tiers (Wideband OFDM, Room OFDM, Safe MFSK, Robust 4-FSK) through noise, reverb & drift', () => {
    const tiers = [
      { tier: 'ofdm-wide' as const, payloadLen: 160, reverb: false, sigma: 0.03 },
      { tier: 'ofdm-room' as const, payloadLen: 128, reverb: true, sigma: 0.04 },
      { tier: 'mfsk-safe' as const, payloadLen: 64, reverb: true, sigma: 0.05 },
      { tier: 'fsk-robust' as const, payloadLen: 48, reverb: true, sigma: 0.08 },
    ];

    for (const cfg of tiers) {
      const payload = new Uint8Array(cfg.payloadLen);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 41 + 9) & 0xff;

      let pcm = wrapSilence(modulateAudioTierPacket(cfg.tier, payload, SR), SR);
      if (cfg.reverb) pcm = applyRoomReverb(pcm, SR);
      pcm = applyClockDrift(pcm, -90);
      pcm = addAwgn(pcm, cfg.sigma);

      const hits: Uint8Array[] = [];
      const rx = new AudioDataReceiver(SR, (ev) => {
        if (ev.tier === cfg.tier) hits.push(ev.payload);
      });
      rx.setActiveTier(cfg.tier);

      for (let i = 0; i < pcm.length; i += 1024) {
        rx.push(pcm.subarray(i, Math.min(pcm.length, i + 1024)));
      }
      rx.flush();

      expect(hits.length).toBe(1);
      expect(hits[0]).toEqual(payload);
    }
  });

  it('automatically falls back from Ultrasonic to Audible Control when channel has 15kHz low-pass cutoff', async () => {
    // Wire two ControlPlanes through a simulated 15kHz low-pass acoustic channel
    let planeB: ControlPlane;
    let blockUltrasonic = true;

    const listenersA = new Set<(s: Float32Array) => void>();
    const listenersB = new Set<(s: Float32Array) => void>();

    const makeChannelDeliver = (targets: Set<(s: Float32Array) => void>) => async (pcm: Float32Array) => {
      let sig = wrapSilence(pcm, SR);
      if (blockUltrasonic) {
        sig = lowpass15k(sig, SR);
      }
      // Deliver asynchronously in chunks to mimic live AudioWorklet
      setTimeout(() => {
        for (const fn of targets) {
          for (let i = 0; i < sig.length; i += 1024) {
            fn(sig.subarray(i, Math.min(sig.length, i + 1024)));
          }
          fn(new Float32Array(Math.round(SR * 0.25)));
        }
      }, 15);
    };

    const planeA = new ControlPlane({
      sampleRate: SR,
      play: makeChannelDeliver(listenersB),
      subscribe: (fn) => {
        listenersA.add(fn);
        return () => listenersA.delete(fn);
      },
    });

    planeB = new ControlPlane(
      {
        sampleRate: SR,
        play: makeChannelDeliver(listenersA),
        subscribe: (fn) => {
          listenersB.add(fn);
          return () => listenersB.delete(fn);
        },
      },
      {
        onMessage: (msg) => {
          if (msg.type === CtrlMsgType.PING) {
            void planeB.send({
              type: CtrlMsgType.PONG,
              seq: msg.seq,
              caps: 0x07,
              sampleRateKhz: 48,
            });
          }
        },
      }
    );
    planeB.enableDualBandListen();
    expect(planeB.getTier()).toBe('ultrasonic');

    // Connect A: tries ultrasonic first (fails due to 15kHz low-pass), then falls back to audible -> PONG!
    const negotiatedTier = await planeA.connect();
    expect(negotiatedTier).toBe('audible');
    expect(planeA.getTier()).toBe('audible');
    expect(planeB.getTier()).toBe('audible');

    planeA.dispose();
    planeB.dispose();
  }, 20000);

  it('enforces half-duplex mic mute during ControlPlane TX and starts reply timeout after TX finishes', async () => {
    const events: string[] = [];
    let plane!: ControlPlane;
    const seq = 42;

    plane = new ControlPlane({
      sampleRate: SR,
      setHalfDuplexMute: (muted) => {
        events.push(muted ? 'mute:on' : 'mute:off');
      },
      play: async () => {
        events.push('play:start');
        await new Promise((r) => setTimeout(r, 300));
        events.push('play:end');
        // Deliver PONG 160ms after play ends (= 40ms after 120ms tail unmute completes).
        // Total elapsed is ~460ms (>250ms), proving timer started only after send() finished.
        setTimeout(() => {
          plane.handleIncoming({
            type: CtrlMsgType.PONG,
            seq,
            caps: 0x07,
            sampleRateKhz: 48,
          });
        }, 160);
      },
      subscribe: () => () => {},
    });

    const pong = await plane.sendAndWait(
      { type: CtrlMsgType.PING, seq, caps: 0x07, sampleRateKhz: 48 },
      (m) => m.type === CtrlMsgType.PONG,
      250,
      0
    );

    expect(pong.type).toBe(CtrlMsgType.PONG);
    expect(events).toEqual(['mute:on', 'play:start', 'play:end', 'mute:off']);
    plane.dispose();
  });
});
