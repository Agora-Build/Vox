CREATE TABLE post_eval_workers (
  id SERIAL PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  token_hash TEXT UNIQUE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  last_seen_at TIMESTAMPTZ
);

ALTER TABLE eval_voice_jobs ADD COLUMN worker_id INTEGER REFERENCES post_eval_workers(id);
CREATE INDEX eval_voice_jobs_worker_idx ON eval_voice_jobs (worker_id) WHERE worker_id IS NOT NULL;

UPDATE eval_voice_jobs
SET status = 'queued', lease_id = NULL, lease_until = NULL, available_at = now(),
    attempts = GREATEST(attempts - 1, 0)
WHERE status = 'running';
