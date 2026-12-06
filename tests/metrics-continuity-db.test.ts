import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
await vi.hoisted(async () => {
  if (process.env.DATABASE_URL) {
    const { prepareIsolatedCoreDb } = await import("./helpers/isolated-core-db");
    process.env.DATABASE_URL = await prepareIsolatedCoreDb(process.env.DATABASE_URL, "vox_test_chart_continuity");
  }
});
import { pool, storage, type MetricSourceRow } from "../server/storage";

const d = process.env.DATABASE_URL ? describe : describe.skip;
d("scheduled gaps in realtime metrics", () => {
  const hourMs = 3600000;
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - 1);
  const time = (hour: number) => new Date(start.getTime() + hour * hourMs);
  const saoPaulo = "sa-br-sao-paulo";
  const mumbai = "apac-in-mumbai";
  const scope = { baseIds: [saoPaulo] };
  const providerId = "continuity";
  const snapshot = {
    provider: { id: providerId },
    creatorPlan: "principal",
    evalFlow: { visibility: "public", isMainline: true },
    evalSet: { visibility: "public", isMainline: true },
  };
  const segments = (rows: MetricSourceRow[]) => rows.filter(row => row.providerId === providerId)
    .map(row => row.segmentStart).reverse();
  let ownerId: number;
  let flowId: number;
  let setId: number;

  async function run(hour: number, region: string, outcome: "result" | "failed" | "missing", runNow = false) {
    const status = outcome === "failed" ? "failed" : "completed";
    const site = outcome === "failed" ? null : `${region}-01`;
    const { rows: [job] } = await pool.query(`
      INSERT INTO eval_jobs (created_by, snapshot, trigger_type, status, target_region, target_tier, site_id, token_dispatch_tier, created_at)
      VALUES ($1, $2, 1, $3, $4, 'public', $5, $6, $7) RETURNING id
    `, [ownerId, runNow ? { ...snapshot, scheduledRun: null } : snapshot, status, region, site, site ? "public" : null, time(hour).toISOString()]);
    if (outcome === "result") {
      await pool.query(`
        INSERT INTO eval_results (eval_job_id, provider_id, site_id, created_at, response_latency_median)
        VALUES ($1, $2, $3, $4, 500)
      `, [job.id, providerId, site, time(hour).toISOString()]);
    }
  }

  beforeAll(async () => {
    ownerId = (await pool.query("INSERT INTO users (username, email, plan) VALUES ('chart', 'chart@example.test', 'principal') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO providers (id, name, sku) VALUES ($1, 'Chart continuity', 'convoai')", [providerId]);
    flowId = (await pool.query("INSERT INTO eval_flows (name, provider_id, owner_id, is_mainline) VALUES ('Chart', $1, $2, true) RETURNING id", [providerId, ownerId])).rows[0].id;
    setId = (await pool.query("INSERT INTO eval_sets (name, owner_id, is_mainline) VALUES ('Chart', $1, true) RETURNING id", [ownerId])).rows[0].id;
    await run(0, saoPaulo, "result");
    await run(1, saoPaulo, "failed");
    await run(1.5, saoPaulo, "failed", true);
    await run(3, mumbai, "result");
    await run(4, saoPaulo, "missing");
    await run(5, saoPaulo, "result");
  });

  afterAll(async () => { await pool.end(); });

  it("counts failed and completed-without-result slots in the selected region", async () => {
    expect(segments(await storage.getMainlineMetrics(168, scope))).toEqual([+time(0), +time(5)]);
    expect(segments(await storage.getMainlineMetrics(168, { baseIds: [saoPaulo, mumbai] })))
      .toEqual([+time(0), +time(0), +time(0)]);
    expect(segments(await storage.getMainlineMetrics(168))).toEqual([+time(0), +time(0), +time(0)]);
  });

  it("preserves the same breaks in grouped, hourly and zoom-detail rows", async () => {
    const grouped = await storage.getMainlineMetrics(168, undefined, "web", { groupBy: "region" });
    expect(segments(grouped.filter(row => row.siteId?.startsWith(saoPaulo)))).toEqual([+time(0), +time(5)]);
    expect(segments(await storage.getMainlineMetrics(720, scope))).toEqual([+time(0), +time(5)]);
    const detail = await storage.getMetricsDetail("mainline", { from: +time(0), to: +time(6) }, undefined, scope);
    expect(segments(detail.metrics)).toEqual([+time(0), +time(5)]);
  });

  it("counts elapsed slots with no job on an active schedule", async () => {
    await run(8, saoPaulo, "result");
    const { rows: [schedule] } = await pool.query(`
      INSERT INTO eval_schedules (name, eval_flow_id, eval_set_id, region, schedule_type, cron_expression, next_run_at, created_by)
      VALUES ('Hourly', $1, $2, $3, 'recurring', '0 * * * *', $4, $5) RETURNING id
    `, [flowId, setId, saoPaulo, time(6).toISOString(), ownerId]);
    try {
      expect(segments(await storage.getMainlineMetrics(168, scope))).toEqual([+time(0), +time(5), +time(8)]);
      await pool.query("UPDATE eval_schedules SET is_enabled = false WHERE id = $1", [schedule.id]);
      expect(segments(await storage.getMainlineMetrics(168, scope))).toEqual([+time(0), +time(5), +time(5)]);
    } finally {
      await pool.query("DELETE FROM eval_schedules WHERE id = $1", [schedule.id]);
    }
  });
});
