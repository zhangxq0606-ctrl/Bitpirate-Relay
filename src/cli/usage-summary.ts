import { readFile } from "node:fs/promises";
import { defaultLedgerPath, type UsageLedgerEntry } from "../observability/logger.js";

export interface UsageTotals {
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  credit: number;
}

export interface UsageSummary extends UsageTotals {
  cacheHitRatio?: number;
  first?: string;
  last?: string;
  bySource: Record<string, UsageTotals>;
  byDay: Record<string, UsageTotals>;
}

export function summarizeLedger(lines: string[]): UsageSummary {
  const summary: UsageSummary = {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    credit: 0,
    bySource: {},
    byDay: {},
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: UsageLedgerEntry;
    try {
      entry = JSON.parse(trimmed) as UsageLedgerEntry;
    } catch {
      continue;
    }
    const input = entry.inputTokens ?? 0;
    const cached = entry.cachedInputTokens ?? 0;
    const output = entry.outputTokens ?? 0;
    const credit = entry.credit ?? 0;

    summary.requests += 1;
    summary.inputTokens += input;
    summary.cachedInputTokens += cached;
    summary.outputTokens += output;
    summary.credit = roundCredit(summary.credit + credit);

    const source = typeof entry.source === "string" ? entry.source : "unknown";
    const sourceTotals = summary.bySource[source] ??= { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, credit: 0 };
    sourceTotals.requests += 1;
    sourceTotals.inputTokens += input;
    sourceTotals.cachedInputTokens += cached;
    sourceTotals.outputTokens += output;
    sourceTotals.credit = roundCredit(sourceTotals.credit + credit);

    const day = typeof entry.timestamp === "string" && entry.timestamp.length >= 10 ? entry.timestamp.slice(0, 10) : "unknown";
    const dayTotals = summary.byDay[day] ??= { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, credit: 0 };
    dayTotals.requests += 1;
    dayTotals.inputTokens += input;
    dayTotals.cachedInputTokens += cached;
    dayTotals.outputTokens += output;
    dayTotals.credit = roundCredit(dayTotals.credit + credit);

    if (typeof entry.timestamp === "string") {
      if (summary.first === undefined || entry.timestamp < summary.first) summary.first = entry.timestamp;
      if (summary.last === undefined || entry.timestamp > summary.last) summary.last = entry.timestamp;
    }
  }
  if (summary.inputTokens > 0) {
    summary.cacheHitRatio = Math.round((summary.cachedInputTokens / summary.inputTokens) * 10_000) / 10_000;
  }
  return summary;
}

function roundCredit(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export async function runUsageSummary(ledgerPath = defaultLedgerPath()): Promise<number> {
  let content: string;
  try {
    content = await readFile(ledgerPath, "utf8");
  } catch {
    console.error(`Usage ledger not found yet: ${ledgerPath}`);
    console.error("It is created by the first successful chat request through bpr.");
    return 1;
  }
  const summary = summarizeLedger(content.split("\n"));
  if (summary.requests === 0) {
    console.log(`Usage ledger is empty: ${ledgerPath}`);
    return 0;
  }
  const pct = summary.cacheHitRatio === undefined ? "n/a" : `${(summary.cacheHitRatio * 100).toFixed(1)}%`;
  console.log(`Ledger: ${ledgerPath}`);
  console.log(`Range:  ${summary.first ?? "unknown"} -> ${summary.last ?? "unknown"}`);
  console.log(`Total:  ${summary.requests} req | in ${summary.inputTokens.toLocaleString()} | cached ${summary.cachedInputTokens.toLocaleString()} (${pct}) | out ${summary.outputTokens.toLocaleString()} | credit ${summary.credit}`);
  console.log("\nBy account slot:");
  for (const [source, totals] of Object.entries(summary.bySource).sort(([a], [b]) => a.localeCompare(b))) {
    const ratio = totals.inputTokens > 0 ? `${((totals.cachedInputTokens / totals.inputTokens) * 100).toFixed(1)}%` : "n/a";
    console.log(`  ${source}: ${totals.requests} req | in ${totals.inputTokens.toLocaleString()} | cached ${ratio} | out ${totals.outputTokens.toLocaleString()} | credit ${totals.credit}`);
  }
  console.log("\nBy day:");
  for (const [day, totals] of Object.entries(summary.byDay).sort(([a], [b]) => a.localeCompare(b))) {
    const ratio = totals.inputTokens > 0 ? `${((totals.cachedInputTokens / totals.inputTokens) * 100).toFixed(1)}%` : "n/a";
    console.log(`  ${day}: ${totals.requests} req | in ${totals.inputTokens.toLocaleString()} | cached ${ratio} | out ${totals.outputTokens.toLocaleString()} | credit ${totals.credit}`);
  }
  return 0;
}
