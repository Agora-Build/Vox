import type { VoiceNaturalness, VoiceScorer } from "@shared/voice-naturalness";

/** How long a finished job's page keeps polling for artifacts and scoring. */
export const POST_COMPLETION_POLL_MS = 30 * 60_000;
/** Artifacts still "pending" this long after completion are not coming. */
const ARTIFACT_WAIT_MS = 60 * 60_000;

interface JobDetailPollState {
  job?: { status: string; completedAt?: string | Date | null };
  result?: { artifactStatus?: string | null; voiceNaturalness?: VoiceNaturalness } | null;
}

/**
 * The job page's refetch interval. A pending or running job polls as before.
 * After that, only for a bounded time (`pollingSince` is when the page first
 * saw the job finished): artifacts that are uploading, or still pending
 * within an hour of completion (pending is also the column default for jobs
 * that never upload), and voice scoring that is running or queued while a
 * Post-Eval worker is enabled.
 */
export function jobDetailRefetchInterval(data: JobDetailPollState | undefined, now: number, pollingSince: number): number | false {
  const job = data?.job;
  if (job?.status === "pending" || job?.status === "running") return 20000;
  if (!job || now - pollingSince > POST_COMPLETION_POLL_MS) return false;
  const artifacts = data?.result?.artifactStatus;
  const completedAt = job.completedAt ? new Date(job.completedAt).getTime() : NaN;
  if (artifacts === "uploading" || (artifacts === "pending" && now - completedAt < ARTIFACT_WAIT_MS)) return 10000;
  const voice = data?.result?.voiceNaturalness;
  if (voice?.status === "running" || (voice?.status === "queued" && voice.fleet !== "none")) return 10000;
  return false;
}

/** One line describing where agent voice naturalness scoring stands. */
export function voiceStatusText(voice: VoiceNaturalness): string {
  if (voice.result) return `${voice.result.ratedTurns} of ${voice.result.eligibleTurns} agent turns rated by UTMOS`;
  if (voice.status === "running") return "Scoring in progress";
  if (voice.status === "failed") return "Scoring failed after repeated attempts";
  if (voice.fleet === "none") return "Queued, but no Post-Eval worker is enabled to score it";
  if (voice.stalled) return "Queued again: the previous scoring attempt stopped responding";
  if (voice.fleet === "offline") return "Queued; no Post-Eval worker is online right now";
  return "Queued for scoring";
}

/**
 * The scorer behind a score, shown quietly beneath it: the model, the scoring
 * method's id (scores from different ids are not comparable) and the device
 * Sonda ran UTMOS on. Results stored before the scorer was recorded have none.
 */
export function scorerText(scorer: VoiceScorer | undefined): string | null {
  if (!scorer) return null;
  const device = scorer.device === "cuda" ? "CUDA" : scorer.device === "cpu" ? "CPU"
    : scorer.device === "mixed" ? "CUDA and CPU" : null;
  return [scorer.model, scorer.id, device].filter(Boolean).join(" · ");
}
