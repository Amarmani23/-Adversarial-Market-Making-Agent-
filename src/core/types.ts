export type Side = "BUY" | "SELL";
export type OrderType = "LIMIT" | "MARKET" | "IOC";
export type OrderStatus = "NEW" | "PARTIAL" | "FILLED" | "CANCELLED" | "REJECTED";

export interface OrderRequest {
  readonly clientOrderId: string;
  readonly traderId: string;
  readonly side: Side;
  readonly type: OrderType;
  /** Integer price in ticks (required for LIMIT and IOC; ignored for MARKET). */
  readonly priceTicks: number;
  /** Integer quantity in lots (must be > 0). */
  readonly qty: number;
}

export interface RestingOrder {
  readonly orderId: number;
  readonly clientOrderId: string;
  readonly traderId: string;
  readonly side: Side;
  readonly priceTicks: number;
  readonly originalQty: number;
  remainingQty: number;
  readonly seq: number;
  readonly timestampTick: number;
}

export interface Fill {
  readonly fillId: number;
  readonly seq: number;
  readonly timestampTick: number;
  readonly priceTicks: number;
  readonly qty: number;
  readonly makerOrderId: number;
  readonly makerClientOrderId: string;
  readonly makerTraderId: string;
  readonly takerOrderId: number;
  readonly takerClientOrderId: string;
  readonly takerTraderId: string;
  readonly takerSide: Side;
}

export interface OrderAck {
  readonly orderId: number;
  readonly clientOrderId: string;
  readonly status: OrderStatus;
  readonly filledQty: number;
  readonly remainingQty: number;
  readonly fills: readonly Fill[];
  readonly rejectReason?: string;
}

export interface CancelResult {
  readonly orderId: number;
  readonly cancelled: boolean;
  readonly cancelledQty: number;
  readonly reason?: string;
}

export interface L2Level {
  readonly priceTicks: number;
  readonly totalQty: number;
  readonly orderCount: number;
}

export interface BookSnapshot {
  readonly seq: number;
  readonly timestampTick: number;
  readonly bestBidTicks: number | null;
  readonly bestAskTicks: number | null;
  readonly bestBidQty: number;
  readonly bestAskQty: number;
  readonly bids: readonly L2Level[];
  readonly asks: readonly L2Level[];
}

export interface AccountState {
  readonly traderId: string;
  readonly initialCashTicks: number;
  cashTicks: number;
  inventory: number;
  totalVolumeLots: number;
  makerVolumeLots: number;
  takerVolumeLots: number;
  fillCount: number;
}

export interface MarkoutRecord {
  readonly fillTimestampTick: number;
  readonly side: Side;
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

export function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer, got ${String(value)}`);
  }
}

export function assertSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer, got ${String(value)}`);
  }
}

export function oppositeSide(side: Side): Side {
  return side === "BUY" ? "SELL" : "BUY";
}
