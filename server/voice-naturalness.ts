import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Express, Request, Response } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { recordingAnalyses } from "@shared/recording-analysis";
import { voiceCompletionSchema, voiceInputsSchema, VOICE_AUDIO_LIMIT, type VoiceInputs, type VoiceNaturalness } from "@shared/voice-naturalness";
import { previewArtifact } from "./artifact-preview";
import { getArtifactObjectStream } from "./s3";
import { hashToken, pool } from "./storage";

const LEASE_SECONDS = 90;
const MAX_ATTEMPTS = 3;

export function voiceInputs(jobId: number, rawData: unknown, files: unknown): VoiceInputs {
  if (!Array.isArray(files)) return [];
  return recordingAnalyses(rawData).flatMap((recording) => {
    const file = files.find((item) => item?.name === recording.file);
    const artifact = previewArtifact(jobId, file);
    if (!artifact?.contentType?.startsWith("audio/") || recording.agentChannel === undefined || recording.captureValid === false) return [];
    const turns = recording.turns.flatMap((turn) => {
      if (!turn.agentSpans.length) return [];
      return [{
        id: turn.id,
        startS: Math.min(...turn.agentSpans.map((span) => span.start_s)),
        endS: Math.max(...turn.agentSpans.map((span) => span.end_s)),
      }];
    });
    const parsed = voiceInputsSchema.element.safeParse({
      name: recording.file, key: artifact.key, size: file.size,
      recordingId: recording.recordingId, agentChannel: recording.agentChannel, turns,
    });
    return parsed.success ? [parsed.data] : [];
  });
}

export async function getVoiceNaturalness(resultId: number): Promise<VoiceNaturalness | undefined> {
  const { rows } = await pool.query<VoiceNaturalness>(
    "SELECT status, result FROM eval_voice_jobs WHERE eval_result_id = $1", [resultId],
  );
  return rows[0];
}

export function summarizeNaturalness(inputs: VoiceInputs, submission: z.infer<typeof voiceCompletionSchema>): VoiceNaturalness["result"] {
  if (submission.scores.length !== inputs.length) return null;
  let ratedTurns = 0;
  let eligibleTurns = 0;
  let scoredSeconds = 0;
  let weightedScore = 0;
  const recordings: NonNullable<VoiceNaturalness["result"]>["recordings"] = [];
  for (const [index, input] of Array.from(inputs.entries())) {
    const scores = submission.scores[index];
    if (scores.length !== input.turns.length) return null;
    const turns = input.turns.map((turn, turnIndex) => {
      const score = scores[turnIndex];
      eligibleTurns++;
      if (score !== null) {
        ratedTurns++;
        const duration = turn.endS - turn.startS;
        scoredSeconds += duration;
        weightedScore += score * duration;
      }
      return { ...turn, score };
    });
    recordings.push({ file: input.name, turns });
  }
  return {
    score: scoredSeconds ? Math.round(weightedScore / scoredSeconds * 100) / 100 : null,
    ratedTurns, eligibleTurns, profileVersion: submission.profileVersion, recordings,
  };
}

async function withWorker<T>(
  req: Request, res: Response, run: (client: PoolClient, workerId: number) => Promise<T>,
): Promise<T | undefined> {
  const token = /^Bearer (pe_[a-f0-9]{64})$/.exec(req.get("Authorization") ?? "")?.[1];
  if (!token) {
    res.sendStatus(401);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Lock the worker before the job so issuing a claim and rotating a token
    // cannot cross. Simultaneous claims with one token also serialize here.
    const { rows: [worker] } = await client.query<{ id: number }>(
      "SELECT id FROM post_eval_workers WHERE token_hash = $1 AND enabled FOR UPDATE",
      [hashToken(token)],
    );
    if (!worker) {
      await client.query("ROLLBACK");
      res.sendStatus(401);
      return;
    }
    const result = await run(client, worker.id);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function recordContact(client: PoolClient, workerId: number) {
  await client.query(`
    UPDATE post_eval_workers SET last_seen_at = now()
    WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at <= now() - interval '15 seconds')
  `, [workerId]);
}

async function currentClaim(client: PoolClient, workerId: number, req: Request) {
  const id = z.coerce.number().int().positive().max(2_147_483_647).safeParse(req.params.id);
  const lease = z.string().uuid().safeParse(req.get("X-Vox-Voice-Lease"));
  if (!id.success || !lease.success) return undefined;
  const { rows } = await client.query<{ id: number; lease: string; owner_id: number | null; inputs: VoiceInputs }>(`
    SELECT q.eval_result_id AS id, q.lease_id AS lease, q.inputs, j.created_by AS owner_id
    FROM eval_voice_jobs q
    JOIN eval_results r ON r.id = q.eval_result_id
    JOIN eval_jobs j ON j.id = r.eval_job_id
    WHERE q.eval_result_id = $1 AND q.lease_id = $2 AND q.status = 'running' AND q.lease_until > now()
      AND q.worker_id = $3
  `, [id.data, lease.data, workerId]);
  return rows[0];
}

export function registerVoiceNaturalnessRoutes(app: Express) {
  const base = "/api/vox-eval-sondad/jobs";
  app.get(`${base}/ready`, async (req, res, next) => {
    try {
      const ready = await withWorker(req, res, async () => true);
      if (ready) res.sendStatus(204);
    } catch (error) { next(error); }
  });
  app.post(`${base}/claim`, async (req, res, next) => {
    try {
      const lease = randomUUID();
      const claim = await withWorker(req, res, async (client, workerId) => {
        await recordContact(client, workerId);
        const { rows } = await client.query<{ id: number; inputs: VoiceInputs }>(`
        WITH exhausted AS (
          UPDATE eval_voice_jobs SET status = 'failed', worker_id = NULL, lease_id = NULL, lease_until = NULL
          WHERE status = 'running' AND lease_until <= now() AND attempts >= $3
        ), candidate AS (
          SELECT eval_result_id FROM eval_voice_jobs
          WHERE attempts < $3 AND ((status = 'queued' AND available_at <= now())
            OR (status = 'running' AND lease_until <= now()))
            AND NOT EXISTS (SELECT 1 FROM eval_voice_jobs
              WHERE worker_id = $4 AND status = 'running' AND lease_until > now())
          ORDER BY available_at, eval_result_id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE eval_voice_jobs q SET status = 'running', worker_id = $4, lease_id = $1,
          lease_until = now() + $2 * interval '1 second', attempts = attempts + 1
        FROM candidate WHERE q.eval_result_id = candidate.eval_result_id
        RETURNING q.eval_result_id AS id, q.inputs
        `, [lease, LEASE_SECONDS, MAX_ATTEMPTS, workerId]);
        return rows[0] ?? null;
      });
      if (claim === undefined) return;
      if (!claim) return void res.sendStatus(204);
      res.json({
        id: claim.id, lease,
        recordings: claim.inputs.map(({ key: _key, ...input }) => input),
      });
    } catch (error) { next(error); }
  });

  app.post(`${base}/:id/renew`, async (req, res, next) => {
    try {
      const status = await withWorker(req, res, async (client, workerId) => {
        const claim = await currentClaim(client, workerId, req);
        if (!claim) return 409;
        const updated = await client.query(`
          UPDATE eval_voice_jobs SET lease_until = now() + $3 * interval '1 second'
          WHERE eval_result_id = $1 AND lease_id = $2 AND status = 'running' AND lease_until > now()
        `, [claim.id, claim.lease, LEASE_SECONDS]);
        if (!updated.rowCount) return 409;
        await recordContact(client, workerId);
        return 204;
      });
      if (status) res.sendStatus(status);
    } catch (error) { next(error); }
  });

  app.get(`${base}/:id/recordings/:index`, async (req, res, next) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5 * 60_000);
    const close = () => controller.abort();
    res.once("close", close);
    try {
      const claim = await withWorker(req, res, (client, workerId) => currentClaim(client, workerId, req));
      if (res.headersSent) return;
      if (!claim) return void res.sendStatus(409);
      const index = z.coerce.number().int().nonnegative().safeParse(req.params.index);
      const recording = index.success ? claim.inputs[index.data] : undefined;
      if (!recording || claim.owner_id === null) return void res.sendStatus(404);
      const object = await getArtifactObjectStream(claim.owner_id, recording.key, controller.signal);
      try {
        if (object.contentLength != null && object.contentLength !== recording.size) return void res.sendStatus(409);
        res.set({ "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store" });
        let bytes = 0;
        const limit = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            callback(bytes <= VOICE_AUDIO_LIMIT ? null : new Error("Recording too large"), chunk);
          },
        });
        await pipeline(object.body, limit, res, { signal: controller.signal });
      } finally { object.close(); }
    } catch (error) { if (!res.headersSent && !res.destroyed) next(error); }
    finally {
      clearTimeout(timer);
      res.off("close", close);
    }
  });

  app.post(`${base}/:id/complete`, async (req, res, next) => {
    try {
      const status = await withWorker(req, res, async (client, workerId) => {
        const claim = await currentClaim(client, workerId, req);
        if (!claim) return 409;
        const failed = req.body?.failed === true;
        const submission = voiceCompletionSchema.safeParse(req.body);
        const result = submission.success ? summarizeNaturalness(claim.inputs, submission.data) : null;
        if (!failed && !result) return 400;
        const updated = await client.query(`
          UPDATE eval_voice_jobs SET worker_id = NULL, lease_id = NULL, lease_until = NULL,
            status = CASE WHEN NOT $3 THEN 'completed' WHEN attempts >= $4 THEN 'failed' ELSE 'queued' END,
            available_at = now() + interval '30 seconds', result = $5::jsonb
          WHERE eval_result_id = $1 AND lease_id = $2 AND status = 'running' AND lease_until > now()
        `, [claim.id, claim.lease, failed, MAX_ATTEMPTS, result && !failed ? JSON.stringify(result) : null]);
        return updated.rowCount ? 204 : 409;
      });
      if (status) res.sendStatus(status);
    } catch (error) { next(error); }
  });
}
