import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ARTIFACT_DIR =
  process.env.E2E_ARTIFACT_DIR || path.resolve('test-artifacts');
const PREVIEW_URL = 'http://127.0.0.1:4173/';
const CHROME_PATH =
  process.env.CHROME_PATH ||
  (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server did not start within ${timeoutMs}ms`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function run() {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  const previewProc = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort', '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let browser;
  let serverKilled = false;
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const cspViolations = [];
  const offlineRequests = [];

  const stopPreview = () => {
    if (!serverKilled) {
      serverKilled = true;
      previewProc.kill('SIGTERM');
    }
  };

  try {
    await waitForServer(PREVIEW_URL);
    console.log('[E2E] Preview server ready at', PREVIEW_URL);

    browser = await chromium.launch({
      ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
      headless: true,
      args: [
        '--no-sandbox',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
      ],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['camera', 'microphone'],
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('requestfailed', (req) => {
      failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText})`);
    });

    await page.addInitScript(() => {
      window.__nwCspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__nwCspViolations.push({
          violatedDirective: e.violatedDirective,
          blockedURI: e.blockedURI,
        });
      });
    });

    // 1. Initial load & Service Worker precache
    await page.goto(PREVIEW_URL, { waitUntil: 'networkidle' });
    const swInfo = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      const cacheNames = await caches.keys();
      let cachedCount = 0;
      for (const name of cacheNames) {
        const c = await caches.open(name);
        cachedCount += (await c.keys()).length;
      }
      return {
        active: Boolean(reg.active),
        controller: Boolean(navigator.serviceWorker.controller),
        cacheNames,
        cachedCount,
      };
    });
    console.log('[E2E] Service Worker ready:', swInfo);
    assert(swInfo.active && swInfo.cachedCount >= 8, `Expected >=8 precached entries, got ${swInfo.cachedCount}`);

    // Capture initial desktop & mobile setup screenshots
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'nearwave_desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'nearwave_mobile.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    // 2. Cut ALL network: set context offline AND physically stop preview HTTP server!
    await context.setOffline(true);
    stopPreview();
    await new Promise((r) => setTimeout(r, 300));

    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith('blob:') && !u.startsWith('data:')) {
        offlineRequests.push(u);
      }
    });

    // Reload completely offline from Cache-Only SW
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#start-transfer-btn');
    const h1Text = await page.textContent('h1');
    assert(h1Text?.trim() === 'NearWave', `Unexpected H1 offline: ${h1Text}`);

    // Verify every offline request stayed strictly same-origin (served by SW cache, zero failed requests)
    assert(failedRequests.length === 0, `Offline failed requests: ${JSON.stringify(failedRequests)}`);
    const externalReqs = offlineRequests.filter((u) => !u.startsWith(PREVIEW_URL));
    assert(externalReqs.length === 0, `External requests detected: ${JSON.stringify(externalReqs)}`);
    console.log('[E2E] Offline reload succeeded from cache only (0 failed, 0 external)');

    // 3. Exercise Optical TX flow offline (Color Grid + Multi-QR + Safe QR)
    const testBytes = Buffer.alloc(128 * 1024);
    for (let i = 0; i < testBytes.length; i++) testBytes[i] = (i * 37) & 0xff;

    await page.setInputFiles('#file-input', {
      name: 'offline-archive.bin',
      mimeType: 'application/octet-stream',
      buffer: testBytes,
    });
    await page.click('#emoji-random-btn');
    await page.selectOption('#pairing-mode-select', 'unidirectional');
    await page.click('#start-transfer-btn');

    await page.waitForSelector('#optical-tx-canvas');

    // Wait for first QR frame (manifest) in default qr-high, then verify geometry matches later data frames
    await page.waitForFunction(() => {
      const c = document.getElementById('optical-tx-canvas');
      if (!c) return false;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 64) {
        if (d[i] < 100 && d[i + 1] < 100 && d[i + 2] < 100) dark++;
      }
      return dark > 50;
    }, { timeout: 15000 });

    const measureQrBounds = async () => page.evaluate(() => {
      const c = document.getElementById('optical-tx-canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let minX = c.width, maxX = -1, minY = c.height, maxY = -1;
      for (let y = 0; y < c.height; y++) {
        for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4;
          if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      return { minX, maxX, minY, maxY };
    });

    const qrBox1 = await measureQrBounds();
    await page.waitForTimeout(850);
    const qrBox2 = await measureQrBounds();
    console.log('[E2E] qr-high bounds check:', { qrBox1, qrBox2 });
    assert(
      Math.abs(qrBox1.minX - qrBox2.minX) <= 1 &&
        Math.abs(qrBox1.maxX - qrBox2.maxX) <= 1 &&
        Math.abs(qrBox1.minY - qrBox2.minY) <= 1 &&
        Math.abs(qrBox1.maxY - qrBox2.maxY) <= 1,
      `qr-high QR geometry jumped between manifest & data frames: ${JSON.stringify({ qrBox1, qrBox2 })}`
    );

    // Switch to high-speed Color Grid to verify colorful canvas rendering & screenshot
    await page.selectOption('#manual-tier-select', 'color-ultra');
    await page.waitForTimeout(400);

    const colorCanvasPixels = await page.evaluate(() => {
      const c = document.getElementById('optical-tx-canvas');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let colorful = 0;
      let dark = 0;
      for (let i = 0; i < d.length; i += 40) {
        const max = Math.max(d[i], d[i + 1], d[i + 2]);
        const min = Math.min(d[i], d[i + 1], d[i + 2]);
        if (max - min > 60) colorful++;
        if (max < 80) dark++;
      }
      return { colorful, dark };
    });
    console.log('[E2E] Optical Color Grid pixel check:', colorCanvasPixels);
    assert(colorCanvasPixels.colorful > 100 && colorCanvasPixels.dark > 20, 'Color Grid canvas appears blank');

    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'nearwave_optical_stage.png'),
      fullPage: true,
    });

    // Switch dynamically to multi-qr -> verify 4 quadrants render with 0 dark pixels in 24px center gutter
    await page.selectOption('#manual-tier-select', 'multi-qr');
    await page.waitForTimeout(550);
    const multiQrCheck = await page.evaluate(() => {
      const c = document.getElementById('optical-tx-canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const midX = Math.floor(c.width / 2);
      const midY = Math.floor(c.height / 2);
      let centerDark = 0;
      for (let y = 0; y < c.height; y++) {
        for (let x = midX - 12; x < midX + 12; x++) {
          const i = (y * c.width + x) * 4;
          if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) centerDark++;
        }
      }
      for (let y = midY - 12; y < midY + 12; y++) {
        for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4;
          if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) centerDark++;
        }
      }
      const quads = [0, 0, 0, 0];
      for (let y = 0; y < c.height; y += 4) {
        for (let x = 0; x < c.width; x += 4) {
          const i = (y * c.width + x) * 4;
          if (d[i] < 80 && d[i + 1] < 80 && d[i + 2] < 80) {
            const qi = (y >= midY ? 2 : 0) + (x >= midX ? 1 : 0);
            quads[qi]++;
          }
        }
      }
      return { centerDark, quads };
    });
    console.log('[E2E] Multi-QR gutter check:', multiQrCheck);
    assert(multiQrCheck.centerDark === 0, `Multi-QR center gutter has dark pixels: ${multiQrCheck.centerDark}`);
    assert(multiQrCheck.quads.every((q) => q > 20), `Multi-QR missing quadrant data: ${JSON.stringify(multiQrCheck.quads)}`);

    await page.selectOption('#manual-tier-select', 'qr-safe');
    await page.waitForTimeout(350);
    await page.click('#cancel-btn');

    // 4. Exercise Audio Fax mode offline (verifies AudioWorklet ./worklets/pcm-bridge.js loads under strict CSP)
    await page.click('#medium-audio');
    await page.selectOption('#pairing-mode-select', 'unidirectional');
    await page.click('#start-transfer-btn');
    await page.waitForSelector('#audio-spectrogram');
    await page.waitForTimeout(500);
    await page.click('#cancel-btn');

    // 5. Exercise Optical Receive mode offline (verifies Worker module loads under strict CSP)
    await page.click('#mode-receive');
    await page.click('#medium-optical');

    // 5A. Auto Two-Way: camera must be live and verified BEFORE the acoustic handshake
    await page.selectOption('#pairing-mode-select', 'auto');
    await page.click('#start-transfer-btn');
    await page.waitForSelector('#optical-rx-video');
    await page.waitForFunction(
      () => {
        const v = document.getElementById('optical-rx-video');
        const status = document.getElementById('stage-status-text')?.textContent || '';
        return v && v.readyState >= 2 && v.videoWidth > 0 && status.includes('Camera ready');
      },
      null,
      { timeout: 10000 }
    );
    assert(
      (await page.$('#stage-error-box')) === null,
      'Unexpected error box during Receiver Optical Auto pre-handshake camera check'
    );
    await page.click('#cancel-btn');

    // 5B. One-Way Direct receive: camera preview yields frames
    await page.selectOption('#pairing-mode-select', 'unidirectional');
    await page.click('#start-transfer-btn');
    await page.waitForSelector('#optical-rx-video');
    await page.waitForFunction(
      () => {
        const v = document.getElementById('optical-rx-video');
        return v && v.readyState >= 2 && v.videoWidth > 0;
      },
      null,
      { timeout: 10000 }
    );
    await page.waitForTimeout(300);
    await page.click('#cancel-btn');

    // 5C. Cancel must stick: Receiver Optical Auto (camera live) and Sender Audio Auto (pinging)
    const assertCancelled = async (label) => {
      await page.waitForTimeout(5500);
      const state = await page.evaluate(() => ({
        setup: Boolean(document.getElementById('start-transfer-btn')),
        stage: Boolean(document.getElementById('stage-status-text')),
        liveVideo: Array.from(document.querySelectorAll('video')).some(
          (v) =>
            v.srcObject &&
            v.srcObject.getTracks().some((t) => t.readyState === 'live')
        ),
      }));
      assert(
        state.setup && !state.stage && !state.liveVideo,
        `${label}: Cancel did not stick ${JSON.stringify(state)}`
      );
    };

    await page.selectOption('#pairing-mode-select', 'auto');
    await page.click('#start-transfer-btn');
    await page.waitForFunction(
      () => (document.getElementById('stage-status-text')?.textContent || '').includes('Camera ready'),
      null,
      { timeout: 10000 }
    );
    await page.click('#cancel-btn');
    await assertCancelled('Receiver Optical Auto');

    await page.click('#mode-send');
    await page.click('#medium-audio');
    await page.setInputFiles('#file-input', {
      name: 'cancel-test.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('cancel-test'),
    });
    await page.selectOption('#pairing-mode-select', 'auto');
    await page.click('#start-transfer-btn');
    await page.waitForFunction(
      () => (document.getElementById('stage-status-text')?.textContent || '').includes('Waiting for receiver'),
      null,
      { timeout: 10000 }
    );
    await page.waitForTimeout(1200);
    await page.click('#cancel-btn');
    await assertCancelled('Sender Audio Auto');

    const pageCspViolations = await page.evaluate(() => window.__nwCspViolations || []);
    cspViolations.push(...pageCspViolations);

    assert(cspViolations.length === 0, `CSP violations detected: ${JSON.stringify(cspViolations)}`);
    assert(pageErrors.length === 0, `Page errors: ${JSON.stringify(pageErrors)}`);
    assert(consoleErrors.length === 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
    assert(failedRequests.length === 0, `Failed requests: ${JSON.stringify(failedRequests)}`);

    // 6. Permission-denied resilience & diagnostic log checks (still strictly offline)
    const page2 = await context.newPage();
    const page2Console = [];
    const page2Errors = [];
    page2.on('console', (msg) => {
      page2Console.push({ type: msg.type(), text: msg.text() });
    });
    page2.on('pageerror', (err) => {
      page2Errors.push(err.message);
    });

    await page2.goto(PREVIEW_URL, { waitUntil: 'domcontentloaded' });
    await page2.waitForSelector('#start-transfer-btn');
    await page2.evaluate(() => {
      window.__gumCalls = [];
      const rejectDenied = async (constraints) => {
        window.__gumCalls.push({
          audio: Boolean(constraints && constraints.audio),
          video: Boolean(constraints && constraints.video),
        });
        throw new DOMException('Permission denied', 'NotAllowedError');
      };
      if (navigator.mediaDevices) {
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
          configurable: true,
          value: rejectDenied,
        });
      }
    });

    // 6A. Sender Screen Optical + Auto Two-Way with mic denied -> Blocks unsolicited TX & requires explicit One-Way switch
    await page2.setInputFiles('#file-input', {
      name: 'sender-fallback.bin',
      mimeType: 'application/octet-stream',
      buffer: testBytes,
    });
    await page2.selectOption('#pairing-mode-select', 'auto');
    await page2.click('#start-transfer-btn');
    await page2.waitForSelector('#stage-error-box', { timeout: 15000 });
    await page2.click('#error-debug-details summary');
    await page2.waitForSelector('#error-debug-log');

    const optErrText = await page2.textContent('#stage-error-box');
    const optDebugLogText = await page2.textContent('#error-debug-log');
    assert(
      optErrText && optErrText.includes('Auto Two-Way'),
      `Expected Auto Two-Way pairing error box on Optical sender, got: ${optErrText}`
    );
    assert(
      optDebugLogText && optDebugLogText.includes('[ERROR][microphone]'),
      `Expected [ERROR][microphone] in Optical sender Debug Log, got: ${optDebugLogText}`
    );
    assert(
      (await page2.$('#optical-tx-canvas')) === null,
      'Unsolicited Optical TX canvas should NOT render when two-way pairing fails'
    );
    assert(
      page2Console.some((m) => m.type === 'error' && m.text.includes('[NearWave][microphone]')),
      `Expected [NearWave][microphone] console error, got: ${JSON.stringify(page2Console)}`
    );

    // Explicitly switch to One-Way Direct from error screen -> live QR canvas renders cleanly
    await page2.click('#retry-unidirectional-btn');
    await page2.waitForSelector('#optical-tx-canvas', { timeout: 15000 });
    await page2.waitForSelector('#manual-tier-select', { timeout: 15000 });
    await page2.waitForTimeout(350);

    assert((await page2.$('#stage-error-box')) === null, 'Unexpected error box after explicit One-Way Optical switch');
    const fallbackCanvasPixels = await page2.evaluate(() => {
      const c = document.getElementById('optical-tx-canvas');
      if (!c) return { exists: false, dark: 0 };
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 40) {
        if (Math.max(d[i], d[i + 1], d[i + 2]) < 80) dark++;
      }
      return { exists: true, dark };
    });
    assert(
      fallbackCanvasPixels.exists && fallbackCanvasPixels.dark > 50,
      `Optical TX canvas missing or blank after Switch to One-Way Direct: ${JSON.stringify(fallbackCanvasPixels)}`
    );
    await page2.click('#cancel-btn');

    // 6B. Sender Audio Fax + Auto Two-Way with mic denied -> Blocks unsolicited TX until Switch to One-Way Direct
    await page2.click('#medium-audio');
    await page2.selectOption('#pairing-mode-select', 'auto');
    await page2.click('#start-transfer-btn');
    await page2.waitForSelector('#stage-error-box', { timeout: 15000 });

    const audioErrText = await page2.textContent('#stage-error-box');
    assert(
      audioErrText && audioErrText.includes('Auto Two-Way'),
      `Expected Auto Two-Way error box on Audio sender, got: ${audioErrText}`
    );

    await page2.click('#retry-unidirectional-btn');
    await page2.waitForSelector('#manual-tier-select', { timeout: 15000 });
    await page2.waitForSelector('#audio-spectrogram');
    await page2.waitForTimeout(300);

    const audioTxErrBox = await page2.$('#stage-error-box');
    assert(audioTxErrBox === null, 'Unexpected error box after explicit One-Way Audio switch');
    await page2.click('#cancel-btn');

    // 6C. Receiver Audio Fax with mic denied -> Explicit microphone error & Debug Log UI
    await page2.click('#mode-receive');
    await page2.click('#medium-audio');
    await page2.selectOption('#pairing-mode-select', 'unidirectional');
    await page2.click('#start-transfer-btn');
    await page2.waitForSelector('#stage-error-box');
    await page2.click('#error-debug-details summary');
    await page2.waitForSelector('#error-debug-log');

    const rxErrText = await page2.textContent('#stage-error-box');
    const rxDebugLogText = await page2.textContent('#error-debug-log');
    assert(
      rxErrText && rxErrText.includes('Microphone permission denied'),
      `Unexpected Audio RX permission error text: ${rxErrText}`
    );
    assert(
      rxDebugLogText && rxDebugLogText.includes('[ERROR][microphone]'),
      `Missing [ERROR][microphone] in UI Debug Log: ${rxDebugLogText}`
    );
    await page2.click('#reset-btn');
    await page2.waitForSelector('#start-transfer-btn');

    // 6D. Receiver Optical + Auto Two-Way with permissions denied -> ONE combined camera+mic
    // request, explicit error, and debug log entry (no silent hang)
    await page2.evaluate(() => {
      window.__gumCalls = [];
    });
    await page2.click('#mode-receive');
    await page2.click('#medium-optical');
    await page2.selectOption('#pairing-mode-select', 'auto');
    await page2.click('#start-transfer-btn');
    await page2.waitForSelector('#stage-error-box', { timeout: 15000 });
    await page2.click('#error-debug-details summary');
    await page2.waitForSelector('#error-debug-log');

    const gumCalls = await page2.evaluate(() => window.__gumCalls);
    const optRxErrText = await page2.textContent('#stage-error-box');
    const optRxDebugText = await page2.textContent('#error-debug-log');
    assert(
      gumCalls.length > 0 && gumCalls[0].audio && gumCalls[0].video,
      `Expected first getUserMedia call to request camera+mic together, got: ${JSON.stringify(gumCalls)}`
    );
    assert(
      optRxErrText && optRxErrText.includes('Camera or microphone permission denied'),
      `Unexpected Optical RX auto error text: ${optRxErrText}`
    );
    assert(
      optRxDebugText && optRxDebugText.includes('[ERROR][camera]'),
      `Missing [ERROR][camera] in Optical RX Debug Log: ${optRxDebugText}`
    );
    assert(
      (await page2.$('#retry-unidirectional-btn')) !== null,
      'Expected Switch to One-Way Direct button on Optical RX auto error'
    );
    assert(page2Errors.length === 0, `Unexpected page2 runtime errors: ${JSON.stringify(page2Errors)}`);
    await page2.close();

    console.log('[E2E] ALL OFFLINE, CSP, WORKER, AUDIOWORKLET, FALLBACK & LOGGING CHECKS PASSED!');
  } catch (err) {
    console.error('[E2E] Diagnostic state:', {
      pageErrors,
      consoleErrors,
      failedRequests,
      offlineRequests,
    });
    throw err;
  } finally {
    if (browser) await browser.close();
    stopPreview();
  }
}

run().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
