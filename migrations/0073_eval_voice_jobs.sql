CREATE TABLE eval_voice_jobs (
  eval_result_id INTEGER PRIMARY KEY REFERENCES eval_results(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  inputs JSONB NOT NULL,
  lease_id UUID,
  lease_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  result JSONB
);

CREATE INDEX eval_voice_jobs_queue_idx ON eval_voice_jobs (available_at, eval_result_id)
  WHERE status IN ('queued', 'running');
