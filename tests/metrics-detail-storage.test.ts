import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import { readFileSync } from "node:fs";
import { db, storage } from "../server/storage";
import { evalResults } from "../shared/schema";

const FROM = Date.UTC(2026, 0, 1);
const DAY = 86400000;

/**
 * Capture real tier predicates while replacing only query execution. Each
 * `db.select` answers with the next entry of `results`, in the order the
 * queries are built: a read may end in `.limit()` or be awaited directly (the
 * chart-segment reads are). A query with no entry left answers `[]`.
 */
function captureQueries(results: unknown[][]) {
  const predicates: Array<{ sql: string; params: unknown[] }> = [];
  const limits: number[] = [];
  const selections: unknown[] = [];
  const dialect = new PgDialect();
  vi.spyOn(db, "select").mockImplementation(((selection: unknown) => {
    selections.push(selection);
    const rows = results.shift() ?? [];
    const query: Record<string, unknown> = {};
    for (const method of ["from", "innerJoin", "leftJoin", "orderBy", "groupBy"]) query[method] = () => query;
    query.where = (predicate: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      predicates.push(dialect.sqlToQuery(predicate));
      return query;
    };
    query.limit = (limit: number) => {
      limits.push(limit);
      return Promise.resolve(rows);
    };
    query.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return query;
  }) as typeof db.select);
  return { predicates, limits, selections };
}

// What the real reads return: eval_results.provider_id and created_at are NOT
// NULL, a bucket's createdAt is its period start (date_trunc of created_at),
// and the driver hands every createdAt back as a Date. The chart-segment pass
// takes its query bounds from these timestamps.
const PROVIDER = "agora";
const NO_ATTEMPTS: unknown[] = []; // scheduled jobs in the rows' span
const NO_OVERDUE: unknown[] = []; // elapsed slots of active schedules with no job
const hourBucket = (id: number, at = FROM) =>
  ({ id, providerId: PROVIDER, createdAt: new Date(at), responseLatencyMedian: 640 });
const sample = (at: number) => ({ providerId: PROVIDER, group: null, createdAt: new Date(at) });

afterEach(() => vi.restoreAllMocks());

describe("metrics detail storage", () => {
  it("declares the time-range index and registers its deployment migration", () => {
    const index = getTableConfig(evalResults).indexes.find(index => index.config.name === "eval_results_created_at_idx");
    expect(index?.config.columns[0]).toHaveProperty("name", "created_at");
    const migration = readFileSync(new URL("../migrations/0051_metrics_time_index.sql", import.meta.url), "utf8");
    expect(migration).toContain("CREATE INDEX CONCURRENTLY eval_results_created_at_idx ON public.eval_results (created_at)");
    expect(migration).not.toContain("IF NOT EXISTS");
    const runner = readFileSync(new URL("../server/migrate.ts", import.meta.url), "utf8");
    expect(runner).toContain('file: "0051_metrics_time_index.sql"');
  });
  it("queries historical bounds with the mainline snapshot, trust, region, and transport gates", async () => {
    const { predicates, limits } = captureQueries([]);
    await storage.getMetricsDetail("mainline", { from: FROM, to: FROM + DAY }, undefined, { baseIds: ["eu-de-frankfurt"] }, "phone");
    const { sql, params } = predicates[0];
    expect(sql).toContain('"eval_results"."created_at" >=');
    expect(sql).toContain('"eval_results"."created_at" <');
    expect(sql).toContain('"eval_jobs"."transport"');
    expect(sql).toContain('"eval_jobs"."snapshot"');
    expect(sql).toContain('"eval_jobs"."token_dispatch_tier"');
    expect(params).toContain("phone");
    expect(params).toContain(new Date(FROM).toISOString());
    expect(params).toContain(new Date(FROM + DAY).toISOString());
    expect(params.some(value => String(value).includes("eu-de-frankfurt"))).toBe(true);
    expect(limits).toEqual([20001]);
  });

  it("applies Community location trust gates to fine-detail queries", async () => {
    const { predicates } = captureQueries([]);
    await storage.getMetricsDetail("community", { from: FROM, to: FROM + DAY });
    expect(predicates[0].sql).toContain('"eval_jobs"."location_trust"');
    expect(predicates[0].params).toContain("trusted");
  });

  it("adds health predicates only when Strict is explicitly enabled", async () => {
    const { predicates } = captureQueries([]);
    await storage.getMetricsDetail("mainline", { from: FROM, to: FROM + DAY });
    await storage.getMetricsDetail("mainline", { from: FROM, to: FROM + DAY }, undefined, undefined, "web", [], "strict");
    expect(predicates[0].sql).not.toContain('"eval_jobs"."network_monitoring"');
    expect(predicates[0].sql).not.toContain('"eval_jobs"."network_changed"');
    expect(predicates[1].sql).toContain('"eval_jobs"."network_monitoring"');
    expect(predicates[1].sql).toContain('"eval_jobs"."network_changed"');
    expect(predicates[1].params).toContain("complete");
  });

  it("keeps My Evals user-scoped and rejects unauthenticated storage calls", async () => {
    const { predicates } = captureQueries([]);
    await expect(storage.getMetricsDetail("myEvals", { from: FROM, to: FROM + DAY })).rejects.toThrow("requires a user");
    expect(predicates).toHaveLength(0);
    await storage.getMetricsDetail("myEvals", { from: FROM, to: FROM + DAY }, 123, { unverified: true });
    expect(predicates[0].params).toContain(123);
    expect(predicates[0].sql).toContain('"eval_jobs"."created_by"');
    expect(predicates[0].sql).toContain('is null');
  });

  it("preserves raw test identity from immutable job snapshots", async () => {
    const createdAt = new Date(FROM + 60000);
    const row = { id: 9, providerId: PROVIDER, createdAt, responseLatencyMedian: 640, evalFlowId: 7, evalFlowName: "Historic flow" };
    const { predicates, selections } = captureQueries([[{ id: 9 }], [row], NO_ATTEMPTS, NO_OVERDUE]);
    const result = await storage.getMetricsDetail("community", { from: FROM, to: FROM + DAY });
    expect(result).toMatchObject({ from: FROM, to: FROM + DAY, resolution: "raw", truncated: false });
    // A lone measured result starts its own chart segment.
    expect(result.metrics).toEqual([{ ...row, transport: "web", segmentStart: createdAt.getTime() }]);
    expect(selections).toHaveLength(4);
    // Scheduled attempts are read over the returned rows' own span.
    expect(predicates[2].params).toContain(createdAt.toISOString());
    expect(predicates[2].params).toContain(new Date(createdAt.getTime() + 1).toISOString());
    expect(Object.keys(selections[0] as object)).toEqual(["id"]);
    expect(selections[1]).toHaveProperty("evalFlowName");
    expect(selections[1]).not.toHaveProperty("snapshot");
    expect(selections[1]).not.toHaveProperty("config");
  });

  it("falls back to complete hourly buckets when raw detail exceeds the ceiling", async () => {
    const { limits, selections } = captureQueries([
      Array(20001).fill({ id: 9 }), [hourBucket(1)], [sample(FROM + 90000)], NO_ATTEMPTS, NO_OVERDUE,
    ]);
    const result = await storage.getMetricsDetail("community", { from: FROM + 60000, to: FROM + 120000 });
    expect(result).toMatchObject({ from: FROM, to: FROM + 3600000, resolution: "hour", truncated: false });
    // The hourly segment starts at the first raw result behind the bucket.
    expect(result.metrics).toEqual([{ ...hourBucket(1), transport: "web", segmentStart: FROM + 90000 }]);
    expect(limits).toEqual([20001, 20001]);
    expect(Object.keys(selections[0] as object)).toEqual(["id"]);
    expect(selections[1]).not.toHaveProperty("evalFlowName");
  });

  it("falls back safely if new rows arrive between the density probe and raw read", async () => {
    const raw = { id: 9, providerId: PROVIDER, createdAt: new Date(FROM + 60000), responseLatencyMedian: 640 };
    captureQueries([[{ id: 9 }], Array(20001).fill(raw), [hourBucket(1)], [sample(FROM + 60000)], NO_ATTEMPTS, NO_OVERDUE]);
    const result = await storage.getMetricsDetail("community", { from: FROM, to: FROM + 3600000 });
    expect(result).toMatchObject({ resolution: "hour", truncated: false });
    expect(result.metrics).toEqual([{ ...hourBucket(1), transport: "web", segmentStart: FROM + 60000 }]);
  });

  it("falls back to daily buckets for an oversized hourly payload and reports any final truncation", async () => {
    // Unmeasured buckets (every metric null) have no samples behind them.
    const day = { id: 1, providerId: PROVIDER, createdAt: new Date(FROM) };
    captureQueries([Array(20001).fill(hourBucket(1)), Array(20001).fill(day), [], NO_ATTEMPTS, NO_OVERDUE]);
    const result = await storage.getMetricsDetail("community", { from: FROM, to: FROM + 30 * DAY });
    expect(result.resolution).toBe("day");
    expect(result.truncated).toBe(true);
    expect(result.metrics).toHaveLength(20000);
  });
});
