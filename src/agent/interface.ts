import { BookSnapshot, Fill, Side } from "../core/types.js";
import { QuoteDecision } from "../engine/exchange.js";

export interface AgentMarketEvent {
  readonly timestampTick: number;
  readonly snapshot: BookSnapshot;
  readonly recentTrades: readonly Fill[];
  /** Number of cancellations observed at/near top-of-book in the current tick. */
  readonly topCancelCount: number;
  /** Number of new limit additions observed in the current tick. */
  readonly limitAddCount: number;
}

export interface AgentFillEvent {
  readonly timestampTick: number;
  readonly side: Side;
  readonly priceTicks: number;
  readonly qty: number;
  readonly role: "MAKER" | "TAKER";
}

export interface MarketMakerAgent {
  readonly traderId: string;
  readonly name: string;
  onFill(fill: AgentFillEvent): void;
  decideQuotes(event: AgentMarketEvent, inventory: number, equityTicks: number): QuoteDecision;
  reset(): void;
}
