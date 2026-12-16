import { z } from "zod";

const seconds = z.number().finite().nonnegative();
const span = z.object({ startS: seconds, endS: seconds }).refine((value) => value.endS > value.startS);

const turn = z.object({
  id: z.string().min(1).max(150),
  // The turn's agent speech, bounded by its first and last agent span.
  startS: seconds,
  endS: seconds,
  // The agent speech spans themselves: what the worker sends Sonda to score,
  // and a turn's weight in the recording score (see agentSpeechSeconds).
  spans: z.array(span).min(1).max(500),
}).refine((value) => value.endS > value.startS);

export const VOICE_AUDIO_LIMIT = 256 * 1024 * 1024;
/** Scoring attempts a job may consume before it is marked failed. */
export const VOICE_MAX_ATTEMPTS = 3;
/**
 * The most recordings one scoring job may carry. The eval agent that claimed
 * the job (possibly a third-party Shared agent) supplies the
 * `recording_analysis` they come from, so the queue bounds it rather than
 * leaving it to the 50 MB request limit. aeval writes one recording per run,
 * and the daemon runs one file per (case_id, chunk_id) group of at most
 * CHUNK_SIZE (5) samples by default: the whole built-in turn_taking corpus
 * (320 clips in 11 cases) is about 64 recordings, a phone job one. 200 also
 * keeps a job within the worker's one-hour job limit (at least one download
 * and one Sonda batch per recording, about 18 s each). A result over the
 * limit is not queued (logged); the eval result itself is unaffected.
 */
export const VOICE_MAX_RECORDINGS = 200;
/**
 * The most agent turns one recording may carry, under the same rule. A turn
 * is about one sample (an interrupt case can add one), so a chunked web run
 * has 5–15 and a phone call holding a whole eval set one per sample (at most
 * about 320 for the built-in corpus). VOICE_AUDIO_LIMIT bounds a recording to
 * about 23 minutes of aeval's 48 kHz 16-bit stereo, where 1,000 turns would
 * be one every 1.4 s. Sonda's per-request limits (300 s, 512 windows) don't
 * bound it: the worker splits a recording across batches.
 */
export const VOICE_MAX_TURNS = 1000;

export const voiceInputsSchema = z.array(z.object({
  name: z.string().max(512),
  key: z.string().max(550),
  size: z.number().int().positive().max(VOICE_AUDIO_LIMIT),
  recordingId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  agentChannel: z.number().int().min(0).max(1),
  turns: z.array(turn).min(1).max(VOICE_MAX_TURNS),
})).min(1).max(VOICE_MAX_RECORDINGS);

export type VoiceInputs = z.infer<typeof voiceInputsSchema>;
type VoiceTurn = VoiceInputs[number]["turns"][number];

/**
 * Seconds of agent speech in a turn: the audio the scorer rates. Touching or
 * overlapping spans count once, as Sonda merges them before scoring.
 */
export function agentSpeechSeconds(turn: Pick<VoiceTurn, "spans">): number {
  let total = 0;
  let reachedS = -Infinity;
  for (const item of [...turn.spans].sort((a, b) => a.startS - b.startS)) {
    total += Math.max(0, item.endS - Math.max(item.startS, reachedS));
    reachedS = Math.max(reachedS, item.endS);
  }
  return total;
}

/**
 * The scorer behind stored scores. Agent voice naturalness is scored by
 * Sonda's batch UTMOS endpoint (`POST /v1/acoustics/utmos/batch`) on the
 * turns' speech spans; its numbers are not comparable with the per-turn
 * evaluations it replaced, so a change of method gets a new id. `device` is
 * what Sonda reported running UTMOS on (null when no model ran, "mixed" when
 * a long recording's chunks differed); `sondaVersion` is the deployment's
 * SONDA_VERSION, typically the Sonda image reference.
 */
export const VOICE_SCORER_ID = "sonda-utmos-batch-v1";
/** SONDA_VERSION: an image reference, tag or version (the worker and vox-manager.sh check the same pattern). */
export const VOICE_SONDA_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const voiceScorerSchema = z.object({
  id: z.literal(VOICE_SCORER_ID),
  schemaVersion: z.string().regex(/^\d{1,4}(\.\d{1,4}){0,3}$/),
  model: z.string().min(1).max(64).regex(/^[\x20-\x7e]+$/),
  device: z.enum(["cuda", "cpu", "mixed"]).nullable(),
  sondaVersion: z.string().regex(VOICE_SONDA_VERSION_PATTERN).optional(),
}).strict();
export type VoiceScorer = z.infer<typeof voiceScorerSchema>;

/** One 0-10 score (or null when the scorer rated nothing) per input turn, per recording. */
export const voiceCompletionSchema = z.object({
  scorer: voiceScorerSchema,
  scores: z.array(z.array(z.number().finite().min(0).max(10).nullable())),
}).strict();

/**
 * A per-job failure the worker reports: something about this job's recording
 * or its scoring result. It consumes one of the job's VOICE_MAX_ATTEMPTS.
 */
const VOICE_WORKER_FAILURE_REASONS = [
  "invalid-input", "recording-unavailable", "recording-mismatch", "audio-unreadable",
  "scorer-rejected", "invalid-score",
] as const;
/**
 * Every reason a job can fail for: the worker's, plus Core's own
 * `released-too-often` (VOICE_MAX_RELEASES releases), which a worker can't
 * report.
 */
export const VOICE_FAILURE_REASONS = [...VOICE_WORKER_FAILURE_REASONS, "released-too-often"] as const;
export type VoiceFailureReason = (typeof VOICE_FAILURE_REASONS)[number];
export const voiceFailureSchema = z.object({
  failed: z.literal(true),
  reason: z.enum(VOICE_WORKER_FAILURE_REASONS).optional(),
}).strict();

/**
 * An infrastructure problem outside the job (scorer or artifact storage
 * unreachable, Core not taking a completion, a worker shutting down): the job
 * returns to the queue without consuming an attempt.
 */
export const VOICE_RELEASE_REASONS = ["scorer-unavailable", "storage-unavailable", "core-unavailable", "worker-stopping"] as const;
export type VoiceReleaseReason = (typeof VOICE_RELEASE_REASONS)[number];
/**
 * How long Core holds a released job back, from its own release count:
 * VOICE_RELEASE_DELAY_SECONDS after the first release, doubling with each
 * further release up to VOICE_RELEASE_DELAY_MAX_SECONDS — 1, 2, 4, 8, 16 and
 * 32 minutes, then 1 hour from the 7th release on. Computed in the release
 * UPDATE; Retry failed and a completed score reset it with the count.
 */
export const VOICE_RELEASE_DELAY_SECONDS = 60;
export const VOICE_RELEASE_DELAY_MAX_SECONDS = 60 * 60;
/**
 * Releases a job may take before Core fails it with `released-too-often`
 * (#306). A release spends no attempt, so without a cap a job released on
 * every try (storage that never serves its recording, a Sonda that fails only
 * on it) would wait in the queue forever. With the backoff above, the 20th
 * release comes at least 50,580 s (14 h 3 min) after the first: 3,780 s of
 * doubling delays, then 13 one-hour delays. So only about 14 hours of
 * continuous failure fails a job this way; a 20-minute outage costs it at
 * most 5 releases. Retry failed (which resets the count) brings it back.
 */
export const VOICE_MAX_RELEASES = 20;
/** From this many releases a waiting job is shown to admins as repeatedly released. */
export const VOICE_RELEASE_WARNING = 3;
export const voiceReleaseSchema = z.object({
  released: z.literal(true),
  reason: z.enum(VOICE_RELEASE_REASONS),
}).strict();

export interface VoiceNaturalness {
  /**
   * A claim whose lease expired without a report reads as queued (another
   * worker may take it) or failed (no attempts left) — never as in progress.
   */
  status: "queued" | "running" | "completed" | "failed";
  /** Queued again because the previous claim stopped renewing its lease. */
  stalled?: boolean;
  /**
   * Post-Eval fleet for a job still waiting: none enabled, enabled but not in
   * contact, in contact, or in contact but every such worker reports its
   * scorer (Sonda) unavailable — scoring is paused. Never names a worker or
   * the reason (those are for admins).
   */
  fleet?: "none" | "offline" | "online" | "scorer-unavailable";
  /**
   * Why a failed job failed, when Core decided it: only `released-too-often`.
   * The worker's per-job reasons are logged, not stored, and release details
   * (counts, reasons) are for admins only (the Post-Eval queue).
   */
  failureReason?: Extract<VoiceFailureReason, "released-too-often">;
  result: {
    score: number | null;
    ratedTurns: number;
    eligibleTurns: number;
    scorer: VoiceScorer;
    recordings: Array<{
      file: string;
      turns: Array<Pick<VoiceTurn, "id" | "startS" | "endS"> & { score: number | null }>;
    }>;
  } | null;
}
