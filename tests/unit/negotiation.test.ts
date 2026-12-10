import { describe, expect, it } from 'vitest';
import { RateNegotiator } from '../../src/control/negotiation';

describe('RateNegotiator Probe & AIMD Adaptation', () => {
  it('steps down from fastest optical tier during probe until quality passes, then adapts dynamically', () => {
    const neg = new RateNegotiator('optical', 0);
    expect(neg.getCurrentTier()).toBe('color-ultra');

    // Tier 1 (color-ultra) probe fails -> steps down to color-fast
    const p1 = neg.applyProbeResult({ ok: false, decodeRate: 0.2, qualityScore: 50, measuredFps: 4 });
    expect(p1.locked).toBe(false);
    expect(p1.decision.tier).toBe('color-fast');

    // Tier 2 (color-fast) probe succeeds -> locks color-fast
    const p2 = neg.applyProbeResult({ ok: true, decodeRate: 0.9, qualityScore: 165, measuredFps: 10 });
    expect(p2.locked).toBe(true);
    expect(neg.getCurrentTier()).toBe('color-fast');

    // Single bad window does not flap
    expect(neg.recordRuntimeWindow(0.4, 50).action).toBe('hold');
    // Second consecutive bad window downgrades to multi-qr
    const down = neg.recordRuntimeWindow(0.3, 45);
    expect(down.action).toBe('down');
    expect(down.tier).toBe('multi-qr');

    // Cooldown prevents instant upgrade, then 5+ clean windows upgrade back to color-fast
    let upgraded = false;
    for (let i = 0; i < 10; i++) {
      const dec = neg.recordRuntimeWindow(0.98, 200);
      if (dec.action === 'up') {
        upgraded = true;
        expect(dec.tier).toBe('color-fast');
        break;
      }
    }
    expect(upgraded).toBe(true);
  });
});
