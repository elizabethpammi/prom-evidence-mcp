// Smoke test: spawns the built server over stdio, exercises each tool against
// a real Prometheus (PROMETHEUS_URL), and asserts the evidence contract holds.
import { spawn } from "node:child_process";

const PROM = process.env.PROMETHEUS_URL;
if (!PROM) {
  console.error("Set PROMETHEUS_URL (e.g. https://demo.promlabs.com) to run the smoke test.");
  process.exit(1);
}

const child = spawn("node", ["dist/index.js"], {
  env: { ...process.env, PROMETHEUS_URL: PROM },
  stdio: ["pipe", "pipe", "inherit"],
});

let buf = "";
const pending = new Map();
child.stdout.on("data", (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  const p = new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30_000);
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return p;
}

function toolResultJSON(res) {
  return JSON.parse(res.result.content[0].text);
}

const failures = [];
function check(name, cond) {
  console.log(`${cond ? "ok " : "FAIL"} ${name}`);
  if (!cond) failures.push(name);
}

await rpc("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "smoke", version: "0.0.0" },
});
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const tools = await rpc("tools/list", {});
check("lists 4 tools", tools.result.tools.length === 4);

const inst = toolResultJSON(await rpc("tools/call", { name: "instant_query", arguments: { promql: "up" } }));
check("instant_query returns data", inst.status === "success" && inst.result.length > 0);
check("instant_query carries evidence", inst.evidence?.query === "up" && typeof inst.evidence.duration_ms === "number");

const empty = toolResultJSON(await rpc("tools/call", { name: "instant_query", arguments: { promql: "definitely_not_a_metric_xyz" } }));
check("empty result warns about absence of data", empty.evidence.warnings.some((w) => w.includes("NO data")));

const end = new Date();
const start = new Date(end.getTime() - 10 * 60 * 1000);
const range = toolResultJSON(await rpc("tools/call", { name: "range_query", arguments: { promql: "up", start: start.toISOString(), end: end.toISOString(), step: "60s" } }));
check("range_query returns samples", range.evidence.total_samples > 0);

const thin = toolResultJSON(await rpc("tools/call", { name: "range_query", arguments: { promql: "up", start: start.toISOString(), end: end.toISOString(), step: "10m" } }));
check("thin coverage warns about reliability", thin.evidence.warnings.some((w) => w.includes("unreliable")));

const metrics = toolResultJSON(await rpc("tools/call", { name: "list_metrics", arguments: { contains: "up" } }));
check("list_metrics filters", metrics.matched > 0 && metrics.metrics.every((m) => m.toLowerCase().includes("up")));

const health = toolResultJSON(await rpc("tools/call", { name: "target_health", arguments: {} }));
check("target_health summarizes jobs", Object.keys(health.jobs).length > 0);

child.kill();
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
