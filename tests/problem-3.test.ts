import assert from "node:assert/strict";
import test from "node:test";
import { AdversarialMarketMaker } from "../src/agent/adversarial-mm.js";
import { StaticAvellanedaStoikovMM, NaiveSymmetricMM } from "../src/agent/baselines.js";
import { AgentMarketEvent } from "../src/agent/interface.js";
import { DeterministicRng } from "../src/core/prng.js";
import { Float64RingBuffer } from "../src/core/ring-buffer.js";
import {
  computeAverageMarkout,
  computeDrawdown,
  computeMeanStd,
  computePercentile,
  computeRiskRatios
} from "../src/core/metrics.js";
import { Exchange } from "../src/engine/exchange.js";
import { LimitOrderBook } from "../src/engine/order-book.js";
import { REGIME_PRESETS } from "../src/sim/regimes.js";
import { runHeadToHeadEpisode } from "../src/sim/tournament.js";

function limitOrder(
  traderId: string,
  clientOrderId: string,
  side: "BUY" | "SELL",
  priceTicks: number,
  qty: number
) {
  return { traderId, clientOrderId, side, type: "LIMIT" as const, priceTicks, qty };
}

function marketEvent(price = 10000): AgentMarketEvent {
  return {
    timestampTick: 0,
    snapshot: {
      seq: 0,
      timestampTick: 0,
      bestBidTicks: price - 1,
      bestAskTicks: price + 1,
      bestBidQty: 4,
      bestAskQty: 4,
      bids: [{ priceTicks: price - 1, totalQty: 4, orderCount: 1 }],
      asks: [{ priceTicks: price + 1, totalQty: 4, orderCount: 1 }]
    },
    recentTrades: [],
    topCancelCount: 0,
    limitAddCount: 1
  };
}

test("Problem 3: limit book processes a resting sell and market buy FIFO", () => {
  const book = new LimitOrderBook();

  const sell = book.submitOrder(limitOrder("maker", "sell-1", "SELL", 101, 5), 1);
  assert.equal(sell.status, "NEW");
  assert.equal(book.bestAskTicks(), 101);
  assert.equal(book.bestAskQty(), 5);

  const buy = book.submitOrder({
    traderId: "taker",
    clientOrderId: "buy-1",
    side: "BUY",
    type: "MARKET",
    priceTicks: 0,
    qty: 3
  }, 2);

  assert.equal(buy.status, "FILLED");
  assert.equal(buy.filledQty, 3);
  assert.equal(buy.fills[0]?.priceTicks, 101);
  assert.equal(book.bestAskQty(), 2);
  book.assertInvariants();
});

test("Problem 3: FIFO price-time priority fills older resting order first", () => {
  const book = new LimitOrderBook();
  book.submitOrder(limitOrder("maker-1", "sell-a", "SELL", 101, 2), 1);
  book.submitOrder(limitOrder("maker-2", "sell-b", "SELL", 101, 4), 1);

  const buy = book.submitOrder({
    traderId: "taker",
    clientOrderId: "buy-2",
    side: "BUY",
    type: "MARKET",
    priceTicks: 0,
    qty: 5
  }, 2);

  assert.deepEqual(buy.fills.map((fill) => fill.makerTraderId), ["maker-1", "maker-2"]);
  assert.deepEqual(buy.fills.map((fill) => fill.qty), [2, 3]);
  book.assertInvariants();
});

test("Problem 3: cancel removes quantity and level without corrupting the book", () => {
  const book = new LimitOrderBook();
  const ack = book.submitOrder(limitOrder("maker", "cancel-me", "BUY", 99, 7), 1);
  const result = book.cancelOrder(ack.orderId);

  assert.equal(result.cancelled, true);
  assert.equal(result.cancelledQty, 7);
  assert.equal(book.bestBidTicks(), null);
  assert.equal(book.activeOrderCount, 0);
  book.assertInvariants();
});

test("Problem 3: cancel-maker self-trade prevention cancels resting same-trader maker", () => {
  const book = new LimitOrderBook();
  book.submitOrder(limitOrder("trader-a", "resting-sell", "SELL", 101, 5), 1);

  const incoming = book.submitOrder({
    traderId: "trader-a",
    clientOrderId: "incoming-buy",
    side: "BUY",
    type: "MARKET",
    priceTicks: 0,
    qty: 5
  }, 2);

  assert.deepEqual(incoming.stpCancelledOrderIds.length, 1);
  assert.equal(incoming.fills.length, 0);
  assert.equal(book.bestAskTicks(), null);
  book.assertInvariants();
});

test("Problem 3: exchange conserves inventory and cash after a matched trade", () => {
  const exchange = new Exchange({ makerFeeBps: 0, takerFeeBps: 0 });
  exchange.registerTrader("maker", 10000);
  exchange.registerTrader("taker", 10000);

  exchange.submitOrder(limitOrder("maker", "sell", "SELL", 101, 3), 1);
  exchange.submitOrder({
    traderId: "taker",
    clientOrderId: "market-buy",
    side: "BUY",
    type: "MARKET",
    priceTicks: 0,
    qty: 3
  }, 2);

  assert.equal(exchange.getAccount("maker").inventory, -3);
  assert.equal(exchange.getAccount("taker").inventory, 3);
  exchange.assertConservation();
});

test("Problem 3: exchange applies fees exactly and records the fee pool", () => {
  const exchange = new Exchange({ makerFeeBps: 10, takerFeeBps: 20 });
  exchange.registerTrader("maker", 10000);
  exchange.registerTrader("taker", 10000);

  exchange.submitOrder(limitOrder("maker", "sell", "SELL", 100, 100), 1);
  exchange.submitOrder({
    traderId: "taker",
    clientOrderId: "buy",
    side: "BUY",
    type: "MARKET",
    priceTicks: 0,
    qty: 100
  }, 2);

  assert.equal(exchange.getFeePoolTicks(), 30);
  exchange.assertConservation();
});

test("Problem 3: quote reconciliation rejects crossed quotes", () => {
  const exchange = new Exchange();
  exchange.registerTrader("mm", 10000);
  assert.throws(
    () => exchange.reconcileTwoSidedQuotes("mm", {
      bid: { priceTicks: 101, qty: 2 },
      ask: { priceTicks: 100, qty: 2 }
    }, 1),
    /crossed quotes/
  );
});

test("Problem 3: quote reconciliation preserves matching resting quote priority", () => {
  const exchange = new Exchange();
  exchange.registerTrader("mm", 10000);
  const decision = {
    bid: { priceTicks: 99, qty: 4 },
    ask: { priceTicks: 101, qty: 4 }
  };

  exchange.reconcileTwoSidedQuotes("mm", decision, 1);
  const activeBefore = exchange.getActiveOrderIds("mm");
  assert.equal(activeBefore.length, 2);

  exchange.reconcileTwoSidedQuotes("mm", decision, 2);
  assert.deepEqual(exchange.getActiveOrderIds("mm"), activeBefore);
});

test("Problem 3: ring buffer wraps, sums, clears, and calculates percentiles", () => {
  const ring = new Float64RingBuffer(3);
  ring.push(1);
  ring.push(2);
  ring.push(3);
  assert.equal(ring.isFull, true);
  assert.equal(ring.mean(), 2);

  ring.push(4);
  assert.equal(ring.latest(), 4);
  assert.equal(ring.sum(), 9);
  assert.equal(ring.percentile(0.5), 3);

  ring.clear();
  assert.equal(ring.length, 0);
  assert.equal(ring.mean(), 0);
});

test("Problem 3: deterministic PRNG is reproducible", () => {
  const a = new DeterministicRng(42);
  const b = new DeterministicRng(42);
  assert.deepEqual(
    [a.next(), a.nextInt(1, 6), a.nextGaussian(), a.nextPoisson(3)],
    [b.next(), b.nextInt(1, 6), b.nextGaussian(), b.nextPoisson(3)]
  );
});

test("Problem 3: metrics calculate drawdown, percentiles, mean, and markout", () => {
  assert.equal(computePercentile([30, 10, 20], 0.5), 20);
  assert.equal(computeDrawdown([100, 90, 95, 70, 80]), 30);

  const meanStd = computeMeanStd([1, 2, 3, 4]);
  assert.equal(meanStd.mean, 2.5);

  const markout = computeAverageMarkout([
    { fillTimestampTick: 0, side: "BUY", fillPriceTicks: 100, qty: 2 },
    { fillTimestampTick: 0, side: "SELL", fillPriceTicks: 100, qty: 1 }
  ], [100, 102, 98], 1);
  assert.ok(markout.avgMarkoutTicks !== undefined);

  const ratios = computeRiskRatios([100, 101, 99, 102]);
  assert.ok(Number.isFinite(ratios.sharpe));
  assert.ok(Number.isFinite(ratios.sortino));
});

test("Problem 3: all market-maker agents return non-crossing quotes", () => {
  const event = marketEvent();
  const agents = [
    new AdversarialMarketMaker("mm-adversarial"),
    new StaticAvellanedaStoikovMM("mm-static"),
    new NaiveSymmetricMM("mm-naive")
  ];

  for (const agent of agents) {
    agent.reset();
    const decision = agent.decideQuotes(event, 0, 10000000);
    assert.ok(decision.bid === null || decision.ask === null || decision.bid.priceTicks < decision.ask.priceTicks);
  }
});

test("Problem 3: adverse market-maker remains reduce-only during cooldown", () => {
  const agent = new AdversarialMarketMaker("mm");
  agent.reset();
  const event = marketEvent();

  for (let i = 0; i < 100; i += 1) {
    agent.decideQuotes(event, 30, 9500000);
  }

  const decision = agent.decideQuotes(event, 30, 9400000);
  assert.ok(decision.bid === null);
  assert.ok(decision.reason === "DRAWDOWN_COOLDOWN" || decision.ask !== null);
});

test("Problem 3: all preset tournament episodes verify conservation", () => {
  for (const regime of REGIME_PRESETS) {
    const agents = [
      new AdversarialMarketMaker("mm-adversarial"),
      new StaticAvellanedaStoikovMM("mm-static-as"),
      new NaiveSymmetricMM("mm-naive")
    ];
    const result = runHeadToHeadEpisode(regime, agents, 42, {
      strictInvariantsEveryTick: true
    });
    assert.equal(result.conservationVerified, true);
    assert.equal(result.summaries.length, 3);
  }
});
