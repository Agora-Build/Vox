import express from "express";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  if (process.env.DATABASE_URL) {
    const { prepareIsolatedCoreDb } = await import("./helpers/isolated-core-db");
    process.env.DATABASE_URL = await prepareIsolatedCoreDb(process.env.DATABASE_URL, "vox_test_voice_scoring");
  }
});

vi.mock("../server/s3", () => ({
  getArtifactObjectStream: async () => ({
    body: Readable.from([Buffer.from("wav")]), contentLength: 3, close: () => {},
  }),
}));

import { pool, storage } from "../server/storage";
import { registerPostEvalWorkerRoutes } from "../server/post-eval-workers";
import { getVoiceNaturalness, registerVoiceNaturalnessRoutes, voiceInputs } from "../server/voice-naturalness";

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
    const complete = (scores: unknown, lease: string, headers = otherAuth) => fetch(`${base}${workPath}/complete`, {
      method: "POST", headers: { ...headers, "X-Vox-Voice-Lease": lease, "Content-Type": "application/json" },
      body: JSON.stringify({ profileVersion: "1.0.0", scores }),
    });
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
      status: "completed", result: { score: 7.67, ratedTurns: 2, eligibleTurns: 2, profileVersion: "1.0.0" },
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
});
