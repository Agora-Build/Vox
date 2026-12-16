import type { Express } from "express";
import { z } from "zod";
import { POST_EVAL_ONLINE_SECONDS, type ManagedPostEvalWorker, type PostEvalQueue } from "@shared/post-eval";
import { VOICE_MAX_ATTEMPTS, VOICE_RELEASE_WARNING, type VoiceReleaseReason } from "@shared/voice-naturalness";
import { requireAdmin, requireAuth } from "./auth";
import { generateSecureToken, hashToken, pool } from "./storage";

const nameSchema = z.object({ name: z.string().trim().min(1).max(80) });
const changeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set-enabled"), enabled: z.boolean() }),
  z.object({ action: z.literal("rotate") }),
  z.object({ action: z.literal("revoke") }),
]);

/**
 * The workers and their status. A worker in contact whose last report says
 * its scorer is unavailable is `scorer-unavailable`, with the reason and
 * since when; once Core hasn't heard from it within POST_EVAL_ONLINE_SECONDS
 * it is `offline` like any other, whatever it last reported.
 */
async function listWorkers(onlyEnabled: boolean) {
  const { rows } = await pool.query<ManagedPostEvalWorker>(`
    WITH listed AS (
      SELECT w.*,
        CASE WHEN NOT w.enabled THEN 'offline'
          WHEN EXISTS (SELECT 1 FROM eval_voice_jobs q WHERE q.worker_id = w.id
            AND q.status = 'running' AND q.lease_until > now()) THEN 'busy'
          WHEN w.last_seen_at > now() - $2 * interval '1 second' THEN
            CASE WHEN w.scorer_status = 'unavailable' THEN 'scorer-unavailable' ELSE 'online' END
          ELSE 'offline' END AS status
      FROM post_eval_workers w
      WHERE NOT $1::boolean OR w.enabled
    )
    SELECT id, name, enabled, token_hash IS NOT NULL AS "hasToken", last_seen_at AS "lastSeenAt", status,
      CASE WHEN status = 'scorer-unavailable' THEN scorer_reason END AS "scorerReason",
      CASE WHEN status = 'scorer-unavailable' THEN scorer_since END AS "scorerSince"
    FROM listed
    ORDER BY name, id
  `, [onlyEnabled, POST_EVAL_ONLINE_SECONDS]);
  return rows;
}

async function changeWorker(id: number, input: z.infer<typeof changeSchema>) {
  const action = input.action;
  const enabled = input.action === "set-enabled" ? input.enabled : null;
  const token = action === "rotate" ? `pe_${generateSecureToken()}` : undefined;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [worker] } = await client.query<{ id: number; name: string }>(`
      UPDATE post_eval_workers
      SET token_hash = CASE WHEN $2 = 'set-enabled' THEN token_hash ELSE $3 END,
          enabled = CASE WHEN $2 = 'revoke' THEN false ELSE COALESCE($4, enabled) END,
          last_seen_at = CASE WHEN $2 <> 'set-enabled' OR NOT COALESCE($4, true) THEN NULL ELSE last_seen_at END
      WHERE id = $1 AND ($4 IS DISTINCT FROM true OR token_hash IS NOT NULL)
      RETURNING id, name
    `, [id, action, token ? hashToken(token) : null, enabled]);
    if (worker && enabled !== true) {
      // Read the jobs after locking the worker so a claim that just committed
      // is visible to this statement.
      await client.query(`
        UPDATE eval_voice_jobs
        SET status = 'queued', worker_id = NULL, lease_id = NULL, lease_until = NULL,
            available_at = now(), attempts = GREATEST(attempts - 1, 0)
        WHERE worker_id = $1 AND status = 'running'
      `, [id]);
    }
    await client.query("COMMIT");
    return worker ? { ...worker, token } : undefined;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// A claim whose lease expired counts as queued while it has attempts left and
// as failed once it has none (the next claim records that), the same reading
// as getVoiceNaturalness.
const EXHAUSTED = "status = 'running' AND lease_until <= now() AND attempts >= $1";
/** Queued or being scored: everything the queued and running counts cover. */
const WAITING = "(status = 'queued' OR (status = 'running' AND (lease_until > now() OR attempts < $1)))";

async function queueSummary(): Promise<PostEvalQueue> {
  const { rows: [summary] } = await pool.query<Omit<PostEvalQueue, "releasedOften"> & {
    released_often: number; release_reason: VoiceReleaseReason | null;
  }>(`
    SELECT
      count(*) FILTER (WHERE status = 'queued'
        OR (status = 'running' AND lease_until <= now() AND attempts < $1))::int AS queued,
      count(*) FILTER (WHERE status = 'running' AND lease_until > now())::int AS running,
      count(*) FILTER (WHERE status = 'failed' OR (${EXHAUSTED}))::int AS failed,
      count(*) FILTER (WHERE ${WAITING} AND releases >= $2)::int AS released_often,
      (SELECT last_release_reason FROM eval_voice_jobs WHERE ${WAITING} AND releases >= $2 AND last_release_reason IS NOT NULL
        GROUP BY last_release_reason ORDER BY count(*) DESC, max(last_released_at) DESC LIMIT 1) AS release_reason
    FROM eval_voice_jobs
  `, [VOICE_MAX_ATTEMPTS, VOICE_RELEASE_WARNING]);
  const { released_often: jobs, release_reason: reason, ...counts } = summary;
  return { ...counts, releasedOften: jobs && reason ? { jobs, reason } : null };
}

/**
 * Requeue every failed scoring job with a fresh attempt budget and release
 * count — the admin's way back after an outage or a fixed worker, independent
 * of any worker.
 */
async function retryFailed(): Promise<number> {
  const { rowCount } = await pool.query(`
    UPDATE eval_voice_jobs
    SET status = 'queued', worker_id = NULL, lease_id = NULL, lease_until = NULL,
        attempts = 0, releases = 0, last_release_reason = NULL, last_released_at = NULL,
        available_at = now(), result = NULL
    WHERE status = 'failed' OR (${EXHAUSTED})
  `, [VOICE_MAX_ATTEMPTS]);
  return rowCount ?? 0;
}

export function registerPostEvalWorkerRoutes(app: Express) {
  app.get("/api/post-eval/workers", requireAuth, async (_req, res, next) => {
    try {
      const workers = await listWorkers(true);
      // Status only: a scorer's reason and since when are for admins.
      res.set("Cache-Control", "private, no-store").json(workers.map(({ id, name, status }) => ({ id, name, status })));
    } catch (error) { next(error); }
  });

  // Literal paths, not a shared prefix variable: tests/admin-routes.test.ts and
  // tests/sensitive-paths.test.ts scan this module like server/routes.ts.
  app.get("/api/admin/post-eval/workers", requireAuth, requireAdmin, async (_req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await listWorkers(false));
    } catch (error) { next(error); }
  });

  app.post("/api/admin/post-eval/workers", requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const input = nameSchema.safeParse(req.body);
      if (!input.success) return void res.status(400).json({ error: "Enter a worker name from 1 to 80 characters." });
      const token = `pe_${generateSecureToken()}`;
      const { rows: [worker] } = await pool.query<{ id: number; name: string }>(`
        INSERT INTO post_eval_workers (name, token_hash) VALUES ($1, $2) RETURNING id, name
      `, [input.data.name, hashToken(token)]);
      res.set("Cache-Control", "private, no-store").status(201).json({ ...worker, token });
    } catch (error) { next(error); }
  });

  app.get("/api/admin/post-eval/queue", requireAuth, requireAdmin, async (_req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await queueSummary());
    } catch (error) { next(error); }
  });

  app.post("/api/admin/post-eval/queue/retry-failed", requireAuth, requireAdmin, async (_req, res, next) => {
    try {
      res.json({ requeued: await retryFailed() });
    } catch (error) { next(error); }
  });

  app.patch("/api/admin/post-eval/workers/:id", requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().max(2_147_483_647).safeParse(req.params.id);
      const input = changeSchema.safeParse(req.body);
      if (!id.success || !input.success) return void res.status(400).json({ error: "Invalid worker change." });
      const worker = await changeWorker(id.data, input.data);
      if (!worker) {
        const exists = await pool.query("SELECT 1 FROM post_eval_workers WHERE id = $1", [id.data]);
        return void res.status(exists.rowCount ? 409 : 404).json({
          error: exists.rowCount ? "Issue a new token before enabling this worker." : "Worker not found.",
        });
      }
      res.set("Cache-Control", "private, no-store");
      if (worker.token) res.json({ id: worker.id, name: worker.name, token: worker.token });
      else res.sendStatus(204);
    } catch (error) { next(error); }
  });
}
