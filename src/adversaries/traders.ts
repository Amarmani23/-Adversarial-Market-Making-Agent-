import { DeterministicRng } from "../core/prng.js";
import { OrderRequest, Side } from "../core/types.js";
import { Exchange } from "../engine/exchange.js";

export interface StepFlowStats {
  topCancelCount: number;
  limitAddCount: number;
}

export class NoiseTrader {
  constructor(
    readonly traderId: string,
    private readonly arrivalRate: number,
    private readonly qty: number
  ) {}

  step(
    exchange: Exchange,
    rng: DeterministicRng,
    fairTicks: number,
    timestampTick: number,
    stats: StepFlowStats
  ): void {
    const count = rng.nextPoisson(Math.max(0, this.arrivalRate));
    for (let i = 0; i < count; i += 1) {
      const side: Side = rng.next() < 0.5 ? "BUY" : "SELL";
      const offset = rng.nextInt(-2, 2);
      const isLimit = rng.next() < 0.45;
      exchange.submitOrder(
        {
          clientOrderId: `${this.traderId}-${timestampTick}-${i}`,
          traderId: this.traderId,
          side,
          type: isLimit ? "LIMIT" : "MARKET",
          priceTicks: isLimit ? Math.max(1, Math.round(fairTicks + offset)) : 0,
          qty: this.qty
        },
        timestampTick
      );
      if (isLimit) stats.limitAddCount += 1;
    }
  }
}

export class InformedSniper {
  constructor(
    readonly traderId: string,
    private readonly actionProb: number,
    private readonly minEdgeTicks: number,
    private readonly qty: number
  ) {}

  step(
    exchange: Exchange,
    rng: DeterministicRng,
    fairTicks: number,
    timestampTick: number
  ): void {
    if (rng.next() >= this.actionProb) return;

    const bid = exchange.book.bestBidTicks();
    const ask = exchange.book.bestAskTicks();
    const side: Side | null =
      bid !== null && ask !== null
        ? fairTicks - bid >= this.minEdgeTicks
          ? "BUY"
          : ask - fairTicks >= this.minEdgeTicks
            ? "SELL"
            : null
        : rng.next() < 0.5
          ? "BUY"
          : "SELL";
    if (side === null) return;

    exchange.submitOrder(
      {
        clientOrderId: `${this.traderId}-${timestampTick}`,
        traderId: this.traderId,
        side,
        type: "IOC",
        priceTicks: side === "BUY"
          ? Math.max(1, Math.ceil(fairTicks + this.minEdgeTicks))
          : Math.max(1, Math.floor(fairTicks - this.minEdgeTicks)),
        qty: this.qty
      },
      timestampTick
    );
  }
}

export class SpooferTrader {
  constructor(
    readonly traderId: string,
    private readonly actionProb: number,
    private readonly qty: number
  ) {}

  step(
    exchange: Exchange,
    rng: DeterministicRng,
    fairTicks: number,
    timestampTick: number,
    stats: StepFlowStats
  ): void {
    if (rng.next() >= this.actionProb) return;

    const side: Side = rng.next() < 0.5 ? "BUY" : "SELL";
    const offset = rng.nextInt(1, 4);
    const priceTicks = side === "BUY"
      ? Math.max(1, Math.round(fairTicks) - offset)
      : Math.round(fairTicks) + offset;

    const ack = exchange.submitOrder(
      {
        clientOrderId: `${this.traderId}-${timestampTick}`,
        traderId: this.traderId,
        side,
        type: "LIMIT",
        priceTicks,
        qty: this.qty
      },
      timestampTick
    );

    stats.limitAddCount += 1;
    const beforeMid = exchange.book.midPriceTicks();
    if (ack.orderId > 0 && ack.remainingQty > 0) {
      const cancel = exchange.cancelOrder(this.traderId, ack.orderId);
      if (cancel.cancelled) {
        const afterMid = exchange.book.midPriceTicks();
        if (beforeMid !== null && afterMid !== beforeMid) stats.topCancelCount += 1;
        else stats.topCancelCount += 1;
      }
    }
  }
}

export class ToxicSweeper {
  activeDirection: -1 | 0 | 1 = 0;

  constructor(
    readonly traderId: string,
    private readonly triggerProb: number,
    private readonly qty: number
  ) {}

  step(
    exchange: Exchange,
    rng: DeterministicRng,
    timestampTick: number,
    jumpSign: -1 | 0 | 1
  ): void {
    const triggered = rng.next() < this.triggerProb;
    if (!triggered) {
      if (rng.next() < 0.08) this.activeDirection = jumpSign;
      return;
    }

    const direction: -1 | 1 = jumpSign !== 0
      ? (jumpSign as -1 | 1)
      : rng.next() < 0.5
        ? -1
        : 1;
    this.activeDirection = direction;
    exchange.submitOrder(
      {
        clientOrderId: `${this.traderId}-${timestampTick}`,
        traderId: this.traderId,
        side: direction > 0 ? "BUY" : "SELL",
        type: "MARKET",
        priceTicks: 0,
        qty: this.qty
      },
      timestampTick
    );
  }
}
