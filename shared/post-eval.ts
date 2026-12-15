import { z } from "zod";
import type { VoiceReleaseReason } from "./voice-naturalness";

/**
 * A worker counts as in contact with Core while its last claim, lease renewal
 * or status report is this recent. A worker whose scorer is unavailable claims
 * nothing, so it reports its status well within this window
 * (vox-eval-sondad's STATUS_INTERVAL_MS, pinned by tests/sondad-contract.test.ts).
 */
export const POST_EVAL_ONLINE_SECONDS = 60;
/** The longest scorer reason Core stores; longer ones are cut. */
export const POST_EVAL_SCORER_REASON_MAX = 200;
/**
 * How far back a scorer outage's start (`since`) may go, in days before the
 * report: an earlier one (a worker's clock far off, or a made-up date) is
 * stored as this long ago, just as a `since` in the future is stored as now.
 */
export const POST_EVAL_SCORER_SINCE_MAX_DAYS = 30;

/**
 * What a worker reports about its scorer while it can't score: Sonda down,
 * not ready, or busy (`unavailable`, with a bounded reason and since when).
 * `ok` is accepted too; a claim or lease renewal also records it.
 */
export const postEvalWorkerStatusSchema = z.object({
  scorer: z.enum(["ok", "unavailable"]),
  reason: z.string().max(POST_EVAL_SCORER_REASON_MAX).optional(),
  since: z.string().datetime({ offset: true }).optional(),
}).strict();

export interface PostEvalWorker {
  id: number;
  name: string;
  /**
   * `scorer-unavailable`: in contact with Core, but its scorer (Sonda) is
   * unavailable, so it claims nothing. Only a recent report counts; a worker
   * Core hasn't heard from within POST_EVAL_ONLINE_SECONDS is `offline`.
   */
  status: "online" | "busy" | "offline" | "scorer-unavailable";
}

export interface ManagedPostEvalWorker extends PostEvalWorker {
  enabled: boolean;
  hasToken: boolean;
  lastSeenAt: string | null;
  /** The worker's reason and since when, while its status is `scorer-unavailable` (admins only). */
  scorerReason: string | null;
  scorerSince: string | null;
}

/** Agent voice naturalness jobs by state (admin view). */
export interface PostEvalQueue {
  queued: number;
  running: number;
  failed: number;
  /**
   * Jobs still waiting (queued or being scored) that workers have released
   * at least VOICE_RELEASE_WARNING times, and the most common reason they
   * were last released for (ties: the most recent); null when none (#306).
   */
  releasedOften: { jobs: number; reason: VoiceReleaseReason } | null;
}
