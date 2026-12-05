import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { AdversarialMarketMaker } from "./agent/adversarial-mm.js";
import { AgentMarketEvent } from "./agent/interface.js";
import { formatCliReport, renderHtmlTearSheet } from "./sim/report.js";
import { runFullEvaluation, runThroughputBenchmark } from "./sim/tournament.js";

function main(): void {
  const mode = process.argv[2] ?? "eval";

  if (mode === "eval" || mode === "tournament") {
    const report = runFullEvaluation([42, 101, 2026]);
    console.log(formatCliReport(report));

    const outDir = path.resolve(process.cwd(), "artifacts");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(report, null, 2), "utf8");
    fs.writeFileSync(path.join(outDir, "report.html"), renderHtmlTearSheet(report), "utf8");
    console.log(`\nArtifacts written: ${path.join(outDir, "summary.json")} and ${path.join(outDir, "report.html")}`);
    return;
  }

  if (mode === "benchmark") {
    const bench = runThroughputBenchmark(100_000);
    console.log(JSON.stringify(bench, null, 2));
    return;
  }

  if (mode === "stdio") {
    runStdioProtocolAdapter();
    return;
  }

  console.error(`Unknown mode: ${mode}. Expected one of: eval, tournament, benchmark, stdio`);
  process.exitCode = 1;
}

/**
 * JSONL stdin/stdout tournament adapter:
 * Reads market events / fill notifications line-by-line and emits QuoteDecision JSON lines.
 */
function runStdioProtocolAdapter(): void {
  const agent = new AdversarialMarketMaker("mm-live");
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed) as
        | { type: "RESET" }
        | {
            type: "FILL";
            timestampTick: number;
            side: "BUY" | "SELL";
            priceTicks: number;
            qty: number;
            role: "MAKER" | "TAKER";
          }
        | {
            type: "QUOTE_REQUEST";
            event: AgentMarketEvent;
            inventory: number;
            equityTicks: number;
          };

      if (msg.type === "RESET") {
        agent.reset();
        process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
      } else if (msg.type === "FILL") {
        agent.onFill({
          timestampTick: msg.timestampTick,
          side: msg.side,
          priceTicks: msg.priceTicks,
          qty: msg.qty,
          role: msg.role
        });
      } else if (msg.type === "QUOTE_REQUEST") {
        const decision = agent.decideQuotes(msg.event, msg.inventory, msg.equityTicks);
        process.stdout.write(`${JSON.stringify(decision)}\n`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    }
  });
}

main();
