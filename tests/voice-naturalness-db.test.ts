import express from "express";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  if (process.env.DATABASE_URL) {
    const { prepareIsolatedCoreDb } = await import("./helpers/isolated-core-db");
    process.env.DATABASE_URL = await prepareIsolatedCoreDb(process.env.DATABASE_URL, "vox_test_voice_scoring");
  }
});

const storageObject = vi.hoisted(() => ({
  mode: "ok" as "ok" | "missing" | "down" | "resized" | "guarded" | "system-denied" | "custom" | "stall",
  // mode "custom": the object to return (a body and maybe a ContentLength).
  custom: undefined as undefined | (() => { body: import("node:stream").Readable; contentLength?: number }),
}));
vi.mock("../server/s3", async (original) => ({
  // The real artifactStorageFailure classifies what this stub throws.
  ...await original<typeof import("../server/s3")>(),
  getArtifactObjectStream: async (_owner: number, _key: string, signal?: AbortSignal) => {
    // "stall": storage never answers; the request ends only when Core aborts it.
    if (storageObject.mode === "stall") {
      await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (storageObject.mode === "missing") throw Object.assign(new Error("The specified key does not exist."), { name: "NoSuchKey" });
    if (storageObject.mode === "down") throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TimeoutError" });
    if (storageObject.mode === "guarded") {
      const { StorageEndpointError } = await import("../server/storage-endpoint");
      throw new StorageEndpointError("Analyze needs storage at a public HTTPS address.");
    }
    if (storageObject.mode === "system-denied") {
      throw Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    }
    if (storageObject.mode === "custom") return { ...storageObject.custom!(), close: () => {} };
    return { body: Readable.from([Buffer.from("wav")]), contentLength: storageObject.mode === "resized" ? 4 : 3, close: () => {} };
  },
}));

import { hashToken, pool, storage } from "../server/storage";
import { registerPostEvalWorkerRoutes } from "../server/post-eval-workers";
import {
  DOWNLOAD_LEASE_MARGIN_MS, exactSize, getVoiceNaturalness, registerVoiceNaturalnessRoutes, scorerReasonText, summarizeNaturalness,
  voiceInputs,
} from "../server/voice-naturalness";
import { POST_EVAL_SCORER_SINCE_MAX_DAYS } from "../shared/post-eval";
import {
  VOICE_AUDIO_LIMIT, VOICE_MAX_RELEASES, VOICE_RELEASE_DELAY_MAX_SECONDS, VOICE_RELEASE_DELAY_SECONDS, VOICE_RELEASE_WARNING,
} from "../shared/voice-naturalness";

describe("a worker's scorer reason as Core stores it", () => {
  it("removes format characters, so none can reorder the text or hide a URL, and keeps the other rules", () => {
    // Bidi overrides and isolates, zero-width characters and a BOM are invisible: removed, not turned into spaces.
    expect(scorerReasonText("Sonda is not ready: \u202Edeliaf\u202C \u2066HTTP\u2069 50\u200B3\u200D\uFEFF\u00AD")).toBe(
      "Sonda is not ready: deliaf HTTP 503");
    // A format character inside a URL is removed before the URL rule runs, so the URL is still caught.
    expect(scorerReasonText("fetch https:\u200B//user:secret@sonda.example/health failed")).toBe("fetch <url> failed");
    expect(scorerReasonText("fetch h\u2060ttps\u200C://user:secret@sonda.example/health")).toBe("fetch <url>");
    expect(scorerReasonText("\u202E\u200B\u2066\uFEFF")).toBeNull();
    // Control characters (C0 and C1) and whitespace runs: one space.
    expect(scorerReasonText(" a\u0007\u0085\u009B b\n\t c ")).toBe("a b c");
    expect(scorerReasonText("x".repeat(250))).toHaveLength(200);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("voice naturalness queue", () => {
  let base: string;
  let server: Server;
  let resultId: number;
  let auth: Record<string, string>;
  let admin: Record<string, string>;
  let basic: Record<string, string>;
  let premium: Record<string, string>;
  let workerId: number;
  const recordingId = `sha256:${"0".repeat(64)}`;
  const sourceFile = "recordings/input.wav";
  const scorer = { id: "sonda-utmos-batch-v1", schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda",
    sondaVersion: `ghcr.io/agora-build/sonda@sha256:${"c".repeat(64)}` } as const;
  const claimPath = "/api/vox-eval-sondad/jobs/claim";
  const fleetPath = "/api/post-eval/workers";
  const adminPath = "/api/admin/post-eval/workers";
  const session = (id: number) => ({ "X-Test-Session": String(id) });
  const manage = (method: string, path: string, headers: Record<string, string>, data: object) =>
    fetch(base + path, { method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(data) });

  beforeAll(async () => {
    const { rows: [owner] } = await pool.query("INSERT INTO users (username, email) VALUES ('voice', 'voice@example.test') RETURNING id");
    const { rows: [adminUser, premiumUser] } = await pool.query(`
      INSERT INTO users (username, email, is_admin, plan) VALUES
        ('voice-admin', 'voice-admin@example.test', true, 'basic'),
        ('voice-premium', 'voice-premium@example.test', false, 'premium') RETURNING id
    `);
    basic = session(owner.id);
    admin = session(adminUser.id);
    premium = session(premiumUser.id);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.get("X-Test-Session")) Object.assign(req, { session: { userId: Number(req.get("X-Test-Session")) } });
      next();
    });
    registerPostEvalWorkerRoutes(app);
    registerVoiceNaturalnessRoutes(app);
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    await pool.query("INSERT INTO providers (id, name, sku) VALUES ('voice', 'Voice', 'convoai')");
    const { rows: [job] } = await pool.query("INSERT INTO eval_jobs (created_by, status) VALUES ($1, 'completed') RETURNING id", [owner.id]);
    const { rows: [result] } = await pool.query("INSERT INTO eval_results (eval_job_id, provider_id) VALUES ($1, 'voice') RETURNING id", [job.id]);
    resultId = result.id;
    const data = { recording_analysis: [{
      file: sourceFile, recordingId, agentChannel: 1,
      turns: [
        { id: `${recordingId}:turn:0`, index: 0, agentSpans: [{ start_s: 1, end_s: 3 }] },
        { id: `${recordingId}:turn:1`, index: 1, agentSpans: [{ start_s: 6, end_s: 7 }] },
      ],
    }] };
    const files = [{ name: sourceFile, url: `jobs/${job.id}/${sourceFile}`, size: 3 }];
    const queue = { resultId, inputs: voiceInputs(job.id, data, files) };
    await storage.updateEvalResultArtifacts(job.id, `jobs/${job.id}/artifacts.zip`, files, queue);
    expect(await getVoiceNaturalness(resultId)).toBeUndefined();
    const response = await manage("POST", adminPath, admin, { name: "Vox GPU 01" });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const worker = await response.json();
    expect(worker.token).toMatch(/^pe_[a-f0-9]{64}$/);
    workerId = worker.id;
    auth = { Authorization: `Bearer ${worker.token}` };
    const { rows: [{ token_hash }] } = await pool.query("SELECT token_hash FROM post_eval_workers WHERE id = $1", [workerId]);
    expect(token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(token_hash).not.toBe(worker.token);
    await storage.updateEvalResultArtifacts(job.id, `jobs/${job.id}/artifacts.zip`, files, queue);
    await storage.updateEvalResultArtifacts(job.id, `jobs/${job.id}/artifacts.zip`, files, queue);
  });

  afterAll(async () => {
    server?.close();
    await pool.end();
  });

  it("shows enabled workers to Basic and Premium users and restricts management to admins", async () => {
    expect((await fetch(base + fleetPath)).status).toBe(401);
    for (const headers of [basic, premium]) {
      expect(await (await fetch(base + fleetPath, { headers })).json()).toEqual([
        { id: workerId, name: "Vox GPU 01", status: "offline" },
      ]);
      expect((await fetch(base + adminPath, { headers })).status).toBe(403);
      expect((await manage("POST", adminPath, headers, { name: "Disallowed worker" })).status).toBe(403);
    }
    expect((await manage("PATCH", `${adminPath}/${workerId}`, admin, { action: "set-enabled", enabled: false })).status).toBe(204);
    expect(await (await fetch(base + fleetPath, { headers: basic })).json()).toEqual([]);
    expect((await (await fetch(base + adminPath, { headers: admin })).json())[0]).toEqual({
      id: workerId, name: "Vox GPU 01", enabled: false, hasToken: true, lastSeenAt: null, status: "offline",
      scorerReason: null, scorerSince: null,
    });
    expect((await manage("PATCH", `${adminPath}/${workerId}`, admin, { action: "set-enabled", enabled: true })).status).toBe(204);
  });

  it("claims only once, fences expired workers, and stores only a valid completion", async () => {
    const ready = "/api/vox-eval-sondad/jobs/ready";
    expect((await fetch(base + ready)).status).toBe(401);
    expect((await fetch(base + ready, { headers: auth })).status).toBe(204);
    expect((await getVoiceNaturalness(resultId))?.status).toBe("queued");
    expect((await fetch(base + claimPath, { method: "POST" })).status).toBe(401);
    const responses = await Promise.all([1, 2].map(() => fetch(base + claimPath, { method: "POST", headers: auth })));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 204]);
    const first = await responses.find((response) => response.status === 200)!.json();
    expect(first.recordings[0]).toMatchObject({ name: sourceFile, recordingId, agentChannel: 1 });
    expect(first.recordings[0]).not.toHaveProperty("key");
    const workPath = `/api/vox-eval-sondad/jobs/${first.id}`;
    const firstHeaders = { ...auth, "X-Vox-Voice-Lease": first.lease };
    expect((await (await fetch(base + fleetPath, { headers: basic })).json())[0].status).toBe("busy");
    const other = await (await manage("POST", adminPath, admin, { name: "Vox GPU 02" })).json();
    const otherAuth = { Authorization: `Bearer ${other.token}` };
    expect((await fetch(`${base}${workPath}/recordings/0`, {
      headers: { ...otherAuth, "X-Vox-Voice-Lease": first.lease },
    })).status).toBe(409);
    const recording = await fetch(`${base}${workPath}/recordings/0`, { headers: firstHeaders });
    expect(recording.status).toBe(200);
    expect(await recording.text()).toBe("wav");
    expect((await fetch(`${base}${workPath}/renew`, { method: "POST", headers: firstHeaders })).status).toBe(204);

    await pool.query("UPDATE eval_voice_jobs SET lease_until = now() - interval '1 second' WHERE eval_result_id = $1", [resultId]);
    const second = await (await fetch(base + claimPath, { method: "POST", headers: otherAuth })).json();
    expect(second.lease).not.toBe(first.lease);
    expect((await fetch(`${base}${workPath}/recordings/0`, { headers: firstHeaders })).status).toBe(409);
    const send = (body: object, lease: string, headers = otherAuth) => fetch(`${base}${workPath}/complete`, {
      method: "POST", headers: { ...headers, "X-Vox-Voice-Lease": lease, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const complete = (scores: unknown, lease: string, headers = otherAuth) => send({ scorer, scores }, lease, headers);
    expect((await complete([[7, 11]], second.lease)).status).toBe(400); // scores are 0-10
    // Only the batch scorer's scores are accepted: per-turn profile scores are not comparable.
    expect((await send({ profileVersion: "1.0.0", scores: [[7, 9]] }, second.lease)).status).toBe(400);
    expect((await send({ scorer: { ...scorer, id: "sonda-per-turn" }, scores: [[7, 9]] }, second.lease)).status).toBe(400);
    expect((await send({ scorer: { ...scorer, device: "tpu" }, scores: [[7, 9]] }, second.lease)).status).toBe(400);
    expect((await send({ scorer: { ...scorer, sondaVersion: "bad version" }, scores: [[7, 9]] }, second.lease)).status).toBe(400);
    expect((await complete([[7, 9]], first.lease)).status).toBe(409);
    expect((await complete([[7, 9]], second.lease, auth)).status).toBe(409);
    expect((await complete([[7]], second.lease)).status).toBe(400);
    const rotated = await (await manage("PATCH", `${adminPath}/${other.id}`, admin, { action: "rotate" })).json();
    expect((await complete([[7, 9]], second.lease)).status).toBe(401);
    expect((await getVoiceNaturalness(resultId))?.status).toBe("queued");
    const rotatedAuth = { Authorization: `Bearer ${rotated.token}` };
    const third = await (await fetch(base + claimPath, { method: "POST", headers: rotatedAuth })).json();
    expect((await complete([[7, 9]], third.lease, rotatedAuth)).status).toBe(204);
    expect(await getVoiceNaturalness(resultId)).toMatchObject({
      status: "completed", result: { score: 7.67, ratedTurns: 2, eligibleTurns: 2, scorer },
    });
    expect((await manage("PATCH", `${adminPath}/${other.id}`, admin, { action: "revoke" })).status).toBe(204);
    expect((await fetch(base + ready, { headers: rotatedAuth })).status).toBe(401);
    expect((await manage("PATCH", `${adminPath}/${other.id}`, admin, { action: "set-enabled", enabled: true })).status).toBe(409);
  });

  it("releases a claim committed while a disable request is waiting for the worker lock", async () => {
    const client = await pool.connect();
    const lease = "f41ea640-9989-4e15-b4f1-0a47d1c2263d";
    let disabling: Promise<Response> | undefined;
    try {
      await client.query("BEGIN");
      const { rows: [{ pid }] } = await client.query("SELECT pg_backend_pid() AS pid");
      await client.query("SELECT 1 FROM post_eval_workers WHERE id = $1 FOR UPDATE", [workerId]);
      disabling = manage("PATCH", `${adminPath}/${workerId}`, admin, { action: "set-enabled", enabled: false });
      await vi.waitFor(async () => {
        await client.query("SELECT pg_stat_clear_snapshot()");
        const { rowCount } = await client.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid],
        );
        expect(rowCount).toBe(1);
      });
      await client.query(`
        UPDATE eval_voice_jobs
        SET status = 'running', worker_id = $1, lease_id = $2, lease_until = now() + interval '90 seconds', attempts = 1
        WHERE eval_result_id = $3
      `, [workerId, lease, resultId]);
      await client.query("COMMIT");
      expect((await disabling).status).toBe(204);
      const { rows: [job] } = await pool.query(
        "SELECT status, worker_id, lease_id, attempts FROM eval_voice_jobs WHERE eval_result_id = $1", [resultId],
      );
      expect(job).toEqual({ status: "queued", worker_id: null, lease_id: null, attempts: 0 });
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await disabling;
    }
  });
  // ---- Fixtures for the queue tests below: each test seeds its own result and
  // parks every other job, so a claim can only pick the job under test.
  let ownerId: number;
  let fresh: { id: number; auth: Record<string, string> } | undefined;
  async function liveWorker() {
    if (!fresh) {
      const worker = await (await manage("POST", adminPath, admin, { name: "Vox GPU 03" })).json();
      fresh = { id: worker.id, auth: { Authorization: `Bearer ${worker.token}` } };
    }
    await pool.query("UPDATE post_eval_workers SET enabled = (id = $1)", [fresh.id]);
    return fresh;
  }
  async function seedJob({ kind = "eval" }: { kind?: string } = {}) {
    if (!ownerId) ownerId = (await pool.query("SELECT id FROM users WHERE username = 'voice'")).rows[0].id;
    await pool.query("UPDATE eval_voice_jobs SET status = 'completed', worker_id = NULL, lease_id = NULL, lease_until = NULL");
    const { rows: [job] } = await pool.query(
      "INSERT INTO eval_jobs (created_by, status, kind) VALUES ($1, 'completed', $2) RETURNING id", [ownerId, kind],
    );
    const { rows: [result] } = await pool.query(
      "INSERT INTO eval_results (eval_job_id, provider_id) VALUES ($1, 'voice') RETURNING id", [job.id],
    );
    const data = { recording_analysis: [{ file: sourceFile, recordingId, agentChannel: 0,
      turns: [{ id: `${recordingId}:turn:0`, index: 0, agentSpans: [{ start_s: 1, end_s: 2 }] }] }] };
    const inputs = voiceInputs(job.id, data, [{ name: sourceFile, url: `jobs/${job.id}/${sourceFile}`, size: 3 }]);
    await pool.query("INSERT INTO eval_voice_jobs (eval_result_id, inputs) VALUES ($1, $2)", [result.id, JSON.stringify(inputs)]);
    return result.id as number;
  }
  const claimAs = async (headers: Record<string, string>) => {
    const response = await fetch(base + claimPath, { method: "POST", headers });
    return response.status === 200 ? await response.json() as { id: number; lease: string } : undefined;
  };
  const report = (claim: { id: number; lease: string }, headers: Record<string, string>, body: object) =>
    fetch(`${base}/api/vox-eval-sondad/jobs/${claim.id}/complete`, {
      method: "POST", headers: { ...headers, "X-Vox-Voice-Lease": claim.lease, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  // Seconds the last release holds the job back (both columns come from the same now()).
  const delay = async (id: number) => (await pool.query(
    "SELECT EXTRACT(EPOCH FROM available_at - last_released_at)::float8 AS seconds FROM eval_voice_jobs WHERE eval_result_id = $1",
    [id])).rows[0].seconds as number;
  const releases = async (id: number) => (await pool.query(
    "SELECT releases, last_release_reason, last_released_at > now() - interval '1 minute' AS recent FROM eval_voice_jobs WHERE eval_result_id = $1",
    [id])).rows[0];
  const row = async (id: number) => (await pool.query(
    "SELECT status, attempts, worker_id, lease_id, available_at > now() + interval '45 seconds' AS backed_off FROM eval_voice_jobs WHERE eval_result_id = $1",
    [id])).rows[0];
  // Whether the row is held back at all: only a job waiting to be retried should be.
  const heldBack = async (id: number) => (await pool.query(
    "SELECT available_at > now() AS held FROM eval_voice_jobs WHERE eval_result_id = $1", [id])).rows[0].held as boolean;

  it("weights turns by their agent speech, not the gap between their first and last word", () => {
    const turn = (id: string, spans: Array<[number, number]>) => ({
      id, startS: spans[0][0], endS: spans[spans.length - 1][1], spans: spans.map(([startS, endS]) => ({ startS, endS })),
    });
    const inputs = [{ name: "a.wav", key: "k", size: 3, recordingId, agentChannel: 1,
      turns: [turn("t0", [[1, 2], [5, 6]]), turn("t1", [[10, 12]]), turn("t2", [[20, 21]])] }];
    // 2 s of speech at 4 and 2 s at 10 → 7.0 (bounding spans of 5 s and 2 s would give 5.71); the unrated turn has no weight.
    expect(summarizeNaturalness(inputs, { scorer, scores: [[4, 10, null]] })).toMatchObject({
      score: 7, ratedTurns: 2, eligibleTurns: 3, scorer,
      recordings: [{ file: "a.wav", turns: [{ id: "t0", startS: 1, endS: 6, score: 4 }, { id: "t1", score: 10 }, { id: "t2", score: null }] }],
    });
    expect(summarizeNaturalness(inputs, { scorer, scores: [[null, null, null]] })?.score).toBeNull();
    expect(summarizeNaturalness(inputs, { scorer, scores: [[4, 10]] })).toBeNull();
    // Overlapping spans count once, as Sonda merges them: 1-3 and 2-4 are 3 s, not 4 s → (4·3 + 10·2) / 5 = 6.4.
    const overlapping = [{ ...inputs[0], turns: [turn("t0", [[1, 3], [2, 4]]), turn("t1", [[10, 12]])] }];
    expect(summarizeNaturalness(overlapping, { scorer, scores: [[4, 10]] })?.score).toBe(6.4);
  });

  it("releases an infrastructure failure without spending an attempt, and validates the reason", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const claim = (await claimAs(worker.auth))!;
    expect(claim.id).toBe(id);
    expect((await row(id)).attempts).toBe(1);
    expect((await report(claim, worker.auth, { released: true, reason: "power-cut" })).status).toBe(400);
    expect((await report(claim, worker.auth, { released: true })).status).toBe(400);
    expect((await report({ ...claim, lease: "f41ea640-9989-4e15-b4f1-0a47d1c2263d" }, worker.auth,
      { released: true, reason: "scorer-unavailable" })).status).toBe(409);
    expect((await report(claim, worker.auth, { released: true, reason: "scorer-unavailable" })).status).toBe(204);
    expect(await row(id)).toEqual({ status: "queued", attempts: 0, worker_id: null, lease_id: null, backed_off: true });
    expect(await getVoiceNaturalness(id)).toMatchObject({ status: "queued", stalled: false, fleet: "online" });
    // The lease is gone: the release cannot be replayed.
    expect((await report(claim, worker.auth, { released: true, reason: "scorer-unavailable" })).status).toBe(409);
    // Repeated outages spend no attempt, whichever service was down (below VOICE_MAX_RELEASES).
    for (const reason of ["storage-unavailable", "core-unavailable", "worker-stopping", "storage-unavailable", "core-unavailable"]) {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      const again = (await claimAs(worker.auth))!;
      expect((await report(again, worker.auth, { released: true, reason })).status, reason).toBe(204);
    }
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(await releases(id)).toMatchObject({ releases: 6, last_release_reason: "core-unavailable" });
  });

  it("counts each release with its reason, fails the job at the release cap, and Retry failed starts it afresh", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const releaseAs = async (reason: string) => {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      const claim = (await claimAs(worker.auth))!;
      expect(claim.id).toBe(id);
      expect((await report(claim, worker.auth, { released: true, reason })).status).toBe(204);
    };
    try {
      expect(await releases(id)).toEqual({ releases: 0, last_release_reason: null, recent: null });
      await releaseAs("storage-unavailable");
      expect(await releases(id)).toEqual({ releases: 1, last_release_reason: "storage-unavailable", recent: true });
      expect(await row(id)).toMatchObject({ status: "queued", attempts: 0, backed_off: true });

      // One short of the cap the job still goes back to the queue.
      await pool.query("UPDATE eval_voice_jobs SET releases = $2, last_released_at = now() - interval '1 hour' WHERE eval_result_id = $1",
        [id, VOICE_MAX_RELEASES - 2]);
      await releaseAs("scorer-unavailable");
      expect(await releases(id)).toEqual({ releases: VOICE_MAX_RELEASES - 1, last_release_reason: "scorer-unavailable", recent: true });
      expect(await getVoiceNaturalness(id)).toMatchObject({ status: "queued" });

      // The cap-th release fails it, without spending an attempt, and it is no longer claimed.
      await releaseAs("core-unavailable");
      expect(await releases(id)).toEqual({ releases: VOICE_MAX_RELEASES, last_release_reason: "core-unavailable", recent: true });
      expect(await row(id)).toMatchObject({ status: "failed", attempts: 0, worker_id: null, lease_id: null });
      expect(await heldBack(id)).toBe(false); // failed, not waiting: no backoff to show
      expect(await getVoiceNaturalness(id)).toEqual({ status: "failed", failureReason: "released-too-often", result: null });
      expect(warn.mock.calls.flat().join("\n")).toContain(`Result ${id} failed: released-too-often (${VOICE_MAX_RELEASES} releases)`);
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      expect(await claimAs(worker.auth)).toBeUndefined();

      const queuePath = "/api/admin/post-eval/queue";
      expect(await (await fetch(base + queuePath, { headers: admin })).json()).toMatchObject({ failed: 1, releasedOften: null });
      expect(await (await manage("POST", `${queuePath}/retry-failed`, admin, {})).json()).toEqual({ requeued: 1 });
      expect(await releases(id)).toEqual({ releases: 0, last_release_reason: null, recent: null });
      expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
      expect(await getVoiceNaturalness(id)).toMatchObject({ status: "queued" });
      // A fresh run: one release no longer fails it, and the backoff starts over.
      await releaseAs("storage-unavailable");
      expect(await row(id)).toMatchObject({ status: "queued" });
      expect(await delay(id)).toBe(VOICE_RELEASE_DELAY_SECONDS);
    } finally {
      warn.mockRestore();
    }
  });

  it("holds a released job back twice as long after each release, at most an hour", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const delays: number[] = [];
    for (let release = 1; release <= 9; release++) {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      const claim = (await claimAs(worker.auth))!;
      expect((await report(claim, worker.auth, { released: true, reason: "storage-unavailable" })).status).toBe(204);
      delays.push(await delay(id));
    }
    expect(delays).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
    expect([VOICE_RELEASE_DELAY_SECONDS, VOICE_RELEASE_DELAY_MAX_SECONDS]).toEqual([60, 3600]);
  });

  it("keeps the release count through a per-job failure and clears it with a completed score", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const next = async () => {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      return (await claimAs(worker.auth))!;
    };
    for (let release = 1; release <= 3; release++) {
      expect((await report(await next(), worker.auth, { released: true, reason: "scorer-unavailable" })).status).toBe(204);
    }
    expect((await report(await next(), worker.auth, { failed: true, reason: "audio-unreadable" })).status).toBe(204);
    expect(await releases(id)).toMatchObject({ releases: 3, last_release_reason: "scorer-unavailable" });
    expect((await report(await next(), worker.auth, { released: true, reason: "scorer-unavailable" })).status).toBe(204);
    expect(await delay(id)).toBe(480); // the 4th release, still doubling
    expect((await report(await next(), worker.auth, { scorer, scores: [[7]] })).status).toBe(204);
    expect(await heldBack(id)).toBe(false); // completed: nothing to retry
    expect(await releases(id)).toEqual({ releases: 0, last_release_reason: null, recent: null });
    expect(await getVoiceNaturalness(id)).toMatchObject({ status: "completed", result: { score: 7 } });
  });

  it("rides out a 20-minute outage and fails a job only after about 14 hours of continuous releases", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    // A simulated clock: the outage starts at 0 and never ends. Each try (claim, a failing download,
    // the release) takes TRY seconds of it, and the worker takes the job again as soon as Core lets it.
    const TRY = 5;
    let clock = 0;
    const releasedAt: number[] = [];
    let atTwentyMinutes: Record<string, unknown> | undefined;
    for (;;) {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      const claim = await claimAs(worker.auth);
      expect(claim?.id, `try at ${clock} s`).toBe(id);
      clock += TRY;
      expect((await report(claim!, worker.auth, { released: true, reason: "storage-unavailable" })).status).toBe(204);
      releasedAt.push(clock);
      if ((await row(id)).status === "failed") break;
      const wait = await delay(id);
      if (!atTwentyMinutes && clock + wait > 20 * 60) atTwentyMinutes = { ...await row(id), ...await releases(id), dueAt: clock + wait };
      clock += wait;
    }
    // When a 20-minute outage ends the job is still queued, has spent no attempt, and is due about 31 minutes in.
    expect(atTwentyMinutes).toMatchObject({ status: "queued", attempts: 0, releases: 5, dueAt: 1885 });
    expect(releasedAt.filter((time) => time <= 20 * 60)).toHaveLength(5);
    // Continuous failure still reaches the cap: the 20th release, 50,580 s of backoff (14 h 3 min) after the first.
    expect(releasedAt).toHaveLength(VOICE_MAX_RELEASES);
    expect(releasedAt[VOICE_MAX_RELEASES - 1] - releasedAt[0] - (VOICE_MAX_RELEASES - 1) * TRY).toBe(50_580);
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 0 });
    expect(await getVoiceNaturalness(id)).toEqual({ status: "failed", failureReason: "released-too-often", result: null });
  });

  it("names only a job that failed by release as released too often", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    // Released often, but short of the cap, then failed on its own recording.
    await pool.query("UPDATE eval_voice_jobs SET releases = $2, last_release_reason = 'storage-unavailable' WHERE eval_result_id = $1",
      [id, VOICE_MAX_RELEASES - 1]);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      const claim = (await claimAs(worker.auth))!;
      expect((await report(claim, worker.auth, { failed: true, reason: "audio-unreadable" })).status).toBe(204);
    }
    expect(await getVoiceNaturalness(id)).toEqual({ status: "failed", result: null });
    // A worker cannot claim Core's reason for itself.
    await pool.query(`UPDATE eval_voice_jobs SET status = 'queued', attempts = 0, releases = 0, available_at = now()
      WHERE eval_result_id = $1`, [id]);
    const claim = (await claimAs(worker.auth))!;
    expect((await report(claim, worker.auth, { failed: true, reason: "released-too-often" })).status).toBe(400);
  });

  it("shows admins how many waiting jobs keep being released and why, and nobody else", async () => {
    const worker = await liveWorker();
    const ids: number[] = [];
    for (let index = 0; index < 7; index++) ids.push(await seedJob()); // seedJob parks the others; states are set below
    const set = (id: number, state: string, count: number, reason: string, minutesAgo: number) => pool.query(`
      UPDATE eval_voice_jobs SET status = $2, releases = $3, last_release_reason = $4,
        last_released_at = now() - $5 * interval '1 minute',
        worker_id = CASE WHEN $2 = 'running' THEN $6::int END, lease_id = CASE WHEN $2 = 'running' THEN gen_random_uuid() END,
        lease_until = CASE WHEN $2 = 'running' THEN now() + interval '90 seconds' END, attempts = CASE WHEN $2 = 'running' THEN 1 ELSE 0 END
      WHERE eval_result_id = $1`, [id, state, count, reason, minutesAgo, worker.id]);
    const summary = async () => (await (await fetch(base + "/api/admin/post-eval/queue", { headers: admin })).json()).releasedOften;
    expect(await summary()).toBeNull();
    await set(ids[0], "queued", VOICE_RELEASE_WARNING, "storage-unavailable", 5);
    await set(ids[1], "queued", 9, "storage-unavailable", 9);
    await set(ids[2], "running", 4, "scorer-unavailable", 1); // being scored again: still keeps being released
    await set(ids[3], "queued", VOICE_RELEASE_WARNING - 1, "scorer-unavailable", 0); // not yet repeatedly
    await set(ids[4], "failed", VOICE_MAX_RELEASES, "scorer-unavailable", 0); // no longer waiting
    await set(ids[5], "completed", 10, "scorer-unavailable", 0);
    expect(await summary()).toEqual({ jobs: 3, reason: "storage-unavailable" });
    // A tie goes to the reason seen most recently.
    await set(ids[6], "queued", 5, "scorer-unavailable", 2);
    expect(await summary()).toEqual({ jobs: 4, reason: "scorer-unavailable" });

    // Non-admins: no queue, and the job page carries no release details.
    await pool.query("UPDATE post_eval_workers SET last_seen_at = now() WHERE id = $1", [worker.id]);
    expect((await fetch(base + "/api/admin/post-eval/queue", { headers: basic })).status).toBe(403);
    expect((await fetch(base + "/api/admin/post-eval/queue", { headers: premium })).status).toBe(403);
    expect(await getVoiceNaturalness(ids[1])).toEqual({ status: "queued", stalled: false, fleet: "online", result: null });
    expect(await getVoiceNaturalness(ids[2])).toEqual({ status: "running", result: null });
    expect(JSON.stringify(await (await fetch(base + fleetPath, { headers: basic })).json())).not.toMatch(/releas/i);
  });

  it("fails a job after its per-job attempts, and an admin can requeue failed jobs", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    expect((await report({ id, lease: "f41ea640-9989-4e15-b4f1-0a47d1c2263d" }, worker.auth, { failed: true })).status).toBe(409);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
      const claim = (await claimAs(worker.auth))!;
      expect(claim.id).toBe(id);
      expect((await report(claim, worker.auth, { failed: true, reason: "nonsense" })).status).toBe(400);
      expect((await report(claim, worker.auth, { failed: true, reason: "recording-mismatch" })).status).toBe(204);
      expect(await row(id)).toMatchObject({ status: attempt < 3 ? "queued" : "failed", attempts: attempt });
      // A retry waits; the failed job has nothing to wait for.
      expect(await heldBack(id), `attempt ${attempt}`).toBe(attempt < 3);
    }
    await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
    expect(await claimAs(worker.auth)).toBeUndefined();
    expect(await getVoiceNaturalness(id)).toEqual({ status: "failed", result: null });

    const queuePath = "/api/admin/post-eval/queue";
    expect((await fetch(base + queuePath, { headers: basic })).status).toBe(403);
    expect((await manage("POST", `${queuePath}/retry-failed`, basic, {})).status).toBe(403);
    expect(await (await fetch(base + queuePath, { headers: admin })).json()).toMatchObject({ failed: 1 });
    const retried = await manage("POST", `${queuePath}/retry-failed`, admin, {});
    expect(await retried.json()).toEqual({ requeued: 1 });
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect((await claimAs(worker.auth))?.id).toBe(id);
  });

  it("reads an expired lease as queued (stalled) or failed, never in progress, and marks it on the next claim", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const claim = (await claimAs(worker.auth))!;
    expect(await getVoiceNaturalness(id)).toEqual({ status: "running", result: null });
    await pool.query("UPDATE eval_voice_jobs SET lease_until = now() - interval '1 second' WHERE eval_result_id = $1", [id]);
    expect(await getVoiceNaturalness(id)).toEqual({ status: "queued", stalled: true, fleet: "online", result: null });
    await pool.query("UPDATE post_eval_workers SET last_seen_at = now() - interval '5 minutes'");
    expect((await getVoiceNaturalness(id))?.fleet).toBe("offline");
    await pool.query("UPDATE post_eval_workers SET enabled = false");
    expect((await getVoiceNaturalness(id))?.fleet).toBe("none");
    await pool.query("UPDATE post_eval_workers SET enabled = (id = $1)", [worker.id]);
    await pool.query("UPDATE eval_voice_jobs SET attempts = 3 WHERE eval_result_id = $1", [id]);
    expect(await getVoiceNaturalness(id)).toEqual({ status: "failed", result: null });
    expect((await report(claim, worker.auth, { released: true, reason: "worker-stopping" })).status).toBe(409);
    expect(await claimAs(worker.auth)).toBeUndefined();
    expect((await row(id)).status).toBe("failed");
  });

  it("records a worker's unavailable scorer: admins see why and since when, others only that scoring is paused", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const statusPath = "/api/vox-eval-sondad/status";
    const send = (body: unknown, headers = worker.auth) => fetch(base + statusPath, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const listed = async () => (await (await fetch(base + adminPath, { headers: admin })).json() as Array<Record<string, unknown>>)
      .find((item) => item.id === worker.id)!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await pool.query("UPDATE post_eval_workers SET last_seen_at = NULL, scorer_status = NULL WHERE id = $1", [worker.id]);
      expect((await getVoiceNaturalness(id))?.fleet).toBe("offline");
      expect((await send({ scorer: "unavailable" }, {})).status).toBe(401);
      for (const body of [{ scorer: "down" }, { scorer: "unavailable", extra: 1 }, { scorer: "unavailable", reason: "x".repeat(201) },
        { scorer: "unavailable", since: "yesterday" }]) {
        expect((await send(body)).status, JSON.stringify(body)).toBe(400);
      }
      const since = new Date(Date.now() - 5 * 60_000).toISOString();
      const reason = "Sonda is not ready: TypeError: fetch failed (ECONNREFUSED)";
      expect((await send({ scorer: "unavailable", reason: `${reason}\u0007 via\u202E https:\u200B//user:secret@sonda.example/health`, since })).status).toBe(204);
      expect(await listed()).toMatchObject({
        status: "scorer-unavailable", scorerReason: `${reason} via <url>`, scorerSince: since, lastSeenAt: expect.any(String),
      });
      // Non-admins: the state only, no reason and no time.
      expect((await (await fetch(base + fleetPath, { headers: basic })).json()).find((item: { id: number }) => item.id === worker.id))
        .toEqual({ id: worker.id, name: "Vox GPU 03", status: "scorer-unavailable" });
      expect(await getVoiceNaturalness(id)).toEqual({ status: "queued", stalled: false, fleet: "scorer-unavailable", result: null });
      expect(warn.mock.calls.flat().filter((line) => String(line).includes("reports its scorer unavailable"))).toEqual([
        `[post-eval] Worker ${worker.id} reports its scorer unavailable: ${reason} via <url>`,
      ]);

      // Later reports keep the outage's start (and a since in the future is never taken); only the first is logged.
      expect((await send({ scorer: "unavailable", reason: "Sonda is not ready: HttpError: HTTP 503" })).status).toBe(204);
      expect(await listed()).toMatchObject({ scorerReason: "Sonda is not ready: HttpError: HTTP 503", scorerSince: since });
      expect((await send({ scorer: "unavailable", since: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(204);
      expect(Date.parse((await listed()).scorerSince as string)).toBeLessThanOrEqual(Date.now());
      expect((await listed()).scorerReason).toBeNull();
      // Nor one more than POST_EVAL_SCORER_SINCE_MAX_DAYS back: stored as that long ago. One within it is kept.
      const days = (n: number) => n * 86_400_000;
      for (const old of [new Date(Date.now() - days(40)).toISOString(), "0001-01-01T00:00:00Z"]) {
        expect((await send({ scorer: "unavailable", since: old })).status, old).toBe(204);
        expect(Math.abs(Date.parse((await listed()).scorerSince as string) - (Date.now() - days(POST_EVAL_SCORER_SINCE_MAX_DAYS))), old)
          .toBeLessThan(60_000);
      }
      const recent = new Date(Date.now() - days(POST_EVAL_SCORER_SINCE_MAX_DAYS - 1)).toISOString();
      expect((await send({ scorer: "unavailable", since: recent })).status).toBe(204);
      expect((await listed()).scorerSince).toBe(recent);
      expect(warn.mock.calls.flat().filter((line) => String(line).includes("reports its scorer unavailable"))).toHaveLength(1);

      // Another worker in contact with a working scorer: the fleet can score.
      const { rows: [other] } = await pool.query(`INSERT INTO post_eval_workers (name, token_hash, last_seen_at)
        VALUES ('Vox GPU ok', $1, now()) RETURNING id`, [hashToken(`pe_${"e".repeat(64)}`)]);
      expect((await getVoiceNaturalness(id))?.fleet).toBe("online");
      await pool.query("DELETE FROM post_eval_workers WHERE id = $1", [other.id]);

      // Reports stop: once Core hasn't heard from the worker for a minute it is offline, whatever it last said.
      await pool.query("UPDATE post_eval_workers SET last_seen_at = now() - interval '61 seconds' WHERE id = $1", [worker.id]);
      expect(await listed()).toMatchObject({ status: "offline", scorerReason: null, scorerSince: null });
      expect((await getVoiceNaturalness(id))?.fleet).toBe("offline");

      // A claim means the worker's readiness check passed: the scorer is ok again.
      expect((await send({ scorer: "unavailable", reason })).status).toBe(204);
      const claim = (await claimAs(worker.auth))!;
      expect(claim.id).toBe(id);
      expect(await listed()).toMatchObject({ status: "busy", scorerReason: null, scorerSince: null });
      const { rows: [stored] } = await pool.query("SELECT scorer_status, scorer_reason, scorer_since FROM post_eval_workers WHERE id = $1", [worker.id]);
      expect(stored).toEqual({ scorer_status: "ok", scorer_reason: null, scorer_since: null });
      expect((await report(claim, worker.auth, { released: true, reason: "worker-stopping" })).status).toBe(204);
      expect(await listed()).toMatchObject({ status: "online" });

      // So does a lease renewal, and a report of "ok".
      for (const recover of ["renew", "ok"] as const) {
        expect((await send({ scorer: "unavailable", reason })).status).toBe(204);
        if (recover === "ok") expect((await send({ scorer: "ok", reason: "ignored", since })).status).toBe(204);
        else {
          await pool.query("UPDATE eval_voice_jobs SET available_at = now() WHERE eval_result_id = $1", [id]);
          const renewing = (await claimAs(worker.auth))!;
          await pool.query("UPDATE post_eval_workers SET scorer_status = 'unavailable' WHERE id = $1", [worker.id]);
          expect((await fetch(`${base}/api/vox-eval-sondad/jobs/${renewing.id}/renew`, {
            method: "POST", headers: { ...worker.auth, "X-Vox-Voice-Lease": renewing.lease },
          })).status).toBe(204);
          expect((await report(renewing, worker.auth, { released: true, reason: "worker-stopping" })).status).toBe(204);
        }
        const { rows: [row] } = await pool.query("SELECT scorer_status, scorer_reason, scorer_since FROM post_eval_workers WHERE id = $1", [worker.id]);
        expect(row, recover).toEqual({ scorer_status: "ok", scorer_reason: null, scorer_since: null });
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("marks exhausted claims without waiting behind a row another transaction holds", async () => {
    const worker = await liveWorker();
    const held = await seedJob();
    await pool.query(`UPDATE eval_voice_jobs SET status = 'running', attempts = 3, lease_id = gen_random_uuid(),
      lease_until = now() - interval '1 second', worker_id = $2 WHERE eval_result_id = $1`, [held, worker.id]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM eval_voice_jobs WHERE eval_result_id = $1 FOR UPDATE", [held]);
      const claim = Promise.race([
        fetch(base + claimPath, { method: "POST", headers: worker.auth }).then((response) => response.status),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000)),
      ]);
      expect(await claim).toBe(204);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await claimAs(worker.auth)).toBeUndefined();
    expect((await row(held)).status).toBe("failed");
  });

  it("refuses an unknown or disabled worker token without taking a pooled connection", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const { rows: [disabled] } = await pool.query(
      "INSERT INTO post_eval_workers (name, token_hash, enabled) VALUES ('Vox GPU disabled', $1, false) RETURNING id",
      [hashToken(`pe_${"d".repeat(64)}`)]);
    const lease = "f41ea640-9989-4e15-b4f1-0a47d1c2263d";
    const routes: Array<[string, string]> = [
      ["GET", "/api/vox-eval-sondad/jobs/ready"], ["POST", claimPath], ["POST", `/api/vox-eval-sondad/jobs/${id}/renew`],
      ["GET", `/api/vox-eval-sondad/jobs/${id}/recordings/0`], ["POST", `/api/vox-eval-sondad/jobs/${id}/complete`],
      ["POST", "/api/vox-eval-sondad/status"],
    ];
    // pg's pool.query checks a client out with a callback and returns it after
    // the one statement; a transaction holds one from pool.connect() with no
    // arguments. Only the latter counts here.
    const connect = vi.spyOn(pool, "connect");
    const held = () => connect.mock.calls.filter((args) => args.length === 0).length;
    try {
      for (const token of [`pe_${"1".repeat(64)}`, `pe_${"d".repeat(64)}`]) {
        for (const [method, path] of routes) {
          const response = await fetch(base + path, { method, headers: {
            Authorization: `Bearer ${token}`, "X-Vox-Voice-Lease": lease, "Content-Type": "application/json",
          }, body: method === "POST" ? JSON.stringify({ released: true, reason: "worker-stopping" }) : undefined });
          expect(response.status, `${method} ${path}`).toBe(401);
        }
      }
      expect(held()).toBe(0);
      // A valid token goes on to the locked transaction.
      expect((await fetch(base + "/api/vox-eval-sondad/jobs/ready", { headers: worker.auth })).status).toBe(204);
      expect(held()).toBe(1);
    } finally {
      connect.mockRestore();
      await pool.query("DELETE FROM post_eval_workers WHERE id = $1", [disabled.id]);
    }
  });

  it("refuses a token revoked while its request waits for the worker lock", async () => {
    const created = await (await manage("POST", adminPath, admin, { name: "Vox GPU revoked" })).json();
    const headers = { Authorization: `Bearer ${created.token}` };
    const client = await pool.connect();
    let ready: Promise<Response> | undefined;
    try {
      await client.query("BEGIN");
      const { rows: [{ pid }] } = await client.query("SELECT pg_backend_pid() AS pid");
      await client.query("SELECT 1 FROM post_eval_workers WHERE id = $1 FOR UPDATE", [created.id]);
      // The plain check passes; the request then waits here for the worker lock.
      ready = fetch(base + "/api/vox-eval-sondad/jobs/ready", { headers });
      await vi.waitFor(async () => {
        await client.query("SELECT pg_stat_clear_snapshot()");
        const { rowCount } = await client.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
        expect(rowCount).toBe(1);
      });
      await client.query("UPDATE post_eval_workers SET token_hash = NULL, enabled = false WHERE id = $1", [created.id]);
      await client.query("COMMIT");
      expect((await ready).status).toBe(401);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await ready;
    }
  });

  it("never hands an analysis to a worker, even with a queue row", async () => {
    const worker = await liveWorker();
    const id = await seedJob({ kind: "analyze" });
    expect(await claimAs(worker.auth)).toBeUndefined();
    // A row forced into a running claim is still fenced off every worker route.
    const lease = "6f0c8a1e-4c55-4f0c-9d55-3f1f3f9d2a11";
    await pool.query(`UPDATE eval_voice_jobs SET status = 'running', attempts = 1, lease_id = $2,
      lease_until = now() + interval '90 seconds', worker_id = $3 WHERE eval_result_id = $1`, [id, lease, worker.id]);
    const headers = { ...worker.auth, "X-Vox-Voice-Lease": lease };
    expect((await fetch(`${base}/api/vox-eval-sondad/jobs/${id}/recordings/0`, { headers })).status).toBe(409);
    expect((await fetch(`${base}/api/vox-eval-sondad/jobs/${id}/renew`, { method: "POST", headers })).status).toBe(409);
  });

  it("answers recording downloads with distinct statuses for the lease, the job, and storage", async () => {
    const worker = await liveWorker();
    const id = await seedJob();
    const claim = (await claimAs(worker.auth))!;
    const headers = { ...worker.auth, "X-Vox-Voice-Lease": claim.lease };
    const get = (index: string | number, h = headers) => fetch(`${base}/api/vox-eval-sondad/jobs/${id}/recordings/${index}`, { headers: h });
    try {
      expect((await get(0)).status).toBe(200);
      expect((await get(1)).status).toBe(404); // no such recording in this job
      expect((await get("x")).status).toBe(404);
      expect((await get(0, { ...worker.auth, "X-Vox-Voice-Lease": "f41ea640-9989-4e15-b4f1-0a47d1c2263d" })).status).toBe(409);
      expect((await get(0, { Authorization: `Bearer pe_${"1".repeat(64)}`, "X-Vox-Voice-Lease": claim.lease })).status).toBe(401);
      storageObject.mode = "resized";
      expect((await get(0)).status).toBe(422); // differs from the recorded evidence: a per-job failure
      storageObject.mode = "missing";
      expect((await get(0)).status).toBe(404);
      storageObject.mode = "down";
      expect((await get(0)).status).toBe(503); // storage outage: the worker releases the job
      storageObject.mode = "guarded";
      expect((await get(0)).status).toBe(403); // the owner's endpoint refused by the SSRF guard: a per-job failure
      storageObject.mode = "system-denied";
      expect((await get(0)).status).toBe(503); // system storage refusing Core: an outage for every job
    } finally {
      storageObject.mode = "ok";
    }
  });

  it("passes on exactly the recorded size and never a byte past it", async () => {
    const through = async (chunks: string[], size: number) => {
      const out: string[] = [];
      const error = await pipeline(Readable.from(chunks.map((chunk) => Buffer.from(chunk))), exactSize(size),
        new Writable({ write(chunk, _encoding, callback) { out.push(String(chunk)); callback(); } }))
        .then(() => undefined, (caught: Error) => caught.message);
      return { out: out.join(""), error };
    };
    expect(await through(["w", "av"], 3)).toEqual({ out: "wav", error: undefined });
    expect(await through(["wav", "x"], 3)).toEqual({ out: "wav", error: "Recording is longer than its recorded 3 bytes" });
    expect(await through(["wa", "vx"], 3)).toEqual({ out: "wa", error: "Recording is longer than its recorded 3 bytes" });
    expect(await through(["w", "a"], 3)).toEqual({ out: "wa", error: "Recording ended at 2 of its recorded 3 bytes" });
  });

  it("holds a recording without a ContentLength to its recorded size, and breaks the body on any mismatch", async () => {
    const worker = await liveWorker();
    const id = await seedJob(); // a 3-byte recording
    const claim = (await claimAs(worker.auth))!;
    const headers = { ...worker.auth, "X-Vox-Voice-Lease": claim.lease };
    // Read the whole body: the bytes that arrived, and whether it ended cleanly. A mismatch
    // found before the first byte went out closes the connection before any status.
    const download = async () => {
      const chunks: Buffer[] = [];
      let status: number | undefined;
      let broken = false;
      try {
        const response = await fetch(`${base}/api/vox-eval-sondad/jobs/${id}/recordings/0`, { headers });
        status = response.status;
        for await (const chunk of response.body!) chunks.push(Buffer.from(chunk));
      } catch { broken = true; }
      return { status, body: Buffer.concat(chunks).toString(), broken };
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      storageObject.mode = "custom";
      // Exactly the recorded size passes, however it is chunked.
      storageObject.custom = () => ({ body: Readable.from([Buffer.from("w"), Buffer.from("av")]) });
      expect(await download()).toEqual({ status: 200, body: "wav", broken: false });

      // Longer than recorded: cut off at the recorded size, not at VOICE_AUDIO_LIMIT, and the
      // bucket's stream (endless here) is not drained.
      let pulled = 0;
      let closed = false;
      storageObject.custom = () => ({
        body: Readable.from((function* () {
          try {
            yield Buffer.from("wav");
            for (;;) { pulled++; yield Buffer.alloc(64 * 1024, 1); }
          } finally { closed = true; }
        })()),
      });
      const long = await download();
      expect(long.broken).toBe(true);
      expect(long.body.length).toBeLessThanOrEqual(3);
      await vi.waitFor(() => expect(closed).toBe(true));
      expect(pulled).toBeLessThan(64);
      // Over by one byte within a single chunk.
      storageObject.custom = () => ({ body: Readable.from([Buffer.from("wavx")]) });
      expect((await download()).broken).toBe(true);

      // Shorter than recorded: the stream ends cleanly at the bucket, but the worker must not see a clean end.
      storageObject.custom = () => ({ body: Readable.from([Buffer.from("w"), Buffer.from("a")]) });
      expect(await download()).toMatchObject({ broken: true });
      storageObject.custom = () => ({ body: Readable.from([]) });
      expect((await download()).broken).toBe(true);
      expect(warn.mock.calls.flat().join("\n")).toContain(`Download of result ${id}'s recording stopped: Recording ended at 2 of its recorded 3 bytes`);

      // A matching ContentLength doesn't excuse a short body either.
      storageObject.custom = () => ({ body: Readable.from([Buffer.from("wa")]), contentLength: 3 });
      expect((await download()).broken).toBe(true);

      // A recorded size outside the inputs' bounds is refused before any byte is read.
      storageObject.custom = () => ({ body: Readable.from([Buffer.from("wav")]) });
      for (const size of [VOICE_AUDIO_LIMIT + 1, 0, 2.5]) {
        await pool.query("UPDATE eval_voice_jobs SET inputs = jsonb_set(inputs, '{0,size}', $2::jsonb) WHERE eval_result_id = $1",
          [id, JSON.stringify(size)]);
        expect((await download()).status, String(size)).toBe(422);
      }
    } finally {
      storageObject.mode = "ok";
      storageObject.custom = undefined;
      warn.mockRestore();
    }
  });

  it("checks a download's claim when its lease would end: a renewed lease goes on, an ended one stops the stream", async () => {
    // Checked at the lease's end plus this margin (each case below leaves 1 s of lease).
    expect(DOWNLOAD_LEASE_MARGIN_MS).toBe(2000);

    const worker = await liveWorker();
    const id = await seedJob(); // a 3-byte recording
    const claim = (await claimAs(worker.auth))!;
    const headers = { ...worker.auth, "X-Vox-Voice-Lease": claim.lease };
    // The bucket sends one byte, then the rest after a pause (unless Core closes it first).
    const sources: Readable[] = [];
    const slowBody = (pauseMs: number) => () => {
      const body = new Readable({ read() {} });
      body.push("w");
      const timer = setTimeout(() => { body.push("av"); body.push(null); }, pauseMs);
      body.once("close", () => clearTimeout(timer));
      sources.push(body);
      return { body };
    };
    const download = async (during?: () => Promise<unknown>) => {
      const started = Date.now();
      const chunks: Buffer[] = [];
      let broken = false;
      let status: number | undefined;
      try {
        const response = await fetch(`${base}/api/vox-eval-sondad/jobs/${id}/recordings/0`, { headers });
        status = response.status;
        await during?.();
        for await (const chunk of response.body!) chunks.push(Buffer.from(chunk));
      } catch { broken = true; }
      return { status, body: Buffer.concat(chunks).toString(), broken, seconds: (Date.now() - started) / 1000 };
    };
    const shortLease = () => pool.query("UPDATE eval_voice_jobs SET lease_until = now() + interval '1 second' WHERE eval_result_id = $1", [id]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      storageObject.mode = "custom";
      // Renewed mid-download (as the worker does every 25 s): the stream goes on past the old lease.
      await shortLease();
      storageObject.custom = slowBody(4000);
      const renewed = await download(async () => {
        expect((await fetch(`${base}/api/vox-eval-sondad/jobs/${id}/renew`, { method: "POST", headers })).status).toBe(204);
      });
      expect(renewed).toMatchObject({ status: 200, body: "wav", broken: false });
      expect(renewed.seconds).toBeGreaterThanOrEqual(3.5);

      // Renewed, then that lease runs out too: checked again at its new end, and cut there.
      await shortLease();
      storageObject.custom = slowBody(10_000);
      const renewedThenExpired = await download(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await pool.query("UPDATE eval_voice_jobs SET lease_until = now() + interval '2.5 seconds' WHERE eval_result_id = $1", [id]);
      });
      expect(renewedThenExpired.broken).toBe(true);
      expect(renewedThenExpired.seconds).toBeGreaterThanOrEqual(5);
      expect(renewedThenExpired.seconds).toBeLessThan(8.5);

      // The lease runs out: cut at its end plus the margin, not after five minutes.
      await shortLease();
      storageObject.custom = slowBody(10_000);
      const expired = await download();
      expect(expired).toMatchObject({ status: 200, broken: true });
      expect(expired.body.length).toBeLessThan(3);
      expect(expired.seconds).toBeLessThan(6);
      await vi.waitFor(() => expect(warn.mock.calls.flat().join("\n")).toContain(`Download of result ${id}'s recording stopped: its lease ended`));
      expect(sources.at(-1)!.destroyed).toBe(true); // the bucket's stream is closed too

      // The worker is disabled mid-download, and another worker claims the requeued job
      // (a fresh lease that runs well past the check): the first stream stops all the same.
      const other = await (await manage("POST", adminPath, admin, { name: "Vox GPU 04" })).json();
      const otherAuth = { Authorization: `Bearer ${other.token}` };
      await pool.query(`UPDATE eval_voice_jobs SET status = 'running', worker_id = $2, lease_id = $3,
        lease_until = now() + interval '1 second' WHERE eval_result_id = $1`, [id, worker.id, claim.lease]);
      const disabled = await download(async () => {
        expect((await manage("PATCH", `${adminPath}/${worker.id}`, admin, { action: "set-enabled", enabled: false })).status).toBe(204);
        expect((await claimAs(otherAuth))?.id).toBe(id);
      });
      expect(disabled.broken).toBe(true);
      expect(disabled.seconds).toBeLessThan(6);

      // A lease that ends before storage answers: the claim is gone (409).
      await liveWorker();
      await pool.query(`UPDATE eval_voice_jobs SET status = 'running', worker_id = $2, lease_id = $3,
        lease_until = now() + interval '1 second' WHERE eval_result_id = $1`, [id, worker.id, claim.lease]);
      storageObject.custom = undefined;
      storageObject.mode = "stall";
      expect((await download()).status).toBe(409);
    } finally {
      storageObject.mode = "ok";
      storageObject.custom = undefined;
      warn.mockRestore();
    }
  });
});
