ALTER TABLE post_eval_workers ADD COLUMN scorer_status VARCHAR(16);
ALTER TABLE post_eval_workers ADD COLUMN scorer_reason TEXT;
ALTER TABLE post_eval_workers ADD COLUMN scorer_since TIMESTAMPTZ;
