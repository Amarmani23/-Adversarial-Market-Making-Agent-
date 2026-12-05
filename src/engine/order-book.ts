import {
  assertPositiveInt,
  BookSnapshot,
  CancelResult,
  Fill,
  L2Level,
  OrderAck,
  OrderRequest,
  RestingOrder,
  Side
} from "../core/types.js";

interface BookNode extends RestingOrder {
  prev: BookNode | null;
  next: BookNode | null;
}

interface PriceLevel {
  readonly priceTicks: number;
  head: BookNode | null;
  tail: BookNode | null;
  totalQty: number;
  orderCount: number;
}

export interface ExtendedOrderAck extends OrderAck {
  readonly stpCancelledOrderIds: readonly number[];
}

/**
 * Deterministic price-time priority Limit Order Book.
 * - O(1) order cancel and FIFO dequeue via doubly-linked per-level queues and an order ID map.
 * - Enforces Cancel-Maker Self-Trade Prevention (STP).
 * - Guarantees uncrossed book invariant: bestBidTicks < bestAskTicks whenever both sides are non-empty.
 */
export class LimitOrderBook {
  private readonly ordersById = new Map<number, BookNode>();
  private readonly bidLevels = new Map<number, PriceLevel>();
  private readonly askLevels = new Map<number, PriceLevel>();
  /** Sorted descending for bids, ascending for asks. */
  private readonly sortedBidPrices: number[] = [];
  private readonly sortedAskPrices: number[] = [];

  private nextOrderId = 1;
  private nextFillId = 1;
  private seq = 0;

  get sequence(): number {
    return this.seq;
  }

  get activeOrderCount(): number {
    return this.ordersById.size;
  }

  bestBidTicks(): number | null {
    return this.sortedBidPrices.length > 0 ? this.sortedBidPrices[0]! : null;
  }

  bestAskTicks(): number | null {
    return this.sortedAskPrices.length > 0 ? this.sortedAskPrices[0]! : null;
  }

  bestBidQty(): number {
    const p = this.bestBidTicks();
    return p === null ? 0 : (this.bidLevels.get(p)?.totalQty ?? 0);
  }

  bestAskQty(): number {
    const p = this.bestAskTicks();
    return p === null ? 0 : (this.askLevels.get(p)?.totalQty ?? 0);
  }

  midPriceTicks(): number | null {
    const bid = this.bestBidTicks();
    const ask = this.bestAskTicks();
    if (bid === null || ask === null) return null;
    return 0.5 * (bid + ask);
  }

  getOrder(orderId: number): RestingOrder | undefined {
    return this.ordersById.get(orderId);
  }

  submitOrder(req: OrderRequest, timestampTick: number): ExtendedOrderAck {
    this.seq += 1;
    const seq = this.seq;

    if (!Number.isSafeInteger(req.qty) || req.qty <= 0) {
      return {
        orderId: 0,
        clientOrderId: req.clientOrderId,
        status: "REJECTED",
        filledQty: 0,
        remainingQty: 0,
        fills: [],
        stpCancelledOrderIds: [],
        rejectReason: `Invalid qty: ${req.qty}`
      };
    }

    if (req.type !== "MARKET" && (!Number.isSafeInteger(req.priceTicks) || req.priceTicks <= 0)) {
      return {
        orderId: 0,
        clientOrderId: req.clientOrderId,
        status: "REJECTED",
        filledQty: 0,
        remainingQty: 0,
        fills: [],
        stpCancelledOrderIds: [],
        rejectReason: `Invalid priceTicks for ${req.type}: ${req.priceTicks}`
      };
    }

    const orderId = this.nextOrderId;
    this.nextOrderId += 1;

    let remainingQty = req.qty;
    const fills: Fill[] = [];
    const stpCancelledOrderIds: number[] = [];

    const oppLevels = req.side === "BUY" ? this.askLevels : this.bidLevels;
    const oppPrices = req.side === "BUY" ? this.sortedAskPrices : this.sortedBidPrices;

    while (remainingQty > 0 && oppPrices.length > 0) {
      const bestOppPrice = oppPrices[0]!;
      if (req.type !== "MARKET") {
        if (req.side === "BUY" && req.priceTicks < bestOppPrice) break;
        if (req.side === "SELL" && req.priceTicks > bestOppPrice) break;
      }

      const level = oppLevels.get(bestOppPrice);
      if (!level || level.head === null) {
        this.removePriceLevel(req.side === "BUY" ? "SELL" : "BUY", bestOppPrice);
        continue;
      }

      const maker = level.head;

      // Self-Trade Prevention: cancel resting maker order from the same traderId
      if (maker.traderId === req.traderId) {
        this.unlinkNode(level, maker);
        this.ordersById.delete(maker.orderId);
        stpCancelledOrderIds.push(maker.orderId);
        if (level.orderCount === 0) {
          this.removePriceLevel(maker.side, bestOppPrice);
        }
        continue;
      }

      const matchQty = Math.min(remainingQty, maker.remainingQty);
      remainingQty -= matchQty;
      maker.remainingQty -= matchQty;
      level.totalQty -= matchQty;

      fills.push({
        fillId: this.nextFillId++,
        seq,
        timestampTick,
        priceTicks: bestOppPrice,
        qty: matchQty,
        makerOrderId: maker.orderId,
        makerClientOrderId: maker.clientOrderId,
        makerTraderId: maker.traderId,
        takerOrderId: orderId,
        takerClientOrderId: req.clientOrderId,
        takerTraderId: req.traderId,
        takerSide: req.side
      });

      if (maker.remainingQty === 0) {
        this.unlinkNode(level, maker);
        this.ordersById.delete(maker.orderId);
        if (level.orderCount === 0) {
          this.removePriceLevel(maker.side, bestOppPrice);
        }
      }
    }

    const filledQty = req.qty - remainingQty;

    if (remainingQty > 0 && req.type === "LIMIT") {
      this.insertRestingOrder({
        orderId,
        clientOrderId: req.clientOrderId,
        traderId: req.traderId,
        side: req.side,
        priceTicks: req.priceTicks,
        originalQty: req.qty,
        remainingQty,
        seq,
        timestampTick,
        prev: null,
        next: null
      });
      return {
        orderId,
        clientOrderId: req.clientOrderId,
        status: filledQty > 0 ? "PARTIAL" : "NEW",
        filledQty,
        remainingQty,
        fills,
        stpCancelledOrderIds
      };
    }

    // MARKET or IOC: unfilled remainder is cancelled
    return {
      orderId,
      clientOrderId: req.clientOrderId,
      status: remainingQty === 0 ? "FILLED" : "CANCELLED",
      filledQty,
      remainingQty: 0,
      fills,
      stpCancelledOrderIds
    };
  }

  cancelOrder(orderId: number): CancelResult {
    this.seq += 1;
    const node = this.ordersById.get(orderId);
    if (!node) {
      return { orderId, cancelled: false, cancelledQty: 0, reason: "Order not active" };
    }
    const levels = node.side === "BUY" ? this.bidLevels : this.askLevels;
    const level = levels.get(node.priceTicks);
    if (!level) {
      throw new Error(`Invariant violation: missing level ${node.priceTicks} for order ${orderId}`);
    }
    const cancelledQty = node.remainingQty;
    this.unlinkNode(level, node);
    this.ordersById.delete(orderId);
    if (level.orderCount === 0) {
      this.removePriceLevel(node.side, node.priceTicks);
    }
    return { orderId, cancelled: true, cancelledQty };
  }

  cancelAllForTrader(traderId: string): number[] {
    const toCancel: number[] = [];
    for (const [id, order] of this.ordersById) {
      if (order.traderId === traderId) {
        toCancel.push(id);
      }
    }
    for (const id of toCancel) {
      this.cancelOrder(id);
    }
    return toCancel;
  }

  snapshot(timestampTick: number, depth = 5): BookSnapshot {
    assertPositiveInt(depth, "depth");
    const bids: L2Level[] = [];
    const asks: L2Level[] = [];

    for (let i = 0; i < Math.min(depth, this.sortedBidPrices.length); i += 1) {
      const p = this.sortedBidPrices[i]!;
      const lvl = this.bidLevels.get(p)!;
      bids.push({ priceTicks: p, totalQty: lvl.totalQty, orderCount: lvl.orderCount });
    }
    for (let i = 0; i < Math.min(depth, this.sortedAskPrices.length); i += 1) {
      const p = this.sortedAskPrices[i]!;
      const lvl = this.askLevels.get(p)!;
      asks.push({ priceTicks: p, totalQty: lvl.totalQty, orderCount: lvl.orderCount });
    }

    return {
      seq: this.seq,
      timestampTick,
      bestBidTicks: bids[0]?.priceTicks ?? null,
      bestAskTicks: asks[0]?.priceTicks ?? null,
      bestBidQty: bids[0]?.totalQty ?? 0,
      bestAskQty: asks[0]?.totalQty ?? 0,
      bids,
      asks
    };
  }

  /** Runtime structural invariant assertion used in tests and strict verification runs. */
  assertInvariants(): void {
    const bid = this.bestBidTicks();
    const ask = this.bestAskTicks();
    if (bid !== null && ask !== null && bid >= ask) {
      throw new Error(`Crossed book invariant violated: bestBid=${bid} >= bestAsk=${ask}`);
    }

    let countedOrders = 0;
    const verifySide = (
      side: Side,
      prices: readonly number[],
      levels: ReadonlyMap<number, PriceLevel>
    ) => {
      for (let i = 0; i < prices.length; i += 1) {
        const p = prices[i]!;
        if (i > 0) {
          const prev = prices[i - 1]!;
          if (side === "BUY" && p >= prev) {
            throw new Error(`Bid prices not strictly descending: ${prev}, ${p}`);
          }
          if (side === "SELL" && p <= prev) {
            throw new Error(`Ask prices not strictly ascending: ${prev}, ${p}`);
          }
        }
        const lvl = levels.get(p);
        if (!lvl || lvl.orderCount <= 0 || lvl.totalQty <= 0) {
          throw new Error(`Empty or invalid price level at ${side} ${p}`);
        }
        let qtySum = 0;
        let count = 0;
        let cur = lvl.head;
        while (cur !== null) {
          if (cur.remainingQty <= 0 || cur.priceTicks !== p || cur.side !== side) {
            throw new Error(`Corrupt resting node ${cur.orderId}`);
          }
          if (this.ordersById.get(cur.orderId) !== cur) {
            throw new Error(`OrderMap mismatch for order ${cur.orderId}`);
          }
          qtySum += cur.remainingQty;
          count += 1;
          cur = cur.next;
        }
        if (qtySum !== lvl.totalQty || count !== lvl.orderCount) {
          throw new Error(
            `Level aggregate mismatch at ${side} ${p}: walkedQty=${qtySum}, levelQty=${lvl.totalQty}, walkedCount=${count}, levelCount=${lvl.orderCount}`
          );
        }
        countedOrders += count;
      }
    };

    verifySide("BUY", this.sortedBidPrices, this.bidLevels);
    verifySide("SELL", this.sortedAskPrices, this.askLevels);

    if (countedOrders !== this.ordersById.size) {
      throw new Error(`ordersById size ${this.ordersById.size} !== walked count ${countedOrders}`);
    }
  }

  private insertRestingOrder(node: BookNode): void {
    const levels = node.side === "BUY" ? this.bidLevels : this.askLevels;
    const prices = node.side === "BUY" ? this.sortedBidPrices : this.sortedAskPrices;

    let level = levels.get(node.priceTicks);
    if (!level) {
      level = {
        priceTicks: node.priceTicks,
        head: null,
        tail: null,
        totalQty: 0,
        orderCount: 0
      };
      levels.set(node.priceTicks, level);
      this.insertSortedPrice(node.side, prices, node.priceTicks);
    }

    node.prev = level.tail;
    node.next = null;
    if (level.tail !== null) {
      level.tail.next = node;
    } else {
      level.head = node;
    }
    level.tail = node;
    level.totalQty += node.remainingQty;
    level.orderCount += 1;
    this.ordersById.set(node.orderId, node);
  }

  private unlinkNode(level: PriceLevel, node: BookNode): void {
    if (node.prev !== null) {
      node.prev.next = node.next;
    } else {
      level.head = node.next;
    }
    if (node.next !== null) {
      node.next.prev = node.prev;
    } else {
      level.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
    level.totalQty -= node.remainingQty;
    level.orderCount -= 1;
  }

  private insertSortedPrice(side: Side, prices: number[], priceTicks: number): void {
    let lo = 0;
    let hi = prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const midVal = prices[mid]!;
      const goRight = side === "BUY" ? midVal > priceTicks : midVal < priceTicks;
      if (goRight) lo = mid + 1;
      else hi = mid;
    }
    prices.splice(lo, 0, priceTicks);
  }

  private removePriceLevel(side: Side, priceTicks: number): void {
    const levels = side === "BUY" ? this.bidLevels : this.askLevels;
    const prices = side === "BUY" ? this.sortedBidPrices : this.sortedAskPrices;
    levels.delete(priceTicks);
    const idx = prices.indexOf(priceTicks);
    if (idx !== -1) {
      prices.splice(idx, 1);
    }
  }
}
