-- Bound scheduled outcome lookups by the displayed time range.
CREATE INDEX CONCURRENTLY eval_jobs_created_at_idx ON public.eval_jobs (created_at);
