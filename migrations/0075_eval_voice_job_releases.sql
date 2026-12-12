ALTER TABLE eval_voice_jobs ADD COLUMN releases INTEGER NOT NULL DEFAULT 0;
ALTER TABLE eval_voice_jobs ADD COLUMN last_release_reason VARCHAR(40);
ALTER TABLE eval_voice_jobs ADD COLUMN last_released_at TIMESTAMPTZ;
