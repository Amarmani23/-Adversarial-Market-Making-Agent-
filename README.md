# Yubi Adversarial Market-Making Challenge

## One-command execution

From the repository root:

```bash
npm ci
npm start
```

This builds and runs the deterministic tournament across the four presets and five out-of-sample stress regimes. It writes:

- `artifacts/summary.json` — machine-readable evaluation report
- `artifacts/report.html` — visual tear-sheet

To build and run in Docker:

```bash
npm ci
npm test
docker build -t yubi-mm .
docker run --rm yubi-mm
```

## Other commands

```bash
npm run build       # Compile src/ into dist/
npm run typecheck   # Strict TypeScript validation
npm test            # Build test configuration and run Node test suite
npm run eval        # Full tournament and benchmark
npm run benchmark   # 100,000-event throughput benchmark
npm run tournament  # Same as eval; tournament alias
npm run stdio       # JSONL stdin/stdout agent protocol
```

## Architecture

- `src/engine/limit-order-book` implementation is in `src/engine/order-book.ts`: sorted price levels, FIFO linked queues, an order-ID map, IOC/MARKET/LIMIT matching, and cancel-maker STP.
- `src/engine/exchange.ts`: trader accounts, exact tick/lot accounting, fees, quote reconciliation, markouts, and conservation verification.
- `src/agent/adversarial-mm.ts`: Avellaneda–Stoikov reservation price and spread, dynamic VPIN risk aversion, spoof discounting, adverse-markout defense, inventory limits, and drawdown cooldown.
- `src/agent/estimators.ts`: EWMA volatility, volume-synchronized toxicity, spoof score, arrival intensity, microprice, and realized markouts.
- `src/sim/tournament.ts`: deterministic multi-agent episodes, adversarial flow, out-of-sample stress, performance aggregation, and latency benchmark.
- `src/sim/report.ts`: CLI and HTML reporting.

## Agent protocol

`npm run stdio` reads JSON Lines from stdin and writes a JSON response per message:

- `{"type":"RESET"}`
- `{"type":"FILL","timestampTick":10,"side":"BUY","priceTicks":10000,"qty":2,"role":"MAKER"}`
- `{"type":"QUOTE_REQUEST","event":{...},"inventory":0,"equityTicks":10000000}`

## Verification

The test suite covers matching and FIFO, cancellations, STP, fees, quote reconciliation, conservation, ring-buffer behavior, PRNG reproducibility, metrics, quote safety, and every preset tournament regime. The exchange validates uncrossed books, price ordering, level aggregates, order-map consistency, inventory conservation, and cash conservation.

##Screenshorts-report.html
<img width="1907" height="925" alt="image" src="https://github.com/user-attachments/assets/220e4515-bdbc-4a7e-bc32-c1a1c1d5b472" />
<img width="1646" height="840" alt="image" src="https://github.com/user-attachments/assets/866d19ad-a232-46d4-a120-615b44ec4d06" />

