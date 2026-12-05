import {
  InformedSniper,
  NoiseTrader,
  SpooferTrader,
  StepFlowStats,
  ToxicSweeper
} from "../adversaries/traders.js";
import { AdversarialMarketMaker } from "../agent/adversarial-mm.js";
import { NaiveSymmetricMM, StaticAvellanedaStoikovMM } from "../agent/baselines.js";
import { AgentMarketEvent, MarketMakerAgent } from "../agent/interface.js";
import { computePercentile } from "../core/metrics.js";
import { DeterministicRng } from "../core/prng.js";
import { AgentPerformanceSummary, Fill } from "../core/types.js";
import { Exchange } from "../engine/exchange.js";
import { generateOutOfSampleRegime, MarketRegimeSpec, REGIME_PRESETS } from "./regimes.js";

export interface LatencyStatsUs {
  readonly count: number;
  readonly p50Us: number;
  readonly p95Us: number;
  readonly p99Us: number;
  readonly maxUs: number;
}

export interface RegimeRunResult {
  readonly regime: MarketRegimeSpec;
  readonly seed: number;
  readonly finalFairTicks: number;
  readonly summaries: readonly AgentPerformanceSummary[];
  readonly equityCurves: Readonly<Record<string, readonly number[]>>;
  readonly inventoryCurves: Readonly<Record<string, readonly number[]>>;
  readonly latenciesUs: Readonly<Record<string, LatencyStatsUs>>;
  readonly midSeries: readonly number[];
  readonly conservationVerified: boolean;
}

export interface EvaluationReport {
  readonly generatedAtIso: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly seeds: readonly number[];
  readonly headToHeadRuns: readonly RegimeRunResult[];
  readonly outOfSampleRuns: readonly RegimeRunResult[];
  readonly throughputBenchmark: {
    readonly totalEvents: number;
    readonly elapsedMs: number;
    readonly eventsPerSec: number;
    readonly agentDecisionLatencyUs: LatencyStatsUs;
  };
}

export function runHeadToHeadEpisode(
  regime: MarketRegimeSpec,
  agents: readonly MarketMakerAgent[],
  seed: number,
  options: { strictInvariantsEveryTick?: boolean } = {}
): RegimeRunResult {
  const rng = new DeterministicRng(seed);
  const exchange = new Exchange({ makerFeeBps: 0, takerFeeBps: 0 });
  const initialCash = 10_000_000;

  const agentById = new Map<string, MarketMakerAgent>();
  const decisionLatenciesUs = new Map<string, number[]>();

  for (const agent of agents) {
    agent.reset();
    exchange.registerTrader(agent.traderId, initialCash);
    agentById.set(agent.traderId, agent);
    decisionLatenciesUs.set(agent.traderId, []);
  }

  const noise = new NoiseTrader("flow-noise", regime.noiseRate, 3);
  const sniper = new InformedSniper("flow-sniper", regime.sniperProb, regime.sniperMinEdge, 6);
  const sweeper = new ToxicSweeper("flow-sweeper", regime.sweepTriggerProb, 5);
  const spoofer = new SpooferTrader("flow-spoofer", regime.spoofProb, 30);

  exchange.registerTrader(noise.traderId, initialCash);
  exchange.registerTrader(sniper.traderId, initialCash);
  exchange.registerTrader(sweeper.traderId, initialCash);
  exchange.registerTrader(spoofer.traderId, initialCash);

  let latentFair = regime.initialFairTicks;
  let lastTrades: Fill[] = [];
  let lastFlowStats: StepFlowStats = { topCancelCount: 0, limitAddCount: 0 };

  const notifyFills = (fills: readonly Fill[]) => {
    for (let i = 0; i < fills.length; i += 1) {
      const f = fills[i]!;
      lastTrades.push(f);
      const makerAgent = agentById.get(f.makerTraderId);
      if (makerAgent) {
        makerAgent.onFill({
          timestampTick: f.timestampTick,
          side: f.takerSide === "BUY" ? "SELL" : "BUY",
          priceTicks: f.priceTicks,
          qty: f.qty,
          role: "MAKER"
        });
      }
      const takerAgent = agentById.get(f.takerTraderId);
      if (takerAgent) {
        takerAgent.onFill({
          timestampTick: f.timestampTick,
          side: f.takerSide,
          priceTicks: f.priceTicks,
          qty: f.qty,
          role: "TAKER"
        });
      }
    }
  };

  // Seed initial passive book depth before tick 0
  noise.step(exchange, rng, latentFair, 0, lastFlowStats);

  for (let tick = 0; tick < regime.ticks; tick += 1) {
    // Evolve latent fundamental value
    let jump = 0;
    if (rng.next() < regime.jumpProb) {
      const dir = rng.next() < 0.5 ? -1 : 1;
      jump = dir * regime.jumpSizeTicks * (0.6 + rng.next());
    }
    let crashShock = 0;
    if (regime.flashCrashAtTick !== undefined && tick === regime.flashCrashAtTick) {
      crashShock = regime.flashCrashMagnitudeTicks ?? -40;
    } else if (
      regime.flashCrashAtTick !== undefined &&
      tick > regime.flashCrashAtTick &&
      tick <= regime.flashCrashAtTick + 40
    ) {
      // Volatile partial rebound
      crashShock = 0.55;
    }

    const driftHint = sweeper.activeDirection * 0.25;
    latentFair = Math.max(
      100,
      latentFair + rng.nextGaussian() * regime.fairVolTicks + jump + crashShock + driftHint
    );

    const snap = exchange.snapshot(tick, 5);
    const event: AgentMarketEvent = {
      timestampTick: tick,
      snapshot: snap,
      recentTrades: lastTrades,
      topCancelCount: lastFlowStats.topCancelCount,
      limitAddCount: lastFlowStats.limitAddCount
    };

    const tickTrades: Fill[] = [];
    const currentMark = exchange.book.midPriceTicks() ?? latentFair;

    // Rotate submission order each tick to eliminate priority bias across competing MMs
    const startOffset = agents.length > 0 ? tick % agents.length : 0;
    for (let i = 0; i < agents.length; i += 1) {
      const agent = agents[(startOffset + i) % agents.length]!;
      const acc = exchange.getAccount(agent.traderId);
      const equity = acc.cashTicks + acc.inventory * currentMark;

      const t0 = process.hrtime.bigint();
      const decision = agent.decideQuotes(event, acc.inventory, equity);
      const elapsedNs = Number(process.hrtime.bigint() - t0);
      decisionLatenciesUs.get(agent.traderId)!.push(elapsedNs / 1000);

      const acks = exchange.reconcileTwoSidedQuotes(agent.traderId, decision, tick);
      for (const ack of acks) {
        if (ack.fills.length > 0) {
          for (const f of ack.fills) tickTrades.push(f);
        }
      }
    }

    // Adversaries & organic flow step
    const stepStats: StepFlowStats = { topCancelCount: 0, limitAddCount: 0 };

    const origSubmit = exchange.submitOrder.bind(exchange);
    const trackedFills: Fill[] = [];
    // Collect fills cleanly by intercepting via exchange wrapper isn't needed;
    // instead exchange telemetry tracks fills, and we capture fills via a lightweight hook or check.
    // Let's keep it explicit: run flow steps and read new fills from our tick collector.
    void origSubmit;
    void trackedFills;

    const seqBeforeFlow = exchange.book.sequence;
    void seqBeforeFlow;

    // Step noise, spoofer, sniper, sweeper
    noise.step(exchange, rng, latentFair, tick, stepStats);
    spoofer.step(exchange, rng, latentFair, tick, stepStats);
    sniper.step(exchange, rng, latentFair, tick);
    sweeper.step(exchange, rng, tick, (jump === 0 ? 0 : jump > 0 ? 1 : -1));

    // Deliver any fills that occurred during the flow step to MMs
    // Note: Exchange stores all fills per trader in telemetry.markouts; read newly added ones!
    for (const agent of agents) {
      const tel = exchange.getTelemetry(agent.traderId);
      // Look backward at markouts stamped with current tick
      for (let m = tel.markouts.length - 1; m >= 0; m -= 1) {
        const rec = tel.markouts[m]!;
        if (rec.fillTimestampTick < tick) break;
        agent.onFill({
          timestampTick: rec.fillTimestampTick,
          side: rec.side,
          priceTicks: rec.fillPriceTicks,
          qty: rec.qty,
          role: "MAKER"
        });
      }
    }

    // Also notify MMs of any fills that happened during MM quote reconciliation
    notifyFills(tickTrades);

    // Record recent trades for next tick's VPIN/arrival rate estimation
    const nextRecentTrades: Fill[] = [...tickTrades];
    // Reconstruct tick's flow volume from markouts stamped this tick across flow traders
    for (const flowId of [noise.traderId, sniper.traderId, sweeper.traderId, spoofer.traderId]) {
      const tel = exchange.getTelemetry(flowId);
      for (let m = tel.markouts.length - 1; m >= 0; m -= 1) {
        const rec = tel.markouts[m]!;
        if (rec.fillTimestampTick < tick) break;
        nextRecentTrades.push({
          fillId: 0,
          seq: 0,
          timestampTick: tick,
          priceTicks: rec.fillPriceTicks,
          qty: rec.qty,
          makerOrderId: 0,
          makerClientOrderId: "",
          makerTraderId: "",
          takerOrderId: 0,
          takerClientOrderId: "",
          takerTraderId: flowId,
          takerSide: rec.side
        });
      }
    }

    lastTrades = nextRecentTrades;
    lastFlowStats = stepStats;

    exchange.recordTickMark(tick, latentFair);
    if (options.strictInvariantsEveryTick) {
      exchange.assertConservation();
    }
  }

  exchange.assertConservation();

  const finalMark = Math.round(latentFair);
  const summaries: AgentPerformanceSummary[] = [];
  const equityCurves: Record<string, readonly number[]> = {};
  const inventoryCurves: Record<string, readonly number[]> = {};
  const latenciesUs: Record<string, LatencyStatsUs> = {};

  for (const agent of agents) {
    summaries.push(exchange.getSummary(agent.traderId, finalMark));
    const tel = exchange.getTelemetry(agent.traderId);
    equityCurves[agent.traderId] = tel.equityTicks;
    inventoryCurves[agent.traderId] = tel.inventories;
    const lats = decisionLatenciesUs.get(agent.traderId)!;
    latenciesUs[agent.traderId] = summarizeLatencies(lats);
  }

  return {
    regime,
    seed,
    finalFairTicks: finalMark,
    summaries,
    equityCurves,
    inventoryCurves,
    latenciesUs,
    midSeries: exchange.getMidSeries(),
    conservationVerified: true
  };
}

export function runThroughputBenchmark(totalEvents = 100_000): {
  totalEvents: number;
  elapsedMs: number;
  eventsPerSec: number;
  agentDecisionLatencyUs: LatencyStatsUs;
} {
  const rng = new DeterministicRng(1337);
  const exchange = new Exchange();
  const agent = new AdversarialMarketMaker("mm-bench");
  exchange.registerTrader(agent.traderId, 10_000_000);
  exchange.registerTrader("taker-bench", 10_000_000);

  const lats: number[] = [];
  let fair = 10_000;
  let seq = 0;

  const tStart = process.hrtime.bigint();
  const steps = Math.floor(totalEvents / 4); // ~4 LOB/agent ops per step

  for (let tick = 0; tick < steps; tick += 1) {
    fair += rng.nextGaussian() * 0.8;
    const snap = exchange.snapshot(tick, 5);
    const event: AgentMarketEvent = {
      timestampTick: tick,
      snapshot: snap,
      recentTrades: [],
      topCancelCount: 0,
      limitAddCount: 1
    };

    const t0 = process.hrtime.bigint();
    const decision = agent.decideQuotes(event, exchange.getAccount(agent.traderId).inventory, 10_000_000);
    lats.push(Number(process.hrtime.bigint() - t0) / 1000);

    exchange.reconcileTwoSidedQuotes(agent.traderId, decision, tick);

    // 1 market taker order per step
    const side = rng.next() < 0.5 ? "BUY" : "SELL";
    exchange.submitOrder(
      {
        clientOrderId: `b-${++seq}`,
        traderId: "taker-bench",
        side,
        type: "MARKET",
        priceTicks: 0,
        qty: 1
      },
      tick
    );
  }

  const elapsedMs = Number(process.hrtime.bigint() - tStart) / 1_000_000;
  exchange.assertConservation();

  return {
    totalEvents: steps * 4,
    elapsedMs,
    eventsPerSec: (steps * 4) / (elapsedMs / 1000),
    agentDecisionLatencyUs: summarizeLatencies(lats)
  };
}

export function runFullEvaluation(seeds: readonly number[] = [42, 101, 2026]): EvaluationReport {
  const headToHeadRuns: RegimeRunResult[] = [];
  const outOfSampleRuns: RegimeRunResult[] = [];

  for (const preset of REGIME_PRESETS) {
    for (const seed of seeds) {
      const agents: MarketMakerAgent[] = [
        new AdversarialMarketMaker("mm-adversarial"),
        new StaticAvellanedaStoikovMM("mm-static-as"),
        new NaiveSymmetricMM("mm-naive")
      ];
      headToHeadRuns.push(runHeadToHeadEpisode(preset, agents, seed));
    }
  }

  for (let i = 1; i <= 5; i += 1) {
    const oosSpec = generateOutOfSampleRegime(9001, i);
    const agents: MarketMakerAgent[] = [
      new AdversarialMarketMaker("mm-adversarial"),
      new StaticAvellanedaStoikovMM("mm-static-as"),
      new NaiveSymmetricMM("mm-naive")
    ];
    outOfSampleRuns.push(runHeadToHeadEpisode(oosSpec, agents, 7000 + i));
  }

  const throughputBenchmark = runThroughputBenchmark(100_000);

  return {
    generatedAtIso: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    seeds,
    headToHeadRuns,
    outOfSampleRuns,
    throughputBenchmark
  };
}

function summarizeLatencies(samplesUs: readonly number[]): LatencyStatsUs {
  if (samplesUs.length === 0) {
    return { count: 0, p50Us: 0, p95Us: 0, p99Us: 0, maxUs: 0 };
  }
  const sorted = [...samplesUs].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Us: computePercentile(sorted, 0.5),
    p95Us: computePercentile(sorted, 0.95),
    p99Us: computePercentile(sorted, 0.99),
    maxUs: sorted[sorted.length - 1]!
  };
}
