import { DeterministicRng } from "../core/prng.js";

export interface MarketRegimeSpec {
  readonly id: string;
  readonly name: string;
  readonly ticks: number;
  readonly initialFairTicks: number;
  readonly fairVolTicks: number;
  readonly jumpProb: number;
  readonly jumpSizeTicks: number;
  readonly noiseRate: number;
  readonly sniperProb: number;
  readonly sniperMinEdge: number;
  readonly sweepTriggerProb: number;
  readonly spoofProb: number;
  readonly flashCrashAtTick?: number;
  readonly flashCrashMagnitudeTicks?: number;
}

export const REGIME_PRESETS: readonly MarketRegimeSpec[] = [
  {
    id: "benign-balanced",
    name: "Benign Balanced Flow",
    ticks: 2000,
    initialFairTicks: 10_000,
    fairVolTicks: 0.75,
    jumpProb: 0.004,
    jumpSizeTicks: 3,
    noiseRate: 1.8,
    sniperProb: 0.12,
    sniperMinEdge: 1.6,
    sweepTriggerProb: 0.01,
    spoofProb: 0.05
  },
  {
    id: "toxic-sweeps",
    name: "Toxic Momentum Sweeps",
    ticks: 2000,
    initialFairTicks: 10_000,
    fairVolTicks: 1.15,
    jumpProb: 0.015,
    jumpSizeTicks: 4.5,
    noiseRate: 1.3,
    sniperProb: 0.35,
    sniperMinEdge: 1.1,
    sweepTriggerProb: 0.075,
    spoofProb: 0.15
  },
  {
    id: "adverse-sniper-spoof",
    name: "Adverse Snipers & Spoofers",
    ticks: 2000,
    initialFairTicks: 10_000,
    fairVolTicks: 1.35,
    jumpProb: 0.025,
    jumpSizeTicks: 5.0,
    noiseRate: 1.1,
    sniperProb: 0.65,
    sniperMinEdge: 0.85,
    sweepTriggerProb: 0.04,
    spoofProb: 0.45
  },
  {
    id: "flash-crash",
    name: "Flash Crash & Volatile Rebound",
    ticks: 2000,
    initialFairTicks: 10_000,
    fairVolTicks: 1.4,
    jumpProb: 0.02,
    jumpSizeTicks: 5.0,
    noiseRate: 1.4,
    sniperProb: 0.45,
    sniperMinEdge: 1.0,
    sweepTriggerProb: 0.05,
    spoofProb: 0.25,
    flashCrashAtTick: 800,
    flashCrashMagnitudeTicks: -45
  }
];

/** Generates out-of-sample randomized stress regimes for generalization testing. */
export function generateOutOfSampleRegime(seed: number, index: number): MarketRegimeSpec {
  const rng = new DeterministicRng(seed ^ (index * 2654435761));
  return {
    id: `oos-${index}`,
    name: `Out-of-Sample Stress #${index}`,
    ticks: 1500,
    initialFairTicks: 10_000,
    fairVolTicks: 0.7 + rng.next() * 1.1,
    jumpProb: 0.008 + rng.next() * 0.025,
    jumpSizeTicks: 3 + rng.next() * 4.5,
    noiseRate: 1.0 + rng.next() * 1.2,
    sniperProb: 0.2 + rng.next() * 0.5,
    sniperMinEdge: 0.8 + rng.next() * 0.8,
    sweepTriggerProb: 0.02 + rng.next() * 0.06,
    spoofProb: 0.1 + rng.next() * 0.4
  };
}
