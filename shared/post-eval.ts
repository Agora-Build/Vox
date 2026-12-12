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
}
