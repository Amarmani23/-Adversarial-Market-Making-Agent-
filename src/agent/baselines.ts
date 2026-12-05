import { QuoteDecision } from "../engine/exchange.js";
import { AgentFillEvent, AgentMarketEvent, MarketMakerAgent } from "./interface.js";

/**
 * Baseline 1: Naive Symmetric Market Maker.
 * Quotes fixed half-spread around raw L1 midprice without inventory skew or toxic-flow defense.
 */
export class NaiveSymmetricMM implements MarketMakerAgent {
  readonly name = "NaiveSymmetricMM";
  private lastMid = 10_000;

  constructor(
    readonly traderId: string,
    private readonly halfSpreadTicks = 2,
    private readonly quoteQty = 4,
    private readonly maxInventory = 40
  ) {}

  reset(): void {
    this.lastMid = 10_000;
  }

  onFill(_fill: AgentFillEvent): void {}

  decideQuotes(event: AgentMarketEvent, inventory: number): QuoteDecision {
    const { bestBidTicks, bestAskTicks } = event.snapshot;
    if (bestBidTicks !== null && bestAskTicks !== null) {
      this.lastMid = 0.5 * (bestBidTicks + bestAskTicks);
    } else if (bestBidTicks !== null) {
      this.lastMid = bestBidTicks + 1;
    } else if (bestAskTicks !== null) {
      this.lastMid = bestAskTicks - 1;
    }

    const bidPrice = Math.max(1, Math.floor(this.lastMid - this.halfSpreadTicks));
    const askPrice = Math.max(bidPrice + 1, Math.ceil(this.lastMid + this.halfSpreadTicks));

    return {
      bid: inventory < this.maxInventory ? { priceTicks: bidPrice, qty: this.quoteQty } : null,
      ask: inventory > -this.maxInventory ? { priceTicks: askPrice, qty: this.quoteQty } : null
    };
  }
}

/**
 * Baseline 2: Static Avellaneda-Stoikov Market Maker (without VPIN, markout, or spoof defenses).
 */
export class StaticAvellanedaStoikovMM implements MarketMakerAgent {
  readonly name = "StaticAS_MM";
  private lastMid = 10_000;
  private variance = 1.0;

  constructor(
    readonly traderId: string,
    private readonly gamma = 0.08,
    private readonly kappa = 2.5,
    private readonly quoteQty = 4,
    private readonly maxInventory = 40
  ) {}

  reset(): void {
    this.lastMid = 10_000;
    this.variance = 1.0;
  }

  onFill(_fill: AgentFillEvent): void {}

  decideQuotes(event: AgentMarketEvent, inventory: number): QuoteDecision {
    const { bestBidTicks, bestAskTicks } = event.snapshot;
    let mid = this.lastMid;
    if (bestBidTicks !== null && bestAskTicks !== null) {
      mid = 0.5 * (bestBidTicks + bestAskTicks);
    }
    const ret = Math.max(-15, Math.min(15, mid - this.lastMid));
    this.variance = 0.94 * this.variance + 0.06 * ret * ret;
    this.lastMid = mid;

    const sigmaSq = Math.max(0.25, Math.min(144, this.variance));
    const r = mid - inventory * this.gamma * sigmaSq;
    const half = Math.max(
      1,
      Math.min(20, 0.5 * this.gamma * sigmaSq + (1 / this.gamma) * Math.log(1 + this.gamma / this.kappa))
    );

    const bidPrice = Math.max(1, Math.floor(r - half));
    const askPrice = Math.max(bidPrice + 1, Math.ceil(r + half));

    return {
      bid: inventory < this.maxInventory ? { priceTicks: bidPrice, qty: this.quoteQty } : null,
      ask: inventory > -this.maxInventory ? { priceTicks: askPrice, qty: this.quoteQty } : null
    };
  }
}
