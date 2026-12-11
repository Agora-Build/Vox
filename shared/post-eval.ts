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
