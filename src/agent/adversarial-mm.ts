import { QuoteDecision } from "../engine/exchange.js";
import { AgentFillEvent, AgentMarketEvent, MarketMakerAgent } from "./interface.js";
import {
  DEFAULT_ESTIMATOR_CONFIG,
  EstimatorConfig,
  MicrostructureEstimators
} from "./estimators.js";

export interface AdversarialMMConfig {
  readonly gamma: number;
  readonly horizonTau: number;
  readonly maxInventory: number;
  readonly baseQuoteQty: number;
  readonly minHalfSpreadTicks: number;
  readonly maxHalfSpreadTicks: number;
  readonly vpinSpreadGain: number;
  readonly directionalSkewGain: number;
  readonly markoutDefenseGain: number;
  readonly drawdownLimitTicks: number;
  readonly cooldownTicks: number;
  readonly estimators: EstimatorConfig;
}

export const DEFAULT_ADVERSARIAL_MM_CONFIG: AdversarialMMConfig = {
  gamma: 0.08,
  horizonTau: 1.0,
  maxInventory: 40,
  baseQuoteQty: 4,
  minHalfSpreadTicks: 1,
  maxHalfSpreadTicks: 25,
  vpinSpreadGain: 4.5,
  directionalSkewGain: 4.0,
  markoutDefenseGain: 0.9,
  drawdownLimitTicks: 3500,
  cooldownTicks: 30,
  estimators: DEFAULT_ESTIMATOR_CONFIG
};

/**
 * Adversarial Market-Making Agent:
 * - Avellaneda-Stoikov inventory reservation price & optimal spread
 * - Toxicity-adjusted risk aversion gamma_eff = gamma * (1 + 2 * VPIN)
 * - Asymmetric spread widening under directional VPIN & negative realized markouts
 * - Spoof-discounted multi-level microprice & non-crossing passive quote guard
 * - Hard inventory limits + drawdown circuit breaker with reduce-only cooldown
 */
export class AdversarialMarketMaker implements MarketMakerAgent {
  readonly name = "AdversarialMM (AS+VPIN+Markout)";
  private readonly estimators: MicrostructureEstimators;
  private peakEquityTicks = Number.NEGATIVE_INFINITY;
  private cooldownRemaining = 0;

  constructor(
    readonly traderId: string,
    private readonly cfg: AdversarialMMConfig = DEFAULT_ADVERSARIAL_MM_CONFIG
  ) {
    this.estimators = new MicrostructureEstimators(cfg.estimators);
  }

  reset(): void {
    this.estimators.reset();
    this.peakEquityTicks = Number.NEGATIVE_INFINITY;
    this.cooldownRemaining = 0;
  }

  onFill(fill: AgentFillEvent): void {
    if (fill.role === "MAKER") {
      this.estimators.recordMakerFill(fill.timestampTick, fill.side, fill.priceTicks, fill.qty);
    }
  }

  decideQuotes(event: AgentMarketEvent, inventory: number, equityTicks: number): QuoteDecision {
    const metrics = this.estimators.updateMarket(
      event.snapshot,
      event.recentTrades,
      event.topCancelCount,
      event.limitAddCount
    );

    if (equityTicks > this.peakEquityTicks) {
      this.peakEquityTicks = equityTicks;
    }

    const drawdown = this.peakEquityTicks - equityTicks;
    if (drawdown >= this.cfg.drawdownLimitTicks && this.cooldownRemaining === 0) {
      this.cooldownRemaining = this.cfg.cooldownTicks;
    }

    const inCooldown = this.cooldownRemaining > 0;
    if (inCooldown) {
      this.cooldownRemaining -= 1;
      // Reset peak incrementally after cooldown ends so agent can recover rather than lock forever
      if (this.cooldownRemaining === 0) {
        this.peakEquityTicks = equityTicks;
      }
    }

    // Dynamic risk aversion rises during toxic order flow
    const gammaEff = this.cfg.gamma * (1 + 2.0 * metrics.vpin);
    const sigmaSqTau = metrics.sigmaTicks * metrics.sigmaTicks * this.cfg.horizonTau;

    // Avellaneda-Stoikov reservation price
    const reservationPrice = metrics.fairTicks - inventory * gammaEff * sigmaSqTau;

    // Avellaneda-Stoikov optimal half-spread
    const asHalf =
      0.5 * gammaEff * sigmaSqTau +
      (1 / gammaEff) * Math.log(1 + gammaEff / Math.max(0.25, metrics.kappa));

    // Symmetric VPIN widening + directional toxic sweep skew + adverse markout penalty
    const vpinAddon = this.cfg.vpinSpreadGain * metrics.vpin * Math.max(1, metrics.sigmaTicks);
    const buySweepAddon = Math.max(0, metrics.signedToxicity) * this.cfg.directionalSkewGain;
    const sellSweepAddon = Math.max(0, -metrics.signedToxicity) * this.cfg.directionalSkewGain;

    const bidMarkoutPenalty =
      Math.max(0, -metrics.bidMarkoutEwma) * this.cfg.markoutDefenseGain;
    const askMarkoutPenalty =
      Math.max(0, -metrics.askMarkoutEwma) * this.cfg.markoutDefenseGain;

    const cooldownMult = inCooldown ? 1.8 : 1.0;

    const bidHalf = clamp(
      (asHalf + vpinAddon + sellSweepAddon + bidMarkoutPenalty) * cooldownMult,
      this.cfg.minHalfSpreadTicks,
      this.cfg.maxHalfSpreadTicks
    );
    const askHalf = clamp(
      (asHalf + vpinAddon + buySweepAddon + askMarkoutPenalty) * cooldownMult,
      this.cfg.minHalfSpreadTicks,
      this.cfg.maxHalfSpreadTicks
    );

    let bidPrice = Math.max(1, Math.floor(reservationPrice - bidHalf));
    let askPrice = Math.max(bidPrice + 1, Math.ceil(reservationPrice + askHalf));

    // Passive non-crossing guard: avoid accidentally crossing opposite BBO as a maker
    const { bestBidTicks, bestAskTicks } = event.snapshot;
    if (bestAskTicks !== null && bidPrice >= bestAskTicks) {
      bidPrice = Math.max(1, bestAskTicks - 1);
    }
    if (bestBidTicks !== null && askPrice <= bestBidTicks) {
      askPrice = Math.max(bidPrice + 1, bestBidTicks + 1);
    }
    if (bidPrice >= askPrice) {
      askPrice = bidPrice + 1;
    }

    // Inventory & toxicity-scaled quoting sizes
    const maxInv = this.cfg.maxInventory;
    const invRatio = Math.max(-1, Math.min(1, inventory / maxInv));
    const toxicitySizeScale = Math.max(0.25, 1 - 0.75 * metrics.vpin);

    let bidQty =
      inventory >= maxInv
        ? 0
        : Math.max(1, Math.round(this.cfg.baseQuoteQty * (1 - Math.max(0, invRatio)) * toxicitySizeScale));
    let askQty =
      inventory <= -maxInv
        ? 0
        : Math.max(1, Math.round(this.cfg.baseQuoteQty * (1 - Math.max(0, -invRatio)) * toxicitySizeScale));

    // During drawdown cooldown, go reduce-only if holding inventory
    if (inCooldown) {
      if (inventory > 0) bidQty = 0;
      else if (inventory < 0) askQty = 0;
      else {
        bidQty = 1;
        askQty = 1;
      }
    }

    return {
      bid: bidQty > 0 ? { priceTicks: bidPrice, qty: bidQty } : null,
      ask: askQty > 0 ? { priceTicks: askPrice, qty: askQty } : null,
      ...(inCooldown ? { reason: "DRAWDOWN_COOLDOWN" } : {})
    };
  }
}

function clamp(val: number, minVal: number, maxVal: number): number {
  return Math.min(maxVal, Math.max(minVal, val));
}
