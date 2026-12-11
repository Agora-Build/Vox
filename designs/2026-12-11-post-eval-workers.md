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

## Future worker scopes

Premium+ personal workers can extend this registry with owner-scoped tokens
and explicit selection for the owner's jobs. Shared routing and payment
require a separate design for consent, worker eligibility, and settlement.
