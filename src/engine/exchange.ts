import {
  AccountState,
  AgentPerformanceSummary,
  assertSafeInt,
  BookSnapshot,
  CancelResult,
  Fill,
  MarkoutRecord,
  OrderRequest,
  Side
} from "../core/types.js";
import {
  computeAverageMarkout,
  computeDrawdown,
  computeMeanStd,
  computeRiskRatios
} from "../core/metrics.js";
import { ExtendedOrderAck, LimitOrderBook } from "./order-book.js";

export interface FeeSchedule {
  /** Fee/rebate in 1e-4 units of tick*lot, scaled per trade notional; default 0 for zero-sum baseline. */
  readonly makerFeeBps: number;
  readonly takerFeeBps: number;
}

export interface TraderTelemetry {
  readonly equityTicks: number[];
  readonly inventories: number[];
  readonly markouts: MarkoutRecord[];
  maxAbsInventory: number;
}

export interface DesiredQuote {
  readonly priceTicks: number;
  readonly qty: number;
}

export interface QuoteDecision {
  readonly bid: DesiredQuote | null;
  readonly ask: DesiredQuote | null;
  readonly reason?: string;
}

/**
 * Deterministic discrete-event exchange wrapping LimitOrderBook.
 * Tracks exact integer cash/inventory balances, exchange fee pool, and markout telemetry.
 */
export class Exchange {
  readonly book = new LimitOrderBook();
  private readonly accounts = new Map<string, AccountState>();
  private readonly telemetry = new Map<string, TraderTelemetry>();
  private readonly activeOrdersByTrader = new Map<string, Set<number>>();
  private readonly midByTick: number[] = [];
  private feePoolTicks = 0;
  private clientSeq = 0;

  constructor(private readonly feeSchedule: FeeSchedule = { makerFeeBps: 0, takerFeeBps: 0 }) {}

  registerTrader(traderId: string, initialCashTicks = 10_000_000): AccountState {
    if (this.accounts.has(traderId)) {
      throw new Error(`Duplicate traderId: ${traderId}`);
    }
    assertSafeInt(initialCashTicks, "initialCashTicks");
    const account: AccountState = {
      traderId,
      initialCashTicks,
      cashTicks: initialCashTicks,
      inventory: 0,
      totalVolumeLots: 0,
      makerVolumeLots: 0,
      takerVolumeLots: 0,
      fillCount: 0
    };
    this.accounts.set(traderId, account);
    this.telemetry.set(traderId, {
      equityTicks: [],
      inventories: [],
      markouts: [],
      maxAbsInventory: 0
    });
    this.activeOrdersByTrader.set(traderId, new Set<number>());
    return account;
  }

  getAccount(traderId: string): AccountState {
    const acc = this.accounts.get(traderId);
    if (!acc) throw new Error(`Unknown traderId: ${traderId}`);
    return acc;
  }

  getActiveOrderIds(traderId: string): number[] {
    const set = this.activeOrdersByTrader.get(traderId);
    if (!set) return [];
    return [...set];
  }

  getFeePoolTicks(): number {
    return this.feePoolTicks;
  }

  submitOrder(req: OrderRequest, timestampTick: number): ExtendedOrderAck {
    this.getAccount(req.traderId);
    const ack = this.book.submitOrder(req, timestampTick);

    for (const cancelledId of ack.stpCancelledOrderIds) {
      this.activeOrdersByTrader.get(req.traderId)?.delete(cancelledId);
    }

    if (ack.remainingQty > 0 && ack.orderId > 0) {
      this.activeOrdersByTrader.get(req.traderId)!.add(ack.orderId);
    }

    for (const fill of ack.fills) {
      this.settleFill(fill);
    }

    return ack;
  }

  cancelOrder(traderId: string, orderId: number): CancelResult {
    const resting = this.book.getOrder(orderId);
    if (resting && resting.traderId !== traderId) {
      return { orderId, cancelled: false, cancelledQty: 0, reason: "Order belongs to another trader" };
    }
    const res = this.book.cancelOrder(orderId);
    if (res.cancelled) {
      this.activeOrdersByTrader.get(traderId)?.delete(orderId);
    }
    return res;
  }

  cancelAllForTrader(traderId: string): number[] {
    const cancelled = this.book.cancelAllForTrader(traderId);
    this.activeOrdersByTrader.get(traderId)?.clear();
    return cancelled;
  }

  /**
   * Reconciles a market maker's desired single-level bid/ask quotes against its resting orders.
   * Preserves FIFO queue priority if an existing resting quote already matches (priceTicks, remainingQty).
   */
  reconcileTwoSidedQuotes(
    traderId: string,
    decision: QuoteDecision,
    timestampTick: number
  ): ExtendedOrderAck[] {
    if (decision.bid !== null && decision.ask !== null) {
      if (decision.bid.priceTicks >= decision.ask.priceTicks) {
        throw new Error(
          `Agent ${traderId} produced crossed quotes: bid=${decision.bid.priceTicks} >= ask=${decision.ask.priceTicks}`
        );
      }
    }

    const activeIds = this.getActiveOrderIds(traderId);
    let keptBid = false;
    let keptAsk = false;

    for (const orderId of activeIds) {
      const resting = this.book.getOrder(orderId);
      if (!resting) {
        this.activeOrdersByTrader.get(traderId)?.delete(orderId);
        continue;
      }

      if (
        resting.side === "BUY" &&
        !keptBid &&
        decision.bid !== null &&
        resting.priceTicks === decision.bid.priceTicks &&
        resting.remainingQty === decision.bid.qty
      ) {
        keptBid = true;
        continue;
      }

      if (
        resting.side === "SELL" &&
        !keptAsk &&
        decision.ask !== null &&
        resting.priceTicks === decision.ask.priceTicks &&
        resting.remainingQty === decision.ask.qty
      ) {
        keptAsk = true;
        continue;
      }

      this.cancelOrder(traderId, orderId);
    }

    const acks: ExtendedOrderAck[] = [];
    if (decision.bid !== null && !keptBid) {
      acks.push(
        this.submitOrder(
          {
            clientOrderId: `${traderId}-b-${++this.clientSeq}`,
            traderId,
            side: "BUY",
            type: "LIMIT",
            priceTicks: decision.bid.priceTicks,
            qty: decision.bid.qty
          },
          timestampTick
        )
      );
    }

    if (decision.ask !== null && !keptAsk) {
      acks.push(
        this.submitOrder(
          {
            clientOrderId: `${traderId}-a-${++this.clientSeq}`,
            traderId,
            side: "SELL",
            type: "LIMIT",
            priceTicks: decision.ask.priceTicks,
            qty: decision.ask.qty
          },
          timestampTick
        )
      );
    }

    return acks;
  }

  /** Records end-of-tick mark-to-market equity and inventory for every registered trader. */
  recordTickMark(timestampTick: number, fallbackFairTicks: number): number {
    const bookMid = this.book.midPriceTicks();
    const mark = bookMid ?? fallbackFairTicks;
    while (this.midByTick.length <= timestampTick) {
      this.midByTick.push(mark);
    }
    this.midByTick[timestampTick] = mark;

    for (const [traderId, acc] of this.accounts) {
      const tel = this.telemetry.get(traderId)!;
      const equity = acc.cashTicks + acc.inventory * mark;
      tel.equityTicks.push(equity);
      tel.inventories.push(acc.inventory);
      const absInv = Math.abs(acc.inventory);
      if (absInv > tel.maxAbsInventory) {
        tel.maxAbsInventory = absInv;
      }
    }

    return mark;
  }

  snapshot(timestampTick: number, depth = 5): BookSnapshot {
    return this.book.snapshot(timestampTick, depth);
  }

  getSummary(traderId: string, finalMarkTicks: number): AgentPerformanceSummary {
    const acc = this.getAccount(traderId);
    const tel = this.telemetry.get(traderId)!;
    const netPnlTicks = acc.cashTicks + acc.inventory * finalMarkTicks - acc.initialCashTicks;
    const returnOnCapitalBps = (netPnlTicks / Math.max(1, acc.initialCashTicks)) * 10_000;
    const { sharpe, sortino } = computeRiskRatios(tel.equityTicks);
    const maxDrawdownTicks = computeDrawdown(tel.equityTicks);
    const invStats = computeMeanStd(tel.inventories);

    const m1 = computeAverageMarkout(tel.markouts, this.midByTick, 1);
    const m5 = computeAverageMarkout(tel.markouts, this.midByTick, 5);
    const m20 = computeAverageMarkout(tel.markouts, this.midByTick, 20);

    return {
      traderId,
      finalCashTicks: acc.cashTicks,
      finalInventory: acc.inventory,
      finalMarkTicks,
      netPnlTicks,
      returnOnCapitalBps,
      sharpeAnnualized: sharpe,
      sortinoAnnualized: sortino,
      maxDrawdownTicks,
      maxAbsInventory: tel.maxAbsInventory,
      inventoryStdDev: invStats.stdDev,
      totalVolumeLots: acc.totalVolumeLots,
      makerSharePct: acc.totalVolumeLots > 0 ? (acc.makerVolumeLots / acc.totalVolumeLots) * 100 : 0,
      fillCount: acc.fillCount,
      avgMarkout1Tick: m1.avgMarkoutTicks,
      avgMarkout5Ticks: m5.avgMarkoutTicks,
      avgMarkout20Ticks: m20.avgMarkoutTicks,
      adverseSelectionRatio: m5.negativeFraction
    };
  }

  getTelemetry(traderId: string): TraderTelemetry {
    const tel = this.telemetry.get(traderId);
    if (!tel) throw new Error(`Unknown traderId: ${traderId}`);
    return tel;
  }

  getMidSeries(): readonly number[] {
    return this.midByTick;
  }

  /** Verifies zero-sum inventory conservation, cash conservation, and LOB structural invariants. */
  assertConservation(): void {
    this.book.assertInvariants();
    let totalInventory = 0;
    let totalCash = 0;
    let totalInitialCash = 0;

    for (const acc of this.accounts.values()) {
      assertSafeInt(acc.cashTicks, `${acc.traderId}.cashTicks`);
      assertSafeInt(acc.inventory, `${acc.traderId}.inventory`);
      totalInventory += acc.inventory;
      totalCash += acc.cashTicks;
      totalInitialCash += acc.initialCashTicks;
    }

    if (totalInventory !== 0) {
      throw new Error(`Inventory conservation violated: sum=${totalInventory} !== 0`);
    }
    if (totalCash + this.feePoolTicks !== totalInitialCash) {
      throw new Error(
        `Cash conservation violated: totalCash(${totalCash}) + feePool(${this.feePoolTicks}) !== initial(${totalInitialCash})`
      );
    }
  }

  private settleFill(fill: Fill): void {
    const maker = this.getAccount(fill.makerTraderId);
    const taker = this.getAccount(fill.takerTraderId);
    const notional = fill.priceTicks * fill.qty;

    // Integer fee rounding towards zero keeps accounting exact in integer ticks.
    const makerFee = Math.trunc((notional * this.feeSchedule.makerFeeBps) / 10_000);
    const takerFee = Math.trunc((notional * this.feeSchedule.takerFeeBps) / 10_000);

    const makerSide: Side = fill.takerSide === "BUY" ? "SELL" : "BUY";

    if (fill.takerSide === "BUY") {
      taker.inventory += fill.qty;
      taker.cashTicks -= notional + takerFee;
      maker.inventory -= fill.qty;
      maker.cashTicks += notional - makerFee;
    } else {
      taker.inventory -= fill.qty;
      taker.cashTicks += notional - takerFee;
      maker.inventory += fill.qty;
      maker.cashTicks -= notional + makerFee;
    }

    this.feePoolTicks += makerFee + takerFee;

    maker.totalVolumeLots += fill.qty;
    maker.makerVolumeLots += fill.qty;
    maker.fillCount += 1;

    taker.totalVolumeLots += fill.qty;
    taker.takerVolumeLots += fill.qty;
    taker.fillCount += 1;

    // If maker order was completely filled, remove from active tracking
    if (!this.book.getOrder(fill.makerOrderId)) {
      this.activeOrdersByTrader.get(fill.makerTraderId)?.delete(fill.makerOrderId);
    }

    this.telemetry.get(fill.makerTraderId)!.markouts.push({
      fillTimestampTick: fill.timestampTick,
      side: makerSide,
      fillPriceTicks: fill.priceTicks,
      qty: fill.qty
    });
    this.telemetry.get(fill.takerTraderId)!.markouts.push({
      fillTimestampTick: fill.timestampTick,
      side: fill.takerSide,
      fillPriceTicks: fill.priceTicks,
      qty: fill.qty
    });
  }
}
