import { AudioTier, OpticalTier, TransferMedium } from "../core/constants";
import { EMOJI_PALETTE, randomEmojiIds } from "../core/emoji";
import { formatLogsText } from "../core/logger";
import {
  SessionSnapshot,
  TransferSession,
  estimateTransferSeconds,
} from "../transfer/session";
import {
  formatBytes,
  formatDuration,
  renderEmojiPickerGrid,
  renderEmojiSlots,
  renderHeader,
  renderTierSelectOptions,
} from "./components";

export class NearWaveApp {
  private readonly root: HTMLElement;
  private readonly session = new TransferSession();

  private role: "send" | "receive" = "send";
  private medium: TransferMedium = "optical";
  private pairing: "auto" | "unidirectional" = "auto";
  private secretKind: "emoji" | "password" = "emoji";
  private selectedEmojiIds: number[] = randomEmojiIds(4);
  private password = "";
  private selectedFile: File | null = null;
  private lastBlobUrl: string | null = null;
  private spectrogramRaf: number | null = null;
  /** True only while the transfer stage is shown; late session updates after Cancel are ignored. */
  private stageActive = false;

  constructor(root: HTMLElement) {
    this.root = root;
    this.session.subscribe((snap) => this.onSessionUpdate(snap));
    this.render();
  }

  private render(): void {
    this.stageActive = false;
    const snap = this.session.getSnapshot();
    const inSetup = snap.phase === "idle";

    this.root.innerHTML = `
      <div class="nw-shell">
        ${renderHeader(this.role)}
        <main id="main-workspace">
          ${inSetup ? this.renderSetupView() : this.renderActiveView(snap)}
        </main>
      </div>
    `;

    this.bindHeaderEvents();
    if (inSetup) {
      this.bindSetupEvents();
    } else {
      this.bindActiveEvents(snap);
    }
  }

  private renderSetupView(): string {
    const fileEstimate = this.selectedFile
      ? `Est. ${formatDuration(estimateTransferSeconds(this.selectedFile.size, this.medium))}`
      : "";

    return `
      <div class="nw-grid">
        <section class="nw-card" aria-labelledby="step1-heading">
          <h2 id="step1-heading" class="nw-section-title">
            <span>${this.role === "send" ? "1. File & Transfer Mode" : "1. Receive Mode"}</span>
            <span class="nw-step-num">STEP 01</span>
          </h2>

          ${
            this.role === "send"
              ? `
            <div id="file-dropzone" class="nw-dropzone" tabindex="0">
              <input id="file-input" type="file" aria-label="Select file to transfer" />
              <div class="nw-drop-icon">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                  <polyline points="17 8 12 3 7 8"/>
                  <line x1="12" y1="3" x2="12" y2="15"/>
                </svg>
              </div>
              <div class="nw-drop-primary">Drag & drop a file or click to browse</div>
              <div class="nw-drop-sub">Large files automatically negotiate high-speed mode</div>
            </div>
            ${
              this.selectedFile
                ? `
              <div class="nw-file-meta">
                <span class="nw-file-name" title="${this.escapeHtml(this.selectedFile.name)}">${this.escapeHtml(this.selectedFile.name)}</span>
                <span class="nw-file-stats">${formatBytes(this.selectedFile.size)} · ${fileEstimate}</span>
              </div>
            `
                : ""
            }
          `
              : `
            <p class="nw-helper-note" style="margin-top:0">
              Match the same 4 emojis or password on both devices, then press Listen for File.
            </p>
          `
          }

          <span class="nw-field-label">Channel</span>
          <div class="nw-medium-group">
            <button
              id="medium-optical"
              type="button"
              class="nw-medium-btn ${this.medium === "optical" ? "is-active" : ""}"
            >
              <span class="nw-medium-title">Screen Optical</span>
              <span class="nw-medium-desc">Color Grid · Multi-QR (Best for large files)</span>
            </button>
            <button
              id="medium-audio"
              type="button"
              class="nw-medium-btn ${this.medium === "audio" ? "is-active" : ""}"
            >
              <span class="nw-medium-title">Audio Fax</span>
              <span class="nw-medium-desc">OFDM · MFSK acoustic link (Small–Medium)</span>
            </button>
          </div>

          <label class="nw-field-label" for="pairing-mode-select">Handshake</label>
          <select id="pairing-mode-select" class="nw-select">
            <option value="auto" ${this.pairing === "auto" ? "selected" : ""}>
              Auto Two-Way (Ultrasonic → Audible)
            </option>
            <option value="unidirectional" ${this.pairing === "unidirectional" ? "selected" : ""}>
              One-Way Direct
            </option>
          </select>
        </section>

        <section class="nw-card" aria-labelledby="step2-heading">
          <h2 id="step2-heading" class="nw-section-title">
            <span>2. End-to-End Key Match</span>
            <span class="nw-step-num">STEP 02</span>
          </h2>

          <div class="nw-secret-tabs">
            <button
              id="secret-tab-emoji"
              type="button"
              class="nw-tab-btn ${this.secretKind === "emoji" ? "is-active" : ""}"
            >
              4 Emojis
            </button>
            <button
              id="secret-tab-password"
              type="button"
              class="nw-tab-btn ${this.secretKind === "password" ? "is-active" : ""}"
            >
              Password
            </button>
          </div>

          ${
            this.secretKind === "emoji"
              ? `
            <div class="nw-emoji-tray-row">
              <div id="emoji-slots" class="nw-emoji-slots">
                ${renderEmojiSlots(this.selectedEmojiIds)}
              </div>
              <button id="emoji-random-btn" type="button" class="nw-icon-btn">Randomize</button>
            </div>
            <div id="emoji-grid" class="nw-emoji-grid" role="listbox" aria-label="Emoji palette">
              ${renderEmojiPickerGrid(this.selectedEmojiIds)}
            </div>
            <p class="nw-helper-note">
              Select the exact same 4 emojis in order on both devices.
            </p>
          `
              : `
            <label class="nw-field-label" style="margin-top:0" for="secret-password-input">
              Shared Password
            </label>
            <input
              id="secret-password-input"
              class="nw-password-input"
              type="password"
              autocomplete="off"
              placeholder="Enter a shared password or phrase"
              value="${this.escapeHtml(this.password)}"
            />
            <p class="nw-helper-note">
              Used strictly for local end-to-end key exchange.
            </p>
          `
          }

          <div class="nw-cta-wrap">
            <button
              id="start-transfer-btn"
              type="button"
              class="nw-primary-btn"
              ${this.canStart() ? "" : "disabled"}
            >
              ${this.role === "send" ? "Start Transfer" : "Listen for File"}
            </button>
          </div>
        </section>
      </div>
    `;
  }

  private renderSasSlot(snap: SessionSnapshot): string {
    const isCompleted = snap.phase === "completed";
    if (snap.sasEmojis.length === 0 || isCompleted) return "";
    return `
      <div class="nw-sas-box">
        <div style="font-size:0.84rem;color:var(--ink-secondary)">Peer Verification Code</div>
        <div class="nw-sas-emojis">
          ${snap.sasEmojis
            .map(
              (e) =>
                `<span title="${this.escapeHtml(e.label)}">${e.glyph}</span>`,
            )
            .join("")}
        </div>
      </div>
    `;
  }

  private renderStageActions(snap: SessionSnapshot): string {
    const isCompleted = snap.phase === "completed";
    const isError = snap.phase === "error";
    const isPairing = snap.phase === "pairing" || snap.phase === "negotiating";
    const canRetryPairing = isError && this.pairing === "auto";
    const canRetryOneWay =
      isError &&
      this.pairing === "auto" &&
      (snap.medium === "optical" || snap.role === "send");

    return `
      <div class="nw-btn-group">
        ${
          isPairing
            ? `<button id="fallback-unidirectional-btn" type="button" class="nw-secondary-btn">Start One-Way Now</button>`
            : ""
        }
        ${
          !isCompleted && !isError && !isPairing
            ? `
          <select id="manual-tier-select" class="nw-select" style="width:auto" aria-label="Select transfer profile">
            ${renderTierSelectOptions(snap.medium, snap.activeTier)}
          </select>
          <button id="pause-btn" type="button" class="nw-secondary-btn">
            ${snap.phase === "paused" ? "Resume" : "Pause"}
          </button>
        `
            : ""
        }
        ${
          canRetryPairing
            ? `<button id="retry-pairing-btn" type="button" class="nw-secondary-btn">Retry Pairing</button>`
            : ""
        }
        ${
          canRetryOneWay
            ? `<button id="retry-unidirectional-btn" type="button" class="nw-secondary-btn">Switch to One-Way Direct</button>`
            : ""
        }
      </div>
      <div class="nw-btn-group">
        ${
          isCompleted || isError
            ? `<button id="reset-btn" type="button" class="nw-secondary-btn">Send Another File</button>`
            : `<button id="cancel-btn" type="button" class="nw-danger-btn">Cancel</button>`
        }
      </div>
    `;
  }

  private renderActiveView(snap: SessionSnapshot): string {
    const isCompleted = snap.phase === "completed";
    const isError = snap.phase === "error";
    const tierClass = isCompleted
      ? "is-done"
      : snap.controlTier !== "ultrasonic" &&
          snap.controlTier !== "unidirectional"
        ? "is-fallback"
        : "";

    return `
      <section class="nw-stage-card" aria-live="polite">
        <div class="nw-stage-head">
          <div id="stage-status-text" class="nw-stage-status">${this.escapeHtml(snap.statusText)}</div>
          <span id="stage-tier-badge" class="nw-tier-tag ${tierClass}">
            ${this.escapeHtml(snap.tierLabel)}
          </span>
        </div>

        ${
          !isCompleted &&
          !isError &&
          snap.medium === "optical" &&
          snap.role === "send"
            ? `
          <div class="nw-optical-frame">
            <canvas id="optical-tx-canvas" class="nw-optical-canvas" width="720" height="720"></canvas>
          </div>
        `
            : ""
        }

        ${
          !isCompleted &&
          !isError &&
          snap.medium === "optical" &&
          snap.role === "receive"
            ? `
          <div class="nw-video-wrap">
            <video id="optical-rx-video" class="nw-video-el" autoplay muted playsinline></video>
            <div class="nw-viewfinder-guide"></div>
          </div>
        `
            : ""
        }

        ${
          !isCompleted && !isError && snap.medium === "audio"
            ? `
          <div class="nw-audio-panel">
            <canvas id="audio-spectrogram" class="nw-audio-canvas" width="640" height="140"></canvas>
          </div>
        `
            : ""
        }

        <div id="stage-sas-slot">${this.renderSasSlot(snap)}</div>

        ${
          isCompleted
            ? `
          <div class="nw-complete-box">
            <div class="nw-complete-title">
              ${snap.role === "send" ? "Transfer Complete" : `${this.escapeHtml(snap.fileName)} Received`}
            </div>
            <p class="nw-helper-note">
              ${formatBytes(snap.totalBytes)} · SHA-256 verified
            </p>
            ${
              snap.role === "receive" && snap.receivedBlob
                ? `
              <div class="nw-cta-wrap" style="max-width:300px;margin:16px auto 0">
                <button id="download-file-btn" type="button" class="nw-primary-btn">Save File</button>
              </div>
            `
                : ""
            }
          </div>
        `
            : ""
        }

        ${
          isError && snap.errorMessage
            ? `
          <div id="stage-error-box" class="nw-error-box">${this.escapeHtml(snap.errorMessage)}</div>
          <details id="error-debug-details" class="nw-debug-details">
            <summary>Debug Log</summary>
            <pre id="error-debug-log" class="nw-debug-log">${this.escapeHtml(snap.debugLog || formatLogsText() || "No diagnostic entries recorded.")}</pre>
            <div class="nw-debug-actions">
              <button id="copy-debug-log-btn" type="button" class="nw-secondary-btn">Copy Log</button>
            </div>
          </details>
        `
            : ""
        }

        <div class="nw-progress-block">
          <div class="nw-progress-track">
            <div
              id="stage-progress-fill"
              class="nw-progress-fill ${isCompleted ? "is-done" : ""}"
              style="width: ${snap.progressPct}%"
            ></div>
          </div>
          <div class="nw-telemetry-row">
            <span id="stage-progress-meta">
              ${snap.progressPct}% · ${formatBytes(snap.bytesTransferred)} / ${formatBytes(snap.totalBytes)}
              ${snap.totalSegments > 0 ? ` · Segment ${snap.currentSegment}/${snap.totalSegments}` : ""}
            </span>
            <span id="stage-speed-meta">
              ${snap.bytesPerSec > 0 ? `${formatBytes(snap.bytesPerSec)}/s` : "Measuring"}
              ${snap.etaSec !== null ? ` · ETA ${formatDuration(snap.etaSec)}` : ""}
            </span>
          </div>
        </div>

        <div id="stage-actions-bar" class="nw-stage-actions">
          ${this.renderStageActions(snap)}
        </div>
      </section>
    `;
  }

  private bindHeaderEvents(): void {
    const sendBtn = this.root.querySelector<HTMLButtonElement>("#mode-send");
    const recvBtn = this.root.querySelector<HTMLButtonElement>("#mode-receive");

    sendBtn?.addEventListener("click", () => {
      if (this.session.getSnapshot().phase !== "idle") this.session.reset();
      this.role = "send";
      this.render();
    });

    recvBtn?.addEventListener("click", () => {
      if (this.session.getSnapshot().phase !== "idle") this.session.reset();
      this.role = "receive";
      this.render();
    });
  }

  private bindSetupEvents(): void {
    const dropzone = this.root.querySelector<HTMLElement>("#file-dropzone");
    const fileInput = this.root.querySelector<HTMLInputElement>("#file-input");

    dropzone?.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("is-dragover");
    });
    dropzone?.addEventListener("dragleave", () => {
      dropzone.classList.remove("is-dragover");
    });
    dropzone?.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        this.selectedFile = file;
        this.render();
      }
    });

    fileInput?.addEventListener("change", () => {
      const file = fileInput.files?.[0] ?? null;
      if (file) {
        this.selectedFile = file;
        this.render();
      }
    });

    this.root
      .querySelector("#medium-optical")
      ?.addEventListener("click", () => {
        this.medium = "optical";
        this.render();
      });
    this.root.querySelector("#medium-audio")?.addEventListener("click", () => {
      this.medium = "audio";
      this.render();
    });

    this.root
      .querySelector<HTMLSelectElement>("#pairing-mode-select")
      ?.addEventListener("change", (e) => {
        const val = (e.target as HTMLSelectElement).value;
        this.pairing = val === "unidirectional" ? "unidirectional" : "auto";
      });

    this.root
      .querySelector("#secret-tab-emoji")
      ?.addEventListener("click", () => {
        this.secretKind = "emoji";
        this.render();
      });
    this.root
      .querySelector("#secret-tab-password")
      ?.addEventListener("click", () => {
        this.secretKind = "password";
        this.render();
      });

    this.root
      .querySelector("#emoji-random-btn")
      ?.addEventListener("click", () => {
        this.selectedEmojiIds = randomEmojiIds(4);
        this.refreshEmojiUi();
      });

    this.root
      .querySelectorAll<HTMLButtonElement>("[data-emoji-id]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = Number(btn.dataset.emojiId);
          if (!Number.isInteger(id) || id < 0 || id >= EMOJI_PALETTE.length)
            return;
          const next = this.selectedEmojiIds.slice(1);
          next.push(id);
          this.selectedEmojiIds = next;
          this.refreshEmojiUi();
        });
      });

    this.root
      .querySelector<HTMLInputElement>("#secret-password-input")
      ?.addEventListener("input", (e) => {
        this.password = (e.target as HTMLInputElement).value;
        const startBtn = this.root.querySelector<HTMLButtonElement>(
          "#start-transfer-btn",
        );
        if (startBtn) startBtn.disabled = !this.canStart();
      });

    this.root
      .querySelector("#start-transfer-btn")
      ?.addEventListener("click", () => {
        void this.beginTransfer(this.pairing);
      });
  }

  private refreshEmojiUi(): void {
    const slots = this.root.querySelector("#emoji-slots");
    if (slots) slots.innerHTML = renderEmojiSlots(this.selectedEmojiIds);
    this.root
      .querySelectorAll<HTMLButtonElement>("[data-emoji-id]")
      .forEach((btn) => {
        const id = Number(btn.dataset.emojiId);
        btn.classList.toggle("is-selected", this.selectedEmojiIds.includes(id));
      });
  }

  private bindStageActionEvents(): void {
    this.root.querySelector("#cancel-btn")?.addEventListener("click", () => {
      this.stopSpectrogram();
      this.session.reset();
      this.render();
    });

    this.root.querySelector("#reset-btn")?.addEventListener("click", () => {
      this.stopSpectrogram();
      this.session.reset();
      this.render();
    });

    this.root.querySelector("#pause-btn")?.addEventListener("click", () => {
      this.session.togglePause();
    });

    this.root
      .querySelector<HTMLSelectElement>("#manual-tier-select")
      ?.addEventListener("change", (e) => {
        const val = (e.target as HTMLSelectElement).value;
        this.session.applyTierOverride(val as OpticalTier | AudioTier);
      });

    this.root
      .querySelector("#fallback-unidirectional-btn")
      ?.addEventListener("click", () => {
        void this.beginTransfer("unidirectional");
      });

    this.root
      .querySelector("#retry-pairing-btn")
      ?.addEventListener("click", () => {
        void this.beginTransfer("auto");
      });

    this.root
      .querySelector("#retry-unidirectional-btn")
      ?.addEventListener("click", () => {
        void this.beginTransfer("unidirectional");
      });
  }

  private bindActiveEvents(snap: SessionSnapshot): void {
    this.bindStageActionEvents();

    this.root
      .querySelector("#download-file-btn")
      ?.addEventListener("click", () => {
        if (!snap.receivedBlob) return;
        if (this.lastBlobUrl) URL.revokeObjectURL(this.lastBlobUrl);
        this.lastBlobUrl = URL.createObjectURL(snap.receivedBlob);
        const a = document.createElement("a");
        a.href = this.lastBlobUrl;
        a.download = snap.fileName || "nearwave-file";
        a.click();
      });

    this.root
      .querySelector<HTMLButtonElement>("#copy-debug-log-btn")
      ?.addEventListener("click", (e) => {
        const btn = e.currentTarget as HTMLButtonElement;
        const logText =
          this.root.querySelector<HTMLElement>("#error-debug-log")
            ?.textContent ??
          snap.debugLog ??
          formatLogsText();
        if (!logText) return;
        const markCopied = () => {
          btn.textContent = "Copied";
          setTimeout(() => {
            btn.textContent = "Copy Log";
          }, 1500);
        };
        const selectPre = () => {
          const sel = window.getSelection();
          const pre = this.root.querySelector("#error-debug-log");
          if (sel && pre) {
            const range = document.createRange();
            range.selectNodeContents(pre);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          markCopied();
        };
        if (navigator.clipboard?.writeText) {
          navigator.clipboard
            .writeText(logText)
            .then(markCopied)
            .catch(selectPre);
        } else {
          selectPre();
        }
      });

    if (
      snap.medium === "audio" &&
      snap.phase !== "completed" &&
      snap.phase !== "error"
    ) {
      this.startSpectrogram();
    } else {
      this.stopSpectrogram();
    }
  }

  private canStart(): boolean {
    if (this.role === "send" && !this.selectedFile) return false;
    if (this.secretKind === "password" && this.password.trim().length === 0)
      return false;
    return true;
  }

  private async beginTransfer(
    pairingMode: "auto" | "unidirectional",
  ): Promise<void> {
    this.stageActive = true;
    this.pairing = pairingMode;
    const initialTier =
      this.medium === "optical"
        ? pairingMode === "unidirectional"
          ? "qr-high"
          : "color-ultra"
        : pairingMode === "unidirectional"
          ? "mfsk-safe"
          : "ofdm-wide";
    const initialSnap: SessionSnapshot = {
      ...this.session.getSnapshot(),
      phase: pairingMode === "unidirectional" ? "transferring" : "pairing",
      role: this.role,
      medium: this.medium,
      activeTier: initialTier,
      errorMessage: null,
      debugLog: "",
      statusText:
        pairingMode === "unidirectional"
          ? "Preparing transfer…"
          : "Connecting to nearby device…",
    };
    // Render stage container first so canvas/video elements exist in DOM
    this.root.innerHTML = `
      <div class="nw-shell">
        ${renderHeader(this.role)}
        <main id="main-workspace">
          ${this.renderActiveView(initialSnap)}
        </main>
      </div>
    `;
    this.bindHeaderEvents();
    this.bindActiveEvents(initialSnap);

    const txCanvas =
      this.root.querySelector<HTMLCanvasElement>("#optical-tx-canvas");
    const rxVideo =
      this.root.querySelector<HTMLVideoElement>("#optical-rx-video");

    await this.session.start(
      {
        role: this.role,
        medium: this.medium,
        pairing: pairingMode,
        keyMethod: pairingMode === "auto" ? "spake2" : "psk",
        secret:
          this.secretKind === "emoji"
            ? { kind: "emoji", emojiIds: this.selectedEmojiIds }
            : { kind: "password", password: this.password },
        file: this.selectedFile ?? undefined,
      },
      { txCanvas, rxVideo },
    );
  }

  private onSessionUpdate(snap: SessionSnapshot): void {
    const statusEl = this.root.querySelector("#stage-status-text");
    const badgeEl = this.root.querySelector("#stage-tier-badge");
    const fillEl = this.root.querySelector<HTMLElement>("#stage-progress-fill");
    const progMeta = this.root.querySelector("#stage-progress-meta");
    const speedMeta = this.root.querySelector("#stage-speed-meta");

    if (snap.phase === "idle" || !this.stageActive) {
      return;
    }

    // Re-render full view only on terminal phase transitions or initial mount;
    // keep live <canvas>/<video> nodes mounted across pairing -> transferring.
    if (snap.phase === "completed" || snap.phase === "error" || !statusEl) {
      this.root.innerHTML = `
        <div class="nw-shell">
          ${renderHeader(this.role)}
          <main id="main-workspace">
            ${this.renderActiveView(snap)}
          </main>
        </div>
      `;
      this.bindHeaderEvents();
      this.bindActiveEvents(snap);
      return;
    }

    statusEl.textContent = snap.statusText;
    if (badgeEl) {
      badgeEl.textContent = snap.tierLabel;
      badgeEl.classList.toggle(
        "is-fallback",
        snap.controlTier !== "ultrasonic" &&
          snap.controlTier !== "unidirectional",
      );
    }
    if (fillEl) fillEl.style.width = `${snap.progressPct}%`;
    if (progMeta) {
      progMeta.textContent =
        `${snap.progressPct}% · ${formatBytes(snap.bytesTransferred)} / ${formatBytes(snap.totalBytes)}` +
        (snap.totalSegments > 0
          ? ` · Segment ${snap.currentSegment}/${snap.totalSegments}`
          : "");
    }
    if (speedMeta) {
      speedMeta.textContent =
        (snap.bytesPerSec > 0
          ? `${formatBytes(snap.bytesPerSec)}/s`
          : "Measuring") +
        (snap.etaSec !== null ? ` · ETA ${formatDuration(snap.etaSec)}` : "");
    }

    const sasSlot = this.root.querySelector("#stage-sas-slot");
    if (sasSlot) {
      sasSlot.innerHTML = this.renderSasSlot(snap);
    }

    const actionsBar = this.root.querySelector("#stage-actions-bar");
    const isPairing = snap.phase === "pairing" || snap.phase === "negotiating";
    const hasFallbackBtn = Boolean(
      this.root.querySelector("#fallback-unidirectional-btn"),
    );
    if (actionsBar && isPairing !== hasFallbackBtn) {
      actionsBar.innerHTML = this.renderStageActions(snap);
      this.bindStageActionEvents();
    }

    const tierSelect = this.root.querySelector<HTMLSelectElement>(
      "#manual-tier-select",
    );
    if (tierSelect && tierSelect.value !== snap.activeTier) {
      tierSelect.value = snap.activeTier;
    }

    const pauseBtn = this.root.querySelector("#pause-btn");
    if (pauseBtn) {
      pauseBtn.textContent = snap.phase === "paused" ? "Resume" : "Pause";
    }
  }

  private startSpectrogram(): void {
    this.stopSpectrogram();
    const canvas =
      this.root.querySelector<HTMLCanvasElement>("#audio-spectrogram");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const draw = () => {
      const analyser = this.session.getAnalyser();
      ctx.fillStyle = "#161614";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      if (analyser) {
        const bins = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(bins);
        const barCount = 64;
        const barW = canvas.width / barCount;
        for (let i = 0; i < barCount; i++) {
          const val = bins[Math.min(bins.length - 1, i * 3)] / 255;
          const h = Math.max(4, val * (canvas.height - 20));
          ctx.fillStyle = i > 46 ? "#60A5FA" : "#135BEC";
          ctx.fillRect(
            i * barW + 2,
            canvas.height - h - 8,
            Math.max(2, barW - 4),
            h,
          );
        }
      } else {
        // Subtle idle baseline
        ctx.fillStyle = "rgba(255,255,255,0.16)";
        ctx.fillRect(16, canvas.height / 2 - 1, canvas.width - 32, 2);
      }

      this.spectrogramRaf = requestAnimationFrame(draw);
    };
    this.spectrogramRaf = requestAnimationFrame(draw);
  }

  private stopSpectrogram(): void {
    if (this.spectrogramRaf !== null) {
      cancelAnimationFrame(this.spectrogramRaf);
      this.spectrogramRaf = null;
    }
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
}
