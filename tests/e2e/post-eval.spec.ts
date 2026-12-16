import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * Post-Eval in the console: how a job page describes agent voice naturalness
 * scoring that is waiting (never "in progress" for a claim that stopped
 * renewing), the scorer shown with a completed score, a job failed for being
 * released too often, the admin's Retry failed action and repeated-release
 * warning on the Post-Eval page, and a worker whose scorer is unavailable
 * (why and since when for admins; only that scoring is paused for others).
 */

const BASE = "http://localhost:5000";

// One at a time: a test below adds an enabled worker, and the first test's
// expected text depends on whether one is enabled.
test.describe.configure({ mode: "default" });

async function login(page: Page, email = "admin@vox.local", password = "admin123456") {
  await page.goto(`${BASE}/login`);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForURL(/console/);
}

async function seed(voice: { status: string; attempts: number; leaseExpired?: boolean; releases?: number; lastReleaseReason?: string }) {
  const { storage, pool } = await import("../../server/storage");
  const adminId = (await pool.query("SELECT id FROM users WHERE email = $1", ["admin@vox.local"])).rows[0].id as number;
  const provider = (await storage.getAllProviders())[0];
  const job = await storage.createEvalJob({
    evalFlowId: null, triggerType: 2, evalSetId: null, createdBy: adminId, siteId: null, targetRegion: null, targetTier: null, config: {},
    snapshot: { provider: { id: provider.id, name: provider.name, platformId: null }, evalFlow: null, evalSet: null, creatorPlan: null } as any,
    status: "completed", priority: 0, retryCount: 0, maxRetries: 3,
  } as any);
  const recordingId = `sha256:${"b".repeat(64)}`;
  const result = await storage.createEvalResult({
    evalJobId: job.id, providerId: provider.id, siteId: null, responseLatencyMedian: 900,
    rawData: { recording_analysis: [{ file: "recordings/session.wav", recordingId, agentChannel: 1,
      signal: { schema: "aeval.signal_integrity.v1", recording_id: recordingId, detector_version: "1",
        checks: { clipping: { status: "checked", findings: [] } } },
      turns: [{ id: `${recordingId}:turn:0`, index: 0, speech: "present", transcript: "available", agentSpans: [{ start_s: 1, end_s: 2 }] }] }] },
  } as any);
  const inputs = [{ name: "recordings/session.wav", key: `jobs/${job.id}/recordings/session.wav`, size: 10, recordingId, agentChannel: 1,
    turns: [{ id: `${recordingId}:turn:0`, startS: 1, endS: 2, spans: [{ startS: 1, endS: 2 }] }] }];
  await pool.query(`
    INSERT INTO eval_voice_jobs (eval_result_id, status, inputs, attempts, lease_id, lease_until,
      releases, last_release_reason, last_released_at)
    VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN gen_random_uuid() END, CASE WHEN $5 THEN now() - interval '1 minute' END,
      $6, $7::text, CASE WHEN $7::text IS NOT NULL THEN now() END)
  `, [result.id, voice.status, JSON.stringify(inputs), voice.attempts, !!voice.leaseExpired, voice.releases ?? 0, voice.lastReleaseReason ?? null]);
  return { pool, jobId: job.id, resultId: result.id };
}

test("a job whose scoring claim stopped renewing reads as queued, not in progress", async ({ page }) => {
  test.skip(!process.env.DATABASE_URL, "needs the dev DB");
  test.setTimeout(60_000);
  const { pool, jobId } = await seed({ status: "running", attempts: 1, leaseExpired: true });
  try {
    const enabled = (await pool.query("SELECT count(*)::int AS n FROM post_eval_workers WHERE enabled")).rows[0].n as number;
    await login(page);
    await page.goto(`${BASE}/console/eval-jobs/${jobId}`);
    await expect(page.getByText("Audio Capture", { exact: true })).toBeVisible();
    await expect(page.getByText("Clipping · None detected")).toBeVisible();
    await expect(page.getByText("Agent Voice Naturalness", { exact: true })).toBeVisible();
    await expect(page.getByText(enabled
      ? "Queued again: the previous scoring attempt stopped responding"
      : "Queued, but no Post-Eval worker is enabled to score it")).toBeVisible();
    await expect(page.getByText("Scoring in progress")).toHaveCount(0);
    // The unmeasured eval_results.naturalness stays its own N/A row.
    await expect(page.getByText("Naturalness", { exact: true }).locator("..")).toContainText("N/A");
  } finally {
    await pool.query("DELETE FROM eval_jobs WHERE id = $1", [jobId]);
  }
});

// Retry failed requeues EVERY failed voice job in the database, not only this
// test's: that is the action's meaning. Acceptable on the dev DB this spec runs
// against; the Vitest suites that exercise the route use isolated databases.
test("an admin requeues failed scoring jobs from the Post-Eval page", async ({ page }) => {
  test.skip(!process.env.DATABASE_URL, "needs the dev DB");
  test.setTimeout(60_000);
  const { pool, jobId, resultId } = await seed({ status: "failed", attempts: 3 });
  try {
    await login(page);
    await page.goto(`${BASE}/console/post-eval`);
    await expect(page.getByText("Agent voice naturalness queue")).toBeVisible();
    await expect(page.getByTestId("post-eval-queue-failed")).not.toHaveText(/^(0|–)$/);
    await page.getByRole("button", { name: "Retry failed" }).click();
    await expect(page.getByText(/^Requeued \d+ scoring jobs?$/).first()).toBeVisible();
    const { rows: [row] } = await pool.query("SELECT status, attempts FROM eval_voice_jobs WHERE eval_result_id = $1", [resultId]);
    expect(row).toEqual({ status: "queued", attempts: 0 });
  } finally {
    await pool.query("DELETE FROM eval_jobs WHERE id = $1", [jobId]);
  }
});

test("a job released too often says plainly that scoring kept failing outside the recording", async ({ page }) => {
  test.skip(!process.env.DATABASE_URL, "needs the dev DB");
  test.setTimeout(60_000);
  const { VOICE_MAX_RELEASES } = await import("../../shared/voice-naturalness");
  const { pool, jobId } = await seed({ status: "failed", attempts: 0, releases: VOICE_MAX_RELEASES, lastReleaseReason: "storage-unavailable" });
  try {
    await login(page);
    await page.goto(`${BASE}/console/eval-jobs/${jobId}`);
    await expect(page.getByText("Scoring kept failing for reasons outside this recording; an admin can retry it.")).toBeVisible();
    await expect(page.getByText("Scoring failed after repeated attempts")).toHaveCount(0);
    // No release details on the job page.
    await expect(page.getByText(/storage unavailable|being released/i)).toHaveCount(0);
  } finally {
    await pool.query("DELETE FROM eval_jobs WHERE id = $1", [jobId]);
  }
});

test("the admin queue card warns about jobs that keep being released", async ({ page }) => {
  test.skip(!process.env.DATABASE_URL, "needs the dev DB");
  test.setTimeout(60_000);
  const { pool, jobId } = await seed({ status: "queued", attempts: 0, releases: 4, lastReleaseReason: "storage-unavailable" });
  try {
    await login(page);
    await page.goto(`${BASE}/console/post-eval`);
    await expect(page.getByText("Agent voice naturalness queue")).toBeVisible();
    // Other waiting jobs in the dev DB may change the count (and, if they outnumber this one, the reason).
    await expect(page.getByTestId("post-eval-queue-released")).toHaveText(/^\d+ jobs? keeps? being released: [a-zA-Z ]+$/);
  } finally {
    await pool.query("DELETE FROM eval_jobs WHERE id = $1", [jobId]);
  }
});

test("a completed score names the scorer that produced it, beneath the score", async ({ page }) => {
  test.skip(!process.env.DATABASE_URL, "needs the dev DB");
  test.setTimeout(60_000);
  const { pool, jobId, resultId } = await seed({ status: "completed", attempts: 1 });
  try {
    const scorer = { id: "sonda-utmos-batch-v1", schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda",
      sondaVersion: "ghcr.io/agora-build/sonda:v3.1.0-cuda" };
    await pool.query("UPDATE eval_voice_jobs SET result = $2 WHERE eval_result_id = $1", [resultId, JSON.stringify({
      score: 7.4, ratedTurns: 1, eligibleTurns: 1, scorer,
      recordings: [{ file: "recordings/session.wav", turns: [{ id: "t0", startS: 1, endS: 2, score: 7.4 }] }],
    })]);
    await login(page);
    await page.goto(`${BASE}/console/eval-jobs/${jobId}`);
    await expect(page.getByText("1 of 1 agent turns rated by UTMOS")).toBeVisible();
    await expect(page.getByText("7.4 / 10").first()).toBeVisible();
    const line = page.getByTestId("voice-scorer");
    await expect(line).toHaveText("UTMOS22 Strong · sonda-utmos-batch-v1 · CUDA");
    await expect(line).toHaveAttribute("title", "Sonda ghcr.io/agora-build/sonda:v3.1.0-cuda");
  } finally {
    await pool.query("DELETE FROM eval_jobs WHERE id = $1", [jobId]);
  }
});

async function newBasicUser(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }) {
  const admin = await playwright.request.newContext({ baseURL: BASE });
  await admin.post("/api/auth/login", { data: { email: "admin@vox.local", password: "admin123456" } });
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const email = `e2e-post-eval-${stamp}@example.com`;
  const password = "TestPass123!";
  const { token } = await (await admin.post("/api/admin/invite", { data: { email, plan: "basic" } })).json();
  const api = await playwright.request.newContext({ baseURL: BASE });
  expect((await api.post("/api/auth/register", { data: { username: `e2epe${stamp}`, password, token } })).ok()).toBe(true);
  await Promise.all([admin.dispose(), api.dispose()]);
  return { email, password };
}

test("a worker whose scorer is unavailable: admins see why and since when, everyone else that scoring is paused", async ({ page, browser, playwright }) => {
  test.skip(!process.env.DATABASE_URL, "needs the dev DB");
  test.setTimeout(90_000);
  const { pool, jobId } = await seed({ status: "queued", attempts: 0 });
  const reason = "Sonda is not ready: TypeError: fetch failed (ECONNREFUSED)";
  const { rows: [worker] } = await pool.query(`
    INSERT INTO post_eval_workers (name, token_hash, last_seen_at, scorer_status, scorer_reason, scorer_since)
    VALUES ('E2E scorer down', md5(random()::text), now(), 'unavailable', $1, now() - interval '10 minutes') RETURNING id
  `, [reason]);
  const others = await browser.newContext();
  try {
    await login(page);
    await page.goto(`${BASE}/console/post-eval`);
    await expect(page.getByTestId(`post-eval-worker-status-${worker.id}`))
      .toHaveText(new RegExp(`^Online · scorer unavailable since .+ — ${reason.replace(/[()]/g, "\\$&")}$`));
    await expect(page.getByTestId("post-eval-fleet-summary")).toHaveText("Scoring is paused: the scorer is unavailable.");
    await page.goto(`${BASE}/console/eval-jobs/${jobId}`);
    await expect(page.getByText("Queued; scoring is paused while the scorer is unavailable")).toBeVisible();

    const user = await newBasicUser(playwright);
    const other = await others.newPage();
    await login(other, user.email, user.password);
    await other.goto(`${BASE}/console/post-eval`);
    await expect(other.getByTestId(`post-eval-worker-status-${worker.id}`)).toHaveText("Online · scorer unavailable");
    await expect(other.getByTestId("post-eval-fleet-summary")).toHaveText("Scoring is paused: the scorer is unavailable.");
    await expect(other.getByText(/ECONNREFUSED|Sonda is not ready/)).toHaveCount(0);
  } finally {
    await others.close();
    await pool.query("DELETE FROM eval_jobs WHERE id = $1", [jobId]);
    await pool.query("DELETE FROM post_eval_workers WHERE id = $1", [worker.id]);
  }
});
