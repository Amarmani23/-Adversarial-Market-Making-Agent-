# Problem 3 - Adversarial Market-Making Agent

**Candidate Name:** Amarmani Yadav
**Institution & Roll Identifier:** [Vit Bhopal University | 23BCE11179]  
**GitHub Repository Link:** https://github.com/Amarmani23/-Adversarial-Market-Making-Agent-  
**Target Commit Hash:** 5c5fe110e6d72cac66f00e852ecfe2d7e0f223a1

## 1. Problem Definition

The task is to build an automated market maker that submits passive two-sided quotes, manages inventory and drawdown, handles exchange invariants, and remains profitable and resilient when informed traders, spoofers, sweeps, and volatile jumps are present.

## 2. Solution Approach

1. Maintain a deterministic price-time-priority limit-order book with exact integer prices and quantities.
2. Generate quotes with an Avellaneda–Stoikov reservation price and optimal-spread structure.
3. Estimate EWMA return volatility, order imbalance, spoof activity, VPIN-style toxicity, arrival intensity, and realized maker markouts.
4. Increase risk aversion and widen quotes under toxic flow; widen asymmetrically when directional toxicity or adverse markouts predict losses.
5. Reduce quote sizes as inventory grows and suppress the accumulating-side quote at the hard inventory boundary.
6. Enter a reduce-only drawdown cooldown after a configured equity drawdown threshold.
7. Reconcile quotes to preserve queue priority and cancel stale or mismatched resting orders.

Key trade-off: the defensive configuration prefers controlled inventory and lower adverse-selection exposure over aggressive volume. Passive quoting sacrifices short-term turnover for a lower drawdown and bounded inventory.

## 3. User Interface Design

The primary interface is a deterministic CLI/JSON report. `npm start` prints tournament aggregates, while `artifacts/report.html` presents tables and equity/inventory charts. `npm run stdio` provides JSONL integration for external engines.

## 4. System Architecture and Technical Formulation

The market maker estimates a microprice using the top three depth levels, discounting imbalance trust under spoof activity. It updates EWMA variance and volume-synchronized buy/sell imbalance buckets. Its quote logic uses a reservation price

`r = fair - inventory × gamma_eff × sigma² × tau`

and an inventory/toxicity-adjusted spread. The engine uses sorted price arrays plus doubly linked FIFO queues and an order-ID map, providing efficient level operations and O(1) cancellation.

## 5. Invariants, Concurrency, and Edge Conditions

The exchange guarantees uncrossed books, FIFO level organization, exact order-map references, cash/inventory conservation, and non-negative remaining quantities. The test suite covers matching, cancellation, partial fills, STP, fee rounding, quote crossing, ring-buffer wraparound, PRNG reproducibility, and four full adversarial regimes. The submission-mode code is deterministic and state is held per agent/exchange instance; no shared mutable state is used across episodes.

## 6. Empirical Benchmarks

Validation environment: Node.js v24.12.0 on Windows x64. The latest evaluation reported approximately 936k events/sec and p50/p99 decision latency of approximately 0.50 µs/1.30 µs. The adversarial agent had a lower mean maximum inventory and lower aggregate maximum drawdown than the naive baseline in the recorded head-to-head run. The suite contains 14 passing tests. Baselines and assumptions are documented in the deterministic regime presets and zero-fee benchmark configuration.

## 7. Trade-Off and Scalability Limits

Integer arithmetic avoids floating-point accounting drift. Linked queues and ring buffers minimize allocation on hot paths, but account telemetry and markout reconstruction add memory proportional to episode length. At 10× throughput, the most likely bottlenecks are telemetry arrays and sequential per-trader quote reconciliation. Remediation would add batched telemetry, bounded event queues, preallocated capacity, and snapshot/versioned LOB views.

## 8. AI Assistance Audit Log

Tool: GitHub Copilot/MAI Code 2 Flash. One AI-generated implementation omitted the missing adversary exports and performance types, which surfaced as TypeScript `TS2305` diagnostics. It was corrected by implementing the public interfaces and adversary classes. Another generated cancellation change left the level aggregate quantity stale; strict invariant tests identified `walkedQty != levelQty`, and the fix correctly subtracted the cancelled quantity through `unlinkNode` accounting and level removal.
