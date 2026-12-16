# Post-Eval workers

Every signed-in user can open **Console > Post-Eval**. The fleet view lists
Vox-managed workers that admins have enabled and shows their availability for
Agent Voice Naturalness. Admins also see disabled workers and can issue, rotate,
revoke, and enable worker credentials.

```mermaid
flowchart LR
    Admin["Vox admin"] --> Issue["Create and enable a worker"]
    Issue --> Token["One-time token for vox-eval-sondad"]
    Eval["Eval Agent completes Phase 1"] --> Artifacts["Core records uploaded artifacts"]
    Artifacts --> Queue["Default Vox-managed queue"]
    Token --> Claim["Worker claims one job with a lease"]
    Queue --> Claim
    Claim --> Sonda["Sonda scores the agent speech"]
    Sonda --> Result["Core stores scoring results"]
    Result --> Details["Job Details"]
    WorkerPage["Post-Eval page"] --> Fleet["Enabled Vox-managed workers"]
```

## Routing and visibility

Core queues eligible results once the fleet contains an enabled worker.
Enabled workers remain eligible while offline, so jobs can wait for the fleet
to come back. Disabling the last worker pauses new submissions to the queue.
Existing queued jobs stay available for an enabled worker. Phase 1 publishes
its results independently.

Update (PR #307 review): pausing submissions dropped every result uploaded
while no worker was enabled, for good, so a short gap (a disable, a token
being replaced) lost scores. Core now queues whenever Post-Eval is set up: at
least one worker still holds a token, enabled or disabled. Those jobs wait,
and Job Details says no worker is enabled to score them. An instance that
never created a worker, or revoked every worker, still queues nothing.

The signed-in fleet view exposes only the name and availability of each enabled
worker. Admins also see last contact and credential state. Worker credentials
are scoped to the post-eval API. The API binds each renewable lease to the
worker that claimed it and permits downloads only for that job's artifact list.

## Credential lifecycle

Core generates a random token per worker, stores its SHA-256 hash, and returns
the token once. The admin configures it as `VOX_SONDAD_TOKEN` on that worker.
Core replicas share the worker registry in PostgreSQL. Worker identity is
stable across token rotations. Rotating, revoking, or disabling a worker
releases its current claim for retry. Admin interruptions preserve the
scoring retry budget. A revoked worker needs a new token before it can be
enabled again.

## Failures and retries

A worker checks Sonda before it claims, so an outage leaves the queue alone.
After a claim, the worker separates infrastructure failures from failures of
the job. Sonda unreachable, overloaded or timing out, artifact storage
unavailable, Core not taking the scores after one retry, or the worker
shutting down: it releases the lease with a validated reason, and Core
requeues the job after a short delay without spending an attempt; the worker
then takes the next job after its normal idle delay, without backing off. A
missing or changed recording, the owner's own storage refusing it, invalid
input, a container outside the accepted audio formats, or an unusable score:
it reports a failure with a validated reason, which counts toward the job's
three attempts, as does a lease that expires. An expired
lease reads as queued or failed, never as in progress. Admins can requeue
every failed job with a fresh budget (**Retry failed**), independent of any
worker.

Update (#306): a release spends no attempt, so a job released on every try
would never finish. Core counts releases with the last reason and time, and
the 20th fails the job as `released-too-often` (Core's own reason, which a
worker cannot report); Retry failed resets the count with the attempts. Each
release holds the job back 60 s × 2^(releases−1), at most an hour, so the cap
takes at least 50,580 s (14 h 3 min) of continuous failure and a 20-minute
outage costs a job at most 5 releases; a fixed 60 s hold would have failed
every waiting job in such an outage. The
admin queue card shows how many waiting jobs were released three or more times
and their most common recent reason; job pages show only that such a job failed
for reasons outside its recording.

Update (2026-12-15, Sonda's health while running): checking Sonda before each
claim meant a worker with Sonda down stopped contacting Core and read
"offline", like a dead worker. While Sonda is unavailable the worker now
reports that to Core every 20 s from a timer of its own (so a readiness check
hanging on Sonda doesn't pause them), with a bounded reason and since when; Core
stores it on the worker row and counts it as contact, and a claim or renewal
clears it. Admins see the worker online with its scorer unavailable and why;
others see only that scoring is paused. The worker's image has a Docker
health check that reads the loop's last view of Sonda from a file, with no
network call; the manager still decides cutover by `--check`. Vox-manager
deploys only the worker, never Sonda (owner decision).

## Data flow

Recordings stay in the job creator's artifact storage. The worker downloads
each recording through Core with its lease, checks it against aeval's
evidence, and sends the agent's speech to its Sonda. Core stores only the
scores. Recordings of every eligible job go to the Vox-managed fleet; the
owner decided on 2026-12-12 to include private and organization jobs, and to
revisit an opt-out when users can add their own private workers (#305). See
the update below.

## Future worker scopes

Premium+ personal workers can extend this registry with owner-scoped tokens
and explicit selection for the owner's jobs. Shared routing and payment
require a separate design for consent, worker eligibility, and settlement.

## Update 2026-12-12: batch scoring through Sonda

The worker no longer submits one Sonda evaluation per turn under a
`vox_naturalness` profile. It calls Sonda's synchronous batch endpoint,
`POST /v1/acoustics/utmos/batch`, once per recording; the profile and the
per-turn path are removed. Batch scores differ from per-turn scores (no VAD
re-segmentation, one mean/P10 blend per turn), so they are stored with a new
scorer, `sonda-utmos-batch-v1`.

```mermaid
flowchart LR
    Claim["Worker claims a job"] --> Download["Download the recording through Core"]
    Download --> Extract["Extract the agent channel, 16 kHz mono"]
    Extract --> Plan["Plan batches: clamp and merge spans, chunk past 300 s or 512 windows"]
    Plan --> Batch["POST /v1/acoustics/utmos/batch per chunk"]
    Batch --> Map["Map results by turn id; 0-100 to 0-10; combine split turns"]
    Map --> Report["Report scores and scorer to Core"]
```

- **Request.** Only the agent channel is uploaded (`agent_channel: 0`). Turns
  are identified by their index in the job, within Sonda's 128-byte limit. Each
  turn carries aeval's agent speech spans, clamped to the recording, merged
  where they touch or overlap, and dropped when empty; a turn with no span left
  scores null without being sent.
- **Long recordings.** Sonda accepts at most 300 s and 512 acoustic windows per
  request. The worker cuts longer recordings at a turn boundary when one fits,
  else between two spans of a turn, else through a span; a split turn's spans
  are re-based to each chunk, and its chunk scores are weighted by the seconds
  of speech sent in each.
- **Results.** Read by turn ID, never by position. `naturalness_score` 0–100
  becomes 0–10. No speech, a missing turn or an invalid score is null, never a
  default. Core's recording score weights rated turns by their merged speech
  spans.
- **Scorer.** Each result records `sonda-utmos-batch-v1`, Sonda's response
  schema and model, the device Sonda reported, and the deployment's
  `SONDA_VERSION` when set. Job Details shows it beneath the score. Core accepts
  only known scorer IDs.
- **Readiness and failures.** Before each claim the worker reads `/health`; at
  startup and after a Sonda failure it also checks the batch route and scores a
  one-second probe, since `/health` stays green when the model cannot load.
  Busy (503), other 5xx, timeouts, connection errors, a missing batch route and
  an unexpected response contract release the job without spending an attempt.
  Sonda refusing a batch's input (422/400) counts against the job, with Sonda's
  reason in the worker log. The request timeout is 60 s plus 1 s per second of
  speech, at most 6 minutes.
- **Data flow** (owner decision 2026-12-12). Recordings from all completed
  jobs, private and organization included, go to the Vox-managed workers and
  on to their Sonda; only the agent channel leaves the worker. Revisit an
  opt-out when users can add their own private workers (#305).
- **Operations.** Sonda needs a CUDA 12.8 host with `--gpus all --pid=host` and
  at least 5 GiB free on GPU 0, or UTMOS silently runs on the CPU. Its image
  targets compute capability 8.6 (RTX 3090; the RTX 5090 is unverified). Its
  API has no authentication, so it stays on loopback or the private network it
  shares with the worker. `utmos.pt` is obtained separately. `vox-manager.sh`
  deploys only the worker. The GPU-host checklist is in
  `docs/DEPLOYMENT.md#verify-on-the-gpu-host`.
