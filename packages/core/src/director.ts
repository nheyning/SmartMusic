import { clamp } from './math.js';
import type { CrowdState, DjDirective, MusicSection } from './types.js';

export interface DirectorConfig {
  /** Bars in a phrase. Sections only change on phrase boundaries. */
  phraseBars: number;
  /** Dancers required before the set leaves the intro. */
  introMinDancers: number;
  introMaxBars: number;
  /** Energy above which the director is allowed to start a build. */
  buildThreshold: number;
  /**
   * Entrainment required before a build is allowed. A drop only lands if the
   * room is locked to the beat; dropping into loose timing hits nothing.
   */
  buildMinEntrainment: number;
  /** Energy below which it gives up and rebuilds from a breakdown. */
  breakdownThreshold: number;
  /** Mean exertion above which the room needs a rest, whatever the energy says. */
  exertionCeiling: number;
  minGrooveBars: number;
  buildBars: number;
  dropBars: number;
  breakdownBars: number;
  cooldownBars: number;
  /** Sustained negative energy trend that ends a drop early. */
  dropFadeTrend: number;
}

export const DEFAULT_DIRECTOR_CONFIG: DirectorConfig = {
  phraseBars: 8,
  introMinDancers: 3,
  introMaxBars: 16,
  buildThreshold: 0.52,
  buildMinEntrainment: 0.45,
  breakdownThreshold: 0.28,
  exertionCeiling: 0.82,
  minGrooveBars: 16,
  buildBars: 16,
  dropBars: 32,
  breakdownBars: 16,
  cooldownBars: 32,
  dropFadeTrend: -0.004,
};

export interface SectionPlan {
  section: MusicSection;
  /** Bar index at which the current section started. */
  startedAtBar: number;
  /** Nominal length of the section in bars. */
  lengthBars: number;
  barsElapsed: number;
  barsLeft: number;
  /** 0..1 position inside the section. */
  progress: number;
  /**
   * Tension the music should carry right now: rises through a build, snaps to
   * full at the drop, sags through a breakdown. This is the shape of the
   * "teasing and climax" arc rather than a raw crowd reading.
   */
  tension: number;
  /** Additive bias applied to the mapped energy, -1..1. */
  energyBias: number;
  /** Human-readable reason for the last transition, surfaced in the console. */
  reason: string;
}

/**
 * Decides the shape of the set. The crowd says how it feels; the director
 * decides what a set is allowed to do about it, so the generator cannot simply
 * chase the loudest signal into a flat wall of noise.
 */
export class ShowDirector {
  private readonly config: DirectorConfig;
  private section: MusicSection = 'intro';
  private startedAtBar = 0;
  private lengthBars: number;
  private reason = 'set opening';
  private lastForcedSection: MusicSection | null = null;
  private barsAtHighEnergy = 0;
  private energyAtSectionStart = 0;
  /**
   * Bars of groove required before the next build. Grows when a drop fails to
   * lift the room, so the director stops throwing peaks at a floor that is not
   * answering and earns its way back instead.
   */
  private grooveRequirement: number;
  private lastDropLift: number | null = null;
  private lastEnergy = 0;

  constructor(config: DirectorConfig = DEFAULT_DIRECTOR_CONFIG) {
    this.config = config;
    this.lengthBars = config.introMaxBars;
    this.grooveRequirement = config.minGrooveBars;
  }

  /**
   * Called once per bar. Returns the plan for the bar that is about to play.
   */
  advance(barIndex: number, crowd: CrowdState, directive: DjDirective): SectionPlan {
    const cfg = this.config;
    const barsElapsed = barIndex - this.startedAtBar;
    this.lastEnergy = crowd.energy;

    if (crowd.energy > 0.7) this.barsAtHighEnergy += 1;
    else this.barsAtHighEnergy = Math.max(0, this.barsAtHighEnergy - 1);

    const forced = directive.forceSection ?? null;
    if (forced && forced !== this.lastForcedSection) {
      this.lastForcedSection = forced;
      this.enter(forced, barIndex, 'DJ override');
      return this.plan(barIndex, crowd);
    }
    if (!forced) this.lastForcedSection = null;

    const onPhraseBoundary = barsElapsed > 0 && barsElapsed % cfg.phraseBars === 0;
    if (!forced && onPhraseBoundary) {
      const next = this.decide(barsElapsed, crowd, directive);
      if (next && next.section !== this.section) {
        if (this.section === 'drop') this.recordDropOutcome(crowd);
        this.enter(next.section, barIndex, next.reason);
      }
    }

    return this.plan(barIndex, crowd);
  }

  /**
   * Judges the drop that just ended and sets how patient the next groove has to
   * be. A peak that lifted the room earns the right to try again soon; one that
   * did not means the room needs time, not another peak.
   */
  private recordDropOutcome(crowd: CrowdState): void {
    const lift = crowd.energy - this.energyAtSectionStart;
    this.lastDropLift = lift;
    const cfg = this.config;
    this.grooveRequirement =
      lift < 0.01
        ? Math.min(cfg.minGrooveBars * 4, this.grooveRequirement + cfg.minGrooveBars)
        : cfg.minGrooveBars;
  }

  private decide(
    barsElapsed: number,
    crowd: CrowdState,
    directive: DjDirective,
  ): { section: MusicSection; reason: string } | null {
    const cfg = this.config;
    const allowDrops = directive.allowDrops ?? true;
    const tired = crowd.exertion > cfg.exertionCeiling || this.barsAtHighEnergy > 96;

    switch (this.section) {
      case 'intro':
        if (crowd.dancers >= cfg.introMinDancers || barsElapsed >= cfg.introMaxBars) {
          return { section: 'groove', reason: 'floor is filling' };
        }
        return null;

      case 'groove':
        if (tired) return { section: 'cooldown', reason: 'crowd exertion is high' };
        if (crowd.energy < cfg.breakdownThreshold && crowd.trend.energy <= 0) {
          return { section: 'breakdown', reason: 'energy leaking, resetting the room' };
        }
        if (
          allowDrops &&
          barsElapsed >= this.grooveRequirement &&
          crowd.energy >= cfg.buildThreshold &&
          crowd.entrainment >= cfg.buildMinEntrainment &&
          crowd.trend.energy >= -0.001
        ) {
          return { section: 'build', reason: 'room is locked in and ready to be pushed' };
        }
        return null;

      case 'build': {
        const stalled = crowd.trend.energy < -0.003;
        if (barsElapsed >= cfg.buildBars || (stalled && barsElapsed >= cfg.phraseBars)) {
          return {
            section: 'drop',
            reason: stalled ? 'build was losing them, dropping early' : 'build complete',
          };
        }
        return null;
      }

      case 'drop':
        if (tired) return { section: 'cooldown', reason: 'peak held long enough' };
        if (
          barsElapsed >= cfg.dropBars ||
          (crowd.trend.energy < cfg.dropFadeTrend && barsElapsed >= cfg.phraseBars * 2)
        ) {
          return { section: 'groove', reason: 'riding it out' };
        }
        return null;

      case 'breakdown': {
        if (barsElapsed < cfg.breakdownBars) return null;
        // Only build if the reset actually brought the room back. Building and
        // dropping into a floor that is not answering is how a set dies twice.
        const recovering = crowd.energy >= cfg.breakdownThreshold || crowd.trend.energy > 0.002;
        return allowDrops && recovering
          ? { section: 'build', reason: 'room came back, rebuilding' }
          : { section: 'groove', reason: 'holding a patient groove' };
      }

      case 'cooldown':
        if (barsElapsed >= cfg.cooldownBars && crowd.exertion < cfg.exertionCeiling - 0.25) {
          return { section: 'groove', reason: 'crowd has recovered' };
        }
        // Hard escape: a cooldown that cannot be left is a set that has ended.
        if (barsElapsed >= cfg.cooldownBars * 3) {
          return { section: 'groove', reason: 'cooled down long enough' };
        }
        return null;
    }
  }

  private enter(section: MusicSection, barIndex: number, reason: string) {
    const cfg = this.config;
    this.section = section;
    this.startedAtBar = barIndex;
    this.reason = reason;
    this.energyAtSectionStart = this.lastEnergy;
    this.lengthBars = {
      intro: cfg.introMaxBars,
      groove: cfg.minGrooveBars * 2,
      build: cfg.buildBars,
      drop: cfg.dropBars,
      breakdown: cfg.breakdownBars,
      cooldown: cfg.cooldownBars,
    }[section];
    if (section === 'cooldown' || section === 'breakdown') this.barsAtHighEnergy = 0;
  }

  private plan(barIndex: number, crowd: CrowdState): SectionPlan {
    const barsElapsed = barIndex - this.startedAtBar;
    const progress = this.lengthBars > 0 ? clamp(barsElapsed / this.lengthBars) : 0;
    const { tension, energyBias } = this.envelope(progress, crowd);
    return {
      section: this.section,
      startedAtBar: this.startedAtBar,
      lengthBars: this.lengthBars,
      barsElapsed,
      barsLeft: Math.max(0, this.lengthBars - barsElapsed),
      progress,
      tension,
      energyBias,
      reason: this.reason,
    };
  }

  private envelope(progress: number, crowd: CrowdState): { tension: number; energyBias: number } {
    switch (this.section) {
      case 'intro':
        return { tension: 0.15 + progress * 0.1, energyBias: -0.25 + progress * 0.1 };
      case 'groove':
        return { tension: 0.3 + progress * 0.15, energyBias: 0 };
      case 'build':
        // Slightly convex: the last quarter of a build is where it earns its keep.
        return { tension: 0.35 + 0.65 * progress ** 1.4, energyBias: -0.05 + 0.25 * progress };
      case 'drop':
        return { tension: 1 - 0.35 * progress, energyBias: 0.3 - 0.1 * progress };
      case 'breakdown':
        return { tension: 0.55 - 0.3 * progress, energyBias: -0.3 };
      case 'cooldown':
        return {
          tension: 0.2,
          energyBias: -0.35 + 0.1 * progress - 0.1 * clamp(crowd.exertion),
        };
    }
  }

  get currentSection(): MusicSection {
    return this.section;
  }

  get lastReason(): string {
    return this.reason;
  }

  /** Energy change across the most recent drop, or null before the first one. */
  get dropLift(): number | null {
    return this.lastDropLift;
  }

  /** Bars of groove currently required before the next build. */
  get requiredGrooveBars(): number {
    return this.grooveRequirement;
  }
}
