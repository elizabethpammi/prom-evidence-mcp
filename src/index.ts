#!/usr/bin/env node
/**
 * prom-evidence-mcp
 *
 * An evidence-first Prometheus MCP server.
 *
 * Design rule: an agent reading production telemetry must never present a
 * conclusion without the receipts. Every tool response here carries an
 * `evidence` block with the exact query, the time window, how many series
 * and samples came back, and explicit warnings when the data is empty,
 * truncated, or too thin to support a confident claim.
 *
 * Born from years of production incident response: the most dangerous
 * failure mode of an agent on telemetry is not a wrong query, it is a
 * confident root cause built on partial data that sends the on call
 * engineer down the wrong path.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const PROMETHEUS_URL = (process.env.PROMETHEUS_URL ?? "").replace(/\/+$/, "");
if (!PROMETHEUS_URL) {
  console.error("PROMETHEUS_URL environment variable is required, e.g. https://prometheus.example.com");
  process.exit(1);
}

const TIMEOUT_MS = Number(process.env.PROM_TIMEOUT_MS ?? 15_000);
/** Series count above which we warn that the agent is likely missing context. */
const MAX_SERIES_BEFORE_WARN = Number(process.env.PROM_MAX_SERIES ?? 200);
/** Range samples per series below which we warn that trends are unreliable. */
const MIN_RANGE_SAMPLES = Number(process.env.PROM_MIN_RANGE_SAMPLES ?? 5);

interface Evidence {
  query: string;
  endpoint: string;
  executed_at: string;
  window?: { start: string; end: string; step: string };
  duration_ms: number;
  series_returned: number;
  total_samples: number;
  warnings: string[];
}

interface PromResponse {
  status: "success" | "error";
  data?: { resultType: string; result: unknown[] };
  error?: string;
  errorType?: string;
  warnings?: string[];
}

async function promGet(path: string, params: Record<string, string>): Promise<{ body: PromResponse; duration_ms: number }> {
  const url = new URL(PROMETHEUS_URL + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const started = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const duration_ms = Date.now() - started;
  if (!res.ok && res.status !== 400 && res.status !== 422) {
    throw new Error(`Prometheus returned HTTP ${res.status} for ${path}`);
  }
  const body = (await res.json()) as PromResponse;
  return { body, duration_ms };
}

function countSamples(resultType: string, result: unknown[]): { series: number; samples: number } {
  const series = result.length;
  let samples = 0;
  if (resultType === "matrix") {
    for (const s of result as Array<{ values?: unknown[] }>) samples += s.values?.length ?? 0;
  } else {
    samples = series; // vector/scalar: one sample per entry
  }
  return { series, samples };
}

function buildEvidence(
  query: string,
  path: string,
  duration_ms: number,
  body: PromResponse,
  window?: { start: string; end: string; step: string }
): Evidence {
  const warnings: string[] = [];
  const resultType = body.data?.resultType ?? "none";
  const result = body.data?.result ?? [];
  const { series, samples } = countSamples(resultType, result);

  if (body.status === "error") {
    warnings.push(`Prometheus rejected the query (${body.errorType ?? "error"}): ${body.error ?? "unknown"}. Do not draw conclusions from this response.`);
  }
  if (body.warnings?.length) {
    warnings.push(...body.warnings.map((w) => `Prometheus server warning: ${w}`));
  }
  if (body.status === "success" && series === 0) {
    warnings.push("Query returned NO data. Absence of data is not evidence of absence: the metric may not exist, the selector may be wrong, or the target may be down. Verify the metric name with list_metrics before concluding anything.");
  }
  if (series > MAX_SERIES_BEFORE_WARN) {
    warnings.push(`Query returned ${series} series. High cardinality results are easy to misread in aggregate; consider narrowing the selector or aggregating explicitly.`);
  }
  if (window && series > 0 && samples / series < MIN_RANGE_SAMPLES) {
    warnings.push(`Only ~${Math.round(samples / series)} samples per series in this window. Trends and rates computed on this few points are unreliable; widen the window or shrink the step.`);
  }

  return {
    query,
    endpoint: path,
    executed_at: new Date().toISOString(),
    window,
    duration_ms,
    series_returned: series,
    total_samples: samples,
    warnings,
  };
}

function reply(body: PromResponse, evidence: Evidence) {
  const payload = {
    status: body.status,
    resultType: body.data?.resultType ?? null,
    result: body.data?.result ?? [],
    evidence,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError: body.status === "error",
  };
}

const server = new McpServer({
  name: "prom-evidence-mcp",
  version: "0.1.0",
});

server.tool(
  "instant_query",
  "Run an instant PromQL query. The response includes an evidence block (exact query, execution time, series and sample counts, and warnings about empty or high cardinality results) that MUST be cited when making claims from this data.",
  {
    promql: z.string().describe("The PromQL expression to evaluate"),
    time: z.string().optional().describe("Optional RFC3339 or unix timestamp to evaluate at (defaults to now)"),
  },
  async ({ promql, time }) => {
    const params: Record<string, string> = { query: promql };
    if (time) params.time = time;
    const { body, duration_ms } = await promGet("/api/v1/query", params);
    return reply(body, buildEvidence(promql, "/api/v1/query", duration_ms, body));
  }
);

server.tool(
  "range_query",
  "Run a PromQL range query over a time window. The response includes an evidence block with sample coverage; if samples per series are low the evidence will say trends are unreliable, and that warning must be surfaced to the user.",
  {
    promql: z.string().describe("The PromQL expression to evaluate"),
    start: z.string().describe("Window start, RFC3339 or unix timestamp"),
    end: z.string().describe("Window end, RFC3339 or unix timestamp"),
    step: z.string().default("60s").describe("Resolution step, e.g. 30s, 5m"),
  },
  async ({ promql, start, end, step }) => {
    const { body, duration_ms } = await promGet("/api/v1/query_range", { query: promql, start, end, step });
    return reply(body, buildEvidence(promql, "/api/v1/query_range", duration_ms, body, { start, end, step }));
  }
);

server.tool(
  "list_metrics",
  "List metric names known to this Prometheus, optionally filtered by a substring. Use this to verify a metric actually exists before concluding anything from an empty query result.",
  {
    contains: z.string().optional().describe("Optional case-insensitive substring filter"),
  },
  async ({ contains }) => {
    const { body, duration_ms } = await promGet("/api/v1/label/__name__/values", {});
    const all = (body.data as unknown as string[]) ?? [];
    const names = Array.isArray(all) ? all : [];
    const filtered = contains ? names.filter((n) => n.toLowerCase().includes(contains.toLowerCase())) : names;
    const payload = {
      status: body.status,
      total_metrics: names.length,
      matched: filtered.length,
      metrics: filtered.slice(0, 500),
      evidence: {
        query: contains ? `__name__ contains "${contains}"` : "all metric names",
        endpoint: "/api/v1/label/__name__/values",
        executed_at: new Date().toISOString(),
        duration_ms,
        warnings: filtered.length > 500 ? [`Showing first 500 of ${filtered.length} matches; narrow the filter for a complete view.`] : [],
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  }
);

server.tool(
  "target_health",
  "Summarize scrape target health (up/down counts per job). Check this first during an incident: query results are only as trustworthy as the scrapes behind them, and a down target silently turns into missing data everywhere else.",
  {},
  async () => {
    const { body, duration_ms } = await promGet("/api/v1/targets", { state: "any" });
    const targets = ((body.data as unknown as { activeTargets?: Array<{ labels: Record<string, string>; health: string; lastError: string }> })?.activeTargets) ?? [];
    const byJob: Record<string, { up: number; down: number; unknown: number; lastErrors: string[] }> = {};
    for (const t of targets) {
      const job = t.labels.job ?? "(no job)";
      byJob[job] ??= { up: 0, down: 0, unknown: 0, lastErrors: [] };
      if (t.health === "up") byJob[job].up++;
      else if (t.health === "down") {
        byJob[job].down++;
        if (t.lastError && byJob[job].lastErrors.length < 3) byJob[job].lastErrors.push(t.lastError);
      } else byJob[job].unknown++;
    }
    const downJobs = Object.entries(byJob).filter(([, v]) => v.down > 0);
    const payload = {
      status: body.status,
      jobs: byJob,
      evidence: {
        query: "scrape target health",
        endpoint: "/api/v1/targets",
        executed_at: new Date().toISOString(),
        duration_ms,
        warnings: downJobs.length
          ? [`${downJobs.length} job(s) have down targets: ${downJobs.map(([j]) => j).join(", ")}. Metrics from these jobs may be missing or stale; treat related query results with suspicion.`]
          : [],
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`prom-evidence-mcp connected, backend: ${PROMETHEUS_URL}`);
