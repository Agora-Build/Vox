import { z } from "zod";

const seconds = z.number().finite().nonnegative();
const span = z.object({ startS: seconds, endS: seconds }).refine((value) => value.endS > value.startS);

const turn = z.object({
  id: z.string().min(1).max(150),
  // The turn's agent speech, bounded by its first and last agent span.
  startS: seconds,
  endS: seconds,
  // The agent speech spans themselves. A turn's weight in the recording score
  // is their total duration (see agentSpeechSeconds).
  spans: z.array(span).min(1).max(500),
}).refine((value) => value.endS > value.startS);

export const VOICE_AUDIO_LIMIT = 256 * 1024 * 1024;
/** Scoring attempts a job may consume before it is marked failed. */
export const VOICE_MAX_ATTEMPTS = 3;

export const voiceInputsSchema = z.array(z.object({
  name: z.string().max(512),
  key: z.string().max(550),
  size: z.number().int().positive().max(VOICE_AUDIO_LIMIT),
  recordingId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  agentChannel: z.number().int().min(0).max(1),
  turns: z.array(turn).min(1),
})).min(1);

export type VoiceInputs = z.infer<typeof voiceInputsSchema>;
type VoiceTurn = VoiceInputs[number]["turns"][number];

/** Seconds of agent speech in a turn: the audio the scorer rates. */
export function agentSpeechSeconds(turn: Pick<VoiceTurn, "spans">): number {
  return turn.spans.reduce((total, item) => total + (item.endS - item.startS), 0);
}

/** One 0-10 score (or null when the scorer rated nothing) per input turn, per recording. */
export const voiceCompletionSchema = z.object({
  profileVersion: z.string().min(1).max(100),
  scores: z.array(z.array(z.number().finite().min(0).max(10).nullable())),
}).strict();

/**
 * A per-job failure: something about this job's recording or its scoring
 * result. It consumes one of the job's VOICE_MAX_ATTEMPTS.
 */
export const VOICE_FAILURE_REASONS = [
  "invalid-input", "recording-unavailable", "recording-mismatch", "audio-unreadable",
  "scorer-rejected", "profile-mismatch", "invalid-score",
] as const;
export const voiceFailureSchema = z.object({
  failed: z.literal(true),
  reason: z.enum(VOICE_FAILURE_REASONS).optional(),
}).strict();

/**
 * An infrastructure problem outside the job (scorer or artifact storage
 * unreachable, a worker shutting down): the job returns to the queue without
 * consuming an attempt.
 */
export const VOICE_RELEASE_REASONS = ["scorer-unavailable", "storage-unavailable", "worker-stopping"] as const;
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
  /** Post-Eval fleet for a job still waiting: none enabled, enabled but not in contact, or in contact. */
  fleet?: "none" | "offline" | "online";
  result: {
    score: number | null;
    ratedTurns: number;
    eligibleTurns: number;
    profileVersion: string;
    recordings: Array<{
      file: string;
      turns: Array<Pick<VoiceTurn, "id" | "startS" | "endS"> & { score: number | null }>;
    }>;
  } | null;
}
