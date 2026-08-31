import { DEFAULT_DANCER_CONFIG, DancerTracker, type DancerTrackerConfig } from './dancer.js';
import { clamp, ewma, median, stdDev } from './math.js';
import type { BiometricSample, CrowdState, DancerState, ZoneState } from './types.js';

export interface CrowdConfig {
  dancer: DancerTrackerConfig;
  /** Weights of the composite energy score. They are normalised on use. */
  energyWeights: {
    movement: number;
    arousal: number;
    entrainment: number;
    participation: number;
  };
  /** Movement spread that maps to zero cohesion. */
  cohesionSpread: number;
  /**
   * How far the arousal term may exceed movement in the energy composite.
   *
   * An elevated pulse is only dancefloor energy if bodies are moving; on its
   * own it could be heat, the bar queue, or the last hour catching up. Without
   * this cap a room whose hearts are still up but whose feet have stopped reads
   * as engaged, and the director keeps pushing a floor that has checked out.
   */
  arousalMovementCap: number;
  /** Time constant for smoothing the trend derivatives. */
  trendTauMs: number;
  /**
   * A zone is only reported once this many devices are in it. Below that the
   * readout would identify individuals rather than describe a crowd.
   */
  minZoneSize: number;
  /** Devices idle for longer than this are forgotten entirely. */
  forgetAfterMs: number;
}

export const DEFAULT_CROWD_CONFIG: CrowdConfig = {
  dancer: DEFAULT_DANCER_CONFIG,
  energyWeights: { movement: 0.45, arousal: 0.28, entrainment: 0.15, participation: 0.12 },
  cohesionSpread: 0.32,
  arousalMovementCap: 0.25,
  trendTauMs: 6_000,
  minZoneSize: 3,
  forgetAfterMs: 5 * 60_000,
};

const EMPTY_TREND = { energy: 0, movement: 0, arousal: 0 };

export function emptyCrowdState(t: number): CrowdState {
  return {
    t,
    dancers: 0,
    resting: 0,
    energy: 0,
    movement: 0,
    arousal: 0,
    cohesion: 0,
    entrainment: 0,
    exertion: 0,
    meanHeartRate: null,
    meanSkinTempC: null,
    cadenceBpm: null,
    trend: { ...EMPTY_TREND },
    zones: [],
  };
}

/**
 * The "real-time collects and processes all incoming sensor data" box of the
 * design: it owns one tracker per watch and reduces the room to a single
 * CrowdState every tick.
 */
export class CrowdAggregator {
  private readonly trackers = new Map<string, DancerTracker>();
  private readonly config: CrowdConfig;
  private previous: CrowdState | null = null;
  private trend = { ...EMPTY_TREND };

  constructor(config: CrowdConfig = DEFAULT_CROWD_CONFIG) {
    this.config = config;
  }

  get deviceCount(): number {
    return this.trackers.size;
  }

  ingest(sample: BiometricSample, nowMs: number, trackBpm: number | null): void {
    let tracker = this.trackers.get(sample.deviceId);
    if (!tracker) {
      tracker = new DancerTracker(sample.deviceId, this.config.dancer);
      this.trackers.set(sample.deviceId, tracker);
    }
    tracker.ingest(sample, nowMs, trackBpm);
  }

  remove(deviceId: string): void {
    this.trackers.delete(deviceId);
  }

  dancerStates(nowMs: number): DancerState[] {
    const states: DancerState[] = [];
    for (const tracker of this.trackers.values()) states.push(tracker.snapshot(nowMs));
    return states;
  }

  tick(nowMs: number): { crowd: CrowdState; dancers: DancerState[] } {
    for (const [deviceId, tracker] of this.trackers) {
      tracker.decay(nowMs);
      if (nowMs - tracker.snapshot(nowMs).updatedAt > this.config.forgetAfterMs) {
        this.trackers.delete(deviceId);
      }
    }

    const dancers = this.dancerStates(nowMs);
    const crowd = this.aggregate(dancers, nowMs);
    this.previous = crowd;
    return { crowd, dancers };
  }

  private aggregate(dancers: DancerState[], nowMs: number): CrowdState {
    const active = dancers.filter((d) => !d.stale && d.weight > 0.05);
    if (active.length === 0) {
      this.trend = { ...EMPTY_TREND };
      return emptyCrowdState(nowMs);
    }

    const cfg = this.config;
    const floor = cfg.dancer.movementFloor;
    let weightTotal = 0;
    let movementAcc = 0;
    let arousalAcc = 0;
    let exertionAcc = 0;
    let entrainmentAcc = 0;
    let entrainmentWeight = 0;
    let heartRateAcc = 0;
    let heartRateWeight = 0;
    let tempAcc = 0;
    let tempWeight = 0;
    let moving = 0;
    const movements: number[] = [];
    const cadences: number[] = [];

    for (const dancer of active) {
      const w = dancer.weight;
      weightTotal += w;
      movementAcc += dancer.movement * w;
      arousalAcc += dancer.arousal * w;
      exertionAcc += dancer.exertion * w;
      if (dancer.movement >= floor) {
        moving += 1;
        movements.push(dancer.movement);
        // Entrainment only means something for people who are actually moving.
        entrainmentAcc += dancer.entrainment * w;
        entrainmentWeight += w;
        if (dancer.cadenceBpm != null) cadences.push(dancer.cadenceBpm);
      }
      if (dancer.heartRate != null) {
        heartRateAcc += dancer.heartRate * w;
        heartRateWeight += w;
      }
      if (dancer.skinTempC != null) {
        tempAcc += dancer.skinTempC * w;
        tempWeight += w;
      }
    }

    const movement = weightTotal > 0 ? movementAcc / weightTotal : 0;
    const arousal = weightTotal > 0 ? arousalAcc / weightTotal : 0;
    const exertion = weightTotal > 0 ? exertionAcc / weightTotal : 0;
    const entrainment = entrainmentWeight > 0 ? entrainmentAcc / entrainmentWeight : 0;
    const participation = active.length > 0 ? moving / active.length : 0;
    const cohesion =
      movements.length < 2 ? participation : clamp(1 - stdDev(movements) / cfg.cohesionSpread);

    const w = cfg.energyWeights;
    const weightSum = w.movement + w.arousal + w.entrainment + w.participation;
    const effectiveArousal = Math.min(arousal, movement + cfg.arousalMovementCap);
    const energy = clamp(
      (movement * w.movement +
        effectiveArousal * w.arousal +
        entrainment * w.entrainment +
        participation * w.participation) /
        weightSum,
    );

    const state: CrowdState = {
      t: nowMs,
      dancers: active.length,
      resting: active.length - moving,
      energy,
      movement,
      arousal,
      cohesion,
      entrainment,
      exertion,
      meanHeartRate: heartRateWeight > 0 ? heartRateAcc / heartRateWeight : null,
      meanSkinTempC: tempWeight > 0 ? tempAcc / tempWeight : null,
      cadenceBpm: cadences.length >= 2 ? median(cadences) : null,
      trend: { ...EMPTY_TREND },
      zones: this.aggregateZones(active),
    };

    state.trend = this.updateTrend(state);
    return state;
  }

  private updateTrend(state: CrowdState): { energy: number; movement: number; arousal: number } {
    const previous = this.previous;
    if (!previous || previous.dancers === 0) {
      this.trend = { ...EMPTY_TREND };
      return { ...EMPTY_TREND };
    }
    const dtMs = state.t - previous.t;
    if (dtMs <= 0) return { ...this.trend };
    const dtSec = dtMs / 1000;
    const tau = this.config.trendTauMs;
    this.trend = {
      energy: ewma(this.trend.energy, (state.energy - previous.energy) / dtSec, dtMs, tau),
      movement: ewma(this.trend.movement, (state.movement - previous.movement) / dtSec, dtMs, tau),
      arousal: ewma(this.trend.arousal, (state.arousal - previous.arousal) / dtSec, dtMs, tau),
    };
    return { ...this.trend };
  }

  private aggregateZones(active: DancerState[]): ZoneState[] {
    const buckets = new Map<string, DancerState[]>();
    for (const dancer of active) {
      const zone = dancer.zone ?? 'unzoned';
      const bucket = buckets.get(zone);
      if (bucket) bucket.push(dancer);
      else buckets.set(zone, [dancer]);
    }

    const zones: ZoneState[] = [];
    for (const [zone, members] of buckets) {
      if (members.length < this.config.minZoneSize) continue;
      const w = this.config.energyWeights;
      const weightSum = w.movement + w.arousal + w.entrainment + w.participation;
      let movement = 0;
      let arousal = 0;
      let entrainment = 0;
      let moving = 0;
      for (const member of members) {
        movement += member.movement;
        arousal += member.arousal;
        entrainment += member.entrainment;
        if (member.movement >= this.config.dancer.movementFloor) moving += 1;
      }
      movement /= members.length;
      arousal /= members.length;
      entrainment /= members.length;
      const participation = moving / members.length;
      zones.push({
        zone,
        dancers: members.length,
        movement,
        arousal,
        energy: clamp(
          (movement * w.movement +
            arousal * w.arousal +
            entrainment * w.entrainment +
            participation * w.participation) /
            weightSum,
        ),
      });
    }
    return zones.sort((a, b) => b.dancers - a.dancers);
  }
}
