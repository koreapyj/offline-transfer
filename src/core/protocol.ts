import {
  AUDIO_TIER_LADDER,
  AudioTier,
  MAGIC_CTRL,
  OPTICAL_TIER_LADDER,
  OpticalTier,
  PROTOCOL_VERSION,
  TransferMedium,
} from './constants';
import { crc16 } from './crc';

export enum CtrlMsgType {
  PING = 0x01,
  PONG = 0x02,
  SPAKE2_A = 0x10,
  SPAKE2_B = 0x11,
  SPAKE2_ACK = 0x12,
  ECDH_A = 0x14,
  ECDH_B = 0x15,
  PROBE_REQ = 0x20,
  PROBE_RES = 0x21,
  META_ACK = 0x30,
  SEG_ACK = 0x31,
  RATE_CTRL = 0x32,
  RESUME_REQ = 0x33,
  DONE_ACK = 0x3f,
}

export type CtrlMessage =
  | { type: CtrlMsgType.PING; seq: number; caps: number; sampleRateKhz: number }
  | { type: CtrlMsgType.PONG; seq: number; caps: number; sampleRateKhz: number }
  | { type: CtrlMsgType.SPAKE2_A; seq: number; point: Uint8Array }
  | { type: CtrlMsgType.SPAKE2_B; seq: number; point: Uint8Array; confirmB: Uint8Array }
  | { type: CtrlMsgType.SPAKE2_ACK; seq: number; confirmA: Uint8Array }
  | { type: CtrlMsgType.ECDH_A; seq: number; pubKey: Uint8Array }
  | { type: CtrlMsgType.ECDH_B; seq: number; pubKey: Uint8Array }
  | {
      type: CtrlMsgType.PROBE_REQ;
      seq: number;
      medium: TransferMedium;
      tierIndex: number;
      fps: number;
    }
  | {
      type: CtrlMsgType.PROBE_RES;
      seq: number;
      ok: boolean;
      recommendedTierIndex: number;
      fps: number;
      qualityScore: number;
    }
  | { type: CtrlMsgType.META_ACK; seq: number; sessionId: number }
  | {
      type: CtrlMsgType.SEG_ACK;
      seq: number;
      segIndex: number;
      suggestedTierIndex: number;
      qualityScore: number;
    }
  | {
      type: CtrlMsgType.RATE_CTRL;
      seq: number;
      action: 'up' | 'down' | 'hold';
      targetTierIndex: number;
      targetFps: number;
    }
  | {
      type: CtrlMsgType.RESUME_REQ;
      seq: number;
      sessionId: number;
      completedCount: number;
      bitmap: Uint8Array;
    }
  | { type: CtrlMsgType.DONE_ACK; seq: number; sessionId: number; ok: boolean };

export function tierToIndex(medium: TransferMedium, tier: OpticalTier | AudioTier): number {
  const ladder: readonly string[] =
    medium === 'optical' ? OPTICAL_TIER_LADDER : AUDIO_TIER_LADDER;
  const idx = ladder.indexOf(tier);
  return idx >= 0 ? idx : ladder.length - 1;
}

export function indexToTier(medium: TransferMedium, idx: number): OpticalTier | AudioTier {
  const ladder = medium === 'optical' ? OPTICAL_TIER_LADDER : AUDIO_TIER_LADDER;
  const clamped = Math.max(0, Math.min(ladder.length - 1, idx));
  return ladder[clamped];
}

export function encodeCtrlMessage(msg: CtrlMessage): Uint8Array {
  let body: Uint8Array;
  switch (msg.type) {
    case CtrlMsgType.PING:
    case CtrlMsgType.PONG: {
      body = new Uint8Array(3);
      body[0] = msg.caps & 0xff;
      body[1] = msg.sampleRateKhz & 0xff;
      body[2] = PROTOCOL_VERSION;
      break;
    }
    case CtrlMsgType.SPAKE2_A:
    case CtrlMsgType.ECDH_A:
    case CtrlMsgType.ECDH_B: {
      const bytes = msg.type === CtrlMsgType.SPAKE2_A ? msg.point : msg.pubKey;
      body = bytes.slice(0, 32);
      break;
    }
    case CtrlMsgType.SPAKE2_B: {
      body = new Uint8Array(48);
      body.set(msg.point.subarray(0, 32), 0);
      body.set(msg.confirmB.subarray(0, 16), 32);
      break;
    }
    case CtrlMsgType.SPAKE2_ACK: {
      body = msg.confirmA.slice(0, 16);
      break;
    }
    case CtrlMsgType.PROBE_REQ: {
      body = new Uint8Array(3);
      body[0] = msg.medium === 'optical' ? 0 : 1;
      body[1] = msg.tierIndex & 0xff;
      body[2] = msg.fps & 0xff;
      break;
    }
    case CtrlMsgType.PROBE_RES: {
      body = new Uint8Array(4);
      body[0] = msg.ok ? 1 : 0;
      body[1] = msg.recommendedTierIndex & 0xff;
      body[2] = msg.fps & 0xff;
      body[3] = msg.qualityScore & 0xff;
      break;
    }
    case CtrlMsgType.META_ACK: {
      body = new Uint8Array(2);
      new DataView(body.buffer).setUint16(0, msg.sessionId & 0xffff, false);
      break;
    }
    case CtrlMsgType.SEG_ACK: {
      body = new Uint8Array(4);
      new DataView(body.buffer).setUint16(0, msg.segIndex & 0xffff, false);
      body[2] = msg.suggestedTierIndex & 0xff;
      body[3] = msg.qualityScore & 0xff;
      break;
    }
    case CtrlMsgType.RATE_CTRL: {
      body = new Uint8Array(3);
      body[0] = msg.action === 'up' ? 1 : msg.action === 'down' ? 2 : 0;
      body[1] = msg.targetTierIndex & 0xff;
      body[2] = msg.targetFps & 0xff;
      break;
    }
    case CtrlMsgType.RESUME_REQ: {
      body = new Uint8Array(4 + msg.bitmap.length);
      const v = new DataView(body.buffer);
      v.setUint16(0, msg.sessionId & 0xffff, false);
      v.setUint16(2, msg.completedCount & 0xffff, false);
      body.set(msg.bitmap, 4);
      break;
    }
    case CtrlMsgType.DONE_ACK: {
      body = new Uint8Array(3);
      new DataView(body.buffer).setUint16(0, msg.sessionId & 0xffff, false);
      body[2] = msg.ok ? 1 : 0;
      break;
    }
  }

  // Header: magic(2) + type(1) + seq(2) + len(1) + body + crc16(2)
  const packet = new Uint8Array(6 + body.length + 2);
  const view = new DataView(packet.buffer);
  view.setUint16(0, MAGIC_CTRL, false);
  packet[2] = msg.type;
  view.setUint16(3, msg.seq & 0xffff, false);
  packet[5] = body.length & 0xff;
  packet.set(body, 6);
  const checksum = crc16(packet, 0, 6 + body.length);
  view.setUint16(6 + body.length, checksum, false);
  return packet;
}

export function decodeCtrlMessage(raw: Uint8Array): CtrlMessage | null {
  if (raw.length < 8) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint16(0, false) !== MAGIC_CTRL) return null;

  const type = raw[2] as CtrlMsgType;
  const seq = view.getUint16(3, false);
  const bodyLen = raw[5];
  if (raw.length !== 6 + bodyLen + 2) return null;

  const expectedCrc = view.getUint16(6 + bodyLen, false);
  if (crc16(raw, 0, 6 + bodyLen) !== expectedCrc) return null;

  const body = raw.subarray(6, 6 + bodyLen);
  const bodyView = new DataView(body.buffer, body.byteOffset, body.byteLength);

  switch (type) {
    case CtrlMsgType.PING:
    case CtrlMsgType.PONG:
      if (body.length < 3) return null;
      return { type, seq, caps: body[0], sampleRateKhz: body[1] };
    case CtrlMsgType.SPAKE2_A:
      if (body.length !== 32) return null;
      return { type, seq, point: body.slice() };
    case CtrlMsgType.ECDH_A:
    case CtrlMsgType.ECDH_B:
      if (body.length !== 32) return null;
      return { type, seq, pubKey: body.slice() };
    case CtrlMsgType.SPAKE2_B:
      if (body.length !== 48) return null;
      return {
        type,
        seq,
        point: body.slice(0, 32),
        confirmB: body.slice(32, 48),
      };
    case CtrlMsgType.SPAKE2_ACK:
      if (body.length !== 16) return null;
      return { type, seq, confirmA: body.slice() };
    case CtrlMsgType.PROBE_REQ:
      if (body.length < 3) return null;
      return {
        type,
        seq,
        medium: body[0] === 0 ? 'optical' : 'audio',
        tierIndex: body[1],
        fps: body[2],
      };
    case CtrlMsgType.PROBE_RES:
      if (body.length < 4) return null;
      return {
        type,
        seq,
        ok: body[0] !== 0,
        recommendedTierIndex: body[1],
        fps: body[2],
        qualityScore: body[3],
      };
    case CtrlMsgType.META_ACK:
      if (body.length < 2) return null;
      return { type, seq, sessionId: bodyView.getUint16(0, false) };
    case CtrlMsgType.SEG_ACK:
      if (body.length < 4) return null;
      return {
        type,
        seq,
        segIndex: bodyView.getUint16(0, false),
        suggestedTierIndex: body[2],
        qualityScore: body[3],
      };
    case CtrlMsgType.RATE_CTRL:
      if (body.length < 3) return null;
      return {
        type,
        seq,
        action: body[0] === 1 ? 'up' : body[0] === 2 ? 'down' : 'hold',
        targetTierIndex: body[1],
        targetFps: body[2],
      };
    case CtrlMsgType.RESUME_REQ:
      if (body.length < 4) return null;
      return {
        type,
        seq,
        sessionId: bodyView.getUint16(0, false),
        completedCount: bodyView.getUint16(2, false),
        bitmap: body.slice(4),
      };
    case CtrlMsgType.DONE_ACK:
      if (body.length < 3) return null;
      return {
        type,
        seq,
        sessionId: bodyView.getUint16(0, false),
        ok: body[2] !== 0,
      };
    default:
      return null;
  }
}
