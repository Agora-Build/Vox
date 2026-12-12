import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
await vi.hoisted(async () => {
  if (process.env.DATABASE_URL) {
    const { prepareIsolatedCoreDb } = await import("./helpers/isolated-core-db");
    process.env.DATABASE_URL = await prepareIsolatedCoreDb(process.env.DATABASE_URL, "vox_test_voice_scoring_routes");
  }
});
import express from "express";
import { createServer } from "node:http";
import request from "supertest";
import { pool, storage, hashToken } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { getVoiceNaturalness, voiceQueueRequest } from "../server/voice-naturalness";
import { VOICE_MAX_RECORDINGS, VOICE_MAX_TURNS, voiceInputsSchema } from "../shared/voice-naturalness";

/**
 * The artifact upload route (server/routes.ts) is where Core decides what the
 * Post-Eval queue receives: driven through the real route, against a private
 * database, for each condition voiceQueueRequest gates on.
 */
const d = process.env.DATABASE_URL ? describe : describe.skip;
d("artifact upload queues agent voice naturalness scoring", () => {
  const app = express();
  const token = "voice-scoring-route-test-only";
  const leaseId = "voice-route-lease";
  const recordingId = `sha256:${"a".repeat(64)}`;
  const recordingFile = "recordings/session.wav";
  let tokenId: number;
  let agentId: number;
  let ownerId: number;
  let providerId: string;
  const evidence = {
    recording_analysis: [{
      file: recordingFile, recordingId, agentChannel: 1,
      turns: [
        { id: `${recordingId}:turn:0`, index: 0, agentSpans: [{ start_s: 1, end_s: 2 }, { start_s: 3, end_s: 4.5 }] },
        { id: `${recordingId}:turn:1`, index: 1, agentSpans: [] },
      ],
    }],
  };

  async function job({ status = "completed", kind = "eval", result = true, siteId = null as string | null,
    rawData = evidence as object } = {}) {
    const { rows: [row] } = await pool.query(
      "INSERT INTO eval_jobs (created_by, status, kind, eval_agent_id, site_id) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [ownerId, status, kind, agentId, siteId],
    );
    const resultId = result ? (await pool.query(
      "INSERT INTO eval_results (eval_job_id, provider_id, raw_data) VALUES ($1, $2, $3) RETURNING id",
      [row.id, providerId, JSON.stringify(rawData)],
    )).rows[0].id as number : undefined;
    return { jobId: row.id as number, resultId };
  }
  const upload = (jobId: number, size = 4096, recordings = [recordingFile]) => request(app).post(`/api/eval-agent/jobs/${jobId}/artifacts`)
    .set("Authorization", `Bearer ${token}`)
    .send({ leaseId, zipUrl: `jobs/${jobId}/artifacts.zip`, files: [
      ...recordings.map((name) => ({ name, url: `jobs/${jobId}/${name}`, size })),
      { name: "metrics.json", url: `jobs/${jobId}/metrics.json`, size: 10 },
    ] });
  const queued = async (resultId?: number) => (await pool.query(
    "SELECT status, inputs FROM eval_voice_jobs WHERE eval_result_id = $1", [resultId ?? -1])).rows[0];

  beforeAll(async () => {
    ownerId = (await pool.query(
      "INSERT INTO users (username, email, plan, is_enabled) VALUES ('voice-route', 'voice-route@test.local', 'premium', true) RETURNING id",
    )).rows[0].id;
    providerId = (await storage.createProvider({ name: "voice route test", sku: "convoai" } as never)).id;
    tokenId = (await storage.createEvalAgentToken({ name: "voice route test", tokenHash: hashToken(token), createdBy: ownerId,
      dispatchTier: "private", siteId: "na-us-seattle-01" } as never)).id;
    agentId = (await storage.createEvalAgent({ name: "voice route test", tokenId, state: "idle" } as never)).id;
    await pool.query("UPDATE eval_agents SET current_lease_id = $2 WHERE id = $1", [agentId, leaseId]);
    app.use(express.json());
    const timers = vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref() {} } as NodeJS.Timeout);
    try { await registerRoutes(createServer(app), app); } finally { timers.mockRestore(); }
  });
  afterAll(async () => { await pool.end(); });

  it("queues nothing on an instance that never set up Post-Eval, or revoked every worker", async () => {
    const never = await job();
    await upload(never.jobId).expect(200);
    expect(await queued(never.resultId)).toBeUndefined();
    // A revoked worker has no token and is disabled: that is no setup either.
    await pool.query("INSERT INTO post_eval_workers (name, token_hash, enabled) VALUES ('revoked route worker', NULL, false)");
    const revoked = await job();
    await upload(revoked.jobId).expect(200);
    expect(await queued(revoked.resultId)).toBeUndefined();
  });

  it("keeps queueing while no worker is enabled, as long as one still holds a token", async () => {
    // Every worker disabled (or the only one's token being replaced): the result
    // waits in the queue instead of being dropped, and its job page says why.
    await pool.query("INSERT INTO post_eval_workers (name, token_hash, enabled) VALUES ('disabled route worker', $1, false)",
      [hashToken("pe_route_disabled")]);
    const { jobId, resultId } = await job();
    await upload(jobId).expect(200);
    expect((await queued(resultId))?.status).toBe("queued");
    expect(await getVoiceNaturalness(resultId!)).toMatchObject({ status: "queued", fleet: "none" });
  });

  it("queues a completed job's recording turns once an enabled worker exists, once", async () => {
    await pool.query("INSERT INTO post_eval_workers (name, token_hash) VALUES ('route worker', $1)", [hashToken("pe_route")]);
    const { jobId, resultId } = await job();
    await upload(jobId).expect(200);
    const row = await queued(resultId);
    expect(row.status).toBe("queued");
    expect(row.inputs).toEqual([{
      name: recordingFile, key: `jobs/${jobId}/${recordingFile}`, size: 4096, recordingId, agentChannel: 1,
      // The turn without agent speech is not scored; spans are kept for weighting.
      turns: [{ id: `${recordingId}:turn:0`, startS: 1, endS: 4.5, spans: [{ startS: 1, endS: 2 }, { startS: 3, endS: 4.5 }] }],
    }]);
    // A repeated upload neither duplicates nor resets the queued job.
    await pool.query("UPDATE eval_voice_jobs SET status = 'completed' WHERE eval_result_id = $1", [resultId]);
    await upload(jobId).expect(200);
    expect((await queued(resultId)).status).toBe("completed");
  });

  it("replaces a waiting job's inputs on a repeated upload, and only a waiting job's", async () => {
    const { jobId, resultId } = await job();
    await upload(jobId).expect(200);
    expect((await queued(resultId)).inputs[0].size).toBe(4096);
    // The agent posts its artifacts again with a different file list: the waiting job takes it.
    await upload(jobId, 8192).expect(200);
    expect(await queued(resultId)).toMatchObject({ status: "queued", inputs: [{ size: 8192, key: `jobs/${jobId}/${recordingFile}` }] });
    // A job already claimed, scored or failed keeps the inputs it was claimed with.
    for (const status of ["running", "completed", "failed"]) {
      await pool.query("UPDATE eval_voice_jobs SET status = $2 WHERE eval_result_id = $1", [resultId, status]);
      await upload(jobId, 1024).expect(200);
      expect(await queued(resultId), status).toMatchObject({ status, inputs: [{ size: 8192 }] });
    }
  });

  it("queues no scoring job for evidence over the queue's limits, and still stores the upload", async () => {
    const turns = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: `${recordingId}:turn:${index}`, index, agentSpans: [{ start_s: index + 1, end_s: index + 1.5 }],
    }));
    const cases = [
      { recordings: VOICE_MAX_RECORDINGS, turns: 1 },
      { recordings: VOICE_MAX_RECORDINGS + 1, turns: 1,
        reason: `${VOICE_MAX_RECORDINGS + 1} recordings (at most ${VOICE_MAX_RECORDINGS})` },
      { recordings: 1, turns: VOICE_MAX_TURNS },
      { recordings: 1, turns: VOICE_MAX_TURNS + 1,
        reason: `a recording has ${VOICE_MAX_TURNS + 1} agent turns (at most ${VOICE_MAX_TURNS})` },
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const item of cases) {
        const label = `${item.recordings} recordings of ${item.turns} turns`;
        const files = Array.from({ length: item.recordings }, (_, index) => `recordings/part-${index}.wav`);
        const rawData = { recording_analysis: files.map((file) => ({ file, recordingId, agentChannel: 1, turns: turns(item.turns) })) };
        const { jobId, resultId } = await job({ rawData });
        warn.mockClear();
        await upload(jobId, 4096, files).expect(200);
        // The eval result takes the upload either way; only the scoring job depends on the limits.
        const { rows: [stored] } = await pool.query("SELECT artifact_status, artifact_url FROM eval_results WHERE id = $1", [resultId]);
        expect(stored, label).toEqual({ artifact_status: "uploaded", artifact_url: `jobs/${jobId}/artifacts.zip` });
        const row = await queued(resultId);
        if (item.reason) {
          expect(row, label).toBeUndefined();
          expect(warn.mock.calls.flat().join("\n"), label).toContain(`[post-eval] Result ${resultId} not queued for scoring: ${item.reason}`);
        } else {
          expect(row?.status, label).toBe("queued");
          expect(row.inputs, label).toHaveLength(item.recordings);
          expect(row.inputs[0].turns, label).toHaveLength(item.turns);
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("bounds the queue's inputs schema to the same limits", () => {
    const input = (turns: number) => ({ name: recordingFile, key: `jobs/1/${recordingFile}`, size: 3, recordingId, agentChannel: 1,
      turns: Array.from({ length: turns }, (_, index) => ({ id: `t${index}`, startS: 1, endS: 2, spans: [{ startS: 1, endS: 2 }] })) });
    expect(voiceInputsSchema.safeParse(Array.from({ length: VOICE_MAX_RECORDINGS }, () => input(1))).success).toBe(true);
    expect(voiceInputsSchema.safeParse(Array.from({ length: VOICE_MAX_RECORDINGS + 1 }, () => input(1))).success).toBe(false);
    expect(voiceInputsSchema.safeParse([input(VOICE_MAX_TURNS)]).success).toBe(true);
    expect(voiceInputsSchema.safeParse([input(VOICE_MAX_TURNS + 1)]).success).toBe(false);
    expect([VOICE_MAX_RECORDINGS, VOICE_MAX_TURNS]).toEqual([200, 1000]);
  });

  it("queues only completed jobs", async () => {
    for (const status of ["failed", "running"]) {
      const { jobId, resultId } = await job({ status });
      await upload(jobId).expect(200);
      expect(await queued(resultId)).toBeUndefined();
    }
  });

  it("queues nothing for a job whose result row the upload had to create", async () => {
    const { jobId } = await job({ status: "failed", result: false, siteId: "na-us-seattle-01" });
    await upload(jobId).expect(200);
    const { rows } = await pool.query(
      "SELECT q.eval_result_id FROM eval_results r LEFT JOIN eval_voice_jobs q ON q.eval_result_id = r.id WHERE r.eval_job_id = $1", [jobId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].eval_result_id).toBeNull();
  });

  it("never queues an analysis", async () => {
    const { jobId, resultId } = await job({ kind: "analyze" });
    await upload(jobId).expect(404);
    expect(await queued(resultId)).toBeUndefined();
    // Defense in depth: the queue decision refuses an analysis on its own too.
    const files = [{ name: recordingFile, url: `jobs/${jobId}/${recordingFile}`, size: 4096 }];
    const result = { id: resultId!, rawData: evidence };
    expect(voiceQueueRequest({ id: jobId, status: "completed", kind: "eval", createdBy: ownerId }, result, files)?.inputs).toHaveLength(1);
    expect(voiceQueueRequest({ id: jobId, status: "completed", kind: "analyze", createdBy: ownerId }, result, files)).toBeUndefined();
    expect(voiceQueueRequest({ id: jobId, status: "completed", kind: "eval", createdBy: null }, result, files)).toBeUndefined();
  });
});
