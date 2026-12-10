# NearWave

Offline, non-RF, end-to-end encrypted file transfer web app using **Screen-to-Camera Optical Codes** and **Acoustic Fax Audio**.

## Features

- **Screen Optical Data Plane (Primary for Large Files)**
  - **8-Color High-Speed (`64×64`) & 4-Color Balanced (`56×56`) Grids**: 4-corner bullseye finders, projective homography correction, live border color calibration, and rolling-shutter tear rejection.
  - **2×2 Multi-QR, High-Density QR & Safe QR**: RFC 9285 Base45 encoding with native `BarcodeDetector` and bundled `jsQR` fallback.
- **Audio Fax Data Plane**
  - **Wideband OFDM → Room OFDM (long CP + pilot drift tracking + DQPSK) → Fax MFSK → Robust 4-FSK** ladder via `AudioWorklet` DSP with TDD listening windows between segments.
- **Ultrasonic Bidirectional Control Plane & Adaptive Negotiation**
  - `17.5–19.5 kHz` ultrasonic FSK handles key exchange, probe-based speed negotiation, dynamic rate adaptation (`RATE_DOWN` / `RATE_UP`), and segment `SEG_ACK`, automatically falling back to audible MFSK or one-way transmission when needed.
- **Password / Emoji Key Exchange & Fountain Streaming**
  - Ristretto255 SPAKE2, X25519 ECDH + SAS, and Argon2id PSK key derivation feeding 64 KB chunked `AES-256-GCM` encryption.
  - Systematic LT Fountain Code + incremental $GF(2)$ Gaussian Elimination + Reed-Solomon + OPFS / IndexedDB segmented streaming.

## Development & Verification

```bash
npm install
npm run typecheck
npm test
npm run build
npm run test:e2e
```

## GitHub Pages Deployment

The repository includes `.github/workflows/deploy-pages.yml` configured with relative `./` asset paths and a Cache-Only Service Worker. Enable **Settings → Pages → Build and deployment → Source: GitHub Actions** to publish automatically on push to `main`.
