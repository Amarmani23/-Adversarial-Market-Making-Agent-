import { Float64RingBuffer } from "../core/ring-buffer.js";
import { BookSnapshot, Fill, Side } from "../core/types.js";

export interface EstimatorConfig {
  readonly volAlpha: number;
  readonly minSigmaTicks: number;
  readonly maxSigmaTicks: number;
  readonly vpinBucketVolume: number;
  readonly vpinWindowBuckets: number;
  readonly markoutHorizonTicks: number;
  readonly markoutAlpha: number;
  readonly cancelEwmaAlpha: number;
  readonly arrivalEwmaAlpha: number;
}

export const DEFAULT_ESTIMATOR_CONFIG: EstimatorConfig = {
  volAlpha: 0.94,
  minSigmaTicks: 0.35,
  maxSigmaTicks: 12.0,
  vpinBucketVolume: 20,
  vpinWindowBuckets: 16,
  markoutHorizonTicks: 5,
  markoutAlpha: 0.25,
  cancelEwmaAlpha: 0.85,
  arrivalEwmaAlpha: 0.92
};

interface PendingMarkout {
  readonly timestampTick: number;
  readonly side: Side;
  readonly fillPriceTicks: number;
  readonly qty: number;
}

/**
 * Online microstructure state estimators:
 * 1. Spoof-discounted multi-level microprice
 * 2. EWMA tick-return volatility
 * 3. Volume-synchronized toxicity (VPIN + directional signed flow)
 * 4. Realized post-fill markout (separate bid/ask adverse-selection trackers)
 * 5. Order arrival intensity proxy (kappa)
 */
export class MicrostructureEstimators {
  private fairEstimateTicks: number | null = null;
  private varianceTicksSq = 1.0;
  private cancelRatioEwma = 0;
  private arrivalRateEwma = 2.5;

  // VPIN bucket state
  private readonly vpinAbsImbalances: Float64RingBuffer;
  private readonly vpinSignedImbalances: Float64RingBuffer;
  private curBucketBuy = 0;
  private curBucketSell = 0;
  private curBucketVol = 0;

  // Realized markout queue
  private readonly pendingMarkouts: PendingMarkout[] = [];
  private bidMarkoutEwma = 0;
  private askMarkoutEwma = 0;

  constructor(private readonly cfg: EstimatorConfig = DEFAULT_ESTIMATOR_CONFIG) {
    this.vpinAbsImbalances = new Float64RingBuffer(cfg.vpinWindowBuckets);
    this.vpinSignedImbalances = new Float64RingBuffer(cfg.vpinWindowBuckets);
  }

  reset(): void {
    this.fairEstimateTicks = null;
    this.varianceTicksSq = 1.0;
    this.cancelRatioEwma = 0;
    this.arrivalRateEwma = 2.5;
    this.vpinAbsImbalances.clear();
    this.vpinSignedImbalances.clear();
    this.curBucketBuy = 0;
    this.curBucketSell = 0;
    this.curBucketVol = 0;
    this.pendingMarkouts.length = 0;
    this.bidMarkoutEwma = 0;
    this.askMarkoutEwma = 0;
  }

  updateMarket(
    snapshot: BookSnapshot,
    recentTrades: readonly Fill[],
    topCancelCount: number,
    limitAddCount: number
  ): {
    fairTicks: number;
    sigmaTicks: number;
    vpin: number;
    signedToxicity: number;
    spoofScore: number;
    bidMarkoutEwma: number;
    askMarkoutEwma: number;
    kappa: number;
  } {
    // 1. Update cancel-to-add spoof metric
    const eventDenom = Math.max(1, limitAddCount + recentTrades.length + topCancelCount);
    const instantCancelRatio = topCancelCount / eventDenom;
    this.cancelRatioEwma =
      this.cfg.cancelEwmaAlpha * this.cancelRatioEwma +
      (1 - this.cfg.cancelEwmaAlpha) * instantCancelRatio;
    const spoofScore = Math.min(1, Math.max(0, (this.cancelRatioEwma - 0.35) / 0.55));

    // 2. Spoof-discounted multi-level microprice
    const rawFair = this.computeMicroprice(snapshot, spoofScore);
    if (rawFair !== null) {
      if (this.fairEstimateTicks !== null) {
        const ret = rawFair - this.fairEstimateTicks;
        // Winsorize single-tick mid jumps slightly so one-tick empty-book flickers don't blow up variance
        const clampedRet = Math.max(-15, Math.min(15, ret));
        this.varianceTicksSq =
          this.cfg.volAlpha * this.varianceTicksSq +
          (1 - this.cfg.volAlpha) * (clampedRet * clampedRet);
      }
      this.fairEstimateTicks = rawFair;
    }

    const fallbackFair = this.fairEstimateTicks ?? 10_000;
    const sigmaTicks = Math.min(
      this.cfg.maxSigmaTicks,
      Math.max(this.cfg.minSigmaTicks, Math.sqrt(Math.max(0, this.varianceTicksSq)))
    );

    // 3. Update arrival intensity & VPIN volume buckets
    let tickVolume = 0;
    for (let i = 0; i < recentTrades.length; i += 1) {
      const fill = recentTrades[i]!;
      tickVolume += fill.qty;
      this.ingestTradeIntoVpin(fill.takerSide, fill.qty);
    }
    this.arrivalRateEwma =
      this.cfg.arrivalEwmaAlpha * this.arrivalRateEwma +
      (1 - this.cfg.arrivalEwmaAlpha) * Math.max(0.2, tickVolume);

    // 4. Resolve matured markouts
    this.flushMaturedMarkouts(snapshot.timestampTick, fallbackFair);

    const { vpin, signedToxicity } = this.currentVpinState();
    const kappa = Math.max(0.25, Math.min(25, this.arrivalRateEwma));

    return {
      fairTicks: fallbackFair,
      sigmaTicks,
      vpin,
      signedToxicity,
      spoofScore,
      bidMarkoutEwma: this.bidMarkoutEwma,
      askMarkoutEwma: this.askMarkoutEwma,
      kappa
    };
  }

  recordMakerFill(timestampTick: number, side: Side, fillPriceTicks: number, qty: number): void {
    this.pendingMarkouts.push({ timestampTick, side, fillPriceTicks, qty });
    if (this.pendingMarkouts.length > 512) {
      this.pendingMarkouts.shift();
    }
  }

  private computeMicroprice(snapshot: BookSnapshot, spoofScore: number): number | null {
    const bid = snapshot.bestBidTicks;
    const ask = snapshot.bestAskTicks;
    if (bid === null && ask === null) return null;
    if (bid === null) return ask! - 1;
    if (ask === null) return bid + 1;

    const mid = 0.5 * (bid + ask);
    const spread = ask - bid;
    if (spread <= 0) return mid;

    // Multi-level depth weighting (levels 0..2 with exponential decay 1, 0.5, 0.25)
    // Cap each level contribution to dampen isolated whale/spoof layering.
    const levelWeights = [1.0, 0.5, 0.25];
    let bidWeight = 0;
    let askWeight = 0;

    const cap = 40;
    for (let i = 0; i < 3; i += 1) {
      const w = levelWeights[i]!;
      const bLvl = snapshot.bids[i];
      const aLvl = snapshot.asks[i];
      if (bLvl) bidWeight += w * Math.min(cap, bLvl.totalQty);
      if (aLvl) askWeight += w * Math.min(cap, aLvl.totalQty);
    }

    const totalWeight = bidWeight + askWeight;
    if (totalWeight <= 0) return mid;

    const imbalance = (bidWeight - askWeight) / totalWeight; // [-1, 1]
    // Shrink imbalance influence as cancel/spoof activity rises
    const obiTrust = Math.max(0.05, 1 - spoofScore) * 0.45;
    return mid + obiTrust * imbalance * Math.min(spread, 6);
  }

  private ingestTradeIntoVpin(takerSide: Side, qty: number): void {
    let rem = qty;
    const bucketCap = this.cfg.vpinBucketVolume;
    while (rem > 0) {
      const space = bucketCap - this.curBucketVol;
      const take = Math.min(rem, space);
      if (takerSide === "BUY") {
        this.curBucketBuy += take;
      } else {
        this.curBucketSell += take;
      }
      this.curBucketVol += take;
      rem -= take;

      if (this.curBucketVol >= bucketCap) {
        const signed = (this.curBucketBuy - this.curBucketSell) / bucketCap;
        this.vpinAbsImbalances.push(Math.abs(signed));
        this.vpinSignedImbalances.push(signed);
        this.curBucketBuy = 0;
        this.curBucketSell = 0;
        this.curBucketVol = 0;
      }
    }
  }

  private currentVpinState(): { vpin: number; signedToxicity: number } {
    const completedMeanAbs = this.vpinAbsImbalances.mean();
    const completedMeanSigned = this.vpinSignedImbalances.mean();

    // Blend in active partial bucket so sudden sweep bursts trigger defense intra-bucket
    const partialWeight =
      this.curBucketVol > 0 ? Math.min(0.45, this.curBucketVol / this.cfg.vpinBucketVolume) : 0;
    const partialSigned =
      this.curBucketVol > 0 ? (this.curBucketBuy - this.curBucketSell) / this.curBucketVol : 0;
    const partialAbs = Math.abs(partialSigned);

    if (this.vpinAbsImbalances.length === 0) {
      return {
        vpin: partialAbs * partialWeight,
        signedToxicity: partialSigned * partialWeight
      };
    }

    return {
      vpin: completedMeanAbs * (1 - partialWeight) + partialAbs * partialWeight,
      signedToxicity: completedMeanSigned * (1 - partialWeight) + partialSigned * partialWeight
    };
  }

  private flushMaturedMarkouts(currentTick: number, fairTicks: number): void {
    while (this.pendingMarkouts.length > 0) {
      const front = this.pendingMarkouts[0]!;
      if (currentTick - front.timestampTick < this.cfg.markoutHorizonTicks) {
        break;
      }
      this.pendingMarkouts.shift();
      const sign = front.side === "BUY" ? 1 : -1;
      const markout = sign * (fairTicks - front.fillPriceTicks);
      const a = this.cfg.markoutAlpha;
      if (front.side === "BUY") {
        this.bidMarkoutEwma = (1 - a) * this.bidMarkoutEwma + a * markout;
      } else {
        this.askMarkoutEwma = (1 - a) * this.askMarkoutEwma + a * markout;
      }
    }
  }
}
