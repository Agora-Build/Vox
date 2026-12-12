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
unavailable, or the worker shutting down: it releases the lease with a
validated reason, and Core requeues the job after a short delay without
spending an attempt. A missing or changed recording, invalid input, or an
unusable score: it reports a failure with a validated reason, which counts
toward the job's three attempts, as does a lease that expires. An expired
lease reads as queued or failed, never as in progress. Admins can requeue
every failed job with a fresh budget (**Retry failed**), independent of any
worker.

## Data flow

Recordings stay in the job creator's artifact storage. The worker downloads
each recording through Core with its lease, checks it against aeval's
evidence, and sends the agent's speech to its Sonda. Core stores only the
scores. Recordings of every eligible job go to the Vox-managed fleet; a
per-user opt-out awaits an owner decision.

## Future worker scopes

Premium+ personal workers can extend this registry with owner-scoped tokens
and explicit selection for the owner's jobs. Shared routing and payment
require a separate design for consent, worker eligibility, and settlement.
