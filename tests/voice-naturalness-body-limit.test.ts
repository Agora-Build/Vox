import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  registerVoiceWorkerBodyParsers, VOICE_COMPLETION_BODY_LIMIT, VOICE_WORKER_BODY_LIMIT,
} from "../server/voice-naturalness";
import { POST_EVAL_SCORER_REASON_MAX } from "../shared/post-eval";
import { VOICE_MAX_RECORDINGS, VOICE_MAX_TURNS, voiceCompletionSchema } from "../shared/voice-naturalness";

/**
 * Post-Eval worker routes (/api/vox-eval-sondad/*) are bounded before the
 * worker's token is checked: Core's general JSON parser takes 50 MB from
 * anyone. Each route's limit fits the largest body a worker can send.
 */

// The longest completion: every score at the most characters JSON gives a 0-10 number.
const longestScore = 0.0000012345678901234567;
const largestCompletion = () => JSON.stringify({
  scorer: { id: "sonda-utmos-batch-v1", schemaVersion: "9999.9999.9999.9999", model: "M".repeat(64), device: "mixed",
    sondaVersion: `a${"b".repeat(199)}` },
  scores: Array.from({ length: VOICE_MAX_RECORDINGS }, () => Array<number>(VOICE_MAX_TURNS).fill(longestScore)),
});
// A JSON body of exactly `bytes` bytes.
const bodyOf = (bytes: number) => JSON.stringify({ pad: "x".repeat(bytes - '{"pad":""}'.length) });

describe("Post-Eval worker routes: body limits before authentication", () => {
  let server: Server;
  let base: string;
  const reached: string[] = [];

  beforeAll(async () => {
    const app = express();
    registerVoiceWorkerBodyParsers(app);
    app.use(express.json({ limit: "50mb" })); // Core's general parser, mounted after (server/index.ts)
    // Stands in for the worker routes, whose first step is the token check.
    app.post(/^\/api\//, (req, res) => {
      reached.push(req.path);
      res.sendStatus(401);
    });
    app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.sendStatus(err.status ?? 500);
    });
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server?.close(); });

  const post = (path: string, body: string) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body });

  it("sizes the completion limit from the turn and recording caps, and keeps others small", () => {
    const body = largestCompletion();
    expect(voiceCompletionSchema.safeParse(JSON.parse(body)).success).toBe(true);
    expect(JSON.stringify(longestScore)).toHaveLength(24);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(VOICE_COMPLETION_BODY_LIMIT);
    expect(VOICE_COMPLETION_BODY_LIMIT).toBeLessThan(5 * 1024 * 1024);
    // The longest status report: every reason character escaped (\u0001 is six bytes).
    const report = JSON.stringify({ scorer: "unavailable", reason: "\u0001".repeat(POST_EVAL_SCORER_REASON_MAX), since: new Date().toISOString() });
    expect(Buffer.byteLength(report)).toBeLessThan(VOICE_WORKER_BODY_LIMIT);
  });

  it("refuses a body over its route's limit with 413 before the route runs", async () => {
    for (const path of ["/api/vox-eval-sondad/status", "/api/vox-eval-sondad/jobs/claim", "/api/vox-eval-sondad/jobs/7/renew"]) {
      expect((await post(path, bodyOf(VOICE_WORKER_BODY_LIMIT + 1))).status, path).toBe(413);
      expect((await post(path, bodyOf(VOICE_WORKER_BODY_LIMIT))).status, path).toBe(401);
    }
    const complete = "/api/vox-eval-sondad/jobs/7/complete";
    expect((await post(complete, bodyOf(VOICE_COMPLETION_BODY_LIMIT + 1))).status).toBe(413);
    expect((await post(complete, largestCompletion())).status).toBe(401);
    expect((await post(complete, JSON.stringify({ released: true, reason: "worker-stopping" }))).status).toBe(401);
    // Only bodies within the limits reached a route; other routes keep the general limit.
    expect(reached).toEqual([
      "/api/vox-eval-sondad/status", "/api/vox-eval-sondad/jobs/claim", "/api/vox-eval-sondad/jobs/7/renew", complete, complete,
    ]);
    expect((await post("/api/eval-agent/jobs/7/artifacts", bodyOf(VOICE_COMPLETION_BODY_LIMIT + 1))).status).toBe(401);
  });
});

// Core as it runs (server/index.ts mounts the parsers): the dev server must be running.
describe("Post-Eval worker routes on the running Core", () => {
  const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:5000";
  const post = (path: string, body: string) => fetch(BASE_URL + path, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer pe_${"0".repeat(64)}` }, body,
  });

  it("answers 413 to an oversized body and 401 to an unknown token", async () => {
    expect((await post("/api/vox-eval-sondad/status", bodyOf(VOICE_WORKER_BODY_LIMIT + 1))).status).toBe(413);
    expect((await post("/api/vox-eval-sondad/status", JSON.stringify({ scorer: "unavailable" }))).status).toBe(401);
    expect((await post("/api/vox-eval-sondad/jobs/7/complete", bodyOf(VOICE_COMPLETION_BODY_LIMIT + 1))).status).toBe(413);
  });
});
