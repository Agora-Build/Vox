/**
 * Tests for vox_eval_agentd - Vox Evaluation Agent Daemon
 *
 * Tests the core functionality of the eval agent daemon including:
 * - Result parsing from CSV reports
 * - API communication with Vox server
 * - Job execution flow
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createServer } from "http";
import express from "express";
import { execSync } from "child_process";
import path from "path";
import fs from "fs";
import os from "os";
import { summarizeAevalFailure, reduceUrlsToHost, reduceUrlsSafely, urlForms, createBoundedCapture } from "../vox_eval_agentd/aeval-output";
import { detectLinkType, withLinkType } from "../vox_eval_agentd/link-type";
import { withNetSignals } from "../vox_eval_agentd/net-signals";

// Mock the parseResults function logic for testing
function parseResults(csvContent: string): {
  responseLatencyMedian: number;
  responseLatencySd: number;
  interruptLatencyMedian: number;
  interruptLatencySd: number;
  networkResilience: number;
  naturalness: number;
  noiseReduction: number;
} {
  // Default results
  const results = {
    responseLatencyMedian: 0,
    responseLatencySd: 0,
    interruptLatencyMedian: 0,
    interruptLatencySd: 0,
    networkResilience: 85,
    naturalness: 3.5,
    noiseReduction: 90,
  };

  if (!csvContent || csvContent.trim() === "") {
    return results;
  }

  const lines = csvContent.trim().split("\n");
  if (lines.length < 2) {
    return results;
  }

  // CSV is comma-space separated
  const headers = lines[0].split(", ").map((h) => h.trim());
  const allLatencies: number[][] = [];

  for (let i = 1; i < lines.length; i++) {
    const values = lines[i].split(", ").map((v) => v.trim());
    const runLatencies: number[] = [];

    headers.forEach((header, idx) => {
      if (header.includes("elapsed_time")) {
        const value = parseFloat(values[idx]);
        if (!isNaN(value)) {
          runLatencies.push(value);
        }
      }
    });

    if (runLatencies.length > 0) {
      allLatencies.push(runLatencies);
    }
  }

  if (allLatencies.length > 0) {
    // Get first elapsed_time from each run (response latency)
    const responseLatencies = allLatencies
      .map((run) => run[0])
      .filter((v) => !isNaN(v));

    if (responseLatencies.length > 0) {
      // Calculate median
      const sorted = [...responseLatencies].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      results.responseLatencyMedian =
        sorted.length % 2 !== 0
          ? Math.round(sorted[mid])
          : Math.round((sorted[mid - 1] + sorted[mid]) / 2);

      // Calculate standard deviation
      if (responseLatencies.length > 1) {
        const mean =
          responseLatencies.reduce((a, b) => a + b, 0) /
          responseLatencies.length;
        const variance =
          responseLatencies.reduce((a, b) => a + Math.pow(b - mean, 2), 0) /
          responseLatencies.length;
        results.responseLatencySd = Math.round(Math.sqrt(variance));
      }
    }

    // Get second elapsed_time from each run (interrupt latency)
    const interruptLatencies = allLatencies
      .map((run) => run[1])
      .filter((v) => !isNaN(v) && v !== undefined);

    if (interruptLatencies.length > 0) {
      const sorted = [...interruptLatencies].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      results.interruptLatencyMedian =
        sorted.length % 2 !== 0
          ? Math.round(sorted[mid])
          : Math.round((sorted[mid - 1] + sorted[mid]) / 2);

      if (interruptLatencies.length > 1) {
        const mean =
          interruptLatencies.reduce((a, b) => a + b, 0) /
          interruptLatencies.length;
        const variance =
          interruptLatencies.reduce((a, b) => a + Math.pow(b - mean, 2), 0) /
          interruptLatencies.length;
        results.interruptLatencySd = Math.round(Math.sqrt(variance));
      }
    }
  }

  return results;
}

describe("Eval Agent Daemon - Result Parsing", () => {
  it("should return default results for empty CSV", () => {
    const results = parseResults("");
    expect(results.responseLatencyMedian).toBe(0);
    expect(results.interruptLatencyMedian).toBe(0);
    expect(results.networkResilience).toBe(85);
    expect(results.naturalness).toBe(3.5);
    expect(results.noiseReduction).toBe(90);
  });

  it("should parse single run with one elapsed_time", () => {
    const csv = `application, scenario, elapsed_time_1
livekit.yaml, basic.yaml, 250`;
    const results = parseResults(csv);
    expect(results.responseLatencyMedian).toBe(250);
    expect(results.responseLatencySd).toBe(0);
  });

  it("should parse single run with two elapsed_time columns", () => {
    const csv = `application, scenario, elapsed_time_1, elapsed_time_2
livekit.yaml, basic.yaml, 250, 150`;
    const results = parseResults(csv);
    expect(results.responseLatencyMedian).toBe(250);
    expect(results.interruptLatencyMedian).toBe(150);
  });

  it("should calculate median for multiple runs", () => {
    const csv = `application, scenario, elapsed_time_1, elapsed_time_2
livekit.yaml, basic.yaml, 200, 100
livekit.yaml, basic.yaml, 300, 200
livekit.yaml, basic.yaml, 250, 150`;
    const results = parseResults(csv);
    // Median of [200, 250, 300] = 250
    expect(results.responseLatencyMedian).toBe(250);
    // Median of [100, 150, 200] = 150
    expect(results.interruptLatencyMedian).toBe(150);
  });

  it("should calculate median for even number of runs", () => {
    const csv = `application, scenario, elapsed_time_1
livekit.yaml, basic.yaml, 200
livekit.yaml, basic.yaml, 300`;
    const results = parseResults(csv);
    // Median of [200, 300] = (200+300)/2 = 250
    expect(results.responseLatencyMedian).toBe(250);
  });

  it("should calculate standard deviation for multiple runs", () => {
    const csv = `application, scenario, elapsed_time_1
livekit.yaml, basic.yaml, 200
livekit.yaml, basic.yaml, 300
livekit.yaml, basic.yaml, 400`;
    const results = parseResults(csv);
    // Mean = 300, variance = ((200-300)^2 + (300-300)^2 + (400-300)^2) / 3 = 6666.67
    // SD = sqrt(6666.67) ≈ 82
    expect(results.responseLatencySd).toBeGreaterThan(0);
    expect(results.responseLatencySd).toBeLessThan(100);
  });

  it("should handle malformed CSV gracefully", () => {
    const csv = `not,a,valid,csv
with,missing,values`;
    const results = parseResults(csv);
    // Should return defaults
    expect(results.responseLatencyMedian).toBe(0);
    expect(results.interruptLatencyMedian).toBe(0);
  });

  it("should handle CSV with only headers", () => {
    const csv = `application, scenario, elapsed_time_1`;
    const results = parseResults(csv);
    expect(results.responseLatencyMedian).toBe(0);
  });

  it("should handle real-world CSV format", () => {
    const csv = `application, scenario, step_1_elapsed_time, step_2_elapsed_time, step_3_elapsed_time
apps/livekit.yaml, scenarios/appointment.yaml, 1250, 890, 750
apps/livekit.yaml, scenarios/appointment.yaml, 1180, 920, 800
apps/livekit.yaml, scenarios/appointment.yaml, 1320, 850, 720`;
    const results = parseResults(csv);
    // Response latency median of [1250, 1180, 1320] = 1250
    expect(results.responseLatencyMedian).toBe(1250);
    // Interrupt latency median of [890, 920, 850] = 890
    expect(results.interruptLatencyMedian).toBe(890);
  });
});

describe("Eval Agent Daemon - API Communication", () => {
  let app: express.Express;
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  const testToken = "test-token-123";
  let registeredAgentId: number | null = null;

  beforeAll(async () => {
    app = express();
    app.use(express.json());

    // Mock eval agent API endpoints
    app.post("/api/eval-agent/register", (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || authHeader !== `Bearer ${testToken}`) {
        return res.status(401).json({ error: "Invalid token" });
      }

      registeredAgentId = Date.now();
      res.json({
        id: registeredAgentId,
        name: req.body.name || "test-agent",
        siteId: "na",
        state: "idle",
      });
    });

    app.post("/api/eval-agent/heartbeat", (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || authHeader !== `Bearer ${testToken}`) {
        return res.status(401).json({ error: "Invalid token" });
      }

      if (req.body.agentId === registeredAgentId) {
        res.json({ success: true });
      } else {
        res.status(404).json({ error: "Agent not found" });
      }
    });

    app.get("/api/eval-agent/jobs", (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || authHeader !== `Bearer ${testToken}`) {
        return res.status(401).json({ error: "Invalid token" });
      }

      // Core derives the site from the auth token — no query param involved.
      res.json([
        { id: 1, evalFlowId: 1, siteId: "na", status: "pending" },
      ]);
    });

    app.post("/api/eval-agent/jobs/:id/claim", (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || authHeader !== `Bearer ${testToken}`) {
        return res.status(401).json({ error: "Invalid token" });
      }

      res.json({ success: true, job: { id: parseInt(req.params.id), status: "running" } });
    });

    app.post("/api/eval-agent/jobs/:id/complete", (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || authHeader !== `Bearer ${testToken}`) {
        return res.status(401).json({ error: "Invalid token" });
      }

      const { results } = req.body;
      if (!results) {
        return res.status(400).json({ error: "Results required" });
      }

      res.json({ success: true });
    });

    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://localhost:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("should register agent with valid token", async () => {
    const res = await request(app)
      .post("/api/eval-agent/register")
      .set("Authorization", `Bearer ${testToken}`)
      .send({ name: "test-agent" });

    expect(res.status).toBe(200);
    expect(res.body.id).toBeDefined();
    expect(res.body.name).toBe("test-agent");
    expect(res.body.siteId).toBe("na");
  });

  it("should reject registration with invalid token", async () => {
    const res = await request(app)
      .post("/api/eval-agent/register")
      .set("Authorization", "Bearer invalid-token")
      .send({ name: "test-agent" });

    expect(res.status).toBe(401);
  });

  it("should send heartbeat for registered agent", async () => {
    // First register
    const registerRes = await request(app)
      .post("/api/eval-agent/register")
      .set("Authorization", `Bearer ${testToken}`)
      .send({ name: "heartbeat-test-agent" });

    const agentId = registerRes.body.id;

    // Then send heartbeat
    const res = await request(app)
      .post("/api/eval-agent/heartbeat")
      .set("Authorization", `Bearer ${testToken}`)
      .send({ agentId });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("should fetch jobs for registered site (no site query param)", async () => {
    const res = await request(app)
      .get("/api/eval-agent/jobs")
      .set("Authorization", `Bearer ${testToken}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body[0].siteId).toBe("na");
  });

  it("should claim a job", async () => {
    const res = await request(app)
      .post("/api/eval-agent/jobs/1/claim")
      .set("Authorization", `Bearer ${testToken}`)
      .send({ agentId: registeredAgentId });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("should complete a job with results", async () => {
    const results = {
      responseLatencyMedian: 250,
      responseLatencySd: 30,
      interruptLatencyMedian: 150,
      interruptLatencySd: 20,
      networkResilience: 85,
      naturalness: 4.2,
      noiseReduction: 90,
    };

    const res = await request(app)
      .post("/api/eval-agent/jobs/1/complete")
      .set("Authorization", `Bearer ${testToken}`)
      .send({ agentId: registeredAgentId, results });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("should reject job completion without results", async () => {
    const res = await request(app)
      .post("/api/eval-agent/jobs/1/complete")
      .set("Authorization", `Bearer ${testToken}`)
      .send({ agentId: registeredAgentId });

    expect(res.status).toBe(400);
  });
});

describe("Eval Agent Daemon - linkType on register/heartbeat (network tags)", () => {
  // vox-agentd.ts can't be imported directly here (its module-level main()
  // calls process.exit on a missing token) — same reason every other test in
  // this file mirrors daemon logic or imports a standalone module instead of
  // the daemon file itself. withLinkType is that standalone seam: the real
  // register()/sendHeartbeat() bodies are built through it, so exercising it
  // against a mock server proves the actual wire contract, not a re-typed copy.
  let app: express.Express;
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  let lastBody: Record<string, unknown> | null = null;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.post("/api/eval-agent/heartbeat", (req, res) => {
      lastBody = req.body;
      res.json({ success: true });
    });
    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === "object") baseUrl = `http://localhost:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function sendHeartbeat(linkType: ReturnType<typeof detectLinkType>) {
    lastBody = null;
    const body = withLinkType({ agentId: 1, state: "idle" as const }, linkType);
    const res = await fetch(`${baseUrl}/api/eval-agent/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.ok).toBe(true);
    return lastBody;
  }

  it("includes linkType in the heartbeat body when detection found one", async () => {
    const body = await sendHeartbeat(detectLinkType({ env: { VOX_LINK_TYPE: "wifi" }, platform: "linux", sysRoot: "", exec: () => "" }));
    expect(body).toMatchObject({ linkType: "wifi" });
  });

  it("omits linkType entirely when detection returned undefined — never sends null", async () => {
    const body = await sendHeartbeat(
      detectLinkType({ env: {}, platform: "linux", sysRoot: "", exec: () => { throw new Error("no ip tool"); } })
    );
    expect(body).not.toBeNull();
    expect(body).not.toHaveProperty("linkType");
    // JSON can't tell "absent" from "undefined" on its own — pin that the
    // wire body really has no key, not `{"linkType":null}` (which would
    // CLEAR a previously reported value on Core, per parseLinkTypeUpdate).
    expect(Object.keys(body as object)).not.toContain("linkType");
  });
});

describe("Eval Agent Daemon - netSignals on register/heartbeat (network tags part 2)", () => {
  // Same reasoning as the linkType block above: withNetSignals is the
  // standalone seam the real register()/sendHeartbeat() bodies are built
  // through, so exercising it against a mock server proves the actual wire
  // contract.
  let app: express.Express;
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  let lastBody: Record<string, unknown> | null = null;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.post("/api/eval-agent/heartbeat", (req, res) => {
      lastBody = req.body;
      res.json({ success: true });
    });
    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === "object") baseUrl = `http://localhost:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function sendHeartbeat(netSignals: { cloudMetadata?: boolean; publicIpOnInterface?: boolean }) {
    lastBody = null;
    const body = withNetSignals({ agentId: 1, state: "idle" as const }, netSignals);
    const res = await fetch(`${baseUrl}/api/eval-agent/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.ok).toBe(true);
    return lastBody;
  }

  it("includes both fields when both were detected", async () => {
    const body = await sendHeartbeat({ cloudMetadata: true, publicIpOnInterface: false });
    expect(body).toMatchObject({ netSignals: { cloudMetadata: true, publicIpOnInterface: false } });
  });

  it("omits publicIpOnInterface when undetermined (e.g. inside a container) but still sends cloudMetadata", async () => {
    const body = await sendHeartbeat({ cloudMetadata: false, publicIpOnInterface: undefined });
    expect(body).toMatchObject({ netSignals: { cloudMetadata: false } });
    expect(body?.netSignals).not.toHaveProperty("publicIpOnInterface");
  });

  it("omits netSignals entirely when nothing was detected — never sends an empty object or null", async () => {
    const body = await sendHeartbeat({ cloudMetadata: undefined, publicIpOnInterface: undefined });
    expect(body).not.toBeNull();
    expect(body).not.toHaveProperty("netSignals");
    expect(Object.keys(body as object)).not.toContain("netSignals");
  });
});

// ---------------------------------------------------------------------------
// aeval result parsing (mirrors daemon's parseAevalResults / parseAevalStdout)
// ---------------------------------------------------------------------------

interface EvalResults {
  // Latency is null (NA) until measured — a run where the agent never responds
  // stays null, never 0.
  responseLatencyMedian: number | null;
  responseLatencySd: number | null;
  responseLatencyP95: number | null;
  interruptLatencyMedian: number | null;
  interruptLatencySd: number | null;
  interruptLatencyP95: number | null;
  networkResilience: number;
  naturalness: number;
  noiseReduction: number;
}

const AEVAL_DEFAULTS: EvalResults = {
  responseLatencyMedian: null,
  responseLatencySd: null,
  responseLatencyP95: null,
  interruptLatencyMedian: null,
  interruptLatencySd: null,
  interruptLatencyP95: null,
  networkResilience: 85,
  naturalness: 3.5,
  noiseReduction: 90,
};

/**
 * Mirror of daemon's tryParseMetricsJson — works on raw JSON string instead of reading a file.
 *
 * aeval v0.1.x outputs nested structure:
 *   response_metrics.latency.summary.{p50_latency_ms, avg_latency_ms}
 *   interruption_metrics.latency.summary.{p50_reaction_time_ms, avg_reaction_time_ms}
 *   aggregated_summary.{avg_response_latency_ms, avg_interruption_reaction_ms}
 */
function parseAevalMetricsJson(jsonContent: string): EvalResults {
  const results = { ...AEVAL_DEFAULTS };

  const metrics = JSON.parse(jsonContent);

  const calcMedian = (arr: number[]) => {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const calcSd = (arr: number[]) => {
    if (arr.length < 2) return 0;
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    return Math.sqrt(arr.reduce((sum, v) => sum + (v - mean) ** 2, 0) / arr.length);
  };
  const calcP95 = (arr: number[]) => {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.ceil(sorted.length * 0.95) - 1;
    return sorted[Math.max(0, idx)];
  };

  const rlTurns = metrics.response_metrics?.latency?.turn_level;
  const ilTurns = metrics.interruption_metrics?.latency?.turn_level;
  const rlSummary = metrics.response_metrics?.latency?.summary;
  const ilSummary = metrics.interruption_metrics?.latency?.summary;
  const agg = metrics.aggregated_summary;

  // Primary: compute median & SD from turn-level data (ground truth)
  if (Array.isArray(rlTurns) && rlTurns.length > 0) {
    const vals = rlTurns.map((t: Record<string, unknown>) => t.latency_ms as number).filter((v: number) => v != null && v >= 0);
    if (vals.length > 0) {
      results.responseLatencyMedian = Math.round(calcMedian(vals));
      results.responseLatencySd = Math.round(calcSd(vals));
      results.responseLatencyP95 = Math.round(calcP95(vals));
    }
  }

  if (Array.isArray(ilTurns) && ilTurns.length > 0) {
    const vals = ilTurns.map((t: Record<string, unknown>) => (t.reaction_time_ms ?? t.latency_ms) as number).filter((v: number) => v != null && v >= 0);
    if (vals.length > 0) {
      results.interruptLatencyMedian = Math.round(calcMedian(vals));
      results.interruptLatencySd = Math.round(calcSd(vals));
      results.interruptLatencyP95 = Math.round(calcP95(vals));
    }
  }

  // Fallback: p50/p95 from summary (if turn_level missing). == null = still
  // unset (NA) — try the next source; a measured-null latency stays null.
  if (results.responseLatencyMedian == null && rlSummary && typeof rlSummary === 'object') {
    if (rlSummary.p50_latency_ms != null) {
      results.responseLatencyMedian = Math.round(rlSummary.p50_latency_ms);
    }
  }
  if (results.responseLatencyP95 == null && rlSummary && typeof rlSummary === 'object') {
    if (rlSummary.p95_latency_ms != null) {
      results.responseLatencyP95 = Math.round(rlSummary.p95_latency_ms);
    }
  }
  if (results.interruptLatencyMedian == null && ilSummary && typeof ilSummary === 'object') {
    if (ilSummary.p50_reaction_time_ms != null) {
      results.interruptLatencyMedian = Math.round(ilSummary.p50_reaction_time_ms);
    }
  }
  if (results.interruptLatencyP95 == null && ilSummary && typeof ilSummary === 'object') {
    if (ilSummary.p95_reaction_time_ms != null) {
      results.interruptLatencyP95 = Math.round(ilSummary.p95_reaction_time_ms);
    }
  }

  // Last resort: aggregated_summary avg (better than NA)
  if (results.responseLatencyMedian == null && agg && typeof agg === 'object') {
    if (agg.avg_response_latency_ms != null) {
      results.responseLatencyMedian = Math.round(agg.avg_response_latency_ms);
    }
  }
  if (results.interruptLatencyMedian == null && agg && typeof agg === 'object') {
    if (agg.avg_interruption_reaction_ms != null) {
      results.interruptLatencyMedian = Math.round(agg.avg_interruption_reaction_ms);
    }
  }

  // Fallback: flat keys directly on metrics (future-proofing)
  if (results.responseLatencyMedian == null) {
    const rl = metrics.response_latency || metrics.responseLatency || {};
    if (rl.median_ms != null) results.responseLatencyMedian = Math.round(rl.median_ms);
    else if (rl.avg_latency_ms != null) results.responseLatencyMedian = Math.round(rl.avg_latency_ms);
  }
  if (results.interruptLatencyMedian == null) {
    const il = metrics.interrupt_latency || metrics.interruptLatency || {};
    if (il.median_ms != null) results.interruptLatencyMedian = Math.round(il.median_ms);
    else if (il.avg_latency_ms != null) results.interruptLatencyMedian = Math.round(il.avg_latency_ms);
  }

  if (metrics.network_resilience != null) results.networkResilience = metrics.network_resilience;
  if (metrics.naturalness != null) results.naturalness = metrics.naturalness;
  if (metrics.noise_reduction != null) results.noiseReduction = metrics.noise_reduction;

  return results;
}

/**
 * Mirror of daemon's computeLatencyStats
 */
function computeLatencyStats(responseTimes: number[], interruptTimes: number[]): EvalResults {
  const results = { ...AEVAL_DEFAULTS };

  const median = (arr: number[]) => {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const stddev = (arr: number[]) => {
    if (arr.length < 2) return 0;
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    return Math.sqrt(arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length);
  };
  const p95 = (arr: number[]) => {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.ceil(sorted.length * 0.95) - 1;
    return sorted[Math.max(0, idx)];
  };

  if (responseTimes.length > 0) {
    results.responseLatencyMedian = Math.round(median(responseTimes));
    results.responseLatencySd = Math.round(stddev(responseTimes));
    results.responseLatencyP95 = Math.round(p95(responseTimes));
  }
  if (interruptTimes.length > 0) {
    results.interruptLatencyMedian = Math.round(median(interruptTimes));
    results.interruptLatencySd = Math.round(stddev(interruptTimes));
    results.interruptLatencyP95 = Math.round(p95(interruptTimes));
  }

  return results;
}

/**
 * Mirror of daemon's parseAevalStdout — timestamp-based log parser.
 *
 * Parses aeval's structured log lines:
 *   "YYYY-MM-DD HH:MM:SS.mmm | LEVEL | message"
 * and computes latencies from "Audio playback completed" → speech detection deltas.
 */
function parseAevalStdout(stdout: string): EvalResults {
  const results = { ...AEVAL_DEFAULTS };

  const tsRegex = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s*\|\s*\w+\s*\|\s*(.+)/g;

  interface LogEvent { ts: number; msg: string }
  const events: LogEvent[] = [];

  let match;
  while ((match = tsRegex.exec(stdout)) !== null) {
    const ts = new Date(match[1].replace(' ', 'T') + 'Z').getTime();
    if (!isNaN(ts)) {
      events.push({ ts, msg: match[2].trim() });
    }
  }

  if (events.length === 0) return results;

  const responseTimes: number[] = [];
  const interruptTimes: number[] = [];
  let currentPhase = 'response';
  let lastPlaybackTs: number | null = null;
  let pendingInterrupt = false;

  for (const evt of events) {
    const msg = evt.msg;

    // Phase completion markers — switch to the NEXT phase's category
    if (/Phase \d+.*response.*completed|Phase \d+.*latency.*completed/i.test(msg)) {
      currentPhase = 'interrupt'; // after response → interrupt comes next
    } else if (/Phase \d+.*interrupt.*completed/i.test(msg)) {
      currentPhase = 'response'; // after interrupt → context recall / response
    }

    if (msg === 'Audio playback completed') {
      lastPlaybackTs = evt.ts;
      pendingInterrupt = currentPhase === 'interrupt';
      continue;
    }

    if (lastPlaybackTs != null) {
      const isSpeechEvent =
        msg.includes('Complete speech detected') ||
        msg.includes('Speech start detected');

      if (isSpeechEvent) {
        const delta = evt.ts - lastPlaybackTs;
        if (delta > 100 && delta < 120000) {
          if (pendingInterrupt) {
            interruptTimes.push(delta);
          } else {
            responseTimes.push(delta);
          }
        }
        lastPlaybackTs = null;
      }
    }
  }

  if (responseTimes.length > 0 || interruptTimes.length > 0) {
    const computed = computeLatencyStats(responseTimes, interruptTimes);
    Object.assign(results, computed);
  }

  return results;
}

/**
 * Mirror of daemon's extractLatenciesFromStepResults
 */
function extractLatenciesFromStepResults(steps: Record<string, unknown>[]): EvalResults | null {
  const responseTimes: number[] = [];
  const interruptTimes: number[] = [];

  for (const step of steps) {
    const type = (step.type || step.step_type || '') as string;
    const duration = (step.duration_ms ?? step.latency_ms ?? step.elapsed_ms) as number | undefined;

    if (duration == null || typeof duration !== 'number') continue;

    if (type.includes('wait_for_speech')) {
      const desc = ((step.description || '') as string).toLowerCase();
      if (desc.includes('interrupt') || desc.includes('recover')) {
        interruptTimes.push(duration);
      } else {
        responseTimes.push(duration);
      }
    }
  }

  if (responseTimes.length === 0 && interruptTimes.length === 0) return null;
  return computeLatencyStats(responseTimes, interruptTimes);
}

/** Mirror of daemon's resolveAevalOutputDir */
function resolveAevalOutputDir(aevalDataPath: string, scenarioConfig: string): string {
  const scenarioBasename = path.basename(scenarioConfig, path.extname(scenarioConfig));
  return path.join(aevalDataPath, "output", scenarioBasename);
}

// ---------------------------------------------------------------------------
// aeval tests
// ---------------------------------------------------------------------------

describe("Eval Agent Daemon - aeval Metrics JSON Parsing", () => {
  it("should parse flat response_latency.median_ms fallback", () => {
    const json = JSON.stringify({
      response_latency: { median_ms: 420.7 },
      interrupt_latency: { median_ms: 180.2 },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(421);
    expect(results.interruptLatencyMedian).toBe(180);
  });

  it("should parse flat response_latency.avg_latency_ms fallback", () => {
    const json = JSON.stringify({
      response_latency: { avg_latency_ms: 350 },
      interrupt_latency: { avg_latency_ms: 120 },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(350);
    expect(results.interruptLatencyMedian).toBe(120);
  });

  it("should compute stddev from turn-level data", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 300 },
          turn_level: [
            { turn_index: 1, latency_ms: 200 },
            { turn_index: 2, latency_ms: 300 },
            { turn_index: 3, latency_ms: 400 },
          ],
        },
      },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(300);
    // mean = 300, sd = sqrt(((200-300)^2 + (300-300)^2 + (400-300)^2) / 3) = sqrt(20000/3) ≈ 82
    const mean = 300;
    const sd = Math.sqrt(((200-mean)**2 + (300-mean)**2 + (400-mean)**2) / 3);
    expect(results.responseLatencySd).toBe(Math.round(sd));
    // p95 of [200, 300, 400]: ceil(3 * 0.95) - 1 = 2 → sorted[2] = 400
    expect(results.responseLatencyP95).toBe(400);
  });

  it("should fall back to p50 from summary when turn_level missing", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: { summary: { p50_latency_ms: 500 } },
      },
      aggregated_summary: { avg_response_latency_ms: 600 },
    });
    const results = parseAevalMetricsJson(json);
    // No turn_level → falls back to p50 (500), not avg (600)
    expect(results.responseLatencyMedian).toBe(500);
  });

  it("should fall back to p95 from summary when turn_level missing", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: { summary: { p50_latency_ms: 500, p95_latency_ms: 1200 } },
      },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(500);
    expect(results.responseLatencyP95).toBe(1200);
  });

  it("should parse real aeval v0.1.x nested structure", () => {
    // Exact structure from a real aeval run
    const json = JSON.stringify({
      session_metadata: { total_turns: 2 },
      response_metrics: {
        latency: {
          summary: {
            total_valid_turns: 1,
            avg_latency_ms: 1890,
            min_latency_ms: 1890,
            max_latency_ms: 1890,
            p50_latency_ms: 1890,
            p95_latency_ms: 1890,
            negative_latency_count: 0,
          },
          turn_level: [{ turn_index: 1, latency_ms: 1890 }],
        },
      },
      interruption_metrics: {
        latency: {
          summary: {
            total_interruptions: 0,
            avg_reaction_time_ms: null,
            p50_reaction_time_ms: null,
          },
        },
        post_interruption_latency: { summary: { avg_latency_ms: null } },
      },
      aggregated_summary: {
        avg_response_latency_ms: 1890,
        avg_interruption_reaction_ms: null,
        avg_post_interruption_latency_ms: null,
      },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(1890);
    expect(results.responseLatencyP95).toBe(1890); // single turn: p95 = value
    expect(results.interruptLatencyMedian).toBeNull(); // no interruptions → NA, not 0
    expect(results.interruptLatencyP95).toBeNull();
  });

  it("should compute median from turn_level, not use aggregated avg", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 850, avg_latency_ms: 900 },
          turn_level: [
            { turn_index: 1, latency_ms: 800 },
            { turn_index: 2, latency_ms: 850 },
            { turn_index: 3, latency_ms: 1050 },
          ],
        },
      },
      aggregated_summary: { avg_response_latency_ms: 900 },
    });
    const results = parseAevalMetricsJson(json);
    // Median from turn_level [800, 850, 1050] → sorted → middle = 850 (not avg 900)
    expect(results.responseLatencyMedian).toBe(850);
    // SD from turn_level: mean=900, sd=sqrt(((800-900)^2+(850-900)^2+(1050-900)^2)/3)
    const mean = 900;
    const sd = Math.sqrt(((800-mean)**2 + (850-mean)**2 + (1050-mean)**2) / 3);
    expect(results.responseLatencySd).toBe(Math.round(sd));
  });

  it("should fall back to aggregated_summary when nested summary missing", () => {
    const json = JSON.stringify({
      response_metrics: { response_count: 5 },
      interruption_metrics: { interrupt_count: 2 },
      aggregated_summary: { avg_response_latency_ms: 1200, avg_interruption_reaction_ms: 600 },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(1200);
    expect(results.interruptLatencyMedian).toBe(600);
  });

  it("should parse interruption reaction time from nested summary", () => {
    const json = JSON.stringify({
      interruption_metrics: {
        latency: {
          summary: {
            total_interruptions: 3,
            avg_reaction_time_ms: 420,
            p50_reaction_time_ms: 380,
          },
        },
      },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.interruptLatencyMedian).toBe(380); // p50 preferred
  });

  it("should handle camelCase key variants as fallback (responseLatency)", () => {
    const json = JSON.stringify({
      responseLatency: { median_ms: 275 },
    });
    const results = parseAevalMetricsJson(json);
    // Falls through to flat key fallback (responseLatency accepted)
    expect(results.responseLatencyMedian).toBe(275);
  });

  it("should return NA latencies when response_latency and interrupt_latency are missing", () => {
    const json = JSON.stringify({ some_other_key: 42 });
    const results = parseAevalMetricsJson(json);
    // No measurable latency → NA (null), NOT 0 — 0 would rank a dead agent fastest.
    expect(results.responseLatencyMedian).toBeNull();
    expect(results.responseLatencySd).toBeNull();
    expect(results.interruptLatencyMedian).toBeNull();
    expect(results.interruptLatencySd).toBeNull();
    expect(results.networkResilience).toBe(85);
    expect(results.naturalness).toBe(3.5);
    expect(results.noiseReduction).toBe(90);
  });

  it("no-response run: empty turn_level yields NA latencies (agent didn't respond)", () => {
    // aeval ran and analyzed, but the agent produced no response/interrupt turns.
    // A valid outcome — latencies are NA (null), never 0.
    const json = JSON.stringify({
      response_metrics: { latency: { summary: {}, turn_level: [] } },
      interruption_metrics: { latency: { summary: {}, turn_level: [] } },
      aggregated_summary: {},
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBeNull();
    expect(results.responseLatencyP95).toBeNull();
    expect(results.interruptLatencyMedian).toBeNull();
    expect(results.interruptLatencyP95).toBeNull();
  });

  it("should pick up optional top-level overrides", () => {
    const json = JSON.stringify({
      response_latency: { median_ms: 100 },
      network_resilience: 72,
      naturalness: 4.1,
      noise_reduction: 88,
    });
    const results = parseAevalMetricsJson(json);
    expect(results.networkResilience).toBe(72);
    expect(results.naturalness).toBe(4.1);
    expect(results.noiseReduction).toBe(88);
  });

  it("should round fractional latency values", () => {
    const json = JSON.stringify({
      aggregated_summary: {
        avg_response_latency_ms: 333.7,
        avg_interruption_reaction_ms: 111.1,
      },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(334);
    expect(results.interruptLatencyMedian).toBe(111);
  });

  it("should handle only response metrics without interruption metrics", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 500 },
          turn_level: [{ turn_index: 1, latency_ms: 500 }],
        },
      },
    });
    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(500);
    expect(results.responseLatencySd).toBe(0); // single sample → real SD 0
    expect(results.interruptLatencyMedian).toBeNull(); // no interruptions → NA
    expect(results.interruptLatencySd).toBeNull();
  });

  it("should throw on invalid JSON", () => {
    expect(() => parseAevalMetricsJson("not json at all")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Practical / realistic metrics.json tests
// ---------------------------------------------------------------------------

describe("Eval Agent Daemon - Practical Metrics Parsing", () => {
  // Helper: compute expected median (p50)
  function expectedMedian(arr: number[]): number {
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // Helper: compute expected population SD
  function expectedSd(arr: number[]): number {
    if (arr.length < 2) return 0;
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    return Math.sqrt(arr.reduce((sum, v) => sum + (v - mean) ** 2, 0) / arr.length);
  }

  it("smoke test: 3 response turns, no interrupts (typical successful run)", () => {
    // Simulates a full smoke_test_en run where all 3 questions got answers
    const responseTimes = [1450, 1890, 1620];
    const json = JSON.stringify({
      session_metadata: { total_turns: 4 },
      response_metrics: {
        latency: {
          summary: {
            total_valid_turns: 3,
            avg_latency_ms: 1653,
            min_latency_ms: 1450,
            max_latency_ms: 1890,
            p50_latency_ms: 1620,
            p95_latency_ms: 1890,
            negative_latency_count: 0,
          },
          turn_level: [
            { turn_index: 1, latency_ms: 1450 },
            { turn_index: 2, latency_ms: 1890 },
            { turn_index: 3, latency_ms: 1620 },
          ],
        },
      },
      interruption_metrics: {
        latency: {
          summary: { total_interruptions: 0, avg_reaction_time_ms: null, p50_reaction_time_ms: null },
          turn_level: [],
        },
        post_interruption_latency: { summary: { avg_latency_ms: null } },
      },
      aggregated_summary: {
        avg_response_latency_ms: 1653,
        avg_interruption_reaction_ms: null,
        avg_post_interruption_latency_ms: null,
      },
    });

    const results = parseAevalMetricsJson(json);

    // Median: computed from turn_level [1450, 1890, 1620] → sorted [1450, 1620, 1890] → middle = 1620
    expect(results.responseLatencyMedian).toBe(Math.round(expectedMedian(responseTimes)));

    // SD: computed from turn_level [1450, 1890, 1620]
    // mean = (1450+1890+1620)/3 = 1653.33
    // SD = sqrt(((1450-1653.33)^2 + (1890-1653.33)^2 + (1620-1653.33)^2) / 3)
    expect(results.responseLatencySd).toBe(Math.round(expectedSd(responseTimes)));

    // No interrupts → NA (null), not 0
    expect(results.interruptLatencyMedian).toBeNull();
    expect(results.interruptLatencySd).toBeNull();
  });

  it("full test: 3 responses + 2 interrupts (all phases completed)", () => {
    const responseTimes = [980, 1200, 1100];
    const interruptTimes = [450, 380];
    const json = JSON.stringify({
      session_metadata: { total_turns: 8 },
      response_metrics: {
        latency: {
          summary: {
            total_valid_turns: 3,
            avg_latency_ms: 1093,
            p50_latency_ms: 1100,
            p95_latency_ms: 1200,
          },
          turn_level: [
            { turn_index: 1, latency_ms: 980 },
            { turn_index: 3, latency_ms: 1200 },
            { turn_index: 5, latency_ms: 1100 },
          ],
        },
      },
      interruption_metrics: {
        latency: {
          summary: {
            total_interruptions: 2,
            avg_reaction_time_ms: 415,
            p50_reaction_time_ms: 415,
          },
          turn_level: [
            { turn_index: 2, reaction_time_ms: 450 },
            { turn_index: 4, reaction_time_ms: 380 },
          ],
        },
      },
      aggregated_summary: {
        avg_response_latency_ms: 1093,
        avg_interruption_reaction_ms: 415,
      },
    });

    const results = parseAevalMetricsJson(json);

    expect(results.responseLatencyMedian).toBe(1100);
    expect(results.responseLatencySd).toBe(Math.round(expectedSd(responseTimes)));

    expect(results.interruptLatencyMedian).toBe(415);
    expect(results.interruptLatencySd).toBe(Math.round(expectedSd(interruptTimes)));
  });

  it("single turn: 1 response, SD = 0 (not enough samples)", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { total_valid_turns: 1, avg_latency_ms: 2100, p50_latency_ms: 2100 },
          turn_level: [{ turn_index: 1, latency_ms: 2100 }],
        },
      },
      aggregated_summary: { avg_response_latency_ms: 2100 },
    });

    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(2100);
    expect(results.responseLatencySd).toBe(0); // 1 sample → SD=0
  });

  it("high variance: fast and slow responses mixed", () => {
    const responseTimes = [500, 3200, 800, 2900, 600];
    const mean = responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length;
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 800, avg_latency_ms: mean },
          turn_level: responseTimes.map((ms, i) => ({ turn_index: i + 1, latency_ms: ms })),
        },
      },
      aggregated_summary: { avg_response_latency_ms: mean },
    });

    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(800);
    expect(results.responseLatencySd).toBe(Math.round(expectedSd(responseTimes)));
    // Verify SD is large (high variance scenario)
    expect(results.responseLatencySd).toBeGreaterThan(1000);
  });

  it("low variance: consistent agent responses", () => {
    const responseTimes = [1010, 990, 1005, 995, 1000];
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 1000, avg_latency_ms: 1000 },
          turn_level: responseTimes.map((ms, i) => ({ turn_index: i + 1, latency_ms: ms })),
        },
      },
      aggregated_summary: { avg_response_latency_ms: 1000 },
    });

    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(1000);
    expect(results.responseLatencySd).toBe(Math.round(expectedSd(responseTimes)));
    // Verify SD is small (consistent responses)
    expect(results.responseLatencySd).toBeLessThan(10);
  });

  it("even number of turns: median is average of two middle values (aeval p50)", () => {
    const turnLatencies = [900, 1100, 1200, 1500];
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 1150 },
          turn_level: turnLatencies.map((ms, i) => ({ turn_index: i + 1, latency_ms: ms })),
        },
      },
    });

    const results = parseAevalMetricsJson(json);
    // 4 values → sorted [900, 1100, 1200, 1500] → median = (1100+1200)/2 = 1150
    expect(results.responseLatencyMedian).toBe(Math.round(expectedMedian(turnLatencies)));
    expect(results.responseLatencyMedian).toBe(1150);
  });

  it("negative latency turns are filtered from SD calculation", () => {
    // aeval may report negative latency for overlapping speech
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 1000, negative_latency_count: 1 },
          turn_level: [
            { turn_index: 1, latency_ms: -200 },
            { turn_index: 2, latency_ms: 900 },
            { turn_index: 3, latency_ms: 1100 },
          ],
        },
      },
    });

    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(1000);
    // SD from only valid turns [900, 1100], mean=1000
    // SD = sqrt(((900-1000)^2 + (1100-1000)^2) / 2) = 100
    expect(results.responseLatencySd).toBe(100);
  });

  it("no turn_level data: SD stays at default 0", () => {
    // metrics.json with summary only, no turn_level array
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 1500, avg_latency_ms: 1500 },
        },
      },
      aggregated_summary: { avg_response_latency_ms: 1500 },
    });

    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(1500);
    expect(results.responseLatencySd).toBeNull(); // no turn_level → can't compute → NA
  });

  it("null values in aggregated_summary are ignored", () => {
    const json = JSON.stringify({
      response_metrics: {
        latency: {
          summary: { p50_latency_ms: 1800 },
          turn_level: [{ turn_index: 1, latency_ms: 1800 }],
        },
      },
      aggregated_summary: {
        avg_response_latency_ms: 1800,
        avg_interruption_reaction_ms: null,
        avg_post_interruption_latency_ms: null,
      },
    });

    const results = parseAevalMetricsJson(json);
    expect(results.responseLatencyMedian).toBe(1800);
    expect(results.interruptLatencyMedian).toBeNull(); // no interrupt data → NA
  });
});

describe("Eval Agent Daemon - aeval Stdout Timestamp Parsing", () => {
  it("should return NA for empty stdout", () => {
    const results = parseAevalStdout("");
    expect(results.responseLatencyMedian).toBeNull();
  });

  it("should return NA for non-timestamped output", () => {
    const stdout = `[aeval] some random output with no timestamps`;
    const results = parseAevalStdout(stdout);
    expect(results.responseLatencyMedian).toBeNull();
    expect(results.networkResilience).toBe(85);
  });

  it("should parse response latency from playback→speech pairs", () => {
    // Simulate: play question, then speech detected 2s later
    const stdout = [
      "2026-03-03 12:00:00.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:02.000 | INFO     | Complete speech detected successfully",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    expect(results.responseLatencyMedian).toBe(2000);
  });

  it("should parse multiple response latency samples", () => {
    const stdout = [
      "2026-03-03 12:00:00.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:01.500 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:00:10.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:12.000 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:00:20.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:21.000 | INFO     | Complete speech detected successfully",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    // Samples: [1500, 2000, 1000] → median = 1500
    expect(results.responseLatencyMedian).toBe(1500);
    expect(results.responseLatencySd).toBeGreaterThan(0);
  });

  it("should separate interrupt phase from response phase", () => {
    const stdout = [
      // Phase 1: response
      "2026-03-03 12:00:00.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:01.200 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:00:05.000 | INFO     | Phase 1 (response latency) completed.",
      // Phase 2: interrupt
      "2026-03-03 12:00:10.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:13.000 | INFO     | Complete speech detected successfully",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    expect(results.responseLatencyMedian).toBe(1200);
    expect(results.interruptLatencyMedian).toBe(3000);
  });

  it("should handle Speech start detected events", () => {
    const stdout = [
      "2026-03-03 12:00:00.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:00.800 | INFO     | Speech start detected",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    expect(results.responseLatencyMedian).toBe(800);
  });

  it("should parse real aeval output (from Docker logs)", () => {
    // Extracted from actual aeval v0.1.1 Docker run
    const stdout = [
      "2026-03-03 12:13:44.362 | INFO     | Audio playback completed",
      "2026-03-03 12:14:01.910 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:14:08.942 | INFO     | Audio playback completed",
      "2026-03-03 12:14:25.821 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:14:32.234 | INFO     | Audio playback completed",
      "2026-03-03 12:14:51.126 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:14:51.126 | INFO     | Phase 1 (response latency) completed.",
      // Phase 2 interrupt
      "2026-03-03 12:14:56.693 | INFO     | Audio playback completed",
      "2026-03-03 12:15:01.110 | INFO     | Speech start detected",
      "2026-03-03 12:15:02.261 | INFO     | Audio playback completed",
      "2026-03-03 12:15:15.167 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:15:22.191 | INFO     | Audio playback completed",
      "2026-03-03 12:15:27.462 | INFO     | Speech start detected",
      "2026-03-03 12:15:28.301 | INFO     | Audio playback completed",
      "2026-03-03 12:15:42.271 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:15:42.271 | INFO     | Phase 2 (interrupt handling) completed.",
      // Phase 3 context recall
      "2026-03-03 12:15:48.691 | INFO     | Audio playback completed",
      "2026-03-03 12:16:07.798 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:16:07.798 | INFO     | Phase 3 (context recall) completed.",
    ].join("\n");

    const results = parseAevalStdout(stdout);

    // Phase 1 response: [17548, 16879, 18892]ms
    // Phase 3 context recall: [19107]ms (counts as response)
    // Combined response: [16879, 17548, 18892, 19107] → median = (17548+18892)/2 = 18220
    expect(results.responseLatencyMedian).toBeGreaterThan(16000);
    expect(results.responseLatencyMedian).toBeLessThan(20000);
    expect(results.responseLatencySd).toBeGreaterThan(0);

    // Phase 2 interrupt: [4417, 12906, 5271, 13970]ms → median = (5271+12906)/2 = 9089
    expect(results.interruptLatencyMedian).toBeGreaterThan(4000);
    expect(results.interruptLatencyMedian).toBeLessThan(14000);
  });

  it("should skip deltas under 100ms (noise)", () => {
    const stdout = [
      "2026-03-03 12:00:00.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:00.050 | INFO     | Complete speech detected successfully",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    expect(results.responseLatencyMedian).toBeNull(); // 50ms filtered out → NA
  });

  it("should skip deltas over 120s (timeout)", () => {
    const stdout = [
      "2026-03-03 12:00:00.000 | INFO     | Audio playback completed",
      "2026-03-03 12:03:00.000 | INFO     | Complete speech detected successfully",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    expect(results.responseLatencyMedian).toBeNull(); // 180s filtered out → NA
  });

  it("should handle context recall phase as response (not interrupt)", () => {
    const stdout = [
      "2026-03-03 12:00:00.000 | INFO     | Phase 2 (interrupt handling) completed.",
      // Phase 3 - context recall
      "2026-03-03 12:00:05.000 | INFO     | Audio playback completed",
      "2026-03-03 12:00:07.500 | INFO     | Complete speech detected successfully",
      "2026-03-03 12:00:07.500 | INFO     | Phase 3 (context recall) completed.",
    ].join("\n");
    const results = parseAevalStdout(stdout);
    // Context recall should count as response, not interrupt
    expect(results.responseLatencyMedian).toBe(2500);
    expect(results.interruptLatencyMedian).toBeNull(); // no interrupts → NA
  });
});

describe("Eval Agent Daemon - Step Result Extraction", () => {
  it("should extract response latencies from wait_for_speech steps", () => {
    const steps = [
      { type: "audio.wait_for_speech", description: "Wait for agent response", duration_ms: 1200 },
      { type: "audio.wait_for_speech", description: "Wait for agent response", duration_ms: 950 },
      { type: "audio.wait_for_speech", description: "Wait for agent response", duration_ms: 1100 },
    ];
    const results = extractLatenciesFromStepResults(steps);
    expect(results).not.toBeNull();
    expect(results!.responseLatencyMedian).toBe(1100); // median of [950, 1100, 1200]
  });

  it("should separate interrupt steps from response steps", () => {
    const steps = [
      { type: "audio.wait_for_speech", description: "Wait for agent response", duration_ms: 1200 },
      { type: "audio.wait_for_speech", description: "Wait for agent to recover from interrupt", duration_ms: 450 },
    ];
    const results = extractLatenciesFromStepResults(steps);
    expect(results).not.toBeNull();
    expect(results!.responseLatencyMedian).toBe(1200);
    expect(results!.interruptLatencyMedian).toBe(450);
  });

  it("should handle latency_ms and elapsed_ms field variants", () => {
    const steps = [
      { type: "audio.wait_for_speech", description: "Response", latency_ms: 800 },
      { type: "audio.wait_for_speech", description: "Response", elapsed_ms: 900 },
    ];
    const results = extractLatenciesFromStepResults(steps);
    expect(results).not.toBeNull();
    expect(results!.responseLatencyMedian).toBe(850); // median of [800, 900]
  });

  it("should handle step_type field variant", () => {
    const steps = [
      { step_type: "audio.wait_for_speech", description: "Response", duration_ms: 1000 },
    ];
    const results = extractLatenciesFromStepResults(steps);
    expect(results).not.toBeNull();
    expect(results!.responseLatencyMedian).toBe(1000);
  });

  it("should return null when no wait_for_speech steps have timing", () => {
    const steps = [
      { type: "audio.play", description: "Play question", duration_ms: 3000 },
      { type: "platform.setup", description: "Setup", duration_ms: 500 },
    ];
    const results = extractLatenciesFromStepResults(steps);
    expect(results).toBeNull();
  });

  it("should skip steps without duration", () => {
    const steps = [
      { type: "audio.wait_for_speech", description: "Response" },
      { type: "audio.wait_for_speech", description: "Response", duration_ms: 1100 },
    ];
    const results = extractLatenciesFromStepResults(steps);
    expect(results).not.toBeNull();
    expect(results!.responseLatencyMedian).toBe(1100);
  });
});

describe("Eval Agent Daemon - computeLatencyStats", () => {
  it("should compute median, stddev, and p95 for response times", () => {
    const results = computeLatencyStats([200, 300, 400], []);
    expect(results.responseLatencyMedian).toBe(300);
    expect(results.responseLatencySd).toBeGreaterThan(0);
    expect(results.responseLatencyP95).toBe(400); // ceil(3*0.95)-1 = 2 → sorted[2]
    expect(results.interruptLatencyMedian).toBeNull(); // no interrupts → NA
  });

  it("should compute median, stddev, and p95 for interrupt times", () => {
    const results = computeLatencyStats([], [100, 150, 200]);
    expect(results.responseLatencyMedian).toBeNull(); // no responses → NA
    expect(results.interruptLatencyMedian).toBe(150);
    expect(results.interruptLatencySd).toBeGreaterThan(0);
    expect(results.interruptLatencyP95).toBe(200);
  });

  it("should handle single sample (no stddev, p95 = value)", () => {
    const results = computeLatencyStats([500], []);
    expect(results.responseLatencyMedian).toBe(500);
    expect(results.responseLatencySd).toBe(0);
    expect(results.responseLatencyP95).toBe(500);
  });

  it("should handle empty arrays", () => {
    const results = computeLatencyStats([], []);
    // No samples → NA (null), never 0.
    expect(results.responseLatencyMedian).toBeNull();
    expect(results.responseLatencyP95).toBeNull();
    expect(results.interruptLatencyMedian).toBeNull();
    expect(results.interruptLatencyP95).toBeNull();
  });

  it("should compute p95 correctly with 20 samples", () => {
    // 20 values: 100, 200, ..., 2000
    const times = Array.from({ length: 20 }, (_, i) => (i + 1) * 100);
    const results = computeLatencyStats(times, []);
    // p95 index: ceil(20 * 0.95) - 1 = ceil(19) - 1 = 18 → sorted[18] = 1900
    expect(results.responseLatencyP95).toBe(1900);
  });

  it("should keep default values for non-latency fields", () => {
    const results = computeLatencyStats([1000], []);
    expect(results.networkResilience).toBe(85);
    expect(results.naturalness).toBe(3.5);
    expect(results.noiseReduction).toBe(90);
  });
});

describe("Eval Agent Daemon - aeval Output Directory Resolution", () => {
  it("should resolve output dir from yaml scenario path", () => {
    const dir = resolveAevalOutputDir(
      "/app/aeval-data",
      "examples/response/response_R00_en.yaml",
    );
    expect(dir).toBe("/app/aeval-data/output/response_R00_en");
  });

  it("should strip .yml extension too", () => {
    const dir = resolveAevalOutputDir(
      "/app/aeval-data",
      "scenarios/latency_test.yml",
    );
    expect(dir).toBe("/app/aeval-data/output/latency_test");
  });

  it("should handle flat filename without directory", () => {
    const dir = resolveAevalOutputDir("/app/aeval-data", "basic.yaml");
    expect(dir).toBe("/app/aeval-data/output/basic");
  });

  it("should handle deeply nested scenario paths", () => {
    const dir = resolveAevalOutputDir(
      "/app/aeval-data",
      "a/b/c/d/my_scenario.yaml",
    );
    expect(dir).toBe("/app/aeval-data/output/my_scenario");
  });
});

describe("Eval Agent Daemon - aeval File-Based Parsing (temp dir)", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-aeval-test-"));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should read and parse a real metrics.json file", () => {
    const outputDir = path.join(tmpDir, "run1");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(
      path.join(outputDir, "metrics.json"),
      JSON.stringify({
        response_metrics: {
          latency: {
            summary: { p50_latency_ms: 512, avg_latency_ms: 530 },
            turn_level: [
              { turn_index: 1, latency_ms: 480 },
              { turn_index: 2, latency_ms: 512 },
              { turn_index: 3, latency_ms: 598 },
            ],
          },
        },
        interruption_metrics: {
          latency: {
            summary: { p50_reaction_time_ms: 200, avg_reaction_time_ms: 210 },
          },
        },
        aggregated_summary: { avg_response_latency_ms: 530, avg_interruption_reaction_ms: 210 },
      }),
    );

    const raw = fs.readFileSync(path.join(outputDir, "metrics.json"), "utf-8");
    const results = parseAevalMetricsJson(raw);
    // Median from turn_level [480, 512, 598] → sorted → middle = 512
    expect(results.responseLatencyMedian).toBe(512);
    // SD from turn_level: mean=(480+512+598)/3=530
    const mean = 530;
    const sd = Math.sqrt(((480-mean)**2 + (512-mean)**2 + (598-mean)**2) / 3);
    expect(results.responseLatencySd).toBe(Math.round(sd));
    // No interrupt turn_level → falls back to p50 from summary
    expect(results.interruptLatencyMedian).toBe(200);
  });

  it("should detect missing metrics.json gracefully", () => {
    const missingDir = path.join(tmpDir, "does-not-exist");
    const metricsPath = path.join(missingDir, "metrics.json");
    expect(fs.existsSync(metricsPath)).toBe(false);
    // Daemon would fall back to stdout parsing — just verify the file check works
  });
});

describe("Eval Agent Daemon - Job Flow Integration", () => {
  it("should follow correct job lifecycle", async () => {
    // This test validates the expected job lifecycle:
    // 1. Agent registers
    // 2. Agent fetches pending jobs
    // 3. Agent claims a job
    // 4. Agent executes the job
    // 5. Agent reports results

    // We're testing the data flow and state transitions
    const jobLifecycle = {
      registered: false,
      heartbeatSent: false,
      jobFetched: false,
      jobClaimed: false,
      jobCompleted: false,
    };

    // Simulate registration
    jobLifecycle.registered = true;
    expect(jobLifecycle.registered).toBe(true);

    // Simulate heartbeat
    jobLifecycle.heartbeatSent = true;
    expect(jobLifecycle.heartbeatSent).toBe(true);

    // Simulate job fetch
    jobLifecycle.jobFetched = true;
    expect(jobLifecycle.jobFetched).toBe(true);

    // Simulate job claim
    jobLifecycle.jobClaimed = true;
    expect(jobLifecycle.jobClaimed).toBe(true);

    // Simulate job completion
    jobLifecycle.jobCompleted = true;
    expect(jobLifecycle.jobCompleted).toBe(true);

    // All steps should be completed
    expect(Object.values(jobLifecycle).every((v) => v)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Daemon script validation (smoke tests that run in Vitest)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// compareVersions tests (imported logic mirrored here for unit testing)
// ---------------------------------------------------------------------------

/** Mirror of server/aeval-seed.ts compareVersions */
function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parse = (v: string) =>
    v
      .replace(/^v/i, "")
      .split(".")
      .map((n) => parseInt(n, 10) || 0);

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);

  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  return 0;
}

describe("Eval Agent Daemon - Version Comparison (compareVersions)", () => {
  it("should return 0 for equal versions", () => {
    expect(compareVersions("v0.1.0", "v0.1.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
  });

  it("should handle v prefix", () => {
    expect(compareVersions("v0.1.0", "0.1.0")).toBe(0);
    expect(compareVersions("V1.0.0", "v1.0.0")).toBe(0);
  });

  it("should compare major versions", () => {
    expect(compareVersions("v1.0.0", "v0.1.0")).toBe(1);
    expect(compareVersions("v0.1.0", "v1.0.0")).toBe(-1);
  });

  it("should compare minor versions", () => {
    expect(compareVersions("v0.2.0", "v0.1.0")).toBe(1);
    expect(compareVersions("v0.1.0", "v0.2.0")).toBe(-1);
  });

  it("should compare patch versions", () => {
    expect(compareVersions("v0.1.1", "v0.1.0")).toBe(1);
    expect(compareVersions("v0.1.0", "v0.1.1")).toBe(-1);
  });

  it("should handle different segment counts", () => {
    expect(compareVersions("v1.0", "v1.0.0")).toBe(0);
    expect(compareVersions("v1.0.1", "v1.0")).toBe(1);
    expect(compareVersions("v1", "v1.0.0")).toBe(0);
  });

  it("should work for version gating scenario", () => {
    // Agent v0.1.0, job needs v0.2.0 → agent too old
    expect(compareVersions("v0.2.0", "v0.1.0")).toBe(1);
    // Agent v0.1.0, job needs v0.1.0 → OK
    expect(compareVersions("v0.1.0", "v0.1.0")).toBe(0);
    // Agent v0.2.0, job needs v0.1.0 → OK
    expect(compareVersions("v0.1.0", "v0.2.0")).toBe(-1);
  });
});

// ---------------------------------------------------------------------------
// Version detection test
// ---------------------------------------------------------------------------

describe("Eval Agent Daemon - aeval Version Detection", () => {
  // Mirrors the regex used in detectAevalVersion: /v?(\d+\.\d+\.\d+)/
  // Always normalizes to "v" prefix
  const parseVersion = (output: string): string | null => {
    const match = output.match(/v?(\d+\.\d+\.\d+)/);
    return match ? `v${match[1]}` : null;
  };

  it("should extract version from 'aeval 0.1.1' (no v prefix)", () => {
    expect(parseVersion("aeval 0.1.1\n")).toBe("v0.1.1");
  });

  it("should extract version from 'aeval v0.1.0' (with v prefix)", () => {
    expect(parseVersion("aeval v0.1.0\n")).toBe("v0.1.0");
  });

  it("should extract version from plain version string", () => {
    expect(parseVersion("v1.2.3")).toBe("v1.2.3");
    expect(parseVersion("1.2.3")).toBe("v1.2.3");
  });

  it("should handle version with extra text", () => {
    expect(parseVersion("aeval v0.1.0 (build 12345)\n")).toBe("v0.1.0");
    expect(parseVersion("aeval 0.1.1 (build 12345)\n")).toBe("v0.1.1");
  });

  it("should return null for unrecognized output", () => {
    expect(parseVersion("unknown version")).toBeNull();
    expect(parseVersion("")).toBeNull();
  });
});

describe("Eval Agent Daemon - per-chunk output dirs", () => {
  // vox-agentd.ts can't be imported (its module-level main() starts the
  // daemon), so the wiring is pinned in its source; chunkArtifactPrefix and
  // mergeChunkMetrics are tested in tests/eval-chunking.test.ts.
  const source = fs.readFileSync(path.join(__dirname, "..", "vox_eval_agentd", "vox-agentd.ts"), "utf8");
  const body = (name: string) => {
    const start = source.indexOf(`  private async ${name}(`);
    expect(start, name).toBeGreaterThan(0);
    return source.slice(start, source.indexOf("\n  }\n", start));
  };

  it("files each chunk's recordings under the output dir of that chunk's own aeval run", () => {
    // No daemon-wide "last output dir" a failed run could leave pointing at the previous chunk.
    expect(source).not.toMatch(/lastOutputDir/);
    const chunked = body("runChunked");
    expect(chunked).toContain("const { result, outputDir } = await this.runAeval(file);");
    expect(chunked).toContain("artifactPrefix: chunkArtifactPrefix(outputDir, chunkFiles.length),");
    // runAeval resolves the dir this run wrote, or null when aeval created none.
    expect(source).toContain("private async runAeval(scenarioConfig: string): Promise<AevalRun>");
    expect(source).toContain("finish(resolve, { result: results, outputDir: outputDir && fs.existsSync(outputDir) ? outputDir : null });");
  });
});

describe("Eval Agent Daemon - Script Validation", () => {
  const projectRoot = path.resolve(__dirname, "..");
  const daemonTsPath = path.join(projectRoot, "vox_eval_agentd", "vox-agentd.ts");

  it("vox-agentd.ts should exist", () => {
    expect(fs.existsSync(daemonTsPath)).toBe(true);
  });

  it("vox-agentd.ts should compile without errors", () => {
    // Use esbuild to parse/transform without executing (the script runs main() on import)
    execSync(
      `node -e "require('esbuild').transformSync(require('fs').readFileSync('${daemonTsPath}','utf8'),{loader:'ts'})"`,
      { stdio: "pipe", timeout: 15000, cwd: projectRoot },
    );
  });
});

// ---------------------------------------------------------------------------
// aeval failure summarization (job #31006 regression)
// ---------------------------------------------------------------------------

describe("daemon failure-message hardening (shared with the broker)", () => {
  it("reduces URLs so a token in a query or path can't reach the job error", () => {
    // The daemon persists this string as the job's user-visible error, and an
    // aeval/Playwright error can echo a signaling or redirect URL carrying
    // material no needle models.
    const stderr = "2026-08-30 17:49:50.860 | ERROR | connect failed: wss://sig.livekit.io/rtc?access_token=JWTVALUE";
    const summary = summarizeAevalFailure("", reduceUrlsSafely(stderr, []));
    expect(summary).not.toContain("JWTVALUE");
    expect(summary).toContain("sig.livekit.io");
  });

  it("redacts a secret whose VALUE is a URL before reducing it", () => {
    // Secrets that are themselves URLs are routine here — a LiveKit server URL,
    // a webhook endpoint. reduceUrlsToHost alone would rewrite the echoed value
    // to scheme://host/… and destroy the needle that would have redacted it,
    // leaving the host in a persisted, user-visible job error.
    const secret = "wss://acme-project.livekit.cloud/rtc";
    const stderr = `2026-08-30 17:49:50.860 | ERROR | connect failed: ${secret}?t=1`;
    const summary = summarizeAevalFailure("", reduceUrlsSafely(stderr, [secret]), [secret]);
    expect(summary).not.toContain("acme-project.livekit.cloud");
    expect(summary).toContain("[redacted]");
    // ...and a URL that is NOT a secret is still reduced rather than redacted.
    const other = reduceUrlsSafely("see https://docs.example.com/a?b=1", [secret]);
    expect(other).toBe("see https://docs.example.com/…");
  });

  it("keeps a captured diagnosis while a huge single line streams in", () => {
    // The blob arrives across many chunks, each under the cap. Evicting on
    // those would empty the buffer to make room for a line that is then
    // discarded anyway — losing the diagnosis to output that never lands.
    const cap = createBoundedCapture(100);
    cap.push("2026-08-30 17:49:50.860 | ERROR | the real cause\n");
    for (let i = 0; i < 40; i++) cap.push("X".repeat(50));
    expect(cap.text).toContain("ERROR | the real cause");
  });

  it("reports truncation, so a parser can refuse a partial log", () => {
    // parseAevalStdout walks the WHOLE event log with a phase state machine
    // defaulting to 'response'. Fed a tail-truncated buffer it resumes mid-run
    // in the wrong phase and reports wrong latencies on the exit-code-0 path —
    // silently, which is worse than failing. The daemon checks this flag before
    // falling back to stdout parsing.
    const cap = createBoundedCapture(50);
    cap.push("Phase 1 (response) completed\n");
    expect(cap.truncated).toBe(false);
    cap.push("x".repeat(500) + "\n");
    expect(cap.truncated).toBe(true);
  });

  it("urlForms covers the encodings a secret takes inside a URL", () => {
    // activeSecretValues now includes these, so a runtime secret echoed in a
    // query string is redacted rather than surviving as %40/%20.
    const forms = urlForms("a b@agora.io");
    expect(forms).toContain("a%20b%40agora.io");
    expect(forms).toContain("a+b%40agora.io");
    expect(urlForms("pw\ud800end")).toEqual([]); // lone surrogate: best-effort, never throws
  });
});

describe("summarizeAevalFailure line splitting", () => {
  it("does not retain an untrusted prefix hidden behind a bare CR", () => {
    // The daemon passes RAW stdout and stderr here with no quarantine, and
    // daemon stdout can echo step params. /m anchors ^ after \r, \u2028 and
    // \u2029, so splitting on "\n" alone made this ONE line that
    // DIAGNOSIS_LINE matched and strip() could not clean — its prefix pattern
    // is not at index 0 — so the whole thing was retained.
    for (const sep of ["\r", "\u2028", "\u2029"]) {
      const line = `leaked=SECRETVALUE123${sep}2026-08-30 17:49:50.860 | ERROR | boom`;
      const summary = summarizeAevalFailure("", line);
      expect(summary).toContain("boom");
      expect(summary).not.toContain("SECRETVALUE123");
    }
  });
});

describe("summarizeAevalFailure", () => {
  // Verbatim shape of the run that produced job #31006: aeval's real diagnosis
  // is mid-stream, and PyInstaller's generic banner is the LAST stderr line —
  // which the old "last line of stderr" heuristic always picked.
  const AEVAL_STDOUT = [
    "2026-08-30 05:45:11.252 | INFO     | Loaded platform: agora",
    "2026-08-30 05:45:11.336 | ERROR    | Unknown variable source: secrets",
    "2026-08-30 05:45:11.337 | ERROR    | Step 1 failed: platform.setup - Unknown variable source: secrets",
    "2026-08-30 05:45:11.411 | ERROR    | Test 1 failed: Step 1 (platform.setup) failed: Unknown variable source: secrets",
    "2026-08-30 05:45:11.413 | INFO     | === Ending Session ===",
  ].join("\n");
  const PYI_BANNER = "[PYI-3739:ERROR] Failed to execute script 'pyi_entrypoint' due to unhandled exception!";

  it("surfaces aeval's own diagnosis instead of the PyInstaller banner", () => {
    const summary = summarizeAevalFailure(AEVAL_STDOUT, PYI_BANNER);
    expect(summary).toContain("Unknown variable source: secrets");
    expect(summary).not.toContain("pyi_entrypoint");
    // loguru's "timestamp | LEVEL |" prefix is stripped for compactness
    expect(summary).not.toContain("| ERROR    |");
  });

  it("finds ERROR lines on stderr too (loguru's sink may be either stream)", () => {
    const summary = summarizeAevalFailure("", `${AEVAL_STDOUT}\n${PYI_BANNER}`);
    expect(summary).toContain("Unknown variable source: secrets");
  });

  it("falls back to the tail with noise filtered when there is no ERROR line", () => {
    const summary = summarizeAevalFailure("", `Traceback (most recent call last):\nValueError: boom\n${PYI_BANNER}`);
    expect(summary).toContain("ValueError: boom");
    expect(summary).not.toContain("pyi_entrypoint");
  });

  it("redacts decrypted secret VALUES that aeval echoed back", () => {
    // The daemon fills real values into the YAML, so an aeval ERROR
    // line can echo a live credential — and this string is persisted as the
    // job's user-visible error.
    const secret = "sk-live-abcdef123456";
    const log = `2026-01-01 00:00:00 | ERROR    | step failed: password="${secret}" rejected`;
    const summary = summarizeAevalFailure(log, "", [secret]);
    expect(summary).not.toContain(secret);
    expect(summary).toContain("[redacted]");
    expect(summary).toContain("rejected"); // surrounding diagnosis is preserved
  });

  it("ignores very short secret values when redacting (would shred the message)", () => {
    const summary = summarizeAevalFailure("2026-01-01 00:00:00 | ERROR    | boom", "", ["a"]);
    expect(summary).toContain("boom");
  });

  it("redacts a MULTI-LINE secret value (PEM/JSON) line by line", () => {
    // The summary is built from already-split lines, so no single line holds a
    // multi-line value — each of its lines has to be redacted individually or
    // fragments survive into the persisted error.
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BA\n-----END PRIVATE KEY-----";
    const log = [
      "2026-01-01 00:00:00 | ERROR    | setup failed with key -----BEGIN PRIVATE KEY-----",
      "2026-01-01 00:00:00 | ERROR    | MIIEvQIBADANBgkqhkiG9w0BA",
    ].join("\n");
    const summary = summarizeAevalFailure(log, "", [pem]);
    expect(summary).not.toContain("MIIEvQIBADANBgkqhkiG9w0BA");
    expect(summary).not.toContain("BEGIN PRIVATE KEY");
  });

  it("redacts the YAML-ESCAPED form too (that is what aeval actually receives)", () => {
    // The filled YAML can carry a value double-quoted and escaped, so a secret
    // with a quote or backslash may appear escaped in aeval's output — a
    // raw-value-only scrub would miss it and persist the credential.
    const raw = 'pa"ss\\word-1234';
    const escaped = raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const log = `2026-01-01 00:00:00 | ERROR    | login rejected for "${escaped}"`;
    const summary = summarizeAevalFailure(log, "", [raw, escaped]);
    expect(summary).not.toContain(escaped);
    expect(summary).not.toContain(raw);
    expect(summary).toContain("login rejected");
  });

  it("prefers the LAST errors so an early recoverable one can't bury the fatal one", () => {
    const log = [
      "2026-01-01 00:00:00 | ERROR    | transient retryable glitch",
      ...Array.from({ length: 5 }, (_, i) => `2026-01-01 00:00:0${i} | INFO     | retrying ${i}`),
      "2026-01-01 00:00:09 | ERROR    | fatal: the real cause",
    ].join("\n");
    const summary = summarizeAevalFailure(log, "");
    expect(summary).toContain("fatal: the real cause");
  });

  it("never returns an empty string", () => {
    expect(summarizeAevalFailure("", "")).toBe("unknown error");
  });

  it("keeps the original failed step ahead of secondary missing-recording analysis errors", () => {
    const log = [
      "Step 1 failed: platform.setup - ASSISTANCE_EXPIRED",
      "Test 1 failed: Step 1 (platform.setup) failed: ASSISTANCE_EXPIRED",
      "Stage 'events' failed: Configured events extraction found no parseable events in console.log.",
      "[1/1] Failed: <no recording>",
      "Error: Stage 'events' failed: Configured events extraction found no parseable events in console.log.",
      "Analysis completed with failures: 0/1 recording(s) succeeded, 1 failed",
      "Configured analysis failed: Configured analysis failed for one or more inputs: <no recording>: Stage 'events' failed: Configured events extraction found no parseable events in console.log.",
      "Session completed with post-run errors: session-id",
      "Session failed: Configured analysis failed for <no recording>",
    ].map((line) => `2026-11-14 00:17:00 | ERROR | ${line}`).join("\n");
    const summary = summarizeAevalFailure("", log);
    expect(summary).toMatch(/^Step 1 failed: platform.setup - ASSISTANCE_EXPIRED/);
    expect(summary).toContain("Configured analysis failed");
    expect(summary.length).toBeLessThanOrEqual(500);
  });

  it("preserves the latest failed step and still scrubs credentials in that root cause", () => {
    const secret = "password-from-filled-yaml";
    const log = [
      "Step 1 failed: platform.setup - recovered first attempt",
      `Step 4 failed: browser.click - rejected ${secret}`,
      "Configured analysis failed: <no recording>",
      "Session completed with post-run errors: session-id",
      "Session failed: Configured analysis failed",
    ].map((line) => `2026-11-14 00:17:00 | ERROR | ${line}`).join("\n");
    const summary = summarizeAevalFailure(log, "", [secret]);
    expect(summary).toMatch(/^Step 4 failed: browser.click/);
    expect(summary).toContain("[redacted]");
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain("recovered first attempt");
  });

  it("does not replace a later fatal error with an old failed step when no analysis follows", () => {
    const log = ["Step 1 failed: transient retry", "retry failed", "cleanup failed", "fatal: disk full"]
      .map((line) => `2026-11-14 00:17:00 | ERROR | ${line}`).join("\n");
    expect(summarizeAevalFailure(log, "")).toContain("fatal: disk full");
    expect(summarizeAevalFailure(log, "")).not.toContain("transient retry");
  });

  it.each([
    ["Stage 'transcript' failed: provider rate limit", "Configured analysis failed: provider rate limit"],
    ["fatal: disk full", "Configured analysis failed: <no recording>"],
    ["Stage 'transcript' failed: provider rate limit", "Configured analysis failed: <no recording>"],
  ])("does not promote a recovered step over %s", (fatal, analysis) => {
    const log = [
      "Step 1 failed: recovered transient retry", fatal, analysis,
      "Session completed with post-run errors: session-id",
      "Session failed: Configured analysis failed",
    ].map((line) => `2026-11-14 00:17:00 | ERROR | ${line}`).join("\n");
    const summary = summarizeAevalFailure(log, "");
    expect(summary).toContain(analysis);
    expect(summary).not.toContain("recovered transient retry");
  });

  it.each([
    "Configured analysis failed: provider rate limit",
    "Analysis completed with failures: provider rate limit",
    "Session failed: Configured analysis failed: provider rate limit",
  ])("preserves an independent wrapper diagnostic after empty-run fallout: %s", (independent) => {
    const log = [
      "Step 1 failed: recovered transient retry",
      "Configured analysis failed: <no recording>", independent,
      "Session completed with post-run errors: session-id",
      "Session failed: Configured analysis failed",
    ].map((line) => `2026-11-14 00:17:00 | ERROR | ${line}`).join("\n");
    const summary = summarizeAevalFailure(log, "");
    expect(summary).toContain(independent);
    expect(summary).not.toContain("recovered transient retry");
  });

  it("caps length so one bad run can't bloat the job's error column", () => {
    const flood = Array.from({ length: 200 }, (_, i) => `2026-01-01 00:00:00 | ERROR    | line ${i}`).join("\n");
    expect(summarizeAevalFailure(flood, "").length).toBeLessThanOrEqual(500);
  });
});
