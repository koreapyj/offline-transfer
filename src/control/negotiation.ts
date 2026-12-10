import {
  AUDIO_TIER_LADDER,
  AudioTier,
  OPTICAL_TIER_LADDER,
  OPTICAL_TIER_SPECS,
  OpticalTier,
  TransferMedium,
} from '../core/constants';

export interface ProbeEvaluation {
  ok: boolean;
  decodeRate: number; // 0..1
  qualityScore: number; // 0..255 (color/audio SNR normalized)
  measuredFps: number;
}

export interface RateDecision {
  action: 'up' | 'down' | 'hold';
  tierIndex: number;
  tier: OpticalTier | AudioTier;
  fps: number;
}

export class RateNegotiator {
  readonly medium: TransferMedium;
  private tierIndex: number;
  private fps: number;
  private badWindowStreak = 0;
  private cleanWindowStreak = 0;
  private cooldownWindows = 0;

  constructor(medium: TransferMedium, initialTierIndex = 0) {
    this.medium = medium;
    const ladder = medium === 'optical' ? OPTICAL_TIER_LADDER : AUDIO_TIER_LADDER;
    this.tierIndex = Math.max(0, Math.min(ladder.length - 1, initialTierIndex));
    this.fps =
      medium === 'optical'
        ? OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[this.tierIndex]].targetFps
        : 0;
  }

  getLadder(): readonly (OpticalTier | AudioTier)[] {
    return this.medium === 'optical' ? OPTICAL_TIER_LADDER : AUDIO_TIER_LADDER;
  }

  getCurrentTierIndex(): number {
    return this.tierIndex;
  }

  getCurrentTier(): OpticalTier | AudioTier {
    return this.getLadder()[this.tierIndex];
  }

  getCurrentFps(): number {
    return this.fps;
  }

  /**
   * Evaluates a probe response at the current tier.
   * Returns true if locked at current tier, or false and steps down to the next tier.
   */
  applyProbeResult(ev: ProbeEvaluation): { locked: boolean; decision: RateDecision } {
    const ladder = this.getLadder();
    const minDecodeRate = this.medium === 'optical' ? 0.65 : 0.7;
    const minQuality = this.medium === 'optical' ? 85 : 70;

    if (ev.ok && ev.decodeRate >= minDecodeRate && ev.qualityScore >= minQuality) {
      if (this.medium === 'optical' && ev.measuredFps > 0) {
        const specFps = OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[this.tierIndex]].targetFps;
        this.fps = Math.max(5, Math.min(specFps, Math.round(ev.measuredFps + 1)));
      }
      return {
        locked: true,
        decision: {
          action: 'hold',
          tierIndex: this.tierIndex,
          tier: ladder[this.tierIndex],
          fps: this.fps,
        },
      };
    }

    if (this.tierIndex < ladder.length - 1) {
      this.tierIndex++;
      if (this.medium === 'optical') {
        this.fps = OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[this.tierIndex]].targetFps;
      }
      return {
        locked: false,
        decision: {
          action: 'down',
          tierIndex: this.tierIndex,
          tier: ladder[this.tierIndex],
          fps: this.fps,
        },
      };
    }

    // Already at safest fallback tier — lock here
    if (this.medium === 'optical') {
      this.fps = Math.max(4, OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[this.tierIndex]].targetFps - 1);
    }
    return {
      locked: true,
      decision: {
        action: 'hold',
        tierIndex: this.tierIndex,
        tier: ladder[this.tierIndex],
        fps: this.fps,
      },
    };
  }

  /**
   * Runtime AIMD monitor over ~1-2s windows.
   * Requires 2 consecutive poor windows to downgrade and 5 clean windows to attempt upgrade.
   */
  recordRuntimeWindow(successRate: number, qualityScore: number): RateDecision {
    const ladder = this.getLadder();
    if (this.cooldownWindows > 0) {
      this.cooldownWindows--;
    }

    if (successRate < 0.55 || qualityScore < 60) {
      this.badWindowStreak++;
      this.cleanWindowStreak = 0;

      if (this.badWindowStreak >= 2 && this.tierIndex < ladder.length - 1) {
        this.tierIndex++;
        this.badWindowStreak = 0;
        this.cooldownWindows = 3;
        if (this.medium === 'optical') {
          this.fps = OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[this.tierIndex]].targetFps;
        }
        return {
          action: 'down',
          tierIndex: this.tierIndex,
          tier: ladder[this.tierIndex],
          fps: this.fps,
        };
      }
    } else if (successRate >= 0.94 && qualityScore >= 175) {
      this.cleanWindowStreak++;
      this.badWindowStreak = 0;

      if (
        this.cleanWindowStreak >= 5 &&
        this.cooldownWindows === 0 &&
        this.tierIndex > 0
      ) {
        this.tierIndex--;
        this.cleanWindowStreak = 0;
        this.cooldownWindows = 4;
        if (this.medium === 'optical') {
          this.fps = OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[this.tierIndex]].targetFps;
        }
        return {
          action: 'up',
          tierIndex: this.tierIndex,
          tier: ladder[this.tierIndex],
          fps: this.fps,
        };
      }
    } else {
      this.badWindowStreak = 0;
      this.cleanWindowStreak = Math.max(0, this.cleanWindowStreak - 1);
    }

    return {
      action: 'hold',
      tierIndex: this.tierIndex,
      tier: ladder[this.tierIndex],
      fps: this.fps,
    };
  }

  forceTier(tier: OpticalTier | AudioTier): RateDecision {
    const ladder = this.getLadder();
    const idx = ladder.indexOf(tier);
    if (idx >= 0) {
      this.tierIndex = idx;
      if (this.medium === 'optical') {
        this.fps = OPTICAL_TIER_SPECS[OPTICAL_TIER_LADDER[idx]].targetFps;
      }
    }
    this.badWindowStreak = 0;
    this.cleanWindowStreak = 0;
    return {
      action: 'hold',
      tierIndex: this.tierIndex,
      tier: ladder[this.tierIndex],
      fps: this.fps,
    };
  }
}
