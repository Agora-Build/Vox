import type { VoiceReleaseReason } from "./voice-naturalness";

export interface PostEvalWorker {
  id: number;
  name: string;
  status: "online" | "busy" | "offline";
}

export interface ManagedPostEvalWorker extends PostEvalWorker {
  enabled: boolean;
  hasToken: boolean;
  lastSeenAt: string | null;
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
