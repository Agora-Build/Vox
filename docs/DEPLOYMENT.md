# Deployment Guide

This guide covers deploying Vox with Docker, Coolify, and other hosting platforms.
For an existing Docker deployment, follow the
[upgrade runbook](#upgrade-vox-with-vox-manager) or the
[host migration runbook](#migrate-a-vox-deployment).

## Account Sessions And Browser Assistance (Schema 72)

Upgrade the auth-session brokers first to the images built with aeval v0.5.5
and matching runtime data, then deploy Core/schema 72, then upgrade eval-agent
daemons. New brokers still handle old Core's legacy mint requests (no checkpoint
grant); old brokers do not implement checkpoint receipts and cannot serve managed
mints from the new Core. Pause new login mints during this coordinated rollout.
This release restores an explicit account
`storage_file` before credentials and supports explicit, stage-bound sign-in
continuation after human verification, alongside bounded readiness retries.
Deploy both daemon and broker images; updating Core alone does not change an
older engine's authentication behavior. Account mode stays account mode;
Brokered eval-agent injection stays storage-only and never receives passwords.
Schema 72 (`0071_account_session_persistence.sql`) adds canonical encrypted
account sessions and atomic checkpoint receipts. Retain the existing
`CREDENTIAL_ENCRYPTION_KEY` across all Core replicas, upgrades and backups.
With an explicit account `storage_file`, eligible Runtime agents restore/save
through claim-fenced Core endpoints; trusted brokers restore/save through
mint-scoped grants. No persistent agent auth volume or extra agent `.env`
configuration is required. Private temporary files are removed after execution;
startup/minute sweeps reclaim inactive crash leftovers without uploading them.
The bundled organizations plugin advertises matching secret/membership fences
and an `accountSessionReader` using Core's existing transaction connection.
It never borrows another pool slot while Core holds that transaction, and its
schema-qualified reads leave Core's search path unchanged. Other providers must
implement both contracts before org/Team sessions can persist.
The initial reviewed storage scope is ElevenLabs. Live email verification and
two-host Runtime/Brokered reuse passed on 2026-11-23, with zero new credential
submissions on the second host. That qualification requires the runtime-data
email-stage correction: a retained email field beside Resend is not a Sign in
stage. Runtime-data pin `51c0c810e5716c6edbf3c7bc3d8cc1ebad567cfe` includes
the corrected `config/platforms/elevenlabs.yaml` in both daemon and broker
images; the original stock v0.5.1 profile did not pass. The upstream v0.5.1 tag
moved, but binary assets/checksums are unchanged; keep Vox's exact commit pin.
These were isolated protocol/persistence tests, not a production rollout. Provider-imposed
new-device challenges remain possible. The maintained
[session-persistence design](../designs/2026-11-17-auth-session-persistence-and-assisted-login.md)
records the live evidence and full-suite results.
See [account storage and continuation](browser-assistance.md#account-storage-and-staged-continuation).

### Account Session Retention And Recovery

Core runs a database-backed retention sweep at startup and every minute. Saved
account sessions expire after 30 days without authorized use or a refresh;
successful validated restores renew that inactivity window. Active refresh
claims are preserved until their deadline. Each sweep selects at most 500 old
sessions and 500 old checkpoint receipts, using row locks with `SKIP LOCKED`
across replicas. Deleting a session also cascades its remaining receipts.
Receipt retention is independently 30 days, even for an actively reused session.
Cleanup needs neither the encryption key nor a live organization provider, so
old credential revisions and deleted organizations cannot retain state forever.
An account unused for 30 days may require login again; this is not a promise
that the provider keeps its cookies valid for 30 days.

An undecryptable canonical state fails closed with `state-unavailable`; Core
does not overwrite it with a new login. First restore the original
`CREDENTIAL_ENCRYPTION_KEY` and ensure every Core replica uses that same key.
If the key/state is unrecoverable, an authorized database operator can explicitly
reset that one binding. Stop jobs and broker mints for that account first, then
identify the exact scope/source/provider/revision using metadata only:

```sql
SELECT session_key, user_id, organization_id, source, platform_id,
       credential_revision, updated_at
FROM account_sessions
WHERE session_key = '<verified-64-character-session-key>';
```

After verifying that exact key, remove its ready/mint metadata and canonical
state in one transaction. Do not reset every account or print/decrypt state:

```sql
BEGIN;
DELETE FROM web_sessions
WHERE account_session_key = '<verified-64-character-session-key>';
DELETE FROM account_sessions
WHERE session_key = '<verified-64-character-session-key>';
COMMIT;
```

Canonical deletion cascades that binding's receipts. Removing the matching
`web_sessions` row prevents a stale ready row suppressing reauthentication.
Run the account flow again with the correct key configured; fresh login and
possibly human verification are required. This cannot recover lost sessions.

### Browser Routing

Migration `0068_browser_assistance_mints.sql` adds nullable,
claim-fenced broker operation routing; no credentials or browser frames are
backfilled. Schema 70 (`0069_core_connection_routing.sql`) adds shared connection
ownership, replay nonces and browser-viewer grants, without credentials/frames.
Schema 71 (`0070_concurrent_browser_viewers.sql`) removes exclusive-target grant
admission and indexes target lookups. The owner-Core multiplexes up to 10 authorized
viewers onto one capture with one exclusive controller; no new service is needed.
Forward `/ws/eval-browser` upgrades through the public proxy. No
inbound agent/browser port is required; broker `/browser` stays internal.
Preserve the public Host and browser `Origin` / `Sec-Fetch-Site` headers. Browser
same-origin metadata supports TLS termination across multiple HTTP proxy hops;
clients without that metadata require the correct trusted forwarded protocol.

Single-Core deployments require no new configuration: operations execute locally.
For multiple replicas, set `VOX_CORE_INTERNAL_URL` to each replica's **own private
origin**, e.g. `http://core-a:5000` / `http://core-b:5000` (never a load-balanced
service alias), and set the same `VOX_CORE_ROUTING_SECRET` on every replica
(`openssl rand -hex 32`, minimum 32 characters). Keep database, session signing,
credential encryption and plugin configuration consistent. Any replica can accept
viewer traffic, agent connections, broker registrations and broker heartbeats;
signed internal requests reach the recorded connection/key owner. No sticky
sessions or agent changes are required. Permit `/internal/core-routing` only
between Cores; deny that path at the public proxy. Use a trusted isolated service
network or verified HTTPS: HMAC authenticates requests but does not encrypt HTTP.
Owners expire after 30 seconds without renewal. A dead Core's agents reconnect;
viewers reopen read-only. Broker keys stay only on their owner, so a broker whose
Core died must re-register on heartbeat; an in-flight mint may fail, not migrate.
Uncertain inputs are never retried. This is not distributed support for unrelated
Clash streams, rate-limit counters or upload-concurrency limits.
Old agents keep running but do not gain live inspection or active cancellation.

Personal browser access requires the same user to be the frozen flow/credential
owner **and** job launcher. Borrowed personal runs grant neither party browser
access. Organization browser access requires an owner/admin role in that exact
organization; flow ownership or launching as an ordinary member is insufficient.
Public job visibility and global-admin moderation grant no bypass. The same
eligibility applies to viewing and control. Views start read-only; control is
explicit and bounded. Closing one view does not close the others. Controller
release/expiry resumes automation; the next controller must explicitly acquire
control at a supported wait. The local hold defaults to 120 seconds, configurable
but capped by the login budget (default/max 600 seconds). Upgrade older agents
before extending login past 200 seconds; they still stop waiting at 240 seconds.
For a mixed-version rollout, explicitly keep
`WEB_SESSION_MINT_TIMEOUT_SECONDS=200` on Core and broker until those agents are
upgraded, including when upgrading Core without changing its environment: the
new unset default is 600 seconds. A stuck login can now retain its job/credit
hold until the longer deadline; abandoned mint claims are reclaimable after
the login budget plus 30 seconds (630 seconds at the default).
Recording and LLM flow generation are not
included. See [Live Browser Assistance](browser-assistance.md) for the security
contract, cancellation behavior, replica routing and verification steps.

Eval-agent browser targets additionally require Runtime-credential trust:
Mainline, the personal owner's own Private/Shared agent, or a Team agent operated
by a current member of the frozen organization. Third-party Shared agents remain
ineligible even with session-sharing consent; broker-side login viewing remains
independent. Verify this denial after rollout, including existing viewer grants.
Active web cancellation is supported only without a marketplace settlement
context. Responses distinguish acknowledged stop requests from pending delivery;
neither proves the browser has exited. Pending delivery is retried by heartbeat,
and a disconnected agent may operate until reconnect or its existing deadline.

## Network-history rollout (schema 66)

Deploy Core before updated `vox-eval-agentd` instances. Startup applies migration
`0065_job_network_events.sql`, adding append-only event history, internal claim
state and safe job-level network/coverage flags. There is no backfill claiming
historical runs were stable. The migration takes the normal short DDL locks;
schedule it with the usual database migration precautions.

Leaderboard and metrics APIs, including public v1, default to **All agent-health
states**, matching the pages. Old agents remain compatible but unverified;
historical/unsupported/incomplete runs are included by default. Opt in to Strict
with `health=strict`; omission or `health=all` includes all otherwise eligible
runs. Strict currently checks complete network monitoring with no detected
network change, not CPU/memory pressure. Other filters and visibility rules
still apply. `health` is the only selector and response metadata field for this
policy; there is no compatibility alias. Unsupported query parameters, including
`network`, `strict` and misspellings, return 400. Invalid or repeated health
values also return 400. Each metrics endpoint accepts only its supported
parameters: chart detail takes `from`/`to` rather than `hours` or `groupBy`;
`limit` is supported only by public v1 real-time metrics. The separate network
coverage report always counts all health states, so it accepts no health policy.

**Breaking metrics API change (2026-11-13):** clients that relied on the old
Strict default must now send `health=strict`. Remove `network=all` when requesting
All, replace `network=strict` with `health=strict`, and read v1 `meta.health`
instead of `meta.network`. Remove unsupported parameters rather than expecting
them to be ignored. Deploy the matching UI and Core together; users with an old
dashboard bundle open must reload it to stop sending the retired selector.
This change needs no additional database migration or eval-agent upgrade.

The Real-time and Leaderboard UIs default to **All networks**, omitting the health
selector from default API requests (including Mainline, Community and My Evals).
Turning Strict on sends `health=strict` for overview, chart detail and region
availability requests; turning it off removes the selector.
Advanced network controls and the **Strict**
switch are hidden, with Strict off. Click the selected **All** button to reveal
Last mile, Datacenter, tag filters, grouping and Strict; select All again to clear
network filters/grouping, turn Strict off and collapse the controls. The extended
controls appear directly below the header selectors, while the information icon,
Strict label and switch precede the time range. On desktop, opening the second
filter row preserves the status-to-tabs gap. Time, region, transport and provider
selections are preserved. The information icon before the compact Strict switch
explains coverage and the frozen baseline used for grouping; no coverage summary
or counts are displayed or polled.
Network policy, tag filters and grouping are temporary page selections, not URL
state. Refreshing either page resets to All with Strict off and controls hidden.
Saved `health`, `network`, `strict`, `tag` and `groupBy` URL parameters are ignored and removed;
unrelated parameters such as Real-time's active tab remain intact. To inspect a
strict benchmark, reveal the controls and enable Strict for the current page.
API and page defaults now match without an explicit health selector.

Leaderboard uses the same compact controls: information icon, Strict label and
switch before the time range, and extended network filters on the next row.
Selecting All clears tags/grouping, turns Strict off and collapses the extended
controls; deselecting All reveals them without changing the time or region.
Both pages start with All selected and network controls collapsed.

Watch `/api/metrics/network-coverage?tier=realtime` during rollout. This counts
stable, changed and unverified results in the selected tier/window/filter scope.

Docker agents need live host observations for strict eligibility, not just
startup network env vars. Set up the private, unprivileged host sampler and
read-only directory mount described in `vox_eval_agentd/README.md`; configure
`VOX_NETWORK_STATUS_DIR` for `vox-manager.sh`. No host privileges, host-network
mode, credentials, or public listener are required. The deployment script does
not silently install or activate a host service. Missing/stale observations
fail closed and are visible in a job's Events card.

## Agent resource events rollout (schema 68)

Prefer deploying Core before the new daemon: `0067_agent_resource_events.sql` adds nullable
event data and independent host-resource coverage to claim state. No historical
coverage is backfilled. Version 1 network-only reports remain compatible. Updated
daemons send version 2 through the existing `networkReport`/ACK protocol only
when registration explicitly advertises `eventReportVersion: 2`. With older
Core they keep network-only version 1 telemetry. Restart/re-register after Core
is upgraded to enable host events; the capability is negotiated per process.

Then update `vox-eval-agentd` and restart the updated
`scripts/vox-network-monitor.py` service on Docker hosts. The existing
`VOX_NETWORK_STATUS_DIR` read-only directory mount also carries host-resource
samples; there is no new privileged mount or listener. Native Linux processes
can sample directly. Resource sampling is Linux-only in this release; macOS
network monitoring remains supported, but CPU/memory coverage is unavailable.
Older daemons/samplers continue running and show no host-resource coverage.
If no real host sample has ever arrived by claim, that run stays network-only and
shows neutral not-monitored coverage; later runs can use an available sampler.
An established sampler that subsequently fails still reports incomplete coverage.

Events now includes Network / CPU / Memory categories. Version 1 resource rules
record CPU or memory above 80% for 30 seconds, recovery below 75% for 30 seconds,
and increases of at least 20 **percentage points** over five minutes. Thresholds
are fixed versioned defaults, not an admin-editable setting yet. CPU covers the
whole machine; memory uses MemAvailable to account for reclaimable caches.
The five-minute sample window stays local and is separate from the two-minute
queue of pending event details. The sampler must remain running between jobs to
provide a warm trend window. It does not send process names or command lines.
Repeated host-gap details are rate-limited to one every 30 seconds; the first
gap in each run is always reported, and every gap resets the sampling evidence.

Verify a job's authorized `/api/eval-jobs/:id/events` response and Events card:
network and host coverage must be independent, unknown coverage must not be
shown as healthy, and CPU warnings must not appear as network changes. The
legacy `/network-events` endpoint remains network-only. Bad or conflicting host
telemetry must not discard an authorized result. Sticky resource-condition
summaries survive missing/expired details; a resource sampling gap marks host
coverage incomplete, not a network change.

**Strict eligibility is unchanged:** it checks complete network coverage and no
detected network change. Host-resource events are diagnostic and do not fail the
evaluation or silently change leaderboard filtering. Broader Strict policy and
notification delivery require separate explicit decisions. Events still share
one delivery sequence and budget: lost/rejected host-event deliveries or budget
exhaustion can conservatively mark network coverage incomplete and exclude a
run from Strict. High resource usage or a delivered host-gap event alone cannot.
Design:
`designs/2026-11-07-agent-condition-events-design.md`.

## Credential-policy rollout (schema 67)

Core startup applies `0066_credential_trials.sql` before the app listens. It
adds per-flow trial limits (5 per rolling 24 hours, 80 per rolling 30 days),
credential-scope opt-in/budgets, and durable trial accounting. Back up the
database and use the normal migration runner, not `db:push`. Existing agents
remain protocol-compatible; no daemon upgrade is required for this policy.
Keep `CREDENTIAL_ENCRYPTION_KEY`, broker registrations and the existing
`organizations` plugin enabled/configured as before. Do not reclassify secrets
or automatically resume paused schedules during this rollout.

An owner's own Private or Shared agent can use their personal Runtime and
Brokered credentials. Other operators' Shared agents are Brokered-only;
authenticated sessions additionally require explicit consent for each run.
Team agents use only their own organization's credentials. Trusted Mainline
supports authorized Runtime and Brokered flows, including owner schedules.
Raw Brokered credentials never reach an eval agent, even the owner's.

### Existing schedules and pending jobs

Before deployment, review enabled schedules that use credentials. In particular,
organization flows in a Private pool and personal flows in a Team pool no longer
meet the ownership matrix. The scheduler disables such schedules on its next
tick, before minting or creating a job; they do not re-enable automatically.
Have the schedule owner choose a same-org Team/Mainline pool for an org flow,
or an own Private/Mainline pool for a personal flow, then explicitly re-enable.
Provider absence/outages still skip rather than disable schedules; do not
confuse that temporary state with a persistent policy violation.

There is no grandfathered credential grant for pending legacy jobs. In-flight
jobs also use the new delivery checks on any subsequent credential request.
A cross-owner run lacking the durable browser-trial admission, a third-party
Shared Runtime job, or a mismatched Private/Team scope will be denied rather
than receive credentials. Review/drain these jobs before rollout, or have their
owners cancel and resubmit using an authorized agent/credential scope. Do not
fabricate trial usage rows, stamp consent on old jobs or automatically resume
schedules to work around the policy.

### Enabling and verifying public trials

Borrowing stays **off by default**. To enable it, the credential owner opens
Secrets, enables Public flow trials and saves a positive aggregate 30-day run
budget. Previously permitted cross-owner runs of public credential-bearing
flows now require this opt-in; public visibility alone no longer authorizes
credential spending. Organization settings require that organization's owner/admin. Each
public flow has separately editable per-user limits; setting either to zero
disables its borrowed trials. Borrowing requires a signed-in browser session,
an owner-controlled eval set and pooled Mainline. API keys and borrower
schedules never gain access. Admitted failures/cancellations count; deleting
history does not refund usage. These are run caps, not provider-dollar caps.
Disabling the scope's trials denies new credential authorization checks for
queued and running trials after the policy update commits. Already-authorized
requests may finish, including in-flight external provider calls; values or
sessions already delivered cannot be retracted. This is point-in-time
authorization, not an atomic revocation barrier around an entire request.
An exhausted positive budget blocks new admissions, not admitted jobs.
Re-enabling permits remaining requests again. Post-admission flow/eval-set
edits do not revoke their frozen authorization; cancel individual jobs to stop
them, or disable the scope to block further borrowed credential delivery.

Post-deploy, verify with limited test credentials:

- Confirm schema version 67 or newer and that existing trial policies stay off
  until their owner explicitly enables them.
- Check own Private/Shared Runtime and Brokered runs, then verify a third-party
  Shared Runtime attempt is rejected before any credit hold. Check targeted
  Brokered-session consent separately.
- Verify Team/org scope boundaries and an owner-authorized Mainline session
  schedule without resuming unrelated schedules.
- Confirm public create/edit/publish controls show 5/80 defaults and custom
  limits, and run forms show remaining allowance or the BYOC alternative.
- Disable borrowing and confirm queued/running trials cannot receive Runtime,
  session or REST credentials while owner-authorized jobs remain unaffected.
- Confirm personal/org secret deletion opens a name/scope dialog, Cancel does
  not delete, and unauthorized users cannot delete another scope's secrets.

The maintained trust matrix, accounting semantics and regression-test entry
points are in [Agent credentials](../designs/agent-credentials-design.md).

## Prerequisites

- A server or hosting platform that supports Docker
- A PostgreSQL database (managed or self-hosted)
- A domain name with DNS configured

## Agent Voice Naturalness

```mermaid
flowchart TD
    Job["Vox Core starts an EvalFlow job"] --> Record["Phase 1 · vox-eval-agentd records the call"]
    Record --> Analyze["aeval measures timing, transcribes and checks the capture"]
    Analyze --> Core["Core stores results and recording artifacts"]
    Core --> Details["Job Details shows Phase 1 findings"]
    Core --> Queue["Core queues naturalness when artifacts are ready"]
    Queue --> Worker["Phase 2b · vox-eval-sondad claims and renews a lease"]
    Worker --> Clip["Extract the agent channel and plan batches from aeval's turn spans"]
    Clip --> Sonda["Sonda's batch endpoint scores the spans with UTMOS"]
    Sonda --> WorkerResult["vox-eval-sondad submits scores to Core"]
    WorkerResult --> Details
```

The aeval v0.5.6 daemon selects `web_native.yaml` for the historical web
`default.yaml` preset in soundcard mode and `web_hook.yaml` in browser-hook
mode. Explicit custom presets and the dedicated `INT_FALSE` and phone
analysis paths retain their own settings. Job Details displays aeval's capture
checks and reply evidence when Phase 1 finishes.
Inspect the selected preset and STT outcome in `analysis/metrics.json` and the
turn evidence in `analysis/reply_evidence.json`. To replay only capture checks,
run `aeval analyze SESSION --signal-integrity-only` on the saved session.

**Latency comparability.** Default web runs in soundcard mode (the pinned
aeval's default audio mode) now analyze with `web_native`: browser-event VAD
is off, turn timing uses the native recording's timebase, and the user's
speech is detected with energy VAD. `default.yaml` used browser events.
Mainline response and interrupt latencies measured before and after this
deploy may therefore not be directly comparable, even for the same EvalFlow.
Each result records the preset per recording (`recording_analysis[].preset`
in the result's raw data, from aeval's `analysis_execution.preset`), so
compare runs that used the same preset.

### Deploy the naturalness scorer

The scorer has two parts on one GPU host: Sonda, which runs UTMOS, and the
`vox-eval-sondad` worker, which takes jobs from Core and calls Sonda's batch
endpoint. `vox-manager.sh` deploys only the worker; run Sonda yourself.

1. Deploy Core with schema 77, recording artifact storage, and an aeval v0.5.6
   daemon. As an admin, open **Console > Post-Eval**, create a named worker,
   and keep the one-time token for that host. Issue a separate token for each
   deployment. Core replicas share the workers and token hashes in PostgreSQL.
2. Prepare the GPU host. Sonda's CUDA image needs an NVIDIA driver that
   supports CUDA 12.8 (R570 or newer) and the NVIDIA Container Toolkit. The
   image is built for compute capability 8.6 (RTX 3090); other GPUs, such as
   the RTX 5090, are unverified. GPU 0 needs at least 5 GiB free and no compute
   process other than Sonda's, or UTMOS silently runs on the CPU.
3. Obtain the model bundle. The batch endpoint needs only `utmos.pt`, a
   TorchScript export of UTMOS22 Strong. Sonda's repository does not ship it or
   say where to get it ([Sonda install notes](https://github.com/Agora-Build/Sonda#install)):
   obtain it separately, confirm its licence, and record its SHA-256. Sonda's
   image runs as uid/gid 10001, so the directory bind-mounted at `/models` and
   the files in it must be readable by that user, for example
   `chmod -R a+rX /srv/sonda-models` (or `chown -R 10001:10001`); otherwise the
   probe batch fails when Sonda loads `utmos.pt`.
4. Run Sonda (`ghcr.io/agora-build/sonda`, `latest-cuda` pinned by digest or a
   `sha-<commit>-cuda` tag) with `--gpus all --pid=host`. Sonda publishes
   linux/amd64 images only. Its README still says to authenticate to GHCR with
   an account that can read the package, but the package is public: anonymous
   pulls of `latest-cuda` worked on 2026-12-12. If a pull is denied, run
   `docker login ghcr.io` first. Without the host PID
   namespace Sonda cannot match its own process in `nvidia-smi` and falls back
   to the CPU without an error. **Sonda's API has no authentication or TLS:**
   publish it on loopback only, or put it on a private Docker network shared
   with the worker. Never start Sonda with `--network host` unless
   `SONDA_BIND=127.0.0.1:8765`, because the image binds `0.0.0.0`. Give each
   worker its own Sonda: Sonda runs one batch at a time and answers a second
   with 503.

```bash
docker run -d --name sonda --restart unless-stopped --gpus all --pid=host \
  -p 127.0.0.1:8765:8765 \
  --mount type=bind,source=/srv/sonda-models,target=/models,readonly \
  --mount type=volume,source=sonda-data,target=/data \
  ghcr.io/agora-build/sonda@sha256:<digest>
```

For a private network instead, create one (`docker network create sonda-net`),
start Sonda with `--network sonda-net` and no `-p`, and set
`VOX_SONDAD_NETWORK=sonda-net` and `SONDA_URL=http://sonda:8765` below.

Create `vox-eval-sondad.env` next to the manager, substitute the worker token, and
set the file mode to `0600`. `SONDA_VERSION` is optional: set it to the Sonda
image you run and the worker stores it with every score. Without it, the manager
warns that scores won't record which Sonda produced them.

```dotenv
VOX_SERVER=https://vox.agora.build
SONDA_URL=http://127.0.0.1:8765
VOX_SONDAD_TOKEN=replace-with-the-token-from-console-post-eval
VOX_SONDAD_NETWORK=host
SONDA_VERSION=ghcr.io/agora-build/sonda@sha256:replace-with-the-digest-you-run
```

```bash
chmod 600 vox-eval-sondad.env
./vox-manager.sh self
./vox-manager.sh vox_eval_sondad
```

Run the same command for an upgrade. The manager pulls
`ghcr.io/agora-build/vox-eval-sondad` once CI has published it from `main`.
GitHub creates a new GHCR package as **private**: after the first publish, an
organization owner must set the `vox-eval-sondad` package's visibility to
public (GitHub > Agora-Build > Packages > vox-eval-sondad > Package settings),
like the other Vox images. Until then, sign in on the worker host with
`docker login ghcr.io`.
Before cutover the manager runs the worker's `--check`: Core authorization,
Sonda's `/health`, the batch route in Sonda's OpenAPI document, and a
one-second probe batch, which loads `utmos.pt` (a busy batch slot also
passes). It restores the previous worker on startup failure. Set
`VOX_SONDAD_VERSION` to pin a tag or digest. The worker connects outbound and
publishes no port.

`SONDA_URL` carries agent speech, so plain `http://` is accepted only when
Sonda's address is loopback or private: `127.0.0.0/8`, `::1`, RFC 1918
(`10/8`, `172.16/12`, `192.168/16`), link-local (`169.254/16`, `fe80::/10`)
or IPv6 unique-local (`fc00::/7`). A host name, such as a Docker service name,
must resolve only to such addresses. Any other Sonda needs `https://`. The
worker refuses to start otherwise and names the address it rejected.
`VOX_SERVER` needs `https://` outside loopback.

**How a job is scored.** The worker uses Sonda's batch endpoint,
`POST /v1/acoustics/utmos/batch`, which answers synchronously:

- It extracts the recording's agent channel as 16 kHz mono and uploads only
  that, with `agent_channel: 0`, so the user's voice never leaves the worker.
- The manifest lists each turn by its index in the job (Sonda's turn IDs are
  limited to 128 bytes; indexes always fit) with aeval's agent speech spans for
  that turn. Spans are clamped to the recording, touching or overlapping spans
  are merged (as Sonda merges them), and empty spans are dropped. A turn with
  no span left is not sent and scores null.
- Sonda accepts at most 300 s of audio and 512 acoustic windows per request.
  A longer recording is cut into chunks within both limits, at a turn boundary
  when one fits, else between two spans of a turn, else through a span. A cut
  chunk runs from its first span to its last, so the silence up to the cut is
  not uploaded. A turn split across chunks has its spans re-based to each
  chunk's start, and its chunk scores are combined, weighted by the seconds of
  speech sent in each.
- FFmpeg reads a recording only as one of the containers Core queues for
  scoring (WAV, FLAC, MP3, Ogg, MP4/M4A, WebM/Matroska, AAC), through
  `-format_whitelist`. Any other container, or a playlist such as ffconcat,
  fails the job as audio FFmpeg cannot read.
- Results are read by turn ID, never by position (Sonda returns them in
  lexicographic key order). Sonda's `naturalness_score` (0–100) becomes 0–10.
  A turn with no speech, a turn missing from the answer, or a score that is
  not a number from 0 to 100 is null, never a default.
- Core's recording score is the mean of the rated turns weighted by each
  turn's agent speech (its merged spans), not by the time from first to last
  word.
- Each result stores the scorer: `sonda-utmos-batch-v1`, Sonda's response
  schema (`1.0`) and model (`UTMOS22 Strong`), the device Sonda reported
  (`cuda`, `cpu`, or `mixed` when chunks differed), and `SONDA_VERSION` when
  set. Job Details shows it beneath the score. Scores from another scorer ID
  are not comparable. A worker that sees another schema or model treats Sonda
  as unavailable rather than storing them.
- The request timeout is 60 s plus 1 s per second of speech sent, at most
  6 minutes. The floor covers decoding, Sonda's GPU check and loading
  `utmos.pt`; the per-second allowance covers UTMOS on the CPU. Sonda finishes
  a batch even after the worker gives up, so its slot stays busy until then.

**Readiness.** Before every claim the worker reads Sonda's `/health`. At
startup, and again after Sonda failed, it also checks the batch route and
scores the probe batch, because `/health` stays green when `utmos.pt` cannot
load. A failed check claims nothing; the worker backs off (up to five minutes)
and logs one line when Sonda becomes unavailable, with the reason, and one
when it is ready again. The worker logs a warning when Sonda runs UTMOS on
the CPU. How the worker reports Sonda's state while it runs is under
[Sonda's health while the worker runs](#sondas-health-while-the-worker-runs).

**Data flow.** Eval-run recordings from all completed jobs, private and
organization jobs included, are sent to the Vox-managed Post-Eval workers,
which send each recording's agent channel on to their Sonda. This follows the
owner's decision of 2026-12-12. There is no per-user opt-out; revisit it when
users can add their own private workers (#305). Recordings uploaded to
**Tools > Analyze** are excluded: an analysis uploads no artifacts and is never
queued. A recording is sent only when its result has aeval turn evidence with
an agent channel; the stored copy stays in the job creator's artifact storage
(their own bucket when configured, otherwise the system bucket).

Core queues such a result whenever Post-Eval is set up, meaning at least one
worker still holds a token, enabled or disabled: with every worker disabled,
or the only one's token being replaced, the job waits in the queue and Job
Details says no Post-Eval worker is enabled to score it. An instance that
never created a worker, or revoked every worker, queues nothing. The eval
agent that ran the job supplies the turn evidence, so Core does not queue a
result with more than 200 recordings, or with a recording of more than 1,000
agent turns (Core logs `[post-eval] Result N not queued for scoring: ...`).
Both limits are far beyond what aeval writes (one recording per run of about
five samples, about one turn per sample), and the eval result itself is
stored as usual. A worker with a current lease downloads each whole recording
through Core (`/api/vox-eval-sondad/jobs/:id/recordings/:index`; Core streams
it from storage and the worker checks its size and SHA-256 against aeval's
evidence), sends Sonda only the agent channel with the turns' speech spans,
reports the scores to Core and deletes its temporary files. Sonda's batch path
keeps nothing; its temporary upload in `SONDA_DATA` is deleted after scoring
(a killed Sonda can leave one behind). Vox stores only the scores (per turn,
with the turn's time span, and per recording) and the scorer.

**Failures and retries.** A job interrupted by an outage after it was claimed
is released back to the queue without spending an attempt: Sonda unreachable,
busy (503), failing (other 5xx), timing out, without the batch route (404) or
answering with another schema or model; artifact storage unavailable (5xx,
throttling, a network error or timeout, or system storage refusing Core or
not configured); Core not taking the scores (a network error or 5xx on the
completion, sent once more after 2 s); or the worker shutting down. Core holds
a released job back by its own release count: 60 s after its first release,
twice as long after each further one, at most 1 hour (1, 2, 4, 8, 16 and 32
minutes, then hourly from the 7th release). The worker takes the next job
after its normal 5 s idle delay and does not back off for a release (an
outage of Sonda itself is caught by the readiness check, which does back off).
Core counts each release with its reason and time (schema 76,
`0075_eval_voice_job_releases.sql`: `eval_voice_jobs.releases`,
`last_release_reason`, `last_released_at`), and the 20th release fails the job
with `released-too-often`; otherwise a job released on every try would wait
forever (#306). With the backoff, the 20th release comes at least 50,580 s
(14 h 3 min) after the first, so only about 14 hours of continuous failure
fails a job this way; a 20-minute outage costs a job at most 5 releases.
**Retry failed** and a completed score reset the count, and with it the
backoff. Failures caused by the
job itself count toward its three attempts: a missing or changed recording,
the job owner's own bucket refusing the download (400/401/403 such as
AccessDenied or SignatureDoesNotMatch, or an endpoint the SSRF guard refuses;
Core answers 403), invalid input, audio FFmpeg cannot read, or Sonda refusing
the batch's input (422 or 400; the worker logs Sonda's reason). So does a lease that expires because a worker stopped responding; a
lease renewal is retried once before the worker gives up a job. Core holds
each recording download to the size aeval recorded: when the bucket reports a
different length, Core answers 422 (a changed recording); when it reports
none, Core stops at the first byte past that size, or at an early end, and
breaks the connection rather than ending the response. The worker cannot tell
a broken transfer from a storage outage, so it releases the job (one that
breaks on every try ends at the release cap), and its own size and SHA-256
check stays the backstop. A download also lasts only as long as the worker's
lease: when the lease would end, plus 2 s, Core checks the claim again. A
renewed lease (the worker renews every 25 s) lets the download go on; a lease
that expired or was released (the worker disabled, its token rotated or
revoked, the job claimed by another worker) stops it, and Core logs
`[post-eval] Download of result N's recording stopped: its lease ended`. No
download runs longer than 5 minutes. Admins see the
queue on **Console > Post-Eval** and can **Retry failed** to requeue every
failed job with fresh attempts and a zero release count, independent of any
worker. The queue card also says how many waiting jobs workers have released
three or more times, with their most common recent reason, for example
"4 jobs keep being released: storage unavailable". Only admins see release
details; Job Details for a job failed this way says only that scoring kept
failing for reasons outside the recording and that an admin can retry it.
Core logs each release and failure reason (`[post-eval] ...`); the worker logs
causes by error name and message.

Every signed-in user can see the enabled fleet. Admins can disable a worker,
revoke its token, or issue a replacement from the worker's action menu.
Update that deployment's env file and run the manager again after rotation.
Core releases its active job so another worker can claim it; that does not
count toward the job's release cap.

#### Sonda's health while the worker runs

`vox-manager.sh` deploys only the worker, so Sonda's health is checked twice:
before launch, by the worker's `--check` (Core's token and schema, Sonda's
`/health`, the batch route and a probe batch; the manager keeps the running
worker when it fails and restores it when the new one doesn't start), and
while the worker runs, by the worker itself.

- **Core is told.** A worker whose Sonda is unavailable (its readiness check
  fails, or the probe finds Sonda's one batch slot busy) claims nothing, so
  it would otherwise stop contacting Core and look like a dead worker. It
  reports `POST /api/vox-eval-sondad/status` (`{scorer: "unavailable",
  reason, since}`, authenticated with its token like its other calls) at once
  and then every 20 s until Sonda is ready again. The reports run on a timer
  of their own, so they keep coming while a readiness check waits on a hung
  Sonda (its `/health`, OpenAPI and probe-batch timeouts add up to 70 s, more
  than Core's 60 s contact window). Core stores it on the worker
  row (schema 77, `0076_post_eval_worker_scorer_status.sql`:
  `post_eval_workers.scorer_status`, `scorer_reason`, `scorer_since`) and
  counts the report as contact. The worker's next claim or lease renewal marks
  the scorer available again. The reason is the worker's own error text,
  bounded to 200 characters, without URLs; Core also turns control
  characters into spaces and removes invisible formatting characters (bidi
  overrides, zero-width). Core keeps `since` between 30 days ago and now: an
  earlier one is stored as 30 days ago, a later one as now.
- **Console > Post-Eval.** For admins, such a worker reads
  **Online · scorer unavailable since 14:05 — Sonda is not ready: ...** with
  the worker's reason, not **Offline**; the page also says "Scoring is paused:
  the scorer is unavailable." when no worker can score. Everyone else sees the
  same state without the reason or the time, and a job waiting for scoring
  reads "Queued; scoring is paused while the scorer is unavailable".
  **Offline** still means Core hasn't heard from the worker for 60 s: the
  worker (or its host) is down, stuck, or can't reach Core, whatever it last
  reported.
- **Docker health.** The image has a `HEALTHCHECK` (`node /app/sondad.mjs
  --health`, every 30 s, 2-minute start period, 3 retries) that makes no
  network call: it reads the file the worker's loop writes after every
  readiness check and lease renewal (`/tmp/vox-eval-sondad-health.json`). The
  container is **healthy** when the last check found Sonda ready and the file
  is under 10 minutes old. It turns **unhealthy** after three failed health
  checks in a row (about 90 s): Sonda unavailable or busy at the last check,
  or the file missing or stale (the worker's loop is stuck). Read it with
  `docker inspect --format '{{json .State.Health}}' vox-eval-sondad`.
  While a job runs, no readiness check happens, and each lease renewal
  (every 25 s) refreshes the file with the last check's result. So a job
  stalled inside scoring (a download, FFmpeg or a Sonda batch that hangs)
  keeps the container healthy for as long as it lasts, up to the worker's
  one-hour job limit (`JOB_TIMEOUT_MS`): **healthy** means Sonda was ready at
  the last check and the worker's loop is alive, not that a job is
  progressing.
  Docker never restarts an unhealthy container by itself, and the manager
  decides cutover by `--check`, never by this status: a deploy while Sonda is
  briefly busy (which `--check` accepts) isn't rolled back, and the container
  turns healthy at the first health check after the worker's next good
  readiness check. A tool that restarts
  unhealthy containers would only restart the worker while Sonda is down; it
  doesn't fix Sonda.

**Troubleshooting "scorer unavailable".** The worker is running and reaching
Core; Sonda is the problem. The reason names it:

1. `fetch failed (ECONNREFUSED)` or a timeout on `/health`: Sonda isn't
   running or isn't where `SONDA_URL` points. Check `docker ps` and
   `docker logs sonda`, and `curl -fsS http://127.0.0.1:8765/health` from the
   worker's network (`VOX_SONDAD_NETWORK`).
2. `/health did not answer as Sonda`: `SONDA_URL` reaches another service.
3. `no UTMOS batch endpoint`: the Sonda build predates the batch route;
   run a current `latest-cuda` image.
4. The probe batch fails (`HTTP 500`, `no UTMOS score`): usually `utmos.pt`
   can't load. Check that `/models` is readable by uid/gid 10001 and Sonda's
   log.
5. `HTTP 503` (busy): something else holds Sonda's one batch slot. Give each
   worker its own Sonda; a brief busy at deploy (the manager's `--check`
   probes too) clears at the worker's next check.

`docker exec vox-eval-sondad node /app/sondad.mjs --check` runs the same
checks on demand. The worker logs one line when Sonda becomes unavailable and
one when it recovers (`docker logs vox-eval-sondad`).

#### Verify on the GPU host

1. **Sonda and its image.** `curl -fsS http://127.0.0.1:8765/health` returns
   `{"status":"ok","service":"sonda"}`, and
   `curl -fsS http://127.0.0.1:8765/openapi.json | jq -r '.paths["/v1/acoustics/utmos/batch"].post.operationId'`
   prints `score_utmos_batch`. Sonda's log shows `Sonda listening`.
2. **A batch as the worker sends it.** Extract a recording's agent channel
   (here the right channel) and score two turns, one without speech:

   ```bash
   ffmpeg -nostdin -v error -i call.wav -af 'pan=mono|c0=c1' -ar 16000 -c:a pcm_s16le agent.wav
   curl -fsS http://127.0.0.1:8765/v1/acoustics/utmos/batch -F file=@agent.wav \
     -F 'manifest={"agent_channel":0,"turns":[{"turn_id":0,"speech_spans":[{"start_s":0.5,"end_s":2.5}]},{"turn_id":1,"speech_spans":[]}]}' | jq
   ```

   Expect `schema_version` `"1.0"`, `model` `"UTMOS22 Strong"`, `device`
   `"cuda"`, turn `"0"` with `status` `"ok"` and `naturalness_score` from 0 to
   100, and turn `"1"` with `status` `"no_speech"` and null scores. While it
   runs, `nvidia-smi` lists Sonda's process.
3. **Limits.** A span past the file's end, a file longer than 300 s, and more
   than 512 windows each return 422; a second batch sent while one runs
   returns 503.
4. **Determinism.** The same request twice returns identical scores. Record
   the difference between a CUDA run and a CPU run: restart Sonda with
   `-e SONDA_UTMOS_DEVICE=cpu` for the CPU run. Leaving the variable unset does
   not force the CPU, because the image sets `SONDA_UTMOS_DEVICE=auto`.
5. **The worker.** `docker exec vox-eval-sondad node /app/sondad.mjs --check`
   succeeds, the worker's log has no "on the CPU" warning, and after its
   2-minute start period
   `docker inspect --format '{{.State.Health.Status}}' vox-eval-sondad`
   prints `healthy`. Stop Sonda for two minutes (Docker needs three failed
   health checks, 30 s apart): the worker logs that Sonda is
   unavailable, the health status turns `unhealthy`, and **Console >
   Post-Eval** shows the worker as online with its scorer unavailable rather
   than offline. Start Sonda again and both recover.
6. **End to end.** Run an EvalFlow with an agent reply and wait for artifact
   upload. In Job Details, **Agent Voice Naturalness** shows the score out of
   10, "N of M agent turns rated by UTMOS", per-turn scores, and beneath the
   score `UTMOS22 Strong · sonda-utmos-batch-v1 · CUDA`.
   `SELECT result->'scorer' FROM eval_voice_jobs WHERE eval_result_id = <id>`
   shows the stored scorer.

## Environment Variables

### Required

| Variable | Description | Example |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:pass@host:5432/vox` |
| `SESSION_SECRET` | Key for signing session cookies. **Must be set in production** or the app refuses to start. | Generate with `openssl rand -hex 32` |
| `INIT_CODE` | Bootstrap secret for `/api/auth/init`, also required alongside fresh verification for personal pricing changes and credit grants | Any strong secret string |
| `NODE_ENV` | Must be `production`. The container does not set it; it turns on secure cookies and rate limiting. | `production` |

### Plugins

| Variable | Description | Example |
|----------|-------------|---------|
| `VOX_PLUGINS` | Comma-separated plugins to load. **Treat it like a required setting:** an unknown id stops the server before it listens, and leaving a plugin out turns its feature off. | `credits,shared-agents,organizations,oauth` |

| Plugin | What it adds |
|--------|--------------|
| `organizations` | Organizations, membership, org secrets. **Once enabled on an instance with org data, never remove it** — membership would silently go inert. |
| `credits` | Personal Usage, credit ledger, one-time 100-credit welcome grant and protected admin grants |
| `payments` | Personal Stripe top-ups and Premium subscriptions (needs `credits`) |
| `notifications` | Email/Discord channels, scoped rules, isolated JavaScript and optional LLM analysis; Core still owns verification |
| `shared-agents` | Running evals on other people's eval agents (needs `credits`) |
| `oauth` | Sign in with GitHub and Google (see below) |
| `sample` | A minimal example plugin; not for production |

Each plugin has its own database schema (`plugin_<id>`) and its own migrations, applied at startup. A plugin migration that fails aborts startup, so a bad data move never goes live half-done. After deploying, `GET /api/plugins` lists what loaded, and `GET /api/plugins/<id>/health` reports each one.

### Console navigation and organization management

The profile menu contains Edit profile, Settings, Usage (when `credits` is
enabled), and Sign out. Personal Settings stays above Usage; it contains
authenticator/account security and a Notifications link when enabled.

Organization administration lives at `/console/organization`: its dashboard
includes name/address editing, personal-to-organization resource transfers,
and the leave-confirmation dialog for organization owners/admins. Owners cannot
leave; ordinary members keep the read-only dashboard. Members and Billing
remain separate pages. There is no organization-specific Settings menu entry;
old `/console/organization/settings` links redirect to the Organization page.
Personal Usage/plans and notification audience groups do not become org billing
or organization memberships.

### Sign in with GitHub / Google (`oauth` plugin)

Needs `oauth` in `VOX_PLUGINS`. Each provider turns on only when both its ID and secret are set; the login page shows only the providers that are on. If credentials are set but the plugin is not loaded, the server logs a warning at startup.

| Variable | Description |
|----------|-------------|
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | From a GitHub OAuth App |
| `GITHUB_CALLBACK_URL` | `https://your-domain.com/auth/github/callback` — a web page, which passes the code to the plugin. Register exactly this as the OAuth App's callback URL. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | From a Google Cloud **OAuth client ID** of type *Web application* |
| `GOOGLE_CALLBACK_URL` | `https://your-domain.com/api/plugins/oauth/google/callback`. Register exactly this as an *Authorized redirect URI*. |

**Upgrading from a release before the plugin:** Google's callback moved from `/api/auth/google/callback` to `/api/plugins/oauth/google/callback` — update the registered redirect URI and `GOOGLE_CALLBACK_URL`. GitHub's callback URL is unchanged. Existing account links are copied into the plugin automatically on first start.

### Personal Usage, billing and verification

`credits` enables the personal Usage menu and its Credits & Usage / Plan tabs.
Every existing and new user receives exactly one additive 100-credit welcome
deposit. Existing balances are not reset; a resumable worker backfills users.
Credits do not expire. Without `payments`, wallet/history and grants still work,
but paid checkout is unavailable and both tabs explain that personal billing is
not enabled on the site. With `payments` enabled but Stripe incomplete, the
catalog remains visible and both tabs show a Stripe configuration warning;
purchase and billing-management buttons stay disabled. Existing credits and
access do not change. Organization billing is unchanged.

For personal purchases, add `payments` alongside existing plugin IDs (do not
remove organizations from an instance with org data). Configure:

| Variable | Purpose |
|----------|---------|
| `APP_URL` | Public HTTPS origin, e.g. `https://vox.example.com`, without a path |
| `STRIPE_SECRET_KEY` | Stripe account API key |
| `STRIPE_PERSONAL_WEBHOOK_SECRET` | Signing secret for the new personal endpoint |
| `CREDENTIAL_ENCRYPTION_KEY` | Required for encrypted TOTP secrets and verification |

Register `https://<your-domain>/api/plugins/payments/webhook` in Stripe. It is
separate from the existing organization endpoint `/api/webhooks/stripe` and
does not use that endpoint's `STRIPE_WEBHOOK_SECRET`. Subscribe to:

- `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`
- `invoice.paid`, `invoice.payment_failed`
- `customer.subscription.updated`, `customer.subscription.deleted`
- `charge.refunded`, `charge.dispute.created`

Configure Stripe Customer Portal for personal cancellation and payment-method
updates; do not enable arbitrary subscription product switching. Payments are
not simulated when configuration is absent. Initial USD pricing is Basic free,
Premium $12/month with feature access only (no recurring credits), and 100 credits
for $5. An admin can publish a new Premium price or top-up price/quantity from
Usage. Existing subscription prices and purchase snapshots are retained.

Core Settings supports Google Authenticator-compatible TOTP enrollment and
recovery codes. This is separate from Google OAuth login. Pricing changes and
individual/bulk credit grants require an active admin session, `INIT_CODE`, and
fresh TOTP or email verification bound to that exact change. Save recovery codes
offline when shown; recovery resets the factor and invalidates remaining codes.
Keep `INIT_CODE` after initialization and keep its value out of logs and source.
Recovery hashes and in-flight challenges use `CREDENTIAL_ENCRYPTION_KEY` too;
rotating that key invalidates recovery codes and pending approvals. Plan a secure
authenticator reset/re-enrollment alongside any encryption-key rotation.

For email codes, enable `notifications` and set `SMTP_HOST`, `SMTP_PORT` (587),
`SMTP_SECURE` (false), `SMTP_USER`, `SMTP_PASSWORD`, `NOTIFICATIONS_FROM`, and
optionally `SMTP_REQUIRE_TLS` (true). Only server-configured destinations from
the authenticated user's account receive security codes. Message bodies are
encrypted at rest and cleared on delivery or expiry; delivery retries stop after
five attempts or expiry. TOTP works without this plugin. Discord is available
for automation alerts, never security verification. WhatsApp and SMS adapters
are not implemented yet. For automation, see the section below.

#### Notification channels and automation

Enable `notifications` to show a Notifications link in personal Settings.
Append it to the existing plugin list rather than replacing the list. When
`credits` is enabled, keep it before `notifications` so the optional balance
source is available at activation. For example:

```bash
VOX_PLUGINS=credits,shared-agents,organizations,oauth,notifications
```

Apply Core migration v55 and the plugin's forward-only migrations on deployment.
Channels, rules/content, activity, and admin Access & Groups are separate from
the credits/payment plugins. Email uses each recipient's verified account email;
Discord uses an encrypted official webhook URL. Configure channels and preview
rules before enabling them. Queued delivery does not guarantee immediate receipt.
An unconfigured SMTP transport does not prevent the UI, comparisons, JavaScript,
or configured Discord channels from loading. Email and LLM capabilities are
reported separately: plugin health alone does not confirm either provider is
ready. Do not send real alerts until destinations and rules have been reviewed.

Admins explicitly assign Scout / Editor access to selected users and audiences;
paid tiers never grant it automatically. Notification groups are plugin-owned
audiences, not organizations. Assigned editors can read numeric monitoring data
and route messages for the group's current members, so grant access only to
trusted users. JavaScript and LLM permissions are independent opt-ins.

Comparisons and isolated JavaScript require no external analysis provider.
JavaScript has no network, files, secrets or Node access; `loadData()` supplies
only the bounded personal snapshot. For optional LLM rules, configure:

| Variable | Purpose |
|----------|---------|
| `NOTIFICATIONS_LLM_PROVIDER` | `anthropic` (only supported provider initially) |
| `NOTIFICATIONS_LLM_API_KEY` | Provider credential; server environment only |
| `NOTIFICATIONS_LLM_MODEL` | Explicit supported provider model id |
| `NOTIFICATIONS_LLM_DAILY_LIMIT` | Instance-wide requests/day UTC, default 100; 0 disables |

Numeric personal metrics and recent samples go to the external provider, not
names, emails, transcripts or recordings. Do not include secrets or personal
data in analysis instructions. Previews consume the same budget.
Calls have a ten-second timeout and 256 output-token limit; also configure a
provider-side spending cap. Disabled/misconfigured analysis never simulates
success. Rule/channel edits or permission/member removal cancel stale queued
alerts; an already-started remote send cannot be recalled. Full contract and
failure semantics are documented in `plugins/notifications/SPEC.md`.

Refunds/disputes are surfaced in personal billing and the admin pricing panel for
manual review. This release does not automatically claw back credits with active
escrow, issue cash refunds, or migrate existing subscriptions to new pricing.

#### Isolated verification

`tests/personal-billing.test.ts` runs only when `TEST_PERSONAL_DATABASE_URL` points
to a dedicated local database named `vox_billing_test`. Apply Core migrations to
that database first. Tests mock Stripe's remote API and SMTP while using real
signature verification, TOTP and PostgreSQL transactions. Browser checks in
`tests/e2e/personal-usage.spec.ts` require `PERSONAL_BILLING_E2E=1` and an isolated
server selected with `PLAYWRIGHT_BASE_URL`; default scenarios mock account APIs
and never make real purchases. `PERSONAL_BILLING_REAL_E2E=1` additionally tests
Core enrollment and a protected grant against the local port-5151 preview fixture
(`billing-preview@example.test`, initialized with dummy test-only credentials in
the spec); it resets the fixture's authenticator afterward. Never point this at
production. Do not run the shared dev-data purge gate against another agent's
database. Pre-create the dedicated plugin-test database before parallel legacy
plugin tests to avoid their existing CREATE DATABASE race.

### Optional

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server listen port | `5000` |
| `COOKIE_SECURE` | Force the cookie `Secure` flag: `"true"`, `"false"`, or unset (on in production) | auto |
| `CREDENTIAL_ENCRYPTION_KEY` | 64 hex chars (AES-256-GCM) for stored secrets. Generate with `openssl rand -hex 32` | — |
| `APP_URL` | Public base URL, used for billing return links | `http://localhost:5000` |
| `STRIPE_SECRET_KEY` / `STRIPE_PUBLISHABLE_KEY` / `STRIPE_WEBHOOK_SECRET` | Organization seat billing | — |
| `AGORA_APP_ID` / `AGORA_APP_CERTIFICATE` / `AGORA_CONVOAI_CONFIG` | Agora RTC and the Clash live moderator | — |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_REGION` | Artifact storage (S3 or Cloudflare R2). Without them, uploads are off and everything else works. | — |
| `WEB_SESSION_TTL_HOURS` | How long a minted login session stays fresh | `1` |
| `WEB_SESSION_MINT_TIMEOUT_SECONDS` | Login-mint budget, positive whole seconds, capped at `600`. Configure Core and auth-session broker; the broker also honors Core's shorter per-request budget. Forwarded to eval agents by `vox-manager.sh`. Upgrade agents before extending past `200` seconds; old agents stop waiting at `240`. | `600` |
| `VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS` | Assistance hold per supported browser wait, positive whole seconds, capped by login budget. Configure eval daemon and auth-session broker; forwarded to eval agents by `vox-manager.sh`. Config changes trigger safe replacement even on the same image. | `120` |
| `GEOIP_DB_DIR` | Where GeoIP databases **and** the access-classification data sources (below) live | `./geoip` |
| `MAXMIND_LICENSE_KEY` | Fallback only; normally set in Console → Regions. Without any key, the free DB-IP Lite database is used. | — |
| `VOX_PUBLIC_IP_ON_IFACE` | `true`/`false`. Whether the eval agent's default-route interface carries a public address directly (no home router) — one of the agent's `netSignals` used by access classification. Set by `scripts/vox-manager.sh`, which measures it on the **host** (a container only sees its own veth) and passes it through to the container; omitted when undetermined. Not meant to be set by hand. | — |
| `VOX_CONTACT_EMAIL` / `VOX_GITHUB_URL` / `VOX_X_URL` | Footer contact links (the X icon is hidden when unset) | `vox@agora.build` / Vox repo / — |
| `RATE_LIMIT_DISABLED` | `"true"` turns API rate limiting off. Never set in production. | — |
| *(no setting)* | **Client IP behind Cloudflare.** Vox takes the caller's address from Cloudflare's `CF-Connecting-IP` only when the request really came through Cloudflare — the local proxy (Traefik) saw cloudflared or a Cloudflare edge address, or Cloudflare's edge connected directly — so per-IP rate limits and agent region detection see the real caller however many proxies are in between. A caller who reaches Traefik or the app port directly is counted by its own address, whatever headers it sends. Still keep the app's published port (e.g. `5000:5000`) firewalled from the internet: nothing should bypass Cloudflare. | — |
| `PUBLIC_API_RATE_LIMIT_PER_MINUTE` | Requests per minute per IP for **keyless** calls to the public `/api/v1` endpoints (metrics, providers). Calls with an API key aren't counted. | `12` |
| `VOX_STORAGE_ALLOW_PRIVATE` | `"1"` lets Tools → Analyze use a storage endpoint on a private address (e.g. MinIO on localhost). Local development only. Never set in production: Core connects to the endpoint a user types, and this guard keeps that off Core's own network. | — |
| *(no setting)* | **Twilio Lookup for the `line` network tag and the `sim` match.** No env var: an admin enters a Twilio Account SID + Auth Token on **Console → Regions**, stored encrypted in `systemConfig` like the MaxMind key. Without credentials, `line` is manual-only and `sim` is never set. With them, each phone eval flow's dialled number — and our own SIM's number, for `sim` (phone-capable agents only) — is looked up (~$0.008/number) when it changes, cached 30 days in `number_lookups` (shared across flows/owners — about one paid lookup per number per month; the cache is keyed by a keyed hash of the number, never the number itself — with neither `CREDENTIAL_ENCRYPTION_KEY` nor `SESSION_SECRET` set nothing is cached). **Spending caps** (`server/paid-lookup-budget.ts`, stored in Postgres `paid_lookup_usage` — a restart or several Core instances don't reset or exceed them; days are **UTC calendar days**, resetting at 00:00 UTC): each flow editor may cause at most 10 uncached lookups per day (saves and 'Look up again'), each phone agent 1, each user's agents together (across all their agent tokens) 5, and two **reserved daily shares**: flow lookups 300 a day, SIM checks 200 a day (500 in all) — free accounts' flow edits can never use up the SIM checks' share. Cache hits are free and never counted; a provider call that got no billable response (network error/timeout, or a non-2xx other than 404) is refunded — a 2xx/404 answer counts even if storing it fails; concurrent saves of the same uncached number share one Twilio call. Past a cap the lookup is skipped as `rate-limited` — the flow's stored line lookup (or the agent's stored `sim`) is kept, and the console says automatic lookup is paused for the day. Whether the number changed is decided by a keyed hash of the full number (HMAC-SHA256 keyed from `CREDENTIAL_ENCRYPTION_KEY`, else `SESSION_SECRET`), stored as `line_lookup.numberHash` / `eval_agents.sim_number_hash` — the full number itself is never stored on a flow or agent; rotating the key makes each number count as changed once (re-looked up from the cache, normally free). A number held in a secret is never sent; **a save never waits for Twilio** — it responds first (with `lineLookupPending: true`), the lookup runs in the background and the console shows "Looking up the line provider…" until it lands; a failed lookup never blocks the save; a 'Look up again' still running after 10 s is reported as `timeout` (the stored answer is kept) and stored when it finishes, but only if the flow still dials that number. **Trust:** `link` and the phone side of `sim` are **agent-reported** — Core files them as detected as received; Mainline trusts them because Mainline agents are admin-run. A phone agent that stops reporting its SIM has its stored `sim` cleared. Network tags ship as Core migration v58 (`0057_network_tags.sql`): `tags`/`line_lookup` on `eval_flows`, `tags`/`link_type` on `eval_agents`, the `number_lookups` cache table, and `tags` on `eval_jobs`. **Migration v59** (`0058_access_sim.sql`) adds `eval_agents.access_class`/`access_reason`/`access_checked_at`/`sim_carrier`/`sim_reason`/`sim_number_redacted` and `number_lookups.mcc`/`mnc`. **Migration v60** (`0059_agent_net_signals.sql`) adds `eval_agents.net_signals` jsonb for the agent-reported signals below. **Migration v61** (`0060_sim_number_hash.sql`) adds `eval_agents.sim_number_hash`. **Migration v62** (`0061_paid_lookup_usage.sql`) adds the `paid_lookup_usage` counter table and recreates `number_lookups` keyed by `number_hash` (its cached rows are dropped — they refill on the next lookup of each number). **Migration v63** (`0062_sim_report_gen.sql`) adds `eval_agents.sim_report_gen`, so of two overlapping SIM reports the newer one wins. | — |

GeoIP license attribution is separate from the curated Thanks page. The footer
identifies the loaded source from the database header or legacy filename, using
`geoip-meta.json` as a fallback: DB-IP Lite retains its
CC BY 4.0 credit, and GeoLite2 retains the MaxMind data notice required by the
[GeoLite EULA](https://www.maxmind.com/en/geolite2/eula). Changing or removing
Thanks-page entries must not remove these source-specific license notices.
Public pages revalidate the in-memory `/api/geoip/attribution` notice once a
minute without querying persistent configuration; `/api/config` retains its
one-hour client cache. Admin refresh completion invalidates both queries.

### Access classification data sources

The `access` network tag (`lastmile` / `datacenter` / `unknown`) and location
trust's `datacenter` class are both decided by the same pipeline
(`server/access-class.ts`), fed by data downloaded into `GEOIP_DB_DIR` and
refreshed in-app weekly (`server/access-data-refresh.ts`, same pattern as
GeoIP). There is no checked-in hosting/VPN ASN list — the old 19-ASN
`server/data/asn-classification.json` was deleted when this shipped.

| Source | URL | Licence | Attribution | Refresh |
|---|---|---|---|---|
| X4BNet `lists_vpn` (datacenter + VPN IPv4/IPv6 ranges) | `github.com/X4BNet/lists_vpn` | MIT | MIT notice, "Copyright (c) 2024 X4B (Mathew Heard)" | Weekly, automatic |
| client9/ipcat `datacenters.csv` | `github.com/client9/ipcat` | MIT (repo archived 2023, so the data is static) | MIT notice, Nick Galbreath / client9 | Weekly, automatic (supplemental — doesn't count toward "loaded") |
| APNIC Labs per-AS end-user population estimates | `stats.labs.apnic.net/cgi-bin/aspop` | "(C) APNIC Pty/Ltd. Re-use with attribution permitted" | **Credited in the footer, next to the DB-IP notice** | Weekly, automatic |
| PeeringDB `net` objects (network type: Content/Hosting vs Cable-DSL-ISP) | `peeringdb.com/api/net` | AUP restricts bulk reproduction/storage without approval; Vox is a commercial product | n/a | **Not downloaded automatically.** Needs PeeringDB's approval (contact support@peeringdb.com) for a stored bulk copy. An operator who has that approval can place an export at `GEOIP_DB_DIR/peeringdb-net.json`; when present it's loaded and used, otherwise this signal is simply absent (more `unknown`, never a wrong `lastmile`) |
| Curated mobile-carrier ASN list | `server/data/mobile-carrier-asns.json` (checked in) | n/a — hand-curated from ARIN/APNIC registry data | n/a | Ships with the code; not downloaded |

**Deploy-time behavior.** The first download happens at startup (any source
missing or older than 7 days). Until the datacenter **and** VPN range lists
have loaded at least once, a check that would read `datacenter`/`trusted`
is **capped** (fail closed), with downloads retried at 15, 30, 60 minutes,
then hourly, until they load. A capped check writes nothing — not the region,
not location trust, not access, not the check time: a non-public agent simply
can't *become* Verified until the data is in, but one that already is stays
so (region, site, badge and the trust/access its claimed jobs freeze all
untouched) through a fresh deploy or a transient download failure, and the
first heartbeat after the data loads re-checks it. Coolify's filesystem is
ephemeral, so this window recurs on every deploy unless `GEOIP_DB_DIR` is on
a persistent volume.

**Download validation.** A list line wider than /8 (IPv4) or /16 (IPv6) is
dropped as invalid, and a refresh refuses — keeping the previous copy — a
download larger than 64 MB or one covering more than 5% of the IPv4 space
(VPN list; 0.07% in October 2026) or 20% (datacenter lists; 9.2%), or an
IPv6 list covering more than 0.0005% (VPN; 0.00011%) or 0.005% (datacenter;
0.00126%) of 2000::/3, the global IPv6 unicast space (one home ISP's /20 is
0.00076% of it).

**Known limit — residential proxies.** `access`/location trust both read the
agent's `observed_ip`, which is the address of its *API calls to Core*, not
its media path. A datacenter agent that routes its Core traffic through a
commercial residential proxy can look like a home connection while the
measured call still runs from the datacenter; nothing Core sees from that IP
closes this.

### Generating Secrets

```bash
# SESSION_SECRET and CREDENTIAL_ENCRYPTION_KEY
openssl rand -hex 32

# INIT_CODE (use any strong value)
openssl rand -hex 16
```

## Coolify Deployment

### 1. Create the Application

1. In Coolify, click **New Resource** > **Application**
2. Select your Git repository (GitHub, GitLab, etc.)
3. Set the branch to `main`
4. Coolify will auto-detect the `Dockerfile`

### 2. Configure Environment Variables

In the application's **Environment Variables** section, add at least:

```
DATABASE_URL=postgresql://user:password@host:5432/vox
SESSION_SECRET=<output of openssl rand -hex 32>
INIT_CODE=<your chosen init code>
NODE_ENV=production
VOX_PLUGINS=credits,shared-agents,organizations,oauth
```

If your PostgreSQL is a Coolify-managed database, use the internal hostname (e.g., `postgresql://vox:pass@vox-db:5432/vox`).

**Changing `VOX_PLUGINS` on a live instance:** a running container is unaffected until the next deploy, but a *restart* of the current build picks the new value up. So when a new plugin ships in a release, add it right before that release deploys — an older build that restarts with a plugin id it doesn't know will refuse to start.

**Verified Vox production configuration (2026-10-04):**
`credits,shared-agents,organizations,oauth,notifications,payments`; notifications
v1.1.0 and personal payments v1.0.0 are enabled and healthy. Personal payments
is read-only: `STRIPE_SECRET_KEY`, `STRIPE_PERSONAL_WEBHOOK_SECRET`, and `APP_URL`
are not configured. Plans and credit packs are visible, but purchases and
billing management remain disabled until those settings and the Stripe
webhook/Customer Portal are configured. SMTP and the notification LLM provider are not yet
configured, so email codes/alerts and LLM analysis remain unavailable. Discord
requires each user's reviewed webhook. This is a deployment snapshot, not a
default for all forks.
Keep preview environment settings separate and preserve encryption/OAuth/org
configuration when changing the production-only plugin value.

### 3. Configure Network

- Set the exposed port to `5000`
- Configure your domain under the **Domains** tab
- Coolify handles SSL/TLS via Let's Encrypt automatically

### 4. Set Up Auto-Deploy (Optional)

The repo includes a GitHub Actions workflow (`.github/workflows/deploy.yml`) that calls Coolify's deploy webhooks on every push to `main`: one for the Vox service and one for the auth-session broker.

To enable it, in GitHub go to **Settings** > **Secrets and variables** > **Actions** and add:

| Secret | Value |
|--------|-------|
| `COOLIFY_WEBHOOK_URL` | Deploy webhook URL of the Vox application (Coolify > application > **Webhooks**) |
| `COOLIFY_BROKER_WEBHOOK_URL` | Deploy webhook URL of the auth-session broker application |
| `COOLIFY_TOKEN` | A Coolify API token, sent as the webhook's bearer token |

After this, every push to `main` triggers an automatic deployment.

### 5. Initialize the System

After the first deploy, initialize the admin account:

```bash
curl -X POST https://your-domain.com/api/auth/init \
  -H "Content-Type: application/json" \
  -d '{
    "code": "<your INIT_CODE>",
    "adminEmail": "admin@agora.build",
    "adminPassword": "a-strong-password",
    "adminUsername": "admin"
  }'
```

This creates the admin user and a Scout user (which needs separate activation). You only need to do this once.

### 6. Database Migrations

Migrations are plain SQL files in `migrations/`, applied by Vox's own version-based runner (`server/migrate.ts`, built to `dist/migrate.cjs`). The container runs it **before** the app starts (`node dist/migrate.cjs && node dist/index.cjs`), so a deploy applies pending migrations automatically; if one fails, the app does not start and the previous deploy keeps serving.

The database's current version is the single row in `_schema_version`. A database that predates the runner is detected on first start and baselined automatically — no manual steps.

**Never use `drizzle-kit push --force` (or `npm run db:push`) against production** — it diffs the live schema and can silently drop columns.

#### Developer workflow for schema changes

Every change to `shared/schema.ts` ships with a migration, in the same commit:

1. Edit `shared/schema.ts`.
2. Write the SQL by hand in a new numbered file in `migrations/`, following the existing numbering. (`npm run db:generate` no longer works for this project.)
3. Register the file in the `MIGRATIONS` array in `server/migrate.ts`. **An unregistered file is never applied.**
4. Commit all three together and push; the next deploy applies it.

Keep migration SQL plain — `CREATE TABLE`, `ALTER TABLE`, etc. No `IF NOT EXISTS` or `DO ... EXCEPTION`: each migration runs exactly once. One exception: when dropping a constraint, don't assume its name (local dev and production can name the same constraint differently) — drop both possible names with `IF EXISTS`.

Plugin migrations live in `plugins/<id>/migrations/`, are tracked in `_plugin_schema_versions`, and are checksummed: **editing a plugin migration after it has run anywhere stops that instance from starting.** Add a new one instead.

#### Local development

```bash
# Apply migrations to the local DB
DATABASE_URL="postgresql://vox:vox123@localhost:5432/vox" npm run db:migrate

# Full reset (wipe + re-apply schema + seed)
./scripts/dev-local-run.sh reset
```

#### Emergency: apply migrations without redeploying

```bash
# Coolify → application → terminal:
node dist/migrate.cjs
```

## Other Components

Vox itself is one container, but a full deployment also runs:

- **Eval agents** — run the evals, on hosts in each region. Install and upgrade with `scripts/vox-manager.sh [vox_agent] [--env env-file]` (reads `EVAL_TOKEN` and `VOX_SERVER` from an env file; see the README). Both command forms read `vox-agent.env` from the current working directory and default to the `latest` image. Use `scripts/vox-manager.sh self` to update only the local script; it does not read the env file, require Docker or change running containers. Agents also run **Tools → Analyze** (uploaded recordings): an agent takes those only once it reports the `analyze` capability, which the agent image does from the release that added Analyze. Upgrade the public agents with that release, or uploads stay queued and fail after 24 hours. `vox-manager.sh` also detects the host's network link (wifi/ethernet/cellular) and passes it to the container as `VOX_LINK_TYPE` — a container only sees its own veth, not the host's NIC, so this is how `link` is reported at all for a Dockerized agent. Set `VOX_LINK_TYPE` by hand only for an agent not upgraded through that script (e.g. a manual `docker run`); an unrecognized value is ignored, not an error. The value is baked into the container when `vox-manager.sh` creates it and is refreshed only when the script recreates the container — after a host changes its link (e.g. moves from Ethernet to Wi-Fi or a cellular modem), re-run `vox-manager.sh`, or set `VOX_LINK_TYPE` by hand. Without it, a containerized agent reports no `link` at all: inside the container the default route is a virtual veth with nothing behind it to detect.
- **Auth-session broker** and **REST broker** — sidecars (Dockerfile targets `broker` and `rest-broker` in `vox_eval_agentd/Dockerfile`) that log in to target sites and make API calls on behalf of evals, so credentials never reach an eval agent. Each registers with Vox using `VOX_CORE_URL` and a `BROKER_REG_TOKEN` minted in **Console → Brokers**, and must be reachable only on the internal network. `BROKER_ADVERTISE_URL` is the address **Vox** uses to call the broker, so it must resolve from the Vox container: on Coolify that is the broker's network alias, not its application UUID. Vox checks it when the broker registers and every minute after; **Console → Brokers** shows the result in the **From Core** column, with the reason when it can't connect.

### Selecting an agent image / rollback

Set `EVAL_VERSION` and `CLASH_VERSION` in the selected env file, then run
`scripts/vox-manager.sh [vox_agent] [--env env-file]`. Each setting independently
selects that service's Docker image tag or immutable registry manifest digest
(`sha256:<64-hex-digest>`). Missing/empty versions default to `latest`. Published
tags are Docker build/short commit-SHA tags, not aeval binary versions. CLI
`--version` is no longer supported; an old invocation fails before loading the
env file or calling Docker and explains the new settings.

For example, use `EVAL_VERSION=c64ff76` and `CLASH_VERSION=latest` to pin the eval
agent without pinning Clash. Set an older tag/digest for a rollback; set `latest`
to follow the current build again. Different service-specific digests can coexist
in one env file. Only a tag or digest is accepted, never a full image URL or a
different repository. A missing token leaves that service untouched, including
ignoring its version. All enabled versions are validated before Docker operations.

Both `scripts/vox-manager.sh` and `scripts/vox-manager.sh vox_agent` load
`vox-agent.env` from the current working directory by default. For a host with
agent configuration in `.env`, move those settings to `vox-agent.env` or pass
`--env .env` explicitly. Specify a file either as a positional path or with `--env`.

All enabled images are pulled and resolved before any container is stopped.
Containers launch by the verified
official repository digest (`ghcr.io/agora-build/vox-eval-agentd@sha256:...` or
`ghcr.io/agora-build/vox-clash-runner@sha256:...`), with `--pull=never`. The
reference must resolve to the selected local image ID before stopping anything.
The requested image reference and tag/digest remain available in container labels
`org.agora.vox.image` and `org.agora.vox.version`; the manager's final table shows
the version alongside Docker's named immutable image. To inspect the selection:
`docker inspect --format '{{index .Config.Labels "org.agora.vox.image"}}' vox-eval-agentd`
(use `vox-clash-runner` for the runner). A missing tag/digest or failed reference
verification leaves running containers unchanged. Existing idle
checks, DialF/audio/network mounts, restart policy and persistent cache handling
still apply. No old images are pruned. This is an explicit image rollback, not a
Core database downgrade; check old image compatibility with the current server
and host services first.

The manager prepares the replacement before stopping the existing agent or
runner. It waits for the replacement's health endpoint before promoting it and
keeps the previous container stopped with restarts disabled. On failure, it
removes the candidate by its ID from this invocation's private Docker
`--cidfile` and restores the previous container, including its original running
or stopped state. The other configured service is still processed. A
replacement failure makes the overall command exit nonzero. EXIT, INT, and
TERM trigger cleanup. After SIGKILL or power loss, inspect any remaining
candidate and previous containers before retrying.

Service-local restart, restart-policy update, or DialF exchange-directory failures
also report an error, continue to the other configured service, and make the
overall command exit nonzero. Exchange directories are prepared before stopping
the old agent, so a preparation failure leaves it unchanged.

### Upgrade health checks and ports

CLI state is readonly before loading the env file: configuration cannot toggle
`--force`, replace the env-file selection, or shorten the
health-wait constants. Assignments to reserved manager CLI variables are rejected
before Docker is called; normal documented configuration keys remain supported.

Manager env-file inputs are `EVAL_TOKEN` (eval service) and `CLASH_TOKEN` (Clash).
Rename the old `AGENT_TOKEN`/`RUNNER_TOKEN` keys in manager env files; they are not
selection aliases. Missing/empty tokens leave the corresponding service untouched;
both missing is a successful no-op without Docker calls. The manager maps the new
inputs to existing images' internal runtime names, preserving rollback and legacy
discovery without an agent upgrade. Missing/unloadable env files, no tokens or
invalid configuration print a placeholder-only sample without saving it or exposing
configured values. The env file remains Bash-sourced; use trusted `KEY=value`
assignments, quoting values with whitespace.

Each selected service receives its token through a `0600` temporary `--env-file`
inside a `0700` directory, rather than through Docker process arguments. All token
files are prepared before any container is stopped. They are removed after use or
on normal/error exit and INT/TERM; SIGKILL or power loss cannot run cleanup, but
the files remain owner-only. CR/LF tokens are rejected before Docker calls. Docker
access, root or the same OS account can still expose container credentials; this
hardening is not a secrets boundary against those principals.

Configuration is sourced without automatic export. Before any host helper runs
(including `self` downloads and env-file syntax checks), and again after loading
configuration, the manager removes export attributes from `EVAL_TOKEN`,
`CLASH_TOKEN`, `AGENT_TOKEN` and `RUNNER_TOKEN`. Values remain shell-local for
service selection and private env-file generation, but host Docker/curl and other
helper children do not inherit them. This covers inherited exported tokens and
explicit `export` statements in the env file. It does not scrub the manager's own
initial process environment or sandbox commands in a trusted Bash env file.

Before a maintenance stop, set `VOX_INSTANCE_DISABLED=true` in that instance's env
file. This is an explicit opt-out from all container management, including
`--force`, with no Docker calls; it does not stop a running container for you.
`self` updates still work because they never read the env file. Unset the flag or
set `false` to restore normal recovery. `1`/`0` are also accepted; invalid values
fail closed. Use separate env files if the agent and runner need independent
maintenance states. There is no `--start-stopped` option.

Legacy discovery checks recorded official image references and bare-ID repository
metadata independently of the requested image tag/digest. It matches the configured
credential and prefers a unique live legacy container over inactive leftovers.
Stable names never bypass repository validation: named containers must have an
official component reference or matching bare-ID repository metadata. Unknown or
unrelated images using the stable name cause an error, not container removal.
Ambiguous live matches, a named/live conflict, or ambiguous inactive-only matches
fail before pulls or container mutations; `--force` cannot override discovery.
Other credentials and inactive leftovers are not deleted. Replacement removes
only the discovered container ID, never an unconditionally force-removed name.

Restart policy is validated after loading the env file, before any Docker call:
`no`, `always`, `unless-stopped` (default), or `on-failure[:N]`, where N is a
nonnegative 64-bit signed integer. Invalid names, inappropriate retry suffixes,
negative/nonnumeric/overflowing counts fail without stopping anything. Argument
arrays preserve whitespace/globs in tokens, URLs, agent names and DialF paths;
quote such values in the Bash-sourced env file.

Docker-native state is checked before local health and during polling. Containers
in `created`, `exited`, `dead` or `restarting` get a 10-second grace period and a
second state check. If still inactive/restarting, replacement proceeds without
health polling. If running again, normal health checks apply. A failed state
inspection or `paused` state is not proof of inactivity. Stopped containers are
discovered too, and inactive containers are recreated even on the selected image.

For running containers, a successful, valid local `/health` response with
`status: idle` normally authorizes an automatic stop or restart. Occupied/uploading
containers and unknown health (including missing endpoints, HTTP errors and
malformed JSON) are retried for five minutes, then require explicit force-stop
confirmation. No/EOF leaves the container running.

Use `scripts/vox-manager.sh vox_agent --force` for explicit
unattended installation/replacement. This skips health waits and confirmation
prompts, including replacement without a previous DialF mount. **Active
evaluations can be interrupted and phone capability can be lost.** Native-state
rechecks still wait 10 seconds when inactive/restarting. Image verification,
version validation and normal same-image skip behavior remain in force.

The manager does not fully reconcile environment settings on a running,
same-image container. Apart from restart policy and existing DialF mount/socket
handling, settings are applied on container creation/replacement. Changing a
token, server URL, name, health port, or sampler directory in the env file alone
does not update that container; `--force` does not disable same-image skipping.

Local health failure is not evidence that Core's separate five-minute
stale-heartbeat recovery has stopped the agent's local process. Network
telemetry's two-minute incomplete-monitoring rule is unchanged.

New containers use `-p 127.0.0.1::<internal-health-port>`, allowing agent and runner
to coexist without a fixed host-port conflict or exposing health publicly. The
internal port defaults to 8099; `HEALTH_PORT` changes it and is forwarded into the
container. Inspect the selected host address with
`docker port vox-eval-agentd 8099/tcp` (or `vox-clash-runner`, adjusting the
internal port if configured). Upgrades read each existing container's own port
and Docker mapping, so changing the new configuration does not break idle checks.

## Other Platforms

The Dockerfile works with any Docker-based platform. The key differences are how you configure environment variables and networking.

### Deploy Core with Vox Manager

For a first install on a Linux Docker host, place the production settings in
`vox-core.env`. For a migration, keep the
existing encryption key, session secret, plugin list, and integration settings.
Drain and stop the old Core before starting this one. Use the final database
restore if the source accepted writes after the earlier backup.

```bash
chmod 600 vox-core.env
./scripts/vox-manager.sh vox
```

Both `vox` and `vox check-env` use `vox-core.env` in the current directory.
Use `--env "$HOME/vox-core.env"` for another location. Run `vox check-env` for
the local validation alone. The commands accept `0600` and read-only `0400`
files with literal `KEY=value` entries.
Docker preserves quotes in values. The checker requires `DATABASE_URL`,
`SESSION_SECRET` (32 characters or more), `INIT_CODE` (16 characters or more),
`NODE_ENV=production`, `APP_URL` (the public HTTPS origin), and the 64-digit hex
`CREDENTIAL_ENCRYPTION_KEY`. Set `VOX_PLUGINS` explicitly, with
`VOX_PLUGINS=` for an installation without plugins. If you configure artifact
storage, include `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and
`S3_SECRET_ACCESS_KEY`.

The deploy command creates `vox-core` from `ghcr.io/agora-build/vox:latest`.
Set `VOX_CORE_VERSION` to a tag or manifest digest to use a specific image.
The container joins the existing `vox-private` network by default. Set
`VOX_CORE_NETWORK` if your PostgreSQL container uses another network with host
port publishing. For a database container named `vox-db`, use `vox-db:5432`
in `DATABASE_URL`.

Core listens on `127.0.0.1:5000` on the host. An explicit `PORT` sets both sides
of the port mapping. The command waits up to five minutes for `/api/health`,
enables Docker's `unless-stopped` restart policy, and prints the local URL.
During startup, follow migration progress with `docker logs -f vox-core-candidate`.
[Upgrade Vox with Vox Manager](#upgrade-vox-with-vox-manager)

After a successful start, verify `/api/plugins` and the configured sign-in
providers before switching the tunnel to the new host.

### Deploy brokers with Vox Manager

Create a separate registration token for each broker in **Console > Brokers**.
Set `BROKER_REG_TOKEN` to the unquoted token in each broker's env file and set
both files to mode 0600.
On the Core host, deploy them with:

```bash
./scripts/vox-manager.sh broker auth-session
./scripts/vox-manager.sh broker rest
```

The commands read `vox-auth-session-broker.env` and `vox-rest-broker.env` from
the current directory. Use `--env` to select a different file. Both brokers
join `vox-private` and contact Core at `http://vox-core:5000`. They advertise
their Docker hostnames on ports 8200 (auth-session) and 8300 (REST). Docker
keeps those ports on the container network. Use a trusted Docker bridge or
overlay network with `VOX_BROKER_NETWORK` for another topology. Use HTTPS for
`VOX_CORE_URL` except when using the attached `vox-core` container or a private
IPv4 address. Set `BROKER_ADVERTISE_URL` to a private HTTP URL reachable from Core.
If Core uses a custom port, set `VOX_CORE_URL` in both files. Set `BROKER_PORT`
to change a broker's listening and default advertised port. Set
`VOX_BROKER_VERSION` to pin that broker's official image by tag or digest.

The manager checks that the broker has registered before enabling automatic
restarts. With older broker images, it checks the HTTP listener and briefly
observes the process. In **Console >
Brokers**, verify that both brokers are online and **From Core** shows them as
reachable. For a move, stop the old broker before starting a new one with the
same registration token so that a single instance owns its lease.

### Upgrade Vox with Vox Manager

Run these commands from the directory that contains `vox-manager.sh` and the
env files. From a repository checkout, use `./scripts/vox-manager.sh` instead.
Update the manager on each host with `./vox-manager.sh self`.

| Service | Manager command | Default env file | Image version setting |
|---------|-----------------|------------------|-----------------------|
| Core | `./vox-manager.sh vox` | `vox-core.env` | `VOX_CORE_VERSION` |
| Auth-session broker | `./vox-manager.sh broker auth-session` | `vox-auth-session-broker.env` | `VOX_BROKER_VERSION` |
| REST broker | `./vox-manager.sh broker rest` | `vox-rest-broker.env` | `VOX_BROKER_VERSION` |
| Eval agent and Clash runner | `./vox-manager.sh vox_agent` | `vox-agent.env` | `EVAL_VERSION`, `CLASH_VERSION` |
| Naturalness scorer | `./vox-manager.sh vox_eval_sondad` | `vox-eval-sondad.env` | `VOX_SONDAD_VERSION` |

Use `--env` for a different file. Each version setting accepts an official image
tag or `sha256:` manifest digest and defaults to `latest`. Pin the versions for
the release you intend to run. The two broker files select their images
independently.

Run the manager command in the table for each service you want to upgrade. Follow
the release's component order. For example, the
[schema 72 rollout](#account-sessions-and-browser-assistance-schema-72) upgrades
the auth-session broker before Core and the eval agents after Core. Let active
Core and broker requests finish before cutover. The agent command waits for idle
by default.

Each command pulls and verifies its image, then creates a stopped candidate
before interrupting the old container. Brokers also check Core connectivity
from their Docker network. Core and brokers keep their service DNS names during
startup on a shared Docker network. The manager starts one instance at a time
and confirms application readiness before promoting the candidate.

Core confirms the backup client reached the same database as Core and creates
a verified PostgreSQL custom archive while the old container is still
available. Set `VOX_CORE_BACKUP_DIR` in `vox-core.env` to change the
default `./vox-backups` directory. Each archive has its own private directory.
The Docker host needs disk space for the archive and access to the official
PostgreSQL client image for the database's major version. An online backup is a
snapshot as of the dump. Writes after that snapshot need separate recovery if
you restore it.

The manager prints the retained container's name and previous restart policy.
Retained containers are stopped with restarts disabled. On startup failure, the
manager removes the candidate and restores the previous container's name,
restart policy, and running or stopped state. For Core, this automatic restart
requires the same Core and plugin migration state as before cutover. If the state
has changed or cannot be verified, the manager prints the retained container
and backup locations so the operator can recover a compatible database.

Check Core's `/api/health` and `/api/plugins`. Verify that agents and runners
reconnect. For each broker, use **Console > Brokers** to confirm registration
and **From Core** reachability. If a broker on the same host fails with a 502,
check that it uses `VOX_CORE_URL=http://vox-core:5000` on `vox-private`. A 401
calls for checking the token against the active Core database.

For a manual container rollback after a successful upgrade, stop and rename
the replacement, rename the retained container to the service's name, then
restore its restart policy and start it. For Core, first verify that the
database schema and plugin migrations are compatible with the previous image.
If needed, restore the archive into an empty database with
[`vox-postgres.sh restore`](#move-vox-postgresql-between-docker-hosts) and start the
previous image with the corresponding `DATABASE_URL`. Keep older containers
and archives until deployment verification is complete.

If Core reaches the readiness timeout while its container is still running,
the manager leaves the candidate running so migrations can finish. Follow
`docker logs -f vox-core-candidate`. Once `/api/health` responds successfully,
rename it to `vox-core` and apply `docker update --restart unless-stopped vox-core`.

### Railway

1. Connect your GitHub repo
2. Railway auto-detects the Dockerfile
3. Add environment variables in the **Variables** tab
4. Add a PostgreSQL plugin for the database — Railway sets `DATABASE_URL` automatically
5. Set `SESSION_SECRET`, `INIT_CODE`, `NODE_ENV=production` and `VOX_PLUGINS`

### Render

1. Create a new **Web Service** from your repo
2. Set the environment to **Docker**
3. Add environment variables in the **Environment** section
4. Create a PostgreSQL database under **New** > **PostgreSQL** and link it
5. Set `SESSION_SECRET`, `INIT_CODE`, `NODE_ENV=production` and `VOX_PLUGINS`

### CapRover

1. Create a new app in CapRover
2. Under **App Configs** > **Environmental Variables**, add the required variables and `VOX_PLUGINS`
3. Deploy via the CapRover CLI or connect your Git repo
4. Set up a PostgreSQL database via CapRover's one-click apps

### Docker Compose (Self-Hosted)

Use the included `docker-compose.yml` as a starting point. For production, override the defaults:

```yaml
services:
  postgres:
    image: postgres:15-alpine
    environment:
      POSTGRES_USER: vox
      POSTGRES_PASSWORD: <strong-password>
      POSTGRES_DB: vox
    volumes:
      - vox_postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U vox -d vox"]
      interval: 5s
      timeout: 5s
      retries: 5

  vox-service:
    build: .
    environment:
      DATABASE_URL: postgresql://vox:<strong-password>@postgres:5432/vox
      SESSION_SECRET: <output of openssl rand -hex 32>
      INIT_CODE: <your init code>
      NODE_ENV: production
      VOX_PLUGINS: credits,shared-agents,organizations,oauth
      PORT: 5000
    ports:
      - "5000:5000"
    depends_on:
      postgres:
        condition: service_healthy

volumes:
  vox_postgres_data:
```

Put a reverse proxy (nginx, Caddy, Traefik) in front for SSL termination.

## Migrate a Vox deployment

These steps move Core, PostgreSQL, and the brokers to another Docker host.
Keep the public hostname during the move so agents, OAuth callbacks, and
webhook senders can continue using their configured URL. Keep the original
database and tunnel configuration available for rollback.

### Prepare the destination

Use [`vox-manager.sh`](../scripts/vox-manager.sh) and
[`vox-postgres.sh`](../scripts/vox-postgres.sh) on the Docker hosts. The examples
use standalone scripts in the current directory. From a checkout, use
`./scripts/vox-manager.sh` and `./scripts/vox-postgres.sh`.

Prepare the destination env files with the source Core's exact
`CREDENTIAL_ENCRYPTION_KEY` and `SESSION_SECRET`. The encryption key allows the
new Core to read stored secrets and browser sessions. Carry over `INIT_CODE`,
`VOX_PLUGINS`, provider credentials, OAuth callbacks, webhook settings, and
artifact storage configuration. Keep the existing object buckets reachable or
transfer their contents separately. Use `APP_URL` for the public HTTPS origin.
For sign-in on a preview hostname, register callbacks for that hostname with the
providers and use the corresponding settings on the preview Core.

Prepare the destination proxy or Cloudflare connector and pull the images for
the release you plan to run before starting the cutover window. Use an approved
jump host to reach a restricted destination.

### Move Vox PostgreSQL between Docker hosts

On the source, identify the PostgreSQL container and major version. Use the
database and role from Core's `DATABASE_URL`. The dump role must be able to read
the entire database, including plugin schemas. On Coolify, `coolify-db`, `vox`,
and `coolify` are example container, database, and role names.

Before the maintenance window, initialize the destination if it needs a
database. The helper supports PostgreSQL 15 or newer. Use the source major
version or rehearse the restore with a compatible newer version. This example
uses PostgreSQL 18 and Bash.

```bash
docker network create vox-private
(
  umask 077
  set -o noclobber
  printf 'POSTGRES_PASSWORD=%s\nVOX_DB_PASSWORD=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > "$HOME/vox-postgres.env"
)
./vox-postgres.sh init vox-db postgres:18-alpine vox-private "$HOME/vox-postgres.env"
```

Use the existing `vox-private` network and `vox-postgres.env` if already
prepared. The default database and role are `vox`. Set `VOX_DB_NAME` and
`VOX_DB_USER` to choose other names. `vox-db-data` is the persistent volume and
PostgreSQL listens only on the Docker network. Restore with the destination
database's owner. The helper restores all application schemas in one
transaction and skips source owners and ACLs. Recreate any additional grants
your deployment uses. Allow space for a temporary archive inside the container.

Use an online dump to rehearse the restore. For the final snapshot, pause new
submissions and schedules, let active jobs, broker operations, and uploads
finish, and stop the source Core and the brokers being moved. If Coolify manages
the old Core, disable its autodeploy during the move. Stop any destination
rehearsal Core and brokers too. Keep source PostgreSQL running for the dump.

On the source, set the container, database, and role to the actual values.
Write the archive and checksum, then record the source schema and counts.

```bash
source_container=coolify-db
source_database=vox
source_role=coolify

(
  umask 077
  ./vox-postgres.sh dump "$source_container" "$source_database" "$source_role" vox-final.dump &&
    sha256sum vox-final.dump > vox-final.dump.sha256
) &&
  docker exec "$source_container" psql -X -U "$source_role" -d "$source_database" -v ON_ERROR_STOP=1 -c \
    'SELECT version FROM _schema_version; SELECT count(*) FROM eval_jobs; SELECT count(*) FROM eval_results;'
```

The archive contains application data, including credential records and plugin
schemas. Transfer it and the checksum over the approved SSH route. Verify the
checksum on the destination and restore into an empty database.

```bash
sha256sum -c vox-final.dump.sha256 &&
  ./vox-postgres.sh restore vox-db vox vox ./vox-final.dump
```

If `vox` contains the rehearsal restore, keep it and create a fresh database
owned by the Vox role for the final copy. Use this block for that case.

```bash
sha256sum -c vox-final.dump.sha256 &&
  docker exec vox-db createdb -U postgres --owner=vox vox_cutover &&
  ./vox-postgres.sh restore vox-db vox_cutover vox ./vox-final.dump
```

Compare the destination schema version and job and result counts with the
recorded source values before starting Core. Use `vox_cutover` in the command
if you restored into it.

```bash
docker exec vox-db psql -X -U vox -d vox -v ON_ERROR_STOP=1 -c \
  'SELECT version FROM _schema_version; SELECT count(*) FROM eval_jobs; SELECT count(*) FROM eval_results;'
```

### Start Core and the brokers

In `vox-core.env`, set `DATABASE_URL` to
`postgresql://vox:<VOX_DB_PASSWORD>@vox-db:5432/vox`, using the actual target
password and database. If a stopped rehearsal container holds the `vox-core`
name, rename it before installing Core against the final restore.

```bash
./vox-manager.sh self &&
  ./vox-manager.sh vox check-env &&
  ./vox-manager.sh vox
```

Check `http://127.0.0.1:5000/api/health` and `/api/plugins` on the destination.
Core starts its scheduler on boot. Keep the source production writers stopped.
A health response can be degraded until agents reconnect through the public URL.

Use a registration token from the final database for each broker. If you created
tokens only in the rehearsal copy, issue new ones on the final Core. For brokers
on the same host, use `VOX_CORE_URL=http://vox-core:5000` and the `vox-private`
network. Install them with `./vox-manager.sh broker auth-session` and
`./vox-manager.sh broker rest`. Start or restart an existing broker to
re-register using its current settings. If its env file changed, use the
[container replacement steps](#upgrade-vox-with-vox-manager).

### Switch public traffic and verify

For a Cloudflare Tunnel, use an active connector that reaches the destination
Core. On the destination host, use `http://127.0.0.1:5000` for a host connector.
For a Docker bridge connector, attach it to Core's network and use
`http://vox-core:5000`. If it needs another network attachment, run the following
with its container name. For a shared connector, verify its other routes after
adding the network.

```bash
docker network connect vox-private cloudflared
```

Move the production hostname's published application route to the destination
tunnel in Cloudflare Zero Trust and confirm its proxied DNS record points to that
tunnel. Configure and verify any secondary hostname separately. If the public
route returns `502` while Core's local health endpoint responds, check the
connector logs and the origin URL from the connector's network.

Set `vox_public_host` to the deployment's public hostname.

```bash
vox_public_host=vox.example.com
curl -fsS "https://$vox_public_host/api/health"
curl -fsS "https://$vox_public_host/api/plugins/oauth/providers"
```

Sign in, play a restored
recording, and run a test evaluation. Verify that the agents reconnect and both
brokers show as online and reachable **From Core** in **Console > Brokers**.
Resume schedules after verification. Before the destination accepts production
writes, a rollback can stop its Core and brokers, restore the old route, and
start the source services. Once the destination accepts production writes,
reconcile those changes before reverting to the source database.

## Post-Deploy Checklist

- [ ] App starts without errors (`SESSION_SECRET` is set)
- [ ] Database is reachable (`DATABASE_URL` is correct)
- [ ] `GET /api/plugins` lists every plugin in `VOX_PLUGINS`
- [ ] Every enabled plugin's `/api/plugins/<id>/health` reports `ok`
- [ ] `/api/auth/status` reports `initialized: true`. Use `/api/auth/init` for a fresh database.
- [ ] Admin can log in at `/login`
- [ ] HTTPS is working (check the `Secure` cookie flag)
- [ ] Sign-in providers (if enabled): `GET /api/plugins/oauth/providers` shows them on, and each registered callback URL matches your domain
- [ ] Stripe webhook endpoint is registered (if enabled): `https://your-domain.com/api/webhooks/stripe`
- [ ] Organization owners/admins can edit details on `/console/organization`; members remain read-only, and old organization Settings links redirect there
- [ ] The profile menu has personal Settings above Usage; the Organization sidebar has no separate Settings link
- [ ] Notifications (if enabled): personal Settings links to `/console/notifications`, and `/api/plugins/notifications/settings` rejects unauthenticated requests
- [ ] Notification readiness is checked separately from plugin health; configure SMTP and perform a reviewed live delivery test before relying on email alerts/codes
- [ ] Optional LLM analysis uses server-owned configuration and a provider-side spending cap; no secrets or personal data go into rule instructions
- [ ] Personal payments (if enabled): register `/api/plugins/payments/webhook` with its separate signing secret, without changing the organization webhook
- [ ] Personal Usage shows an unavailable-billing explanation on both tabs when `payments` is absent or Stripe is incomplete; unconfigured checkout and billing-management controls stay disabled
- [ ] Tools → Analyze: at least one online public eval agent reports the `analyze` capability (Console → Eval Agents). Analyze keeps recordings in each user's own bucket (Storage page); Core needs no S3 settings for it. Core holds each upload in memory while it checks and stores it: at most 3 at once (≤ 100 MB each, so about 300 MB), one per user. These limits live in the Core process, like the rate limiter, which is right for Vox's single Core container; running several Core processes would need a shared limiter

## Troubleshooting

### `Error: SESSION_SECRET environment variable is required in production`

The `SESSION_SECRET` environment variable is not set. Add it to your platform's environment variables. Generate a value with `openssl rand -hex 32`.

### The server exits at startup with `unknown plugin in VOX_PLUGINS`

`VOX_PLUGINS` names a plugin this build doesn't have — usually a new plugin id set before the release containing it was deployed. Remove it or deploy the newer release.

### The server exits at startup with a plugin migration error

A plugin migration failed or was edited after it ran (`checksum mismatch`). Nothing was half-applied: the migration runs in a transaction. The message names the plugin and file; fix the cause (or restore the original file) and redeploy.

### Cookies not working / can't log in

If behind a reverse proxy, make sure:
- `NODE_ENV=production` is set (enables `trust proxy` and secure cookies)
- The proxy forwards `X-Forwarded-Proto` and `X-Forwarded-For` headers
- If not using HTTPS, set `COOKIE_SECURE=false` (not recommended for production)

### Database connection refused

- Verify `DATABASE_URL` uses the correct hostname. In Docker networks, use the service name (e.g., `postgres`) not `localhost`.
- Ensure the database is running and the port is accessible from the app container.

### GitHub or Google sign-in button missing

- Is `oauth` in `VOX_PLUGINS`? If credentials are set without it, the startup log says so.
- Are both the ID and the secret set for that provider? `GET /api/plugins/oauth/providers` shows which are on.

### Google `redirect_uri_mismatch`

Set `GOOGLE_CALLBACK_URL` to the full production URL, and register exactly the same value as an authorized redirect URI in Google Cloud Console:
```
GOOGLE_CALLBACK_URL=https://your-domain.com/api/plugins/oauth/google/callback
```
