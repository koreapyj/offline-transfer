import { TaggedDeviceError } from "../audio/audio-engine";
import { OpticalTier } from "../core/constants";
import { explainMediaDenial } from "../core/media-diagnostics";
import {
  inspectMediaEnvironment,
  logError,
  logInfo,
  logWarn,
} from "../core/logger";
import type {
  WorkerDecodeRequest,
  WorkerDecodeResponse,
} from "./optical-worker";

export interface OpticalFrameEvent {
  payloads: Uint8Array[];
  detectedTier: OpticalTier | null;
  colorSnr: number;
  tornFrame: boolean;
  decodeMs: number;
}

const PREFERRED_VIDEO: MediaTrackConstraints = {
  facingMode: { ideal: "environment" },
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30 },
};

const RAW_AUDIO: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 1,
};

function errName(err: unknown): string {
  return err instanceof Error ? err.name : "";
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRetryableConstraintError(err: unknown): boolean {
  const name = errName(err);
  return (
    name === "OverconstrainedError" ||
    name === "NotFoundError" ||
    name === "TypeError"
  );
}

function assertMediaApi(kind: string): void {
  if (!navigator.mediaDevices?.getUserMedia) {
    const err = new Error(
      window.isSecureContext
        ? `${kind} API is not available in this browser.`
        : `${kind} API requires HTTPS or localhost.`,
    );
    logError("camera", "getUserMedia unavailable", err);
    throw new TaggedDeviceError("camera", err, err.message);
  }
}

/**
 * Request camera and microphone in ONE getUserMedia call.
 * MUST be called synchronously inside a user gesture (before any await),
 * otherwise mobile browsers may reject without showing a permission prompt.
 */
export function requestCombinedCameraAndMicStream(): Promise<MediaStream> {
  try {
    assertMediaApi("Camera/microphone");
  } catch (err) {
    return Promise.reject(err);
  }
  logInfo("camera", "Requesting camera + microphone (single prompt)");
  const t0 = performance.now();
  // Initiate the request first so the gesture's transient activation is consumed here.
  const first = navigator.mediaDevices.getUserMedia({
    audio: RAW_AUDIO,
    video: PREFERRED_VIDEO,
  });
  void inspectMediaEnvironment("camera+mic");

  return first
    .catch(async (err) => {
      if (!isRetryableConstraintError(err)) throw err;
      logWarn(
        "camera",
        "Preferred camera+mic constraints failed, retrying relaxed",
        err,
      );
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { facingMode: { ideal: "environment" } },
        });
      } catch (err2) {
        if (!isRetryableConstraintError(err2)) throw err2;
        logWarn(
          "camera",
          "Relaxed camera+mic constraints failed, retrying generic",
          err2,
        );
        return await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: true,
        });
      }
    })
    .catch(async (err) => {
      logError(
        "camera",
        "Combined camera + microphone getUserMedia failed",
        err,
      );
      const hint = await explainMediaDenial(
        err,
        ["camera", "microphone"],
        performance.now() - t0,
      );
      throw new TaggedDeviceError(
        "camera",
        err,
        `Camera or microphone permission denied (${errName(err) || "Error"}: ${errMessage(
          err,
        )}). ${hint || "Allow both camera and microphone access in browser settings."} [build ${__NW_BUILD__}]`,
      );
    });
}

function requestCameraOnlyStream(): Promise<MediaStream> {
  try {
    assertMediaApi("Camera");
  } catch (err) {
    return Promise.reject(err);
  }
  logInfo("camera", "Requesting rear camera stream");
  const t0 = performance.now();
  const first = navigator.mediaDevices.getUserMedia({
    audio: false,
    video: PREFERRED_VIDEO,
  });
  void inspectMediaEnvironment("camera");

  return first
    .catch(async (err) => {
      if (!isRetryableConstraintError(err)) throw err;
      logWarn(
        "camera",
        "Preferred rear camera constraints failed, retrying generic video",
        err,
      );
      return navigator.mediaDevices.getUserMedia({ audio: false, video: true });
    })
    .catch(async (err) => {
      logError("camera", "Camera getUserMedia failed", err);
      const hint = await explainMediaDenial(
        err,
        ["camera"],
        performance.now() - t0,
      );
      throw new TaggedDeviceError(
        "camera",
        err,
        `Camera permission denied (${errName(err) || "Error"}: ${errMessage(
          err,
        )}). ${hint || "Allow camera access in browser/site settings."} [build ${__NW_BUILD__}]`,
      );
    });
}

export class OpticalReceiver {
  private readonly video: HTMLVideoElement;
  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private captureCtx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private workerBusy = false;
  private reqId = 1;
  private hintTier: OpticalTier | "auto" = "auto";
  private onFrame: ((ev: OpticalFrameEvent) => void) | null = null;
  private previewReady = false;
  /** Incremented by stop(); lets an in-flight openPreview() detect cancellation. */
  private epoch = 0;

  constructor(video: HTMLVideoElement) {
    this.video = video;
  }

  setHintTier(hint: OpticalTier | "auto"): void {
    this.hintTier = hint;
  }

  isPreviewReady(): boolean {
    if (!this.previewReady || !this.stream) return false;
    return this.stream.getVideoTracks().some((t) => t.readyState === "live");
  }

  /**
   * Open (or adopt) a camera stream, attach it to the preview element and verify that
   * real video frames arrive. Throws a TaggedDeviceError if the camera is unusable.
   */
  async openPreview(
    preacquired?: MediaStream,
  ): Promise<{ width: number; height: number }> {
    // Start the request before any await (gesture-safe when called from a click handler).
    const streamPromise = preacquired
      ? Promise.resolve(preacquired)
      : requestCameraOnlyStream();
    const epoch = this.epoch;
    let stream: MediaStream;
    try {
      stream = await streamPromise;
    } catch (err) {
      if (epoch !== this.epoch) throw new Error("Camera request cancelled");
      throw err;
    }
    if (epoch !== this.epoch) {
      // Cancelled while the permission prompt / camera startup was pending.
      for (const t of stream.getTracks()) t.stop();
      logInfo("camera", "Camera stream released (cancelled during startup)");
      throw new Error("Camera request cancelled");
    }

    if (this.stream && this.stream !== stream) {
      for (const t of this.stream.getTracks()) t.stop();
    }
    this.stream = stream;
    this.previewReady = false;

    const vTrack = stream.getVideoTracks()[0];
    if (!vTrack || vTrack.readyState !== "live") {
      this.stop();
      const err = new Error("No live video track");
      logError("camera", "Camera stream has no live video track", err);
      throw new TaggedDeviceError(
        "camera",
        err,
        "Camera stream has no live video track.",
      );
    }
    logInfo("camera", "Camera stream active", vTrack.getSettings());

    this.video.srcObject = stream;
    this.video.playsInline = true;
    this.video.muted = true;
    try {
      await this.video.play();
    } catch (err) {
      logWarn(
        "camera",
        "video.play() rejected; waiting for frames anyway",
        err,
      );
    }

    const ok = await this.waitForVideoReady(vTrack, 4000);
    if (epoch !== this.epoch) throw new Error("Camera request cancelled");
    if (!ok) {
      this.stop();
      const err = new Error("No video frames within 4s");
      logError("camera", "Camera produced no video frames", err);
      throw new TaggedDeviceError(
        "camera",
        err,
        "Camera opened but produced no video frames. Check if another app is using the camera.",
      );
    }

    this.previewReady = true;
    const dims = {
      width: this.video.videoWidth,
      height: this.video.videoHeight,
    };
    logInfo("camera", `Camera preview verified (${dims.width}x${dims.height})`);
    return dims;
  }

  private waitForVideoReady(
    track: MediaStreamTrack,
    timeoutMs: number,
  ): Promise<boolean> {
    const isReady = () =>
      this.video.readyState >= 2 && this.video.videoWidth > 0;
    if (isReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: boolean) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        this.video.removeEventListener("loadeddata", check);
        this.video.removeEventListener("playing", check);
        this.video.removeEventListener("resize", check);
        track.removeEventListener("ended", onEnded);
        resolve(v);
      };
      const check = () => {
        if (isReady()) finish(true);
      };
      const onEnded = () => finish(false);
      this.video.addEventListener("loadeddata", check);
      this.video.addEventListener("playing", check);
      this.video.addEventListener("resize", check);
      track.addEventListener("ended", onEnded);
      const poll = setInterval(check, 50);
      const timer = setTimeout(() => finish(isReady()), timeoutMs);
    });
  }

  /** Start decoding frames from an already verified preview. */
  startDecoding(onFrame: (ev: OpticalFrameEvent) => void): void {
    this.stopDecoding();
    this.onFrame = onFrame;

    this.worker = new Worker(new URL("./optical-worker.ts", import.meta.url), {
      type: "module",
    });
    this.worker.onerror = (ev) => {
      logError("optical-worker", "Worker runtime error", ev.message || ev);
    };
    this.worker.onmessageerror = (ev) => {
      logError("optical-worker", "Worker message serialization error", ev);
    };
    this.worker.onmessage = (ev: MessageEvent<WorkerDecodeResponse>) => {
      this.workerBusy = false;
      const data = ev.data;
      this.onFrame?.({
        payloads: data.payloads.map((buf) => new Uint8Array(buf)),
        detectedTier: data.detectedTier,
        colorSnr: data.colorSnr,
        tornFrame: data.tornFrame,
        decodeMs: data.decodeMs,
      });
    };

    this.captureCanvas = document.createElement("canvas");
    this.captureCtx = this.captureCanvas.getContext("2d", {
      willReadFrequently: true,
    });

    const pump = () => {
      if (
        !this.stream ||
        !this.worker ||
        !this.captureCanvas ||
        !this.captureCtx
      )
        return;
      if (
        !this.workerBusy &&
        this.video.readyState >= 2 &&
        this.video.videoWidth > 0
      ) {
        const vw = this.video.videoWidth;
        const vh = this.video.videoHeight;
        // Cap decode resolution to 960px longest edge to keep frame rate crisp
        const scale = Math.min(1, 960 / Math.max(vw, vh));
        const cw = Math.max(240, Math.round(vw * scale));
        const ch = Math.max(240, Math.round(vh * scale));
        if (
          this.captureCanvas.width !== cw ||
          this.captureCanvas.height !== ch
        ) {
          this.captureCanvas.width = cw;
          this.captureCanvas.height = ch;
        }
        this.captureCtx.drawImage(this.video, 0, 0, cw, ch);
        const img = this.captureCtx.getImageData(0, 0, cw, ch);
        const req: WorkerDecodeRequest = {
          id: this.reqId++,
          width: cw,
          height: ch,
          rgbaBuffer: img.data.buffer,
          hintTier: this.hintTier,
        };
        this.workerBusy = true;
        this.worker.postMessage(req, [img.data.buffer]);
      }
      this.rafId = requestAnimationFrame(pump);
    };

    this.rafId = requestAnimationFrame(pump);
  }

  async start(onFrame: (ev: OpticalFrameEvent) => void): Promise<void> {
    if (!this.isPreviewReady()) {
      await this.openPreview();
    }
    this.startDecoding(onFrame);
  }

  private stopDecoding(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.workerBusy = false;
    this.onFrame = null;
  }

  stop(): void {
    this.epoch++;
    this.stopDecoding();
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.previewReady = false;
    this.video.srcObject = null;
  }
}
