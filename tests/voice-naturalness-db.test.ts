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
import { getVoiceNaturalness, registerVoiceNaturalnessRoutes, voiceInputs } from "../server/voice-naturalness";

describe.skipIf(!process.env.DATABASE_URL)("voice naturalness queue", () => {
  let base: string;
  let server: Server;
  let resultId: number;
  const token = "test-voice-worker";
  const auth = { Authorization: `Bearer ${token}` };
  const recordingId = `sha256:${"0".repeat(64)}`;
  const sourceFile = "recordings/input.wav";
  const claimPath = "/api/vox-eval-sondad/jobs/claim";

  beforeAll(async () => {
    vi.stubEnv("VOX_SONDAD_TOKEN", token);
    const { rows: [owner] } = await pool.query("INSERT INTO users (username, email) VALUES ('voice', 'voice@example.test') RETURNING id");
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
    await storage.updateEvalResultArtifacts(job.id, `jobs/${job.id}/artifacts.zip`, files, queue);
    const app = express();
    app.use(express.json());
    registerVoiceNaturalnessRoutes(app);
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await pool.end();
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
    const recording = await fetch(`${base}${workPath}/recordings/0`, { headers: firstHeaders });
    expect(recording.status).toBe(200);
    expect(await recording.text()).toBe("wav");
    expect((await fetch(`${base}${workPath}/renew`, { method: "POST", headers: firstHeaders })).status).toBe(204);

    await pool.query("UPDATE eval_voice_jobs SET lease_until = now() - interval '1 second' WHERE eval_result_id = $1", [resultId]);
    const second = await (await fetch(base + claimPath, { method: "POST", headers: auth })).json();
    expect(second.lease).not.toBe(first.lease);
    expect((await fetch(`${base}${workPath}/recordings/0`, { headers: firstHeaders })).status).toBe(409);
    const complete = (scores: unknown, lease: string) => fetch(`${base}${workPath}/complete`, {
      method: "POST", headers: { ...auth, "X-Vox-Voice-Lease": lease, "Content-Type": "application/json" },
      body: JSON.stringify({ profileVersion: "1.0.0", scores }),
    });
    expect((await complete([[7, 9]], first.lease)).status).toBe(409);
    expect((await complete([[7]], second.lease)).status).toBe(400);
    expect((await complete([[7, 9]], second.lease)).status).toBe(204);
    expect(await getVoiceNaturalness(resultId)).toMatchObject({
      status: "completed", result: { score: 7.67, ratedTurns: 2, eligibleTurns: 2, profileVersion: "1.0.0" },
    });
  });
});
