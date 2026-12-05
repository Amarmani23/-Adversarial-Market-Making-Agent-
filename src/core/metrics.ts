export interface EquityPoint {
  readonly timestampTick: number;
  readonly equityTicks: number;
  readonly inventory: number;
}

export interface MarkoutRecord {
  readonly fillTimestampTick: number;
  readonly side: "BUY" | "SELL";
  readonly fillPriceTicks: number;
  readonly qty: number;
}

export interface AgentPerformanceSummary {
  readonly traderId: string;
  readonly finalCashTicks: number;
  readonly finalInventory: number;
  readonly finalMarkTicks: number;
  readonly netPnlTicks: number;
  readonly returnOnCapitalBps: number;
  readonly sharpeAnnualized: number;
  readonly sortinoAnnualized: number;
  readonly maxDrawdownTicks: number;
  readonly maxAbsInventory: number;
  readonly inventoryStdDev: number;
  readonly totalVolumeLots: number;
  readonly makerSharePct: number;
  readonly fillCount: number;
  readonly avgMarkout1Tick: number;
  readonly avgMarkout5Ticks: number;
  readonly avgMarkout20Ticks: number;
  readonly adverseSelectionRatio: number;
}

export function computePercentile(sortedOrUnsorted: readonly number[], p: number): number {
  if (sortedOrUnsorted.length === 0) return 0;
  const arr = [...sortedOrUnsorted].sort((a, b) => a - b);
  const clamped = Math.min(1, Math.max(0, p));
  const pos = clamped * (arr.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return arr[lo]!;
  return arr[lo]! * (hi - pos) + arr[hi]! * (pos - lo);
}

export function computeDrawdown(equitySeries: readonly number[]): number {
  if (equitySeries.length === 0) return 0;
  let peak = equitySeries[0]!;
  let maxDd = 0;
  for (let i = 1; i < equitySeries.length; i += 1) {
    const val = equitySeries[i]!;
    if (val > peak) {
      peak = val;
    } else {
      const dd = peak - val;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

export function computeMeanStd(values: readonly number[]): { mean: number; stdDev: number } {
  if (values.length === 0) return { mean: 0, stdDev: 0 };
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i]!;
  }
  const mean = sum / values.length;
  if (values.length < 2) return { mean, stdDev: 0 };
  let sq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const d = values[i]! - mean;
    sq += d * d;
  }
  return { mean, stdDev: Math.sqrt(sq / (values.length - 1)) };
}

/**
 * Computes Sharpe & Sortino from step-by-step equity differences.
 * Uses sqrt(stepsPerYear) scaling; defaults to 252 * 1000 intraday steps when comparing agents uniformly.
 */
export function computeRiskRatios(
  equitySeries: readonly number[],
  annualizationFactor = Math.sqrt(252_000)
): { sharpe: number; sortino: number } {
  if (equitySeries.length < 3) return { sharpe: 0, sortino: 0 };
  const diffs: number[] = [];
  for (let i = 1; i < equitySeries.length; i += 1) {
    diffs.push(equitySeries[i]! - equitySeries[i - 1]!);
  }
  const { mean, stdDev } = computeMeanStd(diffs);
  const sharpe = stdDev > 1e-12 ? (mean / stdDev) * annualizationFactor : 0;

  let downsideSq = 0;
  let negCount = 0;
  for (let i = 0; i < diffs.length; i += 1) {
    const d = diffs[i]!;
    if (d < 0) {
      downsideSq += d * d;
      negCount += 1;
    }
  }
  const downsideDev = negCount > 0 ? Math.sqrt(downsideSq / diffs.length) : 0;
  const sortino = downsideDev > 1e-12 ? (mean / downsideDev) * annualizationFactor : sharpe;
  return { sharpe, sortino };
}

/**
 * Volume-weighted markout at horizon h ticks:
 *   sign * (markPrice[t + h] - fillPrice)
 * where sign = +1 for BUY (maker bought), -1 for SELL (maker sold).
 * Negative markout indicates adverse selection (price moved against the maker right after fill).
 */
export function computeAverageMarkout(
  records: readonly MarkoutRecord[],
  midByTick: readonly number[],
  horizonTicks: number
): { avgMarkoutTicks: number; negativeFraction: number } {
  if (records.length === 0 || midByTick.length === 0) {
    return { avgMarkoutTicks: 0, negativeFraction: 0 };
  }
  let weightedSum = 0;
  let totalQty = 0;
  let negQty = 0;

  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    const targetIdx = Math.min(midByTick.length - 1, r.fillTimestampTick + horizonTicks);
    const futureMid = midByTick[targetIdx]!;
    const sign = r.side === "BUY" ? 1 : -1;
    const markout = sign * (futureMid - r.fillPriceTicks);
    weightedSum += markout * r.qty;
    totalQty += r.qty;
    if (markout < 0) negQty += r.qty;
  }

  return {
    avgMarkoutTicks: totalQty > 0 ? weightedSum / totalQty : 0,
    negativeFraction: totalQty > 0 ? negQty / totalQty : 0
  };
}
