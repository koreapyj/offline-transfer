import { AudioEngine, TaggedDeviceError } from "../audio/audio-engine";
import { AudioDataReceiver, AudioDataSender } from "../audio/audio-transfer";
import { ControlPlane } from "../control/control-plane";
import { RateNegotiator } from "../control/negotiation";
import {
  AUDIO_TIER_SPECS,
  AudioTier,
  ControlTier,
  OPTICAL_TIER_SPECS,
  OpticalTier,
  PairingMethod,
  TransferMedium,
} from "../core/constants";
import { crc32 } from "../core/crc";
import {
  EcdhSession,
  FileManifest,
  SessionKeys,
  Spake2Initiator,
  Spake2Responder,
  decryptManifest,
  decryptSegment,
  derivePskKeys,
  encryptManifest,
  encryptSegment,
  generateSalt16,
} from "../core/crypto";
import {
  EmojiItem,
  deriveSasEmojis,
  encodeEmojiSecret,
  encodePasswordSecret,
} from "../core/emoji";
import {
  FountainDecoder,
  FountainDroplet,
  FountainEncoder,
  deserializeDroplet,
  serializeDroplet,
} from "../core/fountain";
import {
  CtrlMessage,
  CtrlMsgType,
  indexToTier,
  tierToIndex,
} from "../core/protocol";
import { clearLogs, formatLogsText, logError, logInfo } from "../core/logger";
import {
  BinarySource,
  FileSegmentReader,
  SegmentStorageSink,
  fileToBinarySource,
} from "../core/segmenter";
import {
  OpticalFrameEvent,
  OpticalReceiver,
  requestCombinedCameraAndMicStream,
} from "../optical/optical-receiver";
import { OpticalSender } from "../optical/optical-sender";

export type SessionPhase =
  | "idle"
  | "pairing"
  | "negotiating"
  | "transferring"
  | "verifying"
  | "completed"
  | "paused"
  | "error";

export type SessionRole = "send" | "receive";

export interface SecretInput {
  kind: "emoji" | "password";
  emojiIds?: number[];
  password?: string;
}

export interface SessionConfig {
  role: SessionRole;
  medium: TransferMedium;
  pairing: "auto" | "unidirectional";
  keyMethod?: PairingMethod;
  secret: SecretInput;
  file?: File | BinarySource;
  initialTier?: OpticalTier | AudioTier;
}

export interface SessionSnapshot {
  phase: SessionPhase;
  role: SessionRole;
  medium: TransferMedium;
  controlTier: ControlTier;
  activeTier: OpticalTier | AudioTier;
  tierLabel: string;
  statusText: string;
  progressPct: number;
  bytesTransferred: number;
  totalBytes: number;
  bytesPerSec: number;
  etaSec: number | null;
  currentSegment: number;
  totalSegments: number;
  fps: number;
  snrScore: number | null;
  sasEmojis: EmojiItem[];
  fileName: string;
  receivedBlob: Blob | null;
  errorMessage: string | null;
  debugLog: string;
}

const MAGIC_MANIFEST = 0x4e4d; // 'NM'
const MAGIC_PROBE = 0x4e50; // 'NP'

export function encodeSecretBytes(secret: SecretInput): Uint8Array {
  if (secret.kind === "emoji") {
    return encodeEmojiSecret(secret.emojiIds ?? [0, 1, 2, 3]);
  }
  return encodePasswordSecret(secret.password ?? "");
}

export function recommendMedium(fileSize: number): TransferMedium {
  // Optical is primary for everything >= 16KB; tiny text/files also work well over audio
  return fileSize > 16 * 1024 ? "optical" : "optical";
}

export function estimateTransferSeconds(
  fileSize: number,
  medium: TransferMedium,
  tier?: OpticalTier | AudioTier,
): number {
  if (fileSize <= 0) return 0;
  if (medium === "optical") {
    const spec = OPTICAL_TIER_SPECS[(tier as OpticalTier) || "color-fast"];
    return Math.max(1, Math.ceil(fileSize / spec.approxBytesPerSec));
  }
  const spec = AUDIO_TIER_SPECS[(tier as AudioTier) || "ofdm-room"];
  return Math.max(1, Math.ceil(fileSize / spec.approxBytesPerSec));
}

export function getTierDisplayLabel(
  medium: TransferMedium,
  tier: OpticalTier | AudioTier,
): string {
  if (medium === "optical") {
    return OPTICAL_TIER_SPECS[tier as OpticalTier]?.label ?? tier;
  }
  return AUDIO_TIER_SPECS[tier as AudioTier]?.label ?? tier;
}

export function encodeManifestPacket(
  cipherManifest: Uint8Array,
  salt?: Uint8Array,
): Uint8Array {
  const hasSalt = Boolean(salt && salt.length >= 16);
  const saltLen = hasSalt ? 16 : 0;
  const bodyLen = 3 + saltLen + 2 + cipherManifest.length;
  const out = new Uint8Array(bodyLen + 4);
  const view = new DataView(out.buffer);
  view.setUint16(0, MAGIC_MANIFEST, false);
  out[2] = hasSalt ? 1 : 0;
  let off = 3;
  if (hasSalt && salt) {
    out.set(salt.subarray(0, 16), off);
    off += 16;
  }
  view.setUint16(off, cipherManifest.length & 0xffff, false);
  off += 2;
  out.set(cipherManifest, off);
  off += cipherManifest.length;
  view.setUint32(off, crc32(out, 0, off), false);
  return out;
}

export function decodeManifestPacket(
  raw: Uint8Array,
): { cipherManifest: Uint8Array; salt: Uint8Array | null } | null {
  if (raw.length < 12) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint16(0, false) !== MAGIC_MANIFEST) return null;
  const bodyEnd = raw.length - 4;
  if (crc32(raw, 0, bodyEnd) !== view.getUint32(bodyEnd, false)) return null;

  const hasSalt = (raw[2] & 1) !== 0;
  let off = 3;
  let salt: Uint8Array | null = null;
  if (hasSalt) {
    if (off + 16 + 2 > bodyEnd) return null;
    salt = raw.slice(off, off + 16);
    off += 16;
  }
  if (off + 2 > bodyEnd) return null;
  const len = view.getUint16(off, false);
  off += 2;
  if (off + len !== bodyEnd) return null;
  return { cipherManifest: raw.slice(off, off + len), salt };
}

export function encodeProbePacket(tierIndex: number): Uint8Array {
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  view.setUint16(0, MAGIC_PROBE, false);
  out[2] = tierIndex & 0xff;
  view.setUint32(8, crc32(out, 0, 8), false);
  return out;
}

export function decodeProbePacket(raw: Uint8Array): number | null {
  if (raw.length !== 12) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (view.getUint16(0, false) !== MAGIC_PROBE) return null;
  if (crc32(raw, 0, 8) !== view.getUint32(8, false)) return null;
  return raw[2];
}

export class TransferSession {
  private snapshot: SessionSnapshot;
  private readonly listeners = new Set<(snap: SessionSnapshot) => void>();

  private audioEngine: AudioEngine | null = null;
  private controlPlane: ControlPlane | null = null;
  private opticalSender: OpticalSender | null = null;
  private opticalReceiver: OpticalReceiver | null = null;
  private audioSender: AudioDataSender | null = null;
  private audioReceiver: AudioDataReceiver | null = null;
  private negotiator: RateNegotiator | null = null;

  private keys: SessionKeys | null = null;
  private secretBytes: Uint8Array | null = null;
  private salt: Uint8Array | null = null;
  private manifest: FileManifest | null = null;
  private manifestPacketBytes: Uint8Array | null = null;
  private reader: FileSegmentReader | null = null;
  private sink: SegmentStorageSink | null = null;

  private activeFountainEnc: FountainEncoder | null = null;
  private manifestFountainEnc: FountainEncoder | null = null;
  private manifestFountainDec: FountainDecoder | null = null;
  private rxDecoders = new Map<number, FountainDecoder>();
  private completedSegments = new Set<number>();
  private currentSegIndex = 0;
  private txAckedSegs = new Set<number>();

  private aborted = false;
  private paused = false;
  private startedAt = 0;
  private bytesAccum = 0;
  private windowFramesOk = 0;
  private windowFramesTotal = 0;
  private lastSnr = 160;
  private roundRobinTimer: ReturnType<typeof setInterval> | null = null;
  private audioRxUnsub: (() => void) | null = null;
  private probeSuccessCount = 0;
  private cancelPairingWait: (() => void) | null = null;
  private runGen = 0;

  private isStale(gen: number): boolean {
    return this.aborted || this.runGen !== gen;
  }

  constructor() {
    this.snapshot = {
      phase: "idle",
      role: "send",
      medium: "optical",
      controlTier: "ultrasonic",
      activeTier: "color-ultra",
      tierLabel: OPTICAL_TIER_SPECS["color-ultra"].label,
      statusText: "Ready",
      progressPct: 0,
      bytesTransferred: 0,
      totalBytes: 0,
      bytesPerSec: 0,
      etaSec: null,
      currentSegment: 0,
      totalSegments: 0,
      fps: OPTICAL_TIER_SPECS["color-ultra"].targetFps,
      snrScore: null,
      sasEmojis: [],
      fileName: "",
      receivedBlob: null,
      errorMessage: null,
      debugLog: "",
    };
  }

  getSnapshot(): SessionSnapshot {
    return this.snapshot;
  }

  getAnalyser(): AnalyserNode | null {
    return this.audioEngine?.getAnalyser() ?? null;
  }

  subscribe(fn: (snap: SessionSnapshot) => void): () => void {
    this.listeners.add(fn);
    fn(this.snapshot);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(patch: Partial<SessionSnapshot>): void {
    // After Cancel, late async callbacks from the aborted run must not touch the UI.
    if (this.aborted && patch.phase !== "idle") return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.listeners) {
      fn(this.snapshot);
    }
  }

  async start(
    config: SessionConfig,
    elements: {
      txCanvas?: HTMLCanvasElement | null;
      rxVideo?: HTMLVideoElement | null;
    },
  ): Promise<void> {
    this.stop();
    const gen = ++this.runGen;
    clearLogs();
    this.aborted = false;
    this.paused = false;
    this.completedSegments.clear();
    this.txAckedSegs.clear();
    this.rxDecoders.clear();
    this.startedAt = performance.now();
    this.bytesAccum = 0;

    logInfo(
      "session",
      `Starting session role=${config.role} medium=${config.medium} pairing=${config.pairing} file=${config.file ? `${config.file.name}(${config.file.size}B)` : "none"}`,
    );

    const defaultTier: OpticalTier | AudioTier =
      config.initialTier ??
      (config.medium === "optical"
        ? config.pairing === "unidirectional"
          ? "qr-high"
          : "color-ultra"
        : config.pairing === "unidirectional"
          ? "mfsk-safe"
          : "ofdm-wide");

    this.negotiator = new RateNegotiator(
      config.medium,
      tierToIndex(config.medium, defaultTier),
    );

    this.emit({
      phase: config.pairing === "unidirectional" ? "transferring" : "pairing",
      role: config.role,
      medium: config.medium,
      controlTier:
        config.pairing === "unidirectional" ? "unidirectional" : "ultrasonic",
      activeTier: defaultTier,
      tierLabel: getTierDisplayLabel(config.medium, defaultTier),
      statusText:
        config.pairing === "unidirectional"
          ? "Preparing encryption keys…"
          : config.role === "receive" && config.medium === "optical"
            ? "Requesting camera & microphone access…"
            : "Connecting via ultrasonic link…",
      progressPct: 0,
      bytesTransferred: 0,
      totalBytes: config.file ? config.file.size : 0,
      bytesPerSec: 0,
      etaSec: null,
      currentSegment: 0,
      totalSegments: 0,
      fps: config.medium === "optical" ? this.negotiator.getCurrentFps() : 0,
      snrScore: null,
      sasEmojis: [],
      fileName: config.file ? config.file.name : "",
      receivedBlob: null,
      errorMessage: null,
      debugLog: "",
    });

    try {
      this.secretBytes = encodeSecretBytes(config.secret);

      if (config.pairing === "unidirectional") {
        await this.runUnidirectional(config, defaultTier, elements, gen);
      } else {
        await this.runBidirectional(config, defaultTier, elements, gen);
      }
    } catch (err) {
      if (this.isStale(gen)) return;
      logError("session", "Transfer session failed", err);
      const msg = err instanceof Error ? err.message : String(err);
      this.emit({
        phase: "error",
        statusText: "An error occurred during connection or transfer.",
        errorMessage: msg,
        debugLog: formatLogsText(),
      });
    }
  }

  private async runUnidirectional(
    config: SessionConfig,
    tier: OpticalTier | AudioTier,
    elements: {
      txCanvas?: HTMLCanvasElement | null;
      rxVideo?: HTMLVideoElement | null;
    },
    gen = this.runGen,
  ): Promise<void> {
    logInfo("session", `Running unidirectional mode tier=${tier}`);
    if (config.role === "send") {
      if (!config.file) throw new Error("Please select a file to send.");
      if (config.medium === "audio") {
        if (!this.audioEngine) {
          this.audioEngine = new AudioEngine();
        }
        if (!this.audioEngine.isPlaybackReady()) {
          await this.audioEngine.ensureStarted(false);
          if (this.isStale(gen)) return;
        }
      }
      const source =
        config.file instanceof File
          ? fileToBinarySource(config.file)
          : config.file;
      this.salt = generateSalt16();
      this.keys = derivePskKeys(this.secretBytes!, this.salt);
      await this.prepareSenderManifest(source, config.medium, tier, this.salt);
      if (this.isStale(gen)) return;

      if (config.medium === "optical") {
        if (!elements.txCanvas)
          throw new Error("Optical display canvas not found.");
        this.startOpticalTxLoop(elements.txCanvas, tier as OpticalTier, false);
      } else {
        await this.startAudioTxLoop(tier as AudioTier, false);
      }
    } else {
      // Unidirectional receive waits for NM manifest packet containing 16B salt
      if (config.medium === "optical") {
        if (!elements.rxVideo)
          throw new Error("Camera video element not found.");
        await this.startOpticalRxLoop(elements.rxVideo, false);
      } else {
        await this.startAudioRxLoop(false);
      }
    }
  }

  private async runBidirectional(
    config: SessionConfig,
    initialTier: OpticalTier | AudioTier,
    elements: {
      txCanvas?: HTMLCanvasElement | null;
      rxVideo?: HTMLVideoElement | null;
    },
    gen = this.runGen,
  ): Promise<void> {
    this.audioEngine = new AudioEngine();
    if (config.role === "receive" && config.medium === "optical") {
      await this.prepareOpticalReceiverDevices(elements, gen);
      if (this.isStale(gen)) return;
    } else
      try {
        await this.audioEngine.ensureStarted(true);
      } catch (err) {
        this.audioEngine.dispose();
        this.audioEngine = null;
        if (this.isStale(gen)) return;

        if (
          err instanceof TaggedDeviceError &&
          err.source === "microphone" &&
          (config.medium === "optical" || config.role === "send")
        ) {
          throw new TaggedDeviceError(
            "microphone",
            err,
            `Microphone permission is required for Auto Two-Way handshake (${err.rawName}). Allow microphone access or click "Switch to One-Way Direct".`,
          );
        }

        throw err;
      }

    if (this.isStale(gen)) return;

    this.controlPlane = new ControlPlane(this.audioEngine, {
      onTierChange: (cTier) => {
        logInfo("control", `Control tier changed to ${cTier}`);
        this.emit({ controlTier: cTier });
      },
      onMessage: (msg, snrDb) => {
        this.handleControlMessage(msg, snrDb);
      },
    });

    if (config.role === "send") {
      if (!config.file) throw new Error("Please select a file to send.");
      const source =
        config.file instanceof File
          ? fileToBinarySource(config.file)
          : config.file;

      const deadline = performance.now() + 45000;
      let connectedTier: ControlTier = "qr";
      let attempt = 1;
      while (performance.now() < deadline) {
        if (this.isStale(gen) || !this.controlPlane) return;
        this.emit({
          statusText: `Waiting for receiver handshake… (attempt ${attempt}, ultrasonic → audible)`,
        });
        logInfo("session", `Handshake attempt ${attempt}`);
        const cTier = await this.controlPlane.connect();
        if (this.isStale(gen)) return;
        if (cTier === "ultrasonic" || cTier === "audible") {
          connectedTier = cTier;
          break;
        }
        attempt++;
      }

      if (this.isStale(gen)) return;

      if (connectedTier !== "ultrasonic" && connectedTier !== "audible") {
        this.controlPlane?.dispose();
        this.controlPlane = null;
        this.audioEngine?.dispose();
        this.audioEngine = null;
        throw new Error(
          'No receiver responded to the handshake. Make sure the receiver is listening nearby with volume up, or click "Switch to One-Way Direct".',
        );
      }

      // Perform Key Exchange (SPAKE2 or ECDH)
      this.emit({ statusText: "Performing end-to-end key exchange…" });
      const method = config.keyMethod ?? "spake2";
      if (method === "ecdh") {
        const ecdh = new EcdhSession("initiator");
        const res = await this.controlPlane.sendAndWait(
          {
            type: CtrlMsgType.ECDH_A,
            seq: this.controlPlane.allocSeq(),
            pubKey: ecdh.publicKey,
          },
          (m): m is Extract<CtrlMessage, { type: CtrlMsgType.ECDH_B }> =>
            m.type === CtrlMsgType.ECDH_B,
          4500,
          2,
        );
        if (this.isStale(gen)) return;
        this.keys = ecdh.deriveKeys(res.pubKey);
        this.emit({ sasEmojis: deriveSasEmojis(this.keys.sasBytes, 4) });
      } else {
        const spake = new Spake2Initiator(this.secretBytes!);
        const resB = await this.controlPlane.sendAndWait(
          {
            type: CtrlMsgType.SPAKE2_A,
            seq: this.controlPlane.allocSeq(),
            point: spake.msgA,
          },
          (m): m is Extract<CtrlMessage, { type: CtrlMsgType.SPAKE2_B }> =>
            m.type === CtrlMsgType.SPAKE2_B,
          5500,
          2,
        );
        if (this.isStale(gen)) return;
        const { keys, confirmA } = spake.finish(resB.point, resB.confirmB);
        this.keys = keys;
        await this.controlPlane.send({
          type: CtrlMsgType.SPAKE2_ACK,
          seq: this.controlPlane.allocSeq(),
          confirmA,
        });
        if (this.isStale(gen)) return;
      }
      logInfo(
        "session",
        `Key exchange completed (method=${method}, control=${connectedTier})`,
      );

      // Probe optimal high-speed tier
      this.emit({
        phase: "negotiating",
        statusText: "Probing fastest transfer profile…",
      });
      const lockedTier = await this.negotiateBestTierTx(
        config.medium,
        initialTier,
        elements,
      );
      if (this.isStale(gen)) return;
      logInfo("session", `Negotiated transfer tier=${lockedTier}`);

      await this.prepareSenderManifest(source, config.medium, lockedTier);
      if (this.isStale(gen)) return;

      this.emit({
        phase: "transferring",
        activeTier: lockedTier,
        tierLabel: getTierDisplayLabel(config.medium, lockedTier),
        statusText: `Sending via ${getTierDisplayLabel(config.medium, lockedTier)}`,
      });

      if (config.medium === "optical") {
        this.startOpticalTxLoop(
          elements.txCanvas!,
          lockedTier as OpticalTier,
          true,
        );
      } else {
        await this.startAudioTxLoop(lockedTier as AudioTier, true);
      }
    } else {
      // Receiver listens simultaneously on ultrasonic and audible control bands
      this.emit({
        statusText:
          config.medium === "optical"
            ? "Camera ready — listening for sender handshake…"
            : "Listening for sender handshake…",
      });
      const method = config.keyMethod ?? "spake2";
      let spakeResp: Spake2Responder | null = null;
      let ecdhResp: EcdhSession | null = null;

      this.controlPlane.enableDualBandListen();

      // Wait for SPAKE2/ECDH completion via ControlPlane event loop
      await new Promise<void>((resolve, reject) => {
        const prevHandler = this.onRxPairingMessage;
        const timer = setTimeout(() => {
          this.onRxPairingMessage = prevHandler;
          this.cancelPairingWait = null;
          reject(new Error("Connection timed out waiting for peer."));
        }, 45000);

        this.cancelPairingWait = () => {
          clearTimeout(timer);
          this.onRxPairingMessage = prevHandler;
          this.cancelPairingWait = null;
          resolve();
        };

        this.onRxPairingMessage = async (msg) => {
          try {
            if (msg.type === CtrlMsgType.PING) {
              await this.controlPlane!.send({
                type: CtrlMsgType.PONG,
                seq: msg.seq,
                caps: 0x07,
                sampleRateKhz: Math.round(this.audioEngine!.sampleRate / 1000),
              });
            } else if (
              msg.type === CtrlMsgType.SPAKE2_A &&
              method === "spake2"
            ) {
              spakeResp = new Spake2Responder(this.secretBytes!);
              const { msgB, confirmB } = spakeResp.respond(msg.point);
              await this.controlPlane!.send({
                type: CtrlMsgType.SPAKE2_B,
                seq: this.controlPlane!.allocSeq(),
                point: msgB,
                confirmB,
              });
            } else if (msg.type === CtrlMsgType.SPAKE2_ACK && spakeResp) {
              this.keys = spakeResp.verifyConfirmA(msg.confirmA);
              clearTimeout(timer);
              this.onRxPairingMessage = prevHandler;
              this.cancelPairingWait = null;
              resolve();
            } else if (msg.type === CtrlMsgType.ECDH_A) {
              ecdhResp = new EcdhSession("responder");
              this.keys = ecdhResp.deriveKeys(msg.pubKey);
              this.emit({ sasEmojis: deriveSasEmojis(this.keys.sasBytes, 4) });
              await this.controlPlane!.send({
                type: CtrlMsgType.ECDH_B,
                seq: this.controlPlane!.allocSeq(),
                pubKey: ecdhResp.publicKey,
              });
              clearTimeout(timer);
              this.onRxPairingMessage = prevHandler;
              this.cancelPairingWait = null;
              resolve();
            }
          } catch (e) {
            clearTimeout(timer);
            this.onRxPairingMessage = prevHandler;
            this.cancelPairingWait = null;
            reject(e);
          }
        };
      });

      this.cancelPairingWait = null;
      if (this.isStale(gen)) return;

      this.emit({
        phase: "negotiating",
        statusText: "Measuring channel quality…",
      });
      if (config.medium === "optical") {
        if (!elements.rxVideo)
          throw new Error("Camera video element not found.");
        await this.startOpticalRxLoop(elements.rxVideo, true);
      } else {
        await this.startAudioRxLoop(true);
      }
    }
  }

  private onRxPairingMessage:
    ((msg: CtrlMessage) => Promise<void> | void) | null = null;

  private handleControlMessage(msg: CtrlMessage, snrDb: number): void {
    void snrDb;
    if (this.onRxPairingMessage) {
      void this.onRxPairingMessage(msg);
    }

    if (this.snapshot.role === "send") {
      if (msg.type === CtrlMsgType.SEG_ACK) {
        this.txAckedSegs.add(msg.segIndex);
        if (this.negotiator) {
          const nextTier = indexToTier(
            this.snapshot.medium,
            msg.suggestedTierIndex,
          );
          if (nextTier !== this.negotiator.getCurrentTier()) {
            this.applyTierOverride(nextTier);
          }
        }
        if (msg.segIndex === this.currentSegIndex) {
          void this.advanceSenderSegment();
        }
      } else if (msg.type === CtrlMsgType.RATE_CTRL) {
        const nextTier = indexToTier(this.snapshot.medium, msg.targetTierIndex);
        this.applyTierOverride(nextTier, msg.targetFps || undefined);
      } else if (msg.type === CtrlMsgType.DONE_ACK && msg.ok) {
        this.opticalSender?.stop();
        this.audioSender?.stop();
        if (this.roundRobinTimer) {
          clearInterval(this.roundRobinTimer);
          this.roundRobinTimer = null;
        }
        this.emit({
          phase: "completed",
          progressPct: 100,
          etaSec: 0,
          statusText: "File transfer completed.",
        });
      }
    } else if (this.snapshot.role === "receive") {
      if (msg.type === CtrlMsgType.PROBE_REQ) {
        this.probeSuccessCount = 0;
        if (this.snapshot.medium === "optical") {
          this.opticalReceiver?.setHintTier(
            indexToTier("optical", msg.tierIndex) as OpticalTier,
          );
        } else {
          this.audioReceiver?.setActiveTier(
            indexToTier("audio", msg.tierIndex) as AudioTier,
          );
        }
        setTimeout(() => {
          if (!this.controlPlane || this.aborted) return;
          const ok = this.probeSuccessCount >= 1;
          const recIdx = ok ? msg.tierIndex : Math.min(msg.tierIndex + 1, 4);
          void this.controlPlane.send({
            type: CtrlMsgType.PROBE_RES,
            seq: msg.seq,
            ok,
            recommendedTierIndex: recIdx,
            fps: ok ? msg.fps : Math.max(6, msg.fps - 2),
            qualityScore: this.lastSnr,
          });
        }, 700);
      }
    }
  }

  private async negotiateBestTierTx(
    medium: TransferMedium,
    _initialTier: OpticalTier | AudioTier,
    elements: { txCanvas?: HTMLCanvasElement | null },
  ): Promise<OpticalTier | AudioTier> {
    if (!this.controlPlane || !this.negotiator) return _initialTier;

    if (medium === "optical" && elements.txCanvas) {
      this.opticalSender = new OpticalSender(elements.txCanvas);
      for (let step = 0; step < 4 && !this.aborted; step++) {
        const tier = this.negotiator.getCurrentTier() as OpticalTier;
        const tierIdx = this.negotiator.getCurrentTierIndex();
        const fps = this.negotiator.getCurrentFps();
        this.opticalSender.setConfig(tier, fps);
        const probeTag = encodeProbePacket(tierIdx);
        this.opticalSender.startCustomStream(() => probeTag);

        try {
          const res = await this.controlPlane.sendAndWait(
            {
              type: CtrlMsgType.PROBE_REQ,
              seq: this.controlPlane.allocSeq(),
              medium: "optical",
              tierIndex: tierIdx,
              fps,
            },
            (m): m is Extract<CtrlMessage, { type: CtrlMsgType.PROBE_RES }> =>
              m.type === CtrlMsgType.PROBE_RES,
            3200,
            1,
          );
          const evalRes = this.negotiator.applyProbeResult({
            ok: res.ok,
            decodeRate: res.ok ? 0.9 : 0.1,
            qualityScore: res.qualityScore,
            measuredFps: res.fps,
          });
          if (evalRes.locked) {
            this.opticalSender.stop();
            return evalRes.decision.tier;
          }
        } catch {
          const evalRes = this.negotiator.applyProbeResult({
            ok: false,
            decodeRate: 0,
            qualityScore: 0,
            measuredFps: 0,
          });
          if (evalRes.locked) {
            this.opticalSender.stop();
            return evalRes.decision.tier;
          }
        }
      }
      this.opticalSender.stop();
      return this.negotiator.getCurrentTier();
    }

    // Audio probe sweep
    if (medium === "audio" && this.audioEngine) {
      this.audioSender = new AudioDataSender(this.audioEngine);
      for (let step = 0; step < 3 && !this.aborted; step++) {
        const tier = this.negotiator.getCurrentTier() as AudioTier;
        const tierIdx = this.negotiator.getCurrentTierIndex();
        this.audioSender.setTier(tier);
        let probeRes: Extract<
          CtrlMessage,
          { type: CtrlMsgType.PROBE_RES }
        > | null = null;
        for (let attempt = 0; attempt <= 1 && !this.aborted; attempt++) {
          let probeWait: Promise<
            Extract<CtrlMessage, { type: CtrlMsgType.PROBE_RES }>
          > | null = null;
          try {
            await this.controlPlane.send({
              type: CtrlMsgType.PROBE_REQ,
              seq: this.controlPlane.allocSeq(),
              medium: "audio",
              tierIndex: tierIdx,
              fps: 0,
            });
            probeWait = this.controlPlane.waitFor(
              (m): m is Extract<CtrlMessage, { type: CtrlMsgType.PROBE_RES }> =>
                m.type === CtrlMsgType.PROBE_RES,
              3200,
            );
            await this.audioSender.sendPacket(encodeProbePacket(tierIdx));
            probeRes = await probeWait;
            break;
          } catch {
            probeWait?.catch(() => {});
          }
        }
        const evalRes = this.negotiator.applyProbeResult(
          probeRes
            ? {
                ok: probeRes.ok,
                decodeRate: probeRes.ok ? 0.9 : 0.1,
                qualityScore: probeRes.qualityScore,
                measuredFps: 0,
              }
            : {
                ok: false,
                decodeRate: 0,
                qualityScore: 0,
                measuredFps: 0,
              },
        );
        if (evalRes.locked) return evalRes.decision.tier;
      }
      return this.negotiator.getCurrentTier();
    }

    return _initialTier;
  }

  private async prepareSenderManifest(
    source: BinarySource,
    medium: TransferMedium,
    tier: OpticalTier | AudioTier,
    salt?: Uint8Array,
  ): Promise<void> {
    if (!this.keys) throw new Error("Encryption keys not initialized");
    const segSize =
      medium === "optical"
        ? OPTICAL_TIER_SPECS[tier as OpticalTier].segmentSize
        : AUDIO_TIER_SPECS[tier as AudioTier].segmentSize;

    this.reader = new FileSegmentReader(source, segSize);
    logInfo(
      "file",
      `Preparing manifest for "${source.name}" (${source.size}B, ${this.reader.totalSegments} segments, segSize=${segSize})`,
    );
    this.emit({
      totalBytes: source.size,
      totalSegments: this.reader.totalSegments,
      fileName: source.name,
      statusText: "Computing integrity hash…",
    });

    const sha256Hex = await this.reader.computeSha256Hex();
    logInfo("file", `SHA-256 computed: ${sha256Hex.slice(0, 12)}…`);
    this.manifest = {
      name: source.name,
      mime: source.mime,
      size: source.size,
      segmentSize: segSize,
      totalSegments: this.reader.totalSegments,
      sha256Hex,
      compressed: false,
    };

    const cipherManifest = await encryptManifest(this.keys, this.manifest);
    this.manifestPacketBytes = encodeManifestPacket(cipherManifest, salt);
    this.currentSegIndex = 0;
    await this.loadSenderSegment(0);
  }

  private async loadSenderSegment(segIndex: number): Promise<void> {
    const gen = this.runGen;
    if (!this.reader || !this.keys || !this.manifest) return;
    this.currentSegIndex = segIndex;
    const plainSeg = await this.reader.readSegment(segIndex);
    if (this.isStale(gen) || !this.reader || !this.keys || !this.manifest)
      return;
    const isLast = segIndex === this.reader.totalSegments - 1;
    const cipherSeg = await encryptSegment(
      this.keys,
      segIndex,
      isLast,
      plainSeg,
    );
    if (this.isStale(gen) || !this.reader || !this.keys || !this.manifest)
      return;

    const tier = this.snapshot.activeTier;
    const blockSize =
      this.snapshot.medium === "optical"
        ? OPTICAL_TIER_SPECS[tier as OpticalTier].blockSize
        : AUDIO_TIER_SPECS[tier as AudioTier].blockSize;

    this.activeFountainEnc = new FountainEncoder(
      cipherSeg,
      blockSize,
      this.keys.sessionId,
      segIndex,
    );

    const doneSegs = this.txAckedSegs.size;
    const pct = Math.min(
      99,
      Math.round((doneSegs / this.reader.totalSegments) * 100),
    );
    this.emit({
      currentSegment: segIndex + 1,
      totalSegments: this.reader.totalSegments,
      progressPct: pct,
      statusText: `Sending via ${this.snapshot.tierLabel} (${segIndex + 1}/${this.reader.totalSegments} segments)`,
    });
  }

  private async advanceSenderSegment(): Promise<void> {
    if (!this.reader || this.aborted || this.paused) return;
    for (let i = 0; i < this.reader.totalSegments; i++) {
      const candidate =
        (this.currentSegIndex + 1 + i) % this.reader.totalSegments;
      if (!this.txAckedSegs.has(candidate)) {
        await this.loadSenderSegment(candidate);
        return;
      }
    }
  }

  private startOpticalTxLoop(
    canvas: HTMLCanvasElement,
    tier: OpticalTier,
    bidirectional: boolean,
  ): void {
    logInfo(
      "optical-tx",
      `Starting Optical TX tier=${tier} bidirectional=${bidirectional}`,
    );
    this.opticalSender?.stop();
    this.opticalSender = new OpticalSender(canvas, (st) => {
      if (this.paused) return;
      const elapsed = Math.max(
        0.5,
        (performance.now() - this.startedAt) / 1000,
      );
      const estBytes =
        bidirectional && this.reader
          ? Math.min(
              this.snapshot.totalBytes,
              this.txAckedSegs.size * this.reader.segmentSize,
            )
          : Math.min(
              this.snapshot.totalBytes,
              Math.round(
                st.framesEmitted * OPTICAL_TIER_SPECS[st.tier].blockSize * 0.85,
              ),
            );
      const speed = Math.round(estBytes / elapsed);
      const eta =
        speed > 0 && this.snapshot.totalBytes > estBytes
          ? Math.ceil((this.snapshot.totalBytes - estBytes) / speed)
          : null;
      this.emit({
        fps: st.fps,
        bytesTransferred: estBytes,
        bytesPerSec: speed,
        etaSec: eta,
      });
    });

    this.opticalSender.setConfig(tier, OPTICAL_TIER_SPECS[tier].targetFps);
    let tickCount = 0;

    this.opticalSender.startCustomStream(() => {
      if (this.paused || !this.activeFountainEnc || !this.manifestPacketBytes)
        return null;
      tickCount++;
      const blockCap =
        OPTICAL_TIER_SPECS[this.snapshot.activeTier as OpticalTier].blockSize +
        16;
      const getManifestFrame = () => {
        if (this.manifestPacketBytes!.length <= blockCap) {
          return this.manifestPacketBytes!;
        }
        if (
          !this.manifestFountainEnc ||
          this.manifestFountainEnc.blockSize !== Math.min(120, blockCap - 20)
        ) {
          this.manifestFountainEnc = new FountainEncoder(
            this.manifestPacketBytes!,
            Math.max(48, Math.min(120, blockCap - 20)),
            0,
            0xffff,
          );
        }
        return serializeDroplet(this.manifestFountainEnc.nextDroplet());
      };

      // Periodically inject encrypted manifest packet so late-joining or unidirectional receivers sync fast
      if (tickCount <= 3 || tickCount % 8 === 0) {
        if (this.snapshot.activeTier === "multi-qr") {
          return [
            getManifestFrame(),
            serializeDroplet(this.activeFountainEnc.nextDroplet()),
            serializeDroplet(this.activeFountainEnc.nextDroplet()),
            serializeDroplet(this.activeFountainEnc.nextDroplet()),
          ];
        }
        return getManifestFrame();
      }
      if (this.snapshot.activeTier === "multi-qr") {
        return [
          serializeDroplet(this.activeFountainEnc.nextDroplet()),
          serializeDroplet(this.activeFountainEnc.nextDroplet()),
          serializeDroplet(this.activeFountainEnc.nextDroplet()),
          serializeDroplet(this.activeFountainEnc.nextDroplet()),
        ];
      }
      return serializeDroplet(this.activeFountainEnc.nextDroplet());
    });

    // In unidirectional multi-segment transfers, cycle segments smoothly in round-robin
    if (!bidirectional && this.reader && this.reader.totalSegments > 1) {
      this.roundRobinTimer = setInterval(() => {
        if (this.paused || !this.reader || this.aborted) return;
        const nextSeg = (this.currentSegIndex + 1) % this.reader.totalSegments;
        void this.loadSenderSegment(nextSeg);
      }, 6000);
    }

    this.emit({
      phase: "transferring",
      activeTier: tier,
      tierLabel: getTierDisplayLabel("optical", tier),
      statusText: `Sending optical stream via ${getTierDisplayLabel("optical", tier)}`,
    });
  }

  private async startAudioTxLoop(
    tier: AudioTier,
    bidirectional: boolean,
  ): Promise<void> {
    logInfo(
      "audio-tx",
      `Starting Audio TX tier=${tier} bidirectional=${bidirectional}`,
    );
    if (!this.audioEngine) {
      this.audioEngine = new AudioEngine();
      await this.audioEngine.ensureStarted(false);
    }
    this.audioSender = new AudioDataSender(this.audioEngine, tier);
    this.emit({
      phase: "transferring",
      activeTier: tier,
      tierLabel: getTierDisplayLabel("audio", tier),
      statusText: `Transmitting audio fax via ${getTierDisplayLabel("audio", tier)}`,
    });

    // Background async packet pump with TDD listening windows
    const runPump = async () => {
      let pktCounter = 0;
      while (!this.aborted && this.snapshot.phase !== "completed") {
        if (
          this.paused ||
          !this.activeFountainEnc ||
          !this.manifestPacketBytes
        ) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        const curTier = this.snapshot.activeTier as AudioTier;
        const mBlock = Math.min(64, AUDIO_TIER_SPECS[curTier].blockSize);
        if (
          !this.manifestFountainEnc ||
          this.manifestFountainEnc.blockSize !== mBlock
        ) {
          this.manifestFountainEnc = new FountainEncoder(
            this.manifestPacketBytes,
            mBlock,
            0,
            0xffff,
          );
        }
        const needManifestBurst =
          pktCounter < this.manifestFountainEnc.blockCount + 1;
        const packet =
          needManifestBurst || pktCounter % 6 === 0
            ? serializeDroplet(this.manifestFountainEnc.nextDroplet())
            : serializeDroplet(this.activeFountainEnc.nextDroplet());
        pktCounter++;
        try {
          await this.audioSender!.sendPacket(packet);
        } catch (err) {
          if (this.aborted) break;
          throw err;
        }

        if (bidirectional && pktCounter % 4 === 0) {
          await this.audioSender!.listenWindow(380);
        }

        const elapsed = Math.max(
          0.5,
          (performance.now() - this.startedAt) / 1000,
        );
        const speed = Math.round(
          (pktCounter * AUDIO_TIER_SPECS[curTier].blockSize * 0.85) / elapsed,
        );
        this.emit({ bytesPerSec: speed });
      }
    };
    void runPump().catch((err) => {
      if (this.aborted) return;
      logError("audio-tx", "Audio transmit loop failed", err);
      this.emit({
        phase: "error",
        statusText: "Audio transmission stopped unexpectedly.",
        errorMessage: err instanceof Error ? err.message : String(err),
        debugLog: formatLogsText(),
      });
    });
  }

  /**
   * Receiver + optical + Auto Two-Way: camera and mic are requested in ONE getUserMedia call
   * initiated synchronously in the click tick, and the camera preview is verified (real frames)
   * BEFORE any acoustic handshake starts.
   */
  private async prepareOpticalReceiverDevices(
    elements: { rxVideo?: HTMLVideoElement | null },
    gen: number,
  ): Promise<void> {
    const engine = this.audioEngine!;
    // No awaits before both requests are initiated (keeps user-gesture activation).
    const mediaPromise = requestCombinedCameraAndMicStream();
    const enginePromise = engine.ensureStarted(false);
    const [mediaRes, engineRes] = await Promise.allSettled([
      mediaPromise,
      enginePromise,
    ]);

    const stopMedia = () => {
      if (mediaRes.status === "fulfilled") {
        for (const t of mediaRes.value.getTracks()) t.stop();
      }
    };
    const disposeEngine = () => {
      engine.dispose();
      if (this.audioEngine === engine) this.audioEngine = null;
    };

    if (this.isStale(gen)) {
      stopMedia();
      disposeEngine();
      return;
    }
    if (mediaRes.status === "rejected") {
      disposeEngine();
      throw mediaRes.reason;
    }
    if (engineRes.status === "rejected") {
      stopMedia();
      disposeEngine();
      throw engineRes.reason;
    }

    const media = mediaRes.value;
    const videoTracks = media
      .getVideoTracks()
      .filter((t) => t.readyState === "live");
    const audioTracks = media
      .getAudioTracks()
      .filter((t) => t.readyState === "live");
    if (videoTracks.length === 0 || audioTracks.length === 0) {
      stopMedia();
      disposeEngine();
      const missing = videoTracks.length === 0 ? "camera" : "microphone";
      const err = new Error(`No live ${missing} track`);
      logError(
        "camera",
        `Combined stream is missing a live ${missing} track`,
        err,
      );
      throw new TaggedDeviceError(
        missing,
        err,
        `The ${missing} returned no live track. Check that no other app is using it, then retry.`,
      );
    }
    if (!elements.rxVideo) {
      stopMedia();
      disposeEngine();
      throw new Error("Camera video element not found.");
    }

    engine.attachMicStream(new MediaStream(audioTracks));

    this.emit({ statusText: "Verifying camera preview…" });
    this.opticalReceiver?.stop();
    this.opticalReceiver = new OpticalReceiver(elements.rxVideo);
    this.opticalReceiver.setHintTier("auto");
    const dims = await this.opticalReceiver.openPreview(
      new MediaStream(videoTracks),
    );
    if (this.isStale(gen)) return;
    logInfo(
      "camera",
      `Pre-handshake camera verified (${dims.width}x${dims.height})`,
    );
  }

  private async startOpticalRxLoop(
    video: HTMLVideoElement,
    bidirectional: boolean,
  ): Promise<void> {
    let receiver = this.opticalReceiver;
    if (!receiver || !receiver.isPreviewReady()) {
      receiver?.stop();
      receiver = new OpticalReceiver(video);
      this.opticalReceiver = receiver;
      receiver.setHintTier("auto");
      await receiver.openPreview();
      if (this.aborted || this.opticalReceiver !== receiver) return;
    }
    this.emit({
      phase: "transferring",
      statusText: "Point camera at the sender screen…",
    });
    receiver.startDecoding((ev) => {
      void this.handleOpticalRxFrame(ev, bidirectional);
    });
  }

  private async handleOpticalRxFrame(
    ev: OpticalFrameEvent,
    bidirectional: boolean,
  ): Promise<void> {
    if (this.aborted || this.paused) return;
    this.windowFramesTotal++;
    if (ev.payloads.length > 0) {
      this.windowFramesOk++;
      this.lastSnr = ev.colorSnr;
      if (ev.detectedTier) {
        this.emit({
          activeTier: ev.detectedTier,
          tierLabel: getTierDisplayLabel("optical", ev.detectedTier),
          snrScore: ev.colorSnr,
        });
      }
    }

    for (const payload of ev.payloads) {
      const probeTier = decodeProbePacket(payload);
      if (probeTier !== null) {
        this.probeSuccessCount++;
        continue;
      }
      await this.processIncomingDataPacket(payload, bidirectional);
    }

    if (
      bidirectional &&
      this.negotiator &&
      this.windowFramesTotal >= 15 &&
      this.controlPlane
    ) {
      const rate = this.windowFramesOk / this.windowFramesTotal;
      const dec = this.negotiator.recordRuntimeWindow(rate, this.lastSnr);
      this.windowFramesOk = 0;
      this.windowFramesTotal = 0;
      if (dec.action !== "hold") {
        void this.controlPlane.send({
          type: CtrlMsgType.RATE_CTRL,
          seq: this.controlPlane.allocSeq(),
          action: dec.action,
          targetTierIndex: dec.tierIndex,
          targetFps: dec.fps,
        });
      }
    }
  }

  private async startAudioRxLoop(bidirectional: boolean): Promise<void> {
    if (!this.audioEngine) {
      this.audioEngine = new AudioEngine();
    }
    await this.audioEngine.ensureStarted(true);
    this.audioReceiver = new AudioDataReceiver(
      this.audioEngine.sampleRate,
      (ev) => {
        if (this.aborted || this.paused) return;
        this.lastSnr = Math.max(
          0,
          Math.min(255, Math.round((ev.snrDb + 5) * 8)),
        );
        const probeTier = decodeProbePacket(ev.payload);
        if (probeTier !== null) {
          this.probeSuccessCount++;
          return;
        }
        this.emit({
          activeTier: ev.tier,
          tierLabel: getTierDisplayLabel("audio", ev.tier),
          snrScore: this.lastSnr,
        });
        void this.processIncomingDataPacket(ev.payload, bidirectional);
      },
    );
    this.audioRxUnsub = this.audioEngine.subscribe((samples) => {
      this.audioReceiver?.push(samples);
    });
    this.emit({
      phase: "transferring",
      statusText: "Listening for incoming audio fax signal…",
    });
  }

  private async applyDecodedManifestPacket(
    rawManifestPacket: Uint8Array,
    bidirectional: boolean,
  ): Promise<void> {
    const manifestPkt = decodeManifestPacket(rawManifestPacket);
    if (!manifestPkt || this.manifest) return;

    if (!this.keys && manifestPkt.salt && this.secretBytes) {
      this.keys = derivePskKeys(this.secretBytes, manifestPkt.salt);
    }
    if (!this.keys) return;
    try {
      const parsed = await decryptManifest(
        this.keys,
        manifestPkt.cipherManifest,
      );
      this.manifest = parsed;
      this.sink = new SegmentStorageSink(
        this.keys.sessionId,
        parsed.totalSegments,
        parsed.segmentSize,
        parsed.size,
      );
      await this.sink.init();
      this.emit({
        fileName: parsed.name,
        totalBytes: parsed.size,
        totalSegments: parsed.totalSegments,
        statusText: `Receiving ${parsed.name} (${parsed.totalSegments} segments)`,
      });
      if (bidirectional && this.controlPlane) {
        void this.controlPlane.send({
          type: CtrlMsgType.META_ACK,
          seq: this.controlPlane.allocSeq(),
          sessionId: this.keys.sessionId,
        });
      }
    } catch (err) {
      logError("session", "Failed to decrypt file manifest header", err);
      this.emit({
        phase: "error",
        statusText: "Password or emoji sequence does not match.",
        errorMessage: "Failed to decrypt file manifest header.",
        debugLog: formatLogsText(),
      });
      this.stopMediaOnly();
    }
  }

  private async processIncomingDataPacket(
    raw: Uint8Array,
    bidirectional: boolean,
  ): Promise<void> {
    const manifestPkt = decodeManifestPacket(raw);
    if (manifestPkt) {
      await this.applyDecodedManifestPacket(raw, bidirectional);
      return;
    }

    const droplet: FountainDroplet | null = deserializeDroplet(raw);
    if (!droplet) return;

    // Manifest reassembly stream (sessionId=0, segId=0xFFFF)
    if (droplet.sessionId === 0 && droplet.segId === 0xffff) {
      if (this.manifest) return;
      if (
        !this.manifestFountainDec ||
        this.manifestFountainDec.totalLength !== droplet.totalLength ||
        this.manifestFountainDec.blockSize !== droplet.blockSize
      ) {
        this.manifestFountainDec = new FountainDecoder(
          droplet.totalLength,
          droplet.blockSize,
          0,
          0xffff,
        );
      }
      if (this.manifestFountainDec.addDroplet(droplet)) {
        const bytes = this.manifestFountainDec.getData();
        if (bytes) {
          await this.applyDecodedManifestPacket(bytes, bidirectional);
        }
      }
      return;
    }

    if (!this.keys || !this.manifest || !this.sink) return;
    if (droplet.sessionId !== this.keys.sessionId) return;
    if (this.completedSegments.has(droplet.segId)) return;

    let dec = this.rxDecoders.get(droplet.segId);
    if (!dec) {
      dec = new FountainDecoder(
        droplet.totalLength,
        droplet.blockSize,
        droplet.sessionId,
        droplet.segId,
      );
      this.rxDecoders.set(droplet.segId, dec);
    }

    const done = dec.addDroplet(droplet);
    const prog = dec.getProgress();

    const completedBytes =
      this.completedSegments.size * this.manifest.segmentSize +
      Math.round(
        (prog.solved / Math.max(1, prog.total)) * this.manifest.segmentSize,
      );
    const clampedBytes = Math.min(this.manifest.size, completedBytes);
    const elapsed = Math.max(0.5, (performance.now() - this.startedAt) / 1000);
    const speed = Math.round(clampedBytes / elapsed);
    const eta =
      speed > 0 ? Math.ceil((this.manifest.size - clampedBytes) / speed) : null;

    this.emit({
      currentSegment: droplet.segId + 1,
      progressPct: Math.min(
        99,
        Math.round((clampedBytes / Math.max(1, this.manifest.size)) * 100),
      ),
      bytesTransferred: clampedBytes,
      bytesPerSec: speed,
      etaSec: eta,
    });

    if (done) {
      const cipherSeg = dec.getData()!;
      const isLast = droplet.segId === this.manifest.totalSegments - 1;
      const plainSeg = await decryptSegment(
        this.keys,
        droplet.segId,
        isLast,
        cipherSeg,
      );
      await this.sink.writeSegment(droplet.segId, plainSeg);
      this.completedSegments.add(droplet.segId);
      this.rxDecoders.delete(droplet.segId);
      this.bytesAccum += plainSeg.length;

      if (bidirectional && this.controlPlane) {
        void this.controlPlane.send({
          type: CtrlMsgType.SEG_ACK,
          seq: this.controlPlane.allocSeq(),
          segIndex: droplet.segId,
          suggestedTierIndex: this.negotiator?.getCurrentTierIndex() ?? 0,
          qualityScore: this.lastSnr,
        });
      }

      if (this.sink.getCompletedCount() === this.manifest.totalSegments) {
        await this.finalizeReceive(bidirectional);
      }
    }
  }

  private async finalizeReceive(bidirectional: boolean): Promise<void> {
    if (!this.sink || !this.manifest) return;
    this.emit({
      phase: "verifying",
      statusText: "Verifying file integrity (SHA-256)…",
    });
    this.stopMediaOnly();

    const verified = await this.sink.verifySha256AndReadAll(
      this.manifest.sha256Hex,
    );
    if (!verified.ok) {
      logError(
        "session",
        `SHA-256 mismatch expected=${this.manifest.sha256Hex} actual=${verified.actualHex}`,
      );
      this.emit({
        phase: "error",
        statusText: "Integrity check failed.",
        errorMessage: "SHA-256 checksum mismatch.",
        debugLog: formatLogsText(),
      });
      return;
    }

    const blob = await this.sink.finalizeAsBlob(this.manifest.mime);
    if (bidirectional && this.controlPlane && this.keys) {
      void this.controlPlane.send({
        type: CtrlMsgType.DONE_ACK,
        seq: this.controlPlane.allocSeq(),
        sessionId: this.keys.sessionId,
        ok: true,
      });
    }

    logInfo(
      "session",
      `Receive verified and completed: ${this.manifest.name} (${this.manifest.size}B)`,
    );
    this.emit({
      phase: "completed",
      progressPct: 100,
      bytesTransferred: this.manifest.size,
      etaSec: 0,
      receivedBlob: blob,
      statusText: "File received and verified.",
    });
  }

  applyTierOverride(tier: OpticalTier | AudioTier, customFps?: number): void {
    logInfo("session", `Tier switched to ${tier}`);
    this.negotiator?.forceTier(tier);
    if (this.snapshot.medium === "optical") {
      const oTier = tier as OpticalTier;
      const fps = customFps ?? OPTICAL_TIER_SPECS[oTier].targetFps;
      this.opticalSender?.setConfig(oTier, fps);
      if (this.snapshot.role === "send" && this.reader && this.keys) {
        this.activeFountainEnc = null;
      }
      this.emit({
        activeTier: oTier,
        tierLabel: getTierDisplayLabel("optical", oTier),
        fps,
        statusText: `Switched to ${getTierDisplayLabel("optical", oTier)}`,
      });
      if (this.snapshot.role === "send" && this.reader && this.keys) {
        void this.loadSenderSegment(this.currentSegIndex);
      }
    } else {
      const aTier = tier as AudioTier;
      this.audioSender?.setTier(aTier);
      this.emit({
        activeTier: aTier,
        tierLabel: getTierDisplayLabel("audio", aTier),
        statusText: `Switched to ${getTierDisplayLabel("audio", aTier)}`,
      });
    }
  }

  togglePause(): void {
    if (
      this.snapshot.phase !== "transferring" &&
      this.snapshot.phase !== "paused"
    )
      return;
    this.paused = !this.paused;
    this.emit({
      phase: this.paused ? "paused" : "transferring",
      statusText: this.paused
        ? "Transfer paused."
        : `Sending via ${this.snapshot.tierLabel}`,
    });
  }

  private stopMediaOnly(): void {
    this.opticalSender?.stop();
    this.opticalReceiver?.stop();
    this.audioSender?.stop();
    if (this.audioRxUnsub) {
      this.audioRxUnsub();
      this.audioRxUnsub = null;
    }
    if (this.roundRobinTimer) {
      clearInterval(this.roundRobinTimer);
      this.roundRobinTimer = null;
    }
  }

  stop(): void {
    this.runGen++;
    this.aborted = true;
    this.paused = false;
    this.cancelPairingWait?.();
    this.cancelPairingWait = null;
    this.stopMediaOnly();
    this.controlPlane?.dispose();
    this.controlPlane = null;
    this.audioEngine?.dispose();
    this.audioEngine = null;
    this.opticalSender = null;
    this.opticalReceiver = null;
    this.audioSender = null;
    this.audioReceiver = null;
    void this.sink?.cleanup();
    this.sink = null;
    this.keys = null;
    this.manifest = null;
    this.manifestPacketBytes = null;
    this.activeFountainEnc = null;
    this.manifestFountainEnc = null;
    this.manifestFountainDec = null;
    this.rxDecoders.clear();
  }

  reset(): void {
    this.stop();
    this.emit({
      phase: "idle",
      progressPct: 0,
      bytesTransferred: 0,
      bytesPerSec: 0,
      etaSec: null,
      currentSegment: 0,
      totalSegments: 0,
      snrScore: null,
      sasEmojis: [],
      receivedBlob: null,
      errorMessage: null,
      debugLog: "",
      statusText: "Ready",
    });
  }
}
