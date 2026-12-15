import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import express, { type Express, type Request, type Response } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  POST_EVAL_ONLINE_SECONDS, POST_EVAL_SCORER_REASON_MAX, POST_EVAL_SCORER_SINCE_MAX_DAYS, postEvalWorkerStatusSchema,
} from "@shared/post-eval";
import { recordingAnalyses } from "@shared/recording-analysis";
import {
  agentSpeechSeconds, voiceCompletionSchema, voiceFailureSchema, voiceInputsSchema, voiceReleaseSchema,
  VOICE_AUDIO_LIMIT, VOICE_MAX_ATTEMPTS, VOICE_MAX_RECORDINGS, VOICE_MAX_RELEASES, VOICE_MAX_TURNS,
  VOICE_RELEASE_DELAY_MAX_SECONDS, VOICE_RELEASE_DELAY_SECONDS, type VoiceInputs, type VoiceNaturalness,
} from "@shared/voice-naturalness";
import { previewArtifact } from "./artifact-preview";
import { artifactStorageFailure, getArtifactObjectStream } from "./s3";
import { hashToken, pool } from "./storage";

/** The stored recording turned out longer or shorter than the size aeval recorded. */
class RecordingSizeError extends Error {
  name = "RecordingSizeError";
}

/**
 * Pass through exactly `size` bytes: fail as soon as more arrive (the chunk
 * that overshoots is not passed on, and the source is no longer read) and
 * fail at the end if fewer did.
 * The download route uses it on every recording, including when the bucket
 * sent no ContentLength to check first.
 */
export function exactSize(size: number): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > size) return callback(new RecordingSizeError(`Recording is longer than its recorded ${size} bytes`));
      callback(null, chunk);
    },
    flush(callback) {
      callback(bytes === size ? null : new RecordingSizeError(`Recording ended at ${bytes} of its recorded ${size} bytes`));
    },
  });
}

const LEASE_SECONDS = 90;
const MAX_ATTEMPTS = VOICE_MAX_ATTEMPTS;
/** A recording download never runs longer than this, however often its lease is renewed. */
const MAX_DOWNLOAD_MS = 5 * 60_000;
/**
 * How far past its lease's end a recording download may run before Core
 * checks the claim again, so a renewal already on its way can land.
 */
export const DOWNLOAD_LEASE_MARGIN_MS = 2000;
/** A per-job failure waits this long before another attempt. */
const RETRY_DELAY_SECONDS = 30;

/** A result whose recording evidence is over VOICE_MAX_RECORDINGS or VOICE_MAX_TURNS. */
export class VoiceInputsLimitError extends Error {
  name = "VoiceInputsLimitError";
}

/**
 * The scoring inputs for a result's recordings. Throws VoiceInputsLimitError
 * when there are more than VOICE_MAX_RECORDINGS of them, or one has more than
 * VOICE_MAX_TURNS agent turns: the whole result is then not scored, never a
 * silently trimmed part of it.
 */
export function voiceInputs(jobId: number, rawData: unknown, files: unknown): VoiceInputs {
  if (!Array.isArray(files)) return [];
  const inputs = recordingAnalyses(rawData).flatMap((recording) => {
    const file = files.find((item) => item?.name === recording.file);
    const artifact = previewArtifact(jobId, file);
    if (!artifact?.contentType?.startsWith("audio/") || recording.agentChannel === undefined || recording.captureValid === false) return [];
    const turns = recording.turns.flatMap((turn) => {
      if (!turn.agentSpans.length) return [];
      return [{
        id: turn.id,
        startS: Math.min(...turn.agentSpans.map((span) => span.start_s)),
        endS: Math.max(...turn.agentSpans.map((span) => span.end_s)),
        spans: turn.agentSpans.map((span) => ({ startS: span.start_s, endS: span.end_s })),
      }];
    });
    if (turns.length > VOICE_MAX_TURNS) {
      throw new VoiceInputsLimitError(`a recording has ${turns.length} agent turns (at most ${VOICE_MAX_TURNS})`);
    }
    const parsed = voiceInputsSchema.element.safeParse({
      name: recording.file, key: artifact.key, size: file.size,
      recordingId: recording.recordingId, agentChannel: recording.agentChannel, turns,
    });
    return parsed.success ? [parsed.data] : [];
  });
  if (inputs.length > VOICE_MAX_RECORDINGS) {
    throw new VoiceInputsLimitError(`${inputs.length} recordings (at most ${VOICE_MAX_RECORDINGS})`);
  }
  return inputs;
}

/**
 * What an artifact upload queues for scoring: only a completed eval job (never
 * an analysis, which uploads no artifacts) with an owner, and only for the
 * result row that existed before the upload — a synthetic row made for a
 * failed job carries no recording evidence. Evidence over the queue's limits
 * (VOICE_MAX_RECORDINGS, VOICE_MAX_TURNS) queues nothing and is logged; the
 * upload itself still succeeds.
 */
export function voiceQueueRequest(
  job: { id: number; status: string; kind?: string | null; createdBy: number | null },
  result: { id: number; rawData: unknown } | undefined,
  files: unknown,
): { resultId: number; inputs: VoiceInputs } | undefined {
  if (job.status !== "completed" || job.kind === "analyze" || job.createdBy == null || !result) return undefined;
  try {
    return { resultId: result.id, inputs: voiceInputs(job.id, result.rawData, files) };
  } catch (error) {
    if (!(error instanceof VoiceInputsLimitError)) throw error;
    console.warn(`[post-eval] Result ${result.id} not queued for scoring: ${error.message}`);
    return undefined;
  }
}

/**
 * What the job page shows about a result's scoring. Visible to anyone who can
 * view the job, so it carries no release counts or reasons — only that a
 * failed job failed by being released too often (VOICE_MAX_RELEASES releases
 * fail a job in the same statement, and Retry failed resets the count, so a
 * failed row at the cap failed that way).
 */
export async function getVoiceNaturalness(resultId: number): Promise<VoiceNaturalness | undefined> {
  const { rows: [row] } = await pool.query<VoiceNaturalness & { stalled: boolean; released_too_often: boolean }>(`
    SELECT
      CASE WHEN q.status = 'running' AND q.lease_until <= now()
        THEN CASE WHEN q.attempts >= $2 THEN 'failed' ELSE 'queued' END
        ELSE q.status END AS status,
      q.status = 'running' AND q.lease_until <= now() AND q.attempts < $2 AS stalled,
      q.status = 'failed' AND q.releases >= $3 AS released_too_often,
      CASE WHEN NOT EXISTS (SELECT 1 FROM post_eval_workers w WHERE w.enabled) THEN 'none'
        WHEN EXISTS (SELECT 1 FROM post_eval_workers w WHERE w.enabled
          AND w.last_seen_at > now() - $4 * interval '1 second'
          AND w.scorer_status IS DISTINCT FROM 'unavailable') THEN 'online'
        -- In contact, but every such worker's scorer is unavailable: paused.
        WHEN EXISTS (SELECT 1 FROM post_eval_workers w WHERE w.enabled
          AND w.last_seen_at > now() - $4 * interval '1 second') THEN 'scorer-unavailable'
        ELSE 'offline' END AS fleet,
      q.result
    FROM eval_voice_jobs q WHERE q.eval_result_id = $1
  `, [resultId, MAX_ATTEMPTS, VOICE_MAX_RELEASES, POST_EVAL_ONLINE_SECONDS]);
  if (!row) return undefined;
  const { status, stalled, fleet, result } = row;
  if (status === "queued") return { status, stalled, fleet, result };
  if (row.released_too_often) return { status, failureReason: "released-too-often", result };
  return { status, result };
}

/**
 * The recording score is the mean of the turn scores weighted by each turn's
 * agent speech duration (its merged agent spans, not the span between its
 * first and last word): the audio the scorer rated. The worker combines the
 * pieces of a turn split across Sonda batches the same way, by the seconds of
 * speech it sent in each. Unrated (null) turns carry no weight.
 */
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
        const duration = agentSpeechSeconds(turn);
        scoredSeconds += duration;
        weightedScore += score * duration;
      }
      return { id: turn.id, startS: turn.startS, endS: turn.endS, score };
    });
    recordings.push({ file: input.name, turns });
  }
  return {
    score: scoredSeconds ? Math.round(weightedScore / scoredSeconds * 100) / 100 : null,
    ratedTurns, eligibleTurns, scorer: submission.scorer, recordings,
  };
}

async function withWorker<T>(
  req: Request, res: Response, run: (client: PoolClient, workerId: number) => Promise<T>,
): Promise<T | undefined> {
  const token = /^Bearer (pe_[a-f0-9]{64})$/.exec(req.get("Authorization") ?? "")?.[1];
  const tokenHash = token && hashToken(token);
  // An unknown, disabled or revoked token is refused after one plain query,
  // whose connection pg returns at once: it never holds a pooled connection
  // or opens a transaction.
  if (!tokenHash || !(await pool.query("SELECT 1 FROM post_eval_workers WHERE token_hash = $1 AND enabled", [tokenHash])).rowCount) {
    res.sendStatus(401);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Lock the worker before the job so issuing a claim and rotating a token
    // cannot cross. Simultaneous claims with one token also serialize here,
    // and a token rotated or revoked since the check above is refused.
    const { rows: [worker] } = await client.query<{ id: number }>(
      "SELECT id FROM post_eval_workers WHERE token_hash = $1 AND enabled FOR UPDATE",
      [tokenHash],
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

/**
 * A claim or lease renewal: the worker is in contact, and its scorer is
 * available (it claims only after Sonda's readiness check passes).
 */
async function recordContact(client: PoolClient, workerId: number) {
  await client.query(`
    UPDATE post_eval_workers SET last_seen_at = now(), scorer_status = 'ok', scorer_reason = NULL, scorer_since = NULL
    WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at <= now() - interval '15 seconds'
      OR scorer_status IS DISTINCT FROM 'ok')
  `, [workerId]);
}

// Unicode property classes need the `u` flag, which a regex literal can't
// carry under this project's TypeScript target (as in shared/secrets.ts).
const FORMAT_CHARACTERS = new RegExp("\\p{Cf}+", "gu");
const CONTROLS_AND_SPACE = new RegExp("[\\p{Cc}\\s]+", "gu");

/**
 * A worker's reason for an unavailable scorer as Core stores and shows it to
 * admins: format characters (Unicode Cf: bidi overrides and isolates,
 * zero-width characters) are removed, as they can reorder or hide what an
 * admin reads; any URL becomes `<url>` (the worker already removes them; a
 * URL can carry credentials); control characters (Cc) and runs of whitespace
 * become one space; at most POST_EVAL_SCORER_REASON_MAX characters; null
 * when nothing is left. Format characters go first, so none can split a URL
 * out of the URL rule's sight.
 */
export function scorerReasonText(reason: string | undefined): string | null {
  const text = (reason ?? "")
    .replace(FORMAT_CHARACTERS, "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(CONTROLS_AND_SPACE, " ")
    .trim()
    .slice(0, POST_EVAL_SCORER_REASON_MAX);
  return text || null;
}

async function currentClaim(client: PoolClient, workerId: number, req: Request) {
  const id = z.coerce.number().int().positive().max(2_147_483_647).safeParse(req.params.id);
  const lease = z.string().uuid().safeParse(req.get("X-Vox-Voice-Lease"));
  if (!id.success || !lease.success) return undefined;
  const { rows } = await client.query<{ id: number; lease: string; owner_id: number | null; inputs: VoiceInputs; lease_ms: number }>(`
    SELECT q.eval_result_id AS id, q.lease_id AS lease, q.inputs, j.created_by AS owner_id,
      (EXTRACT(EPOCH FROM q.lease_until - now()) * 1000)::float8 AS lease_ms
    FROM eval_voice_jobs q
    JOIN eval_results r ON r.id = q.eval_result_id
    JOIN eval_jobs j ON j.id = r.eval_job_id
    WHERE q.eval_result_id = $1 AND q.lease_id = $2 AND q.status = 'running' AND q.lease_until > now()
      AND q.worker_id = $3 AND j.kind <> 'analyze'
  `, [id.data, lease.data, workerId]);
  return rows[0];
}

/** Milliseconds left on a claim's lease, read outside any transaction; undefined once it is gone. */
async function leaseRemainingMs(resultId: number, lease: string, workerId: number): Promise<number | undefined> {
  const { rows: [row] } = await pool.query<{ ms: number }>(`
    SELECT (EXTRACT(EPOCH FROM q.lease_until - now()) * 1000)::float8 AS ms
    FROM eval_voice_jobs q JOIN post_eval_workers w ON w.id = q.worker_id
    WHERE q.eval_result_id = $1 AND q.lease_id = $2 AND q.worker_id = $3 AND q.status = 'running'
      AND q.lease_until > now() AND w.enabled
  `, [resultId, lease, workerId]);
  return row?.ms;
}

/**
 * The largest completion a worker can send: a score (or null) for each of up
 * to VOICE_MAX_TURNS turns in each of up to VOICE_MAX_RECORDINGS recordings.
 * JSON.stringify writes a 0-10 score in at most 24 characters
 * ("0.0000012345678901234567"), 25 with its comma; two brackets per
 * recording, and 4 KiB for the scorer and the rest. About 4.8 MiB.
 */
export const VOICE_COMPLETION_BODY_LIMIT = VOICE_MAX_RECORDINGS * (VOICE_MAX_TURNS * 25 + 2) + 4096;
/** Every other worker body: a status report (reason ≤ 200 characters), or none. */
export const VOICE_WORKER_BODY_LIMIT = 16 * 1024;

/**
 * JSON parsers for the worker routes, mounted ahead of Core's general 50 MB
 * parser (server/index.ts) so a body over its route's limit is refused with
 * 413 before the worker's token is checked: the completion route (which also
 * takes releases and failures) up to VOICE_COMPLETION_BODY_LIMIT, every
 * other route VOICE_WORKER_BODY_LIMIT.
 */
export function registerVoiceWorkerBodyParsers(app: Express) {
  app.use("/api/vox-eval-sondad/jobs/:id/complete", express.json({ limit: VOICE_COMPLETION_BODY_LIMIT }));
  app.use("/api/vox-eval-sondad", express.json({ limit: VOICE_WORKER_BODY_LIMIT }));
}

export function registerVoiceNaturalnessRoutes(app: Express) {
  const base = "/api/vox-eval-sondad/jobs";
  app.get(`${base}/ready`, async (req, res, next) => {
    try {
      const ready = await withWorker(req, res, async () => true);
      if (ready) res.sendStatus(204);
    } catch (error) { next(error); }
  });
  // While its scorer is unavailable a worker claims nothing, so without this
  // Core would stop hearing from it and show it offline, like a dead worker.
  app.post("/api/vox-eval-sondad/status", async (req, res, next) => {
    try {
      const status = await withWorker(req, res, async (client, workerId) => {
        const report = postEvalWorkerStatusSchema.safeParse(req.body);
        if (!report.success) return 400;
        const unavailable = report.data.scorer === "unavailable";
        const reason = unavailable ? scorerReasonText(report.data.reason) : null;
        // The worker row is locked (withWorker): read what it said before.
        const { rows: [before] } = await client.query<{ unavailable: boolean }>(`
          SELECT scorer_status = 'unavailable' AND last_seen_at > now() - $2 * interval '1 second' AS unavailable
          FROM post_eval_workers WHERE id = $1
        `, [workerId, POST_EVAL_ONLINE_SECONDS]);
        // since: the worker's own time, never in the future nor more than
        // POST_EVAL_SCORER_SINCE_MAX_DAYS ago; without one, an outage already
        // on record keeps its start.
        await client.query(`
          UPDATE post_eval_workers SET last_seen_at = now(), scorer_status = $2::text, scorer_reason = $3::text,
            scorer_since = CASE WHEN $2::text = 'unavailable' THEN GREATEST(LEAST(COALESCE($4::timestamptz,
              CASE WHEN scorer_status = 'unavailable' THEN scorer_since END, now()), now()), now() - $5 * interval '1 day') END
          WHERE id = $1
        `, [workerId, report.data.scorer, reason, unavailable ? report.data.since ?? null : null, POST_EVAL_SCORER_SINCE_MAX_DAYS]);
        if (unavailable && !before?.unavailable) {
          console.warn(`[post-eval] Worker ${workerId} reports its scorer unavailable: ${reason ?? "no reason given"}`);
        }
        return 204;
      });
      if (status) res.sendStatus(status);
    } catch (error) { next(error); }
  });

  app.post(`${base}/claim`, async (req, res, next) => {
    try {
      const lease = randomUUID();
      const claim = await withWorker(req, res, async (client, workerId) => {
        await recordContact(client, workerId);
        const { rows } = await client.query<{ id: number; inputs: VoiceInputs }>(`
        WITH exhausted AS (
          -- SKIP LOCKED: never wait behind a row an admin change or another
          -- claim is holding; the next claim marks it.
          UPDATE eval_voice_jobs SET status = 'failed', worker_id = NULL, lease_id = NULL, lease_until = NULL
          WHERE eval_result_id IN (
            SELECT eval_result_id FROM eval_voice_jobs
            WHERE status = 'running' AND lease_until <= now() AND attempts >= $3
            FOR UPDATE SKIP LOCKED)
        ), candidate AS (
          SELECT q.eval_result_id FROM eval_voice_jobs q
          JOIN eval_results r ON r.id = q.eval_result_id
          JOIN eval_jobs j ON j.id = r.eval_job_id
          WHERE q.attempts < $3 AND ((q.status = 'queued' AND q.available_at <= now())
            OR (q.status = 'running' AND q.lease_until <= now()))
            AND j.kind <> 'analyze'
            AND NOT EXISTS (SELECT 1 FROM eval_voice_jobs held
              WHERE held.worker_id = $4 AND held.status = 'running' AND held.lease_until > now())
          ORDER BY q.available_at, q.eval_result_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED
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
    const timer = setTimeout(() => controller.abort(), MAX_DOWNLOAD_MS);
    let leaseTimer: NodeJS.Timeout | undefined;
    let done = false;
    let leaseEnded = false;
    const close = () => controller.abort();
    res.once("close", close);
    try {
      const claim = await withWorker(req, res, async (client, workerId) => {
        const found = await currentClaim(client, workerId, req);
        return found && { ...found, workerId };
      });
      if (res.headersSent) return;
      if (!claim) return void res.sendStatus(409);
      // The download lasts only as long as the claim's lease, and at most
      // MAX_DOWNLOAD_MS: when the lease would end (plus a small margin) Core
      // checks the claim again. The worker renews its 90 s lease every 25 s,
      // so a renewed lease lets the download go on; one that ended (left to
      // expire, or released by a disable, rotate or revoke) stops it.
      const watchLease = (remainingMs: number) => {
        leaseTimer = setTimeout(async () => {
          let remaining: number | undefined;
          try {
            remaining = await leaseRemainingMs(claim.id, claim.lease, claim.workerId);
          } catch { /* unknown: stop as if the lease ended */ }
          if (done) return;
          if (remaining === undefined) {
            leaseEnded = true;
            controller.abort();
          } else watchLease(remaining);
        }, Math.max(0, remainingMs) + DOWNLOAD_LEASE_MARGIN_MS);
      };
      watchLease(claim.lease_ms);
      const index = z.coerce.number().int().nonnegative().safeParse(req.params.index);
      const recording = index.success ? claim.inputs[index.data] : undefined;
      if (!recording || claim.owner_id === null) return void res.sendStatus(404);
      let object: Awaited<ReturnType<typeof getArtifactObjectStream>>;
      try {
        object = await getArtifactObjectStream(claim.owner_id, recording.key, controller.signal);
      } catch (error) {
        // The lease ended while storage was still answering: the claim is gone.
        if (leaseEnded) {
          if (!res.headersSent && !res.destroyed) res.sendStatus(409);
          return;
        }
        // A missing object (404) or the owner's own storage refusing (403) is
        // this job's problem: it counts as an attempt. Any other failure is
        // an outage the worker releases the job for (503). See artifactStorageFailure.
        const failure = artifactStorageFailure(error);
        const name = (error as Error | null)?.name ?? "Error";
        if (failure === "refused") console.warn(`[post-eval] The owner's artifact storage refused result ${claim.id}: ${name}`);
        if (failure === "unavailable") console.warn(`[post-eval] Artifact storage failed for result ${claim.id}: ${name}`);
        if (!res.headersSent && !res.destroyed) res.sendStatus(failure === "missing" ? 404 : failure === "refused" ? 403 : 503);
        return;
      }
      try {
        // 422, not 409: the stored file differs from the recorded evidence
        // (a per-job failure), whereas 409 always means the lease is gone.
        // A size outside the inputs' bounds (never queued that way) is refused
        // the same way, so the cap below is always a real number of at most
        // VOICE_AUDIO_LIMIT bytes (the absolute ceiling).
        if (!Number.isSafeInteger(recording.size) || recording.size <= 0 || recording.size > VOICE_AUDIO_LIMIT
          || (object.contentLength != null && object.contentLength !== recording.size)) return void res.sendStatus(422);
        res.set({ "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store" });
        // The bucket need not send a ContentLength, so the stream itself is
        // held to the recorded size. Once bytes have gone out the status can't
        // change: a mismatch (or a storage error) destroys the response, so the
        // worker sees a broken body, never a clean end — chunked encoding only
        // ends after every byte checked out — and releases the job. Its own
        // size and SHA-256 check remains the backstop.
        await pipeline(object.body, exactSize(recording.size), res, { signal: controller.signal });
      } catch (error) {
        if (error instanceof RecordingSizeError) console.warn(`[post-eval] Download of result ${claim.id}'s recording stopped: ${error.message}`);
        if (leaseEnded) console.warn(`[post-eval] Download of result ${claim.id}'s recording stopped: its lease ended`);
        throw error;
      } finally { object.close(); }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        if (leaseEnded) res.sendStatus(409);
        else next(error);
      } else if (!res.destroyed) res.destroy();
    }
    finally {
      done = true;
      clearTimeout(timer);
      clearTimeout(leaseTimer);
      res.off("close", close);
    }
  });

  app.post(`${base}/:id/complete`, async (req, res, next) => {
    try {
      const status = await withWorker(req, res, async (client, workerId) => {
        const claim = await currentClaim(client, workerId, req);
        if (!claim) return 409;
        const release = voiceReleaseSchema.safeParse(req.body);
        if (release.success) {
          // Infrastructure outage: back to the queue, and the attempt this
          // claim took is returned. The release is counted, and the
          // VOICE_MAX_RELEASES-th fails the job instead (#306). The job waits
          // VOICE_RELEASE_DELAY_SECONDS doubled per earlier release (the old
          // `releases` here), at most VOICE_RELEASE_DELAY_MAX_SECONDS — about
          // 14 hours of continuous failure to reach the cap; a job failed at
          // the cap keeps its available_at. The exponent is clamped only so
          // power() can't overflow if the cap is ever raised.
          const { rows: [released] } = await client.query<{ status: string; releases: number }>(`
            UPDATE eval_voice_jobs SET worker_id = NULL, lease_id = NULL, lease_until = NULL,
              status = CASE WHEN releases + 1 >= $5 THEN 'failed' ELSE 'queued' END,
              releases = releases + 1, last_release_reason = $4, last_released_at = now(),
              attempts = GREATEST(attempts - 1, 0),
              available_at = CASE WHEN releases + 1 >= $5 THEN available_at
                ELSE now() + LEAST($3 * power(2, LEAST(releases, 30)), $6) * interval '1 second' END
            WHERE eval_result_id = $1 AND lease_id = $2 AND status = 'running' AND lease_until > now()
            RETURNING status, releases
          `, [claim.id, claim.lease, VOICE_RELEASE_DELAY_SECONDS, release.data.reason, VOICE_MAX_RELEASES, VOICE_RELEASE_DELAY_MAX_SECONDS]);
          if (!released) return 409;
          console.warn(`[post-eval] Worker ${workerId} released result ${claim.id}: ${release.data.reason}`);
          if (released.status === "failed") {
            console.warn(`[post-eval] Result ${claim.id} failed: released-too-often (${released.releases} releases)`);
          }
          return 204;
        }
        const failure = voiceFailureSchema.safeParse(req.body);
        const submission = voiceCompletionSchema.safeParse(req.body);
        const result = submission.success ? summarizeNaturalness(claim.inputs, submission.data) : null;
        if (!failure.success && !result) return 400;
        const failed = failure.success;
        // A completed score clears the release count (and with it the
        // release backoff); a per-job failure keeps it. Only a job going back
        // to the queue waits RETRY_DELAY_SECONDS; a completed or failed row
        // keeps its available_at.
        const updated = await client.query(`
          UPDATE eval_voice_jobs SET worker_id = NULL, lease_id = NULL, lease_until = NULL,
            status = CASE WHEN NOT $3 THEN 'completed' WHEN attempts >= $4 THEN 'failed' ELSE 'queued' END,
            releases = CASE WHEN $3 THEN releases ELSE 0 END,
            last_release_reason = CASE WHEN $3 THEN last_release_reason END,
            last_released_at = CASE WHEN $3 THEN last_released_at END,
            available_at = CASE WHEN $3 AND attempts < $4 THEN now() + $6 * interval '1 second' ELSE available_at END,
            result = $5::jsonb
          WHERE eval_result_id = $1 AND lease_id = $2 AND status = 'running' AND lease_until > now()
        `, [claim.id, claim.lease, failed, MAX_ATTEMPTS, result && !failed ? JSON.stringify(result) : null, RETRY_DELAY_SECONDS]);
        if (updated.rowCount && failed) {
          console.warn(`[post-eval] Worker ${workerId} could not score result ${claim.id}: ${failure.data.reason ?? "unspecified"}`);
        }
        return updated.rowCount ? 204 : 409;
      });
      if (status) res.sendStatus(status);
    } catch (error) { next(error); }
  });
}
