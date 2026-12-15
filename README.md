# Vox

**Vox for every engagement.** Real-time experience evaluation for conversational AI agents: measure how voice agents actually behave for users, on the web and over the phone, from regions around the world.

**Live:** [vox.agora.build](https://vox.agora.build) · **API docs:** [vox.agora.build/api-docs](https://vox.agora.build/api-docs) · **Deploying:** [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

Distributed eval agents hold real conversations with AI voice agents and measure turn success rate, response latency, interrupt latency, network resilience, naturalness, and noise reduction, then track the results over time on a public dashboard and leaderboard.

---

## Screenshots

| Real-time dashboard | Global leaderboard |
|---|---|
| ![Real-time dashboard](screenshots/realtime-dashboard.png) | ![Global leaderboard](screenshots/leaderboard.png) |
| **Home** | **API docs** |
| ![Home](screenshots/home.png) | ![API docs](screenshots/api-docs.png) |

More in [`screenshots/`](screenshots/).

---

## Features

### Automated Evals
Evals run automatically every 3 hours across all selected providers and regions, using distributed eval agents.

### Web and Phone
Every eval flow has an **Evaluation Mode**: *web* (the agent is reached in a browser) or *phone* (Vox places a real call over PSTN through [DialF](https://github.com/Agora-Build/DialF)). Web and phone results are kept as separate partitions and never mixed. Native apps are planned.

### Setup and Teardown Steps
How to reach an agent is described as steps rather than hard-coded integrations: log in, open the page, dial the number, hang up. The same Setup/Teardown step model is used in both modes and follows the [Libretto](https://github.com/Agora-Build/libretto) action-script protocol.

### Credentials and Public Trials
Your own Private or Shared agent can use your personal Runtime and Brokered
credentials. Other operators' Shared agents require Brokered credentials; Team
agents use organization credentials only. Raw Brokered credentials stay on Core
and trusted brokers. Public-flow owners can opt into browser-only Mainline
trials, with configurable per-user limits (5 per 24 hours and 80 per 30 days by
default) and a separate aggregate owner budget. See the maintained
[credential policy](designs/agent-credentials-design.md) and
[rollout guide](docs/DEPLOYMENT.md#credential-policy-rollout-schema-67).

### Multi-Region Coverage
Test from North America, Asia Pacific, Europe, and South America to see how each provider performs where your users are.

### Agent Events
Job details show network observations and host CPU/memory conditions in a shared
Events timeline, with category filters, readable timestamps and technical
details. Updated Linux agents/host samplers detect sustained resource pressure,
five-minute usage rises and recoveries without changing evaluation results or
the current network-only Strict policy. See the
[resource-event rollout](docs/DEPLOYMENT.md#agent-resource-events-rollout-schema-68).

### Real-Time Dashboard
Live dashboard with zoom/pan charts, per-provider series with gap detection, and the latest metrics (median, SD, P95).

### Global Leaderboard
Compare providers across regions with sortable rankings, P95 latency columns, and composite scoring.

Real-time and Leaderboard start with **All** networks selected and advanced network
filters hidden. Click All to reveal filters and the Strict switch; select All again
to reset them. Network filters and grouping stay out of the page URL and reset to
All on refresh. Metrics APIs also default to All without a health filter, matching
the default dashboard views. Use `health=strict` to opt in to Strict checks.
`health` is the only health selector; unsupported API query parameters return
400 instead of being silently ignored.

### Job Detail & Artifacts
Per-job metrics, turn-level latency, recorded audio playback, and full artifact bundles from S3-compatible storage.

### Schedules
Recurring evaluations with cron expressions. Pause, resume, edit, run now, and delete from the console.

### Clash
Head-to-head matches between two agents on a shared topic, with a live moderator, match metrics, and Elo ratings.

### Organizations
Team collaboration with seat-based pricing, member management, and shared eval flows and secrets.
The Organization page contains the dashboard, organization details, resource
transfers, and leave controls. Editing stays restricted to organization owners
and admins; Members and Billing remain separate sidebar destinations.

### Personal Settings, Usage, and Notifications
The profile menu keeps Settings above Usage. Settings owns account security and
Google Authenticator-compatible verification, independently of Google sign-in.
The optional `credits` plugin adds non-expiring personal credits and a one-time
100-credit welcome grant. Optional `payments` adds Stripe top-ups and Premium
subscriptions, separate from organization seat billing.

Enable `notifications` to add Channels, Rules & Content, Activity, and admin
Access & Groups, reached from personal Settings. Email and Discord alerts support
numeric comparisons, isolated JavaScript, and opt-in server-configured LLM
analysis. Scout / Editor access is explicitly admin-assigned, not a paid tier;
notification audience groups are separate from organizations.

### 6 Key Metrics
- **Turn Success Rate** - Share of turns handled correctly: responded, stopped on interrupt, no false barge-in (%) - *Higher is better*
- **Response Latency** - Time for AI to generate initial response (ms) - *Lower is better*
- **Interrupt Latency** - Time to process and respond to interruptions (ms) - *Lower is better*
- **Network Resilience** - Stability under varying network conditions (%) - *Higher is better*
- **Naturalness** - Quality and fluency of AI responses (0-5.0 score) - *Higher is better*
- **Noise Reduction** - Effectiveness at filtering background noise (%) - *Higher is better*

Network Resilience, Naturalness and Noise Reduction are not measured yet and show as N/A.

**Agent Voice Naturalness** is a separate Post-Eval score out of 10, shown in Job
Details. A Vox-managed `vox-eval-sondad` worker on a GPU host sends the agent
channel of each completed job's recording, with aeval's per-turn speech spans,
to Sonda's batch UTMOS endpoint (`POST /v1/acoustics/utmos/batch`) and reports
per-turn scores; Core stores them with the recording score and the scorer that
produced them. A job the worker hands back because of an outage (Sonda or
storage unavailable) waits longer each time, 1 minute doubling to at most an
hour, and fails only after 20 such releases, about 14 hours of continuous
failure. Admins see jobs released repeatedly on **Console > Post-Eval**, where
**Retry failed** gives them a fresh run (#306). While Sonda is unavailable the
worker claims nothing but keeps telling Core so: the page shows it online with
its scorer unavailable (admins see why and since when), not offline, and its
Docker health check reads unhealthy. See [Agent Voice Naturalness](docs/DEPLOYMENT.md#agent-voice-naturalness).

**Where eval recordings go.** Eval-run recordings from all completed jobs,
private and organization jobs included, are sent to the Vox-managed Post-Eval
workers, which send each recording's agent channel on to Sonda for scoring.
Recordings uploaded to **Tools > Analyze** are excluded. There is no per-user
opt-out yet (owner decision 2026-12-12); it will be revisited when users can
add their own workers (#305).

---

## Supported Providers

| Product | Provider | Platform ID |
|---------|----------|-------------|
| Agora ConvoAI Engine | Agora | `agora` |
| LiveKit Agents | LiveKit | `livekit` |
| ElevenLabs Agents | ElevenLabs | `elevenlabs` |
| Custom | User-defined | — |

---

## How It Fits Together

| Part | Role |
|------|------|
| **Vox** (this repo) | Decides what to measure, dispatches jobs to eval agents, stores and ranks the results |
| **[aeval](https://github.com/Agora-Build/aeval)** | The eval engine: runs the conversation and scores it (`metrics.json`) |
| **[DialF](https://github.com/Agora-Build/DialF)** | Places and answers real phone calls for phone-mode evals |
| **[Libretto](https://github.com/Agora-Build/libretto)** | The action-script protocol behind Setup/Teardown steps |

---

## Tech Stack

The public [Thanks page](https://vox.agora.build/thanks) acknowledges notable
open-source projects, libraries, and open data used by Vox.
Its curated descriptions and links live in
`client/src/lib/acknowledgments.ts`; keep them aligned with actual dependencies
and integrations. This is not an exhaustive license inventory. Existing
license notices and configuration-dependent GeoIP footer credits remain intact.

### Frontend
- **React 19** with TypeScript
- **Vite**, **Tailwind CSS** with shadcn/ui
- **Wouter** routing, **TanStack React Query**
- **Recharts** (with custom zoom/pan)

### Backend
- **Node.js 22** with Express, TypeScript (ESM)
- **Drizzle ORM** with PostgreSQL
- **Passport.js** for OAuth (Google, GitHub)
- **Stripe** for personal top-ups/subscriptions and separate organization seat billing
- **@aws-sdk/client-s3** for S3-compatible artifact storage

---

## Getting Started

### Prerequisites
- Node.js 22
- Docker (runs PostgreSQL for local dev, and the eval agent / broker images)

### Quick Start (Recommended)

```bash
git clone https://github.com/Agora-Build/Vox.git
cd Vox
npm install

# PostgreSQL + Vox server + eval agent
./scripts/dev-local-run.sh start

# Or with eval agents for every region
./scripts/dev-local-run.sh --multi-region start
```

Open `http://localhost:5000`.

**Default credentials (after init):**
- Admin: `admin@vox.local` / `admin123456`
- Scout: `scout@vox.ai` / `scout123`

### Manual Setup

1. **Set environment variables** in `.env.dev`:
   ```bash
   DATABASE_URL=postgresql://user:password@localhost:5432/vox
   SESSION_SECRET=your-session-secret
   INIT_CODE=your-initialization-code
   VOX_PLUGINS=credits,shared-agents,organizations,oauth
   ```
2. **Push the schema** (local development only, never production):
   ```bash
   DATABASE_URL=... npm run db:push
   ```
3. **Start the dev server:** `npm run dev`

## Deploying

See [the deployment guide](docs/DEPLOYMENT.md) for environment variables,
`VOX_PLUGINS`, Coolify, and the post-deploy checklist. Use the
[Vox Manager upgrade runbook](docs/DEPLOYMENT.md#upgrade-vox-with-vox-manager)
for Core, brokers, and agents or the
[migration runbook](docs/DEPLOYMENT.md#migrate-a-vox-deployment) to move the
deployment to another host.

Live web evaluations can expose their existing browser to the personal
flow/credential owner who launched the job, or an owner/admin of the flow's
organization: read-only viewing, explicit bounded control,
and same-context verification links. Brokered logins remain broker-side. See
[Live Browser Assistance](docs/browser-assistance.md) for setup, security and
current limits; recording and LLM-generated eval flows are not included.

---

## Environment Variables

### Required

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `SESSION_SECRET` | Session encryption key |
| `INIT_CODE` | Bootstrap code, also required with fresh verification for admin credit grants and pricing changes |

### Optional

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `5000` | Server port |
| `VOX_PLUGINS` | none | Comma-separated plugins to load: `credits`, `payments`, `notifications`, `shared-agents`, `organizations`, `oauth`, `sample`. An unknown id stops the server at startup, so treat it like a required setting. |
| `CREDENTIAL_ENCRYPTION_KEY` | - | 32-byte hex key (AES-256-GCM) for stored secrets. Generate with `openssl rand -hex 32` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_CALLBACK_URL` | - | Google sign-in (needs the `oauth` plugin). Redirect URI: `<your site>/api/plugins/oauth/google/callback` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `GITHUB_CALLBACK_URL` | - | GitHub sign-in (needs the `oauth` plugin). Callback URL: `<your site>/auth/github/callback` |
| `STRIPE_SECRET_KEY` / `STRIPE_PUBLISHABLE_KEY` / `STRIPE_WEBHOOK_SECRET` | - | Organization seat billing |
| `STRIPE_PERSONAL_WEBHOOK_SECRET` | - | Separate personal Stripe webhook signing secret (needs `payments` and `credits`) |
| `SMTP_HOST` / `NOTIFICATIONS_FROM` | - | Enable email delivery; configure SMTP port, TLS, and credentials as needed (see deployment guide) |
| `NOTIFICATIONS_LLM_PROVIDER` / `NOTIFICATIONS_LLM_API_KEY` / `NOTIFICATIONS_LLM_MODEL` | - | Optional notification analysis provider; initially `anthropic`, with an explicit model id |
| `NOTIFICATIONS_LLM_DAILY_LIMIT` | `100` | Shared daily LLM request budget, including previews and failures; `0` disables analysis |
| `APP_URL` | `http://localhost:5000` | Public base URL, used for billing return links |
| `AGORA_APP_ID` / `AGORA_APP_CERTIFICATE` / `AGORA_CONVOAI_CONFIG` | - | Agora RTC and the Clash live moderator |
| `WEB_SESSION_TTL_HOURS` | `1` | How long a minted login session stays fresh |
| `WEB_SESSION_MINT_TIMEOUT_SECONDS` | `600` | Login-mint budget, capped at 600 seconds. Configure Core and broker; upgrade old agents before extending beyond 200 seconds. |
| `VOX_BROWSER_ASSISTANCE_TIMEOUT_SECONDS` | `120` | Assistance hold per supported wait on the daemon/broker, capped by the login budget. Forwarded to eval agents by `vox-manager.sh`. |
| `GEOIP_DB_DIR` | `./geoip` | GeoIP databases for eval-agent region detection |
| `MAXMIND_LICENSE_KEY` | - | Fallback only; the key is normally set in Console → Regions. Without one, the free DB-IP Lite database is used |
| `VOX_CONTACT_EMAIL` | `vox@agora.build` | Footer contact link |
| `VOX_GITHUB_URL` | `https://github.com/Agora-Build/Vox` | Footer GitHub link |
| `VOX_X_URL` | - | Footer X link (hidden when unset) |

### S3-Compatible Storage (server only)

| Variable | Default | Description |
|----------|---------|-------------|
| `S3_ENDPOINT` | - | S3/R2 endpoint (e.g. `https://<account>.r2.cloudflarestorage.com`) |
| `S3_BUCKET` | - | Bucket name |
| `S3_ACCESS_KEY_ID` | - | Access key |
| `S3_SECRET_ACCESS_KEY` | - | Secret key |
| `S3_REGION` | `auto` | Region (`auto` for Cloudflare R2) |

Set these on the Vox server only; eval agents get their storage config from the server. Without them, artifact upload is disabled and everything else still works. Premium+ users can use their own bucket via Console → Storage Settings.

### Environment Files

`dev-local-run.sh` loads `.env` and then `.env.dev` (both gitignored). Test account data lives in `tests/tests.dev.data` (gitignored). CI uses its own secrets.

---

## Database Migrations

Vox uses its own version-based migration runner (`server/migrate.ts`); `npm start` runs `node dist/migrate.cjs` before the app starts, so migrations apply automatically on deploy.

**Every change to `shared/schema.ts` ships with a migration, committed together:**
1. Edit `shared/schema.ts`
2. Write the SQL in a new numbered file in `migrations/`, by hand. `npm run db:generate` no longer works for this project.
3. Register it in the `MIGRATIONS` array in `server/migrate.ts`. An unregistered file is never applied.

Keep migration SQL plain (`CREATE TABLE`, `ALTER TABLE`); each migration runs exactly once. Never use `db:push` against production.

---

## Available Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start the development server |
| `npm run build` | Build for production |
| `npm start` | Run migrations, then start the production server |
| `npm run check` | TypeScript type checking |
| `npm run lint` | ESLint |
| `npm test` | Unit and integration tests (Vitest) |
| `./scripts/full-tests-run.sh` | The full gate: unit + audio + E2E |
| `./scripts/dev-local-run.sh start` | Start the local environment |
| `./scripts/dev-local-run.sh clean-test-data --yes` | Remove leftover test data from the local database |
| `./scripts/vox-manager.sh [vox_agent] [--env env-file]` | Install, upgrade or roll back eval agent and/or clash runner containers |
| `./scripts/vox-manager.sh vox [--env path/to/vox-core.env]` | Install Core on a Docker host with an existing Vox database |
| `./scripts/vox-manager.sh broker auth-session` or `./scripts/vox-manager.sh broker rest` | Install a broker on the Core network |
| `./scripts/vox-manager.sh vox_eval_sondad` | Install or upgrade the naturalness scorer on a [Sonda GPU host](docs/DEPLOYMENT.md#deploy-the-naturalness-scorer) |
| `./scripts/vox-manager.sh self` | Update the management script itself, without touching containers |

Core reads `vox-core.env` by default. Set `VOX_CORE_VERSION` to pin the image or
`VOX_CORE_NETWORK` to select the existing database network. Follow the
[Core deployment guide](docs/DEPLOYMENT.md#deploy-core-with-vox-manager).

### Installing / Upgrading / Rolling Back Eval Agents / Clash Runners

Download the standalone management script (no checkout required):

```bash
curl -fsSL -o vox-manager.sh \
  https://raw.githubusercontent.com/Agora-Build/Vox/main/scripts/vox-manager.sh
chmod +x vox-manager.sh
```

Create `vox-agent.env` with the tokens for the containers you want to manage.

```bash
(
  umask 077
  cat > vox-agent.env << 'EOF'
EVAL_TOKEN=your-eval-agent-token
EVAL_VERSION=latest
CLASH_TOKEN=your-clash-runner-token
CLASH_VERSION=latest
VOX_SERVER=https://vox.agora.build
EOF
)

./vox-manager.sh                                # install/upgrade using ./vox-agent.env
./vox-manager.sh vox_agent                      # same default behavior
./vox-manager.sh vox_agent --env /path/to/agent.env
./vox-manager.sh vox_agent --force              # unattended and may interrupt active evaluations
./vox-manager.sh self                           # update the script
```

In a checkout, use `./scripts/vox-manager.sh` instead. Only containers with a token
in the env file are installed/upgraded. Existing idle checks, same-image handling,
DialF detection/mounts, audio devices and network monitoring mounts are preserved.
New containers require confirmation before starting unless `--force` is set.

`EVAL_TOKEN` selects only the eval service; `CLASH_TOKEN` selects only Clash.
Missing/empty tokens leave that service untouched, and no tokens is a successful
no-op without Docker calls. Rename older manager env-file keys `AGENT_TOKEN` to
`EVAL_TOKEN` and `RUNNER_TOKEN` to `CLASH_TOKEN`; the old keys no longer select
services. Existing container images still receive their original internal runtime
keys, so pinned installs, rollbacks and legacy discovery remain compatible.
Missing/unloadable env files, missing tokens or invalid settings print a sample
using placeholders, never configured credentials. The sample is not saved.

Tokens are passed through component-specific `0600` files inside a private `0700`
temporary directory, not Docker command-line arguments. Files are prepared before
any existing container is stopped and removed after launch or on exit/INT/TERM.
Token line breaks are rejected before Docker calls. This prevents token exposure
through ordinary command-line listings. The manager loads configuration without
automatic export and removes the export attribute from `EVAL_TOKEN`, `CLASH_TOKEN`
and legacy `AGENT_TOKEN` / `RUNNER_TOKEN` before host helpers run and after sourcing
the env file. Docker, curl and validation children do not inherit those tokens,
including when tokens were inherited from the invoking shell or explicitly
exported in the file. This does not erase the manager's own initial inherited
environment or sandbox trusted Bash code in the env file. Docker-authorized users,
root and the same operating-system account can still inspect credentials. Other
container environment values, mounts and device options remain quoted arrays.

Discovery is independent of the selected version: the manager checks stable
names, recorded official image references, and repository metadata for bare image
IDs. Legacy containers must use the configured token; other credentials are left
alone. A stable name alone is not enough: named containers must also have a
verified official component repository reference or matching bare-ID repository
metadata. Unknown or unrelated images abort without changing containers.
A unique running/restarting/paused legacy container takes precedence over
exited leftovers. Ambiguous live matches, conflicting named/live instances, or
multiple inactive matches without a live one abort before any image pull or
container change, even with `--force`. Exited leftovers are not deleted.

For maintenance, set `VOX_INSTANCE_DISABLED=true` in the env file before manually
stopping the instance. The manager then exits successfully without any Docker
operation, even with `--force`; `self` remains available. This flag does not itself
stop an already running container. Unset it or use `false` to resume normal
management and recovery. `1`/`0` are also accepted; other values fail closed. If
the env file configures both an agent and a runner, the flag applies to both.

The manager finds both running and stopped containers. When Docker reports
`created`, `exited`, `dead` or `restarting`, it waits 10 seconds and checks again.
If still inactive/restarting, replacement proceeds without waiting for health;
if running, it follows the normal health checks. Inactive containers are
recreated even when they already use the selected image.

Before stopping or restarting a running container, the manager normally requires
a valid `/health` response with `status: idle`. Busy, uploading, unreachable,
HTTP-error and invalid responses are retried for five minutes; after that, only
an explicit `y` permits a force stop. Declining or reaching end-of-input leaves
it running. For cron/CI, `--force` skips health waits and confirms installation
and replacement, including loss of a previous DialF mount. **It can interrupt
active evaluations.** It does not bypass image/version verification or argument
validation. This local safety check is separate from Core's heartbeat recovery:
a missing health response does not prove that an evaluation has stopped.

Command-line choices always take precedence: the env file cannot enable or disable
`--force` or replace the selected env path.
Assignments to reserved CLI variables are rejected before any Docker operation.

During replacement, the old container is stopped but retained by ID (temporarily
renamed if needed). It is removed only after `docker run` succeeds and Docker
reports the new container as running; this is not an application-readiness check.
If startup fails, the manager removes only its own partial replacement, restores
the old name where possible, and prints `docker start <old-container-id>` to
manually start the old image with its original configuration. It continues with
other configured services and exits nonzero. Interruptions also preserve the old
container; SIGKILL or power loss cannot run cleanup.

New agent and runner containers each publish health on a Docker-assigned,
loopback-only host port, so they can run together without competing for port
8099. Find the assigned address with `docker port vox-eval-agentd 8099/tcp` (or
`vox-clash-runner`). `HEALTH_PORT` optionally changes the internal container port;
use that port in the lookup instead. Later upgrades discover the existing mapping,
including older fixed-port installations, automatically.

`RESTART_POLICY` defaults to `unless-stopped`. Supported values are `no`, `always`,
`unless-stopped`, and `on-failure[:N]`, with a nonnegative retry count up to Docker's
64-bit integer limit. The policy loaded from the env file is validated before
any Docker operation, including same-image updates. Invalid policies leave
existing containers untouched. Docker env, mount, and device arguments use arrays
so quoted env-file values containing whitespace, globs or option-like text remain
literal values (for example, `VOX_AGENT_NAME='My phone agent'`).

Both `./vox-manager.sh` and `./vox-manager.sh vox_agent` read `vox-agent.env` in
the **current working directory**. To keep using an existing `.env`, pass
`--env .env` explicitly. Quote paths that contain spaces.

Set `EVAL_VERSION` and `CLASH_VERSION` in the env file to select each service's
image independently. Missing/empty versions default to `latest`. To install or
roll back to a known build, set the corresponding version to its published Docker
tag (the image pipeline publishes short commit-SHA tags, not the aeval binary's
version). Set it back to `latest` to follow the current build. For an immutable
registry reference, use `sha256:<64-hex-manifest-digest>`; this is the image's
registry manifest digest, not a local Docker image/config ID. Only a tag or digest
is accepted, not a different registry or full image URL. CLI `--version` is no
longer supported.

For example, `EVAL_VERSION=c64ff76` and `CLASH_VERSION=latest` pin only the eval
service. Both services can also use their own distinct manifest digests in the
same env file. A service without its token is ignored, including its version.
All enabled services' version settings are validated before Docker is called.
The script pulls and verifies
**all** selected images before stopping any container; an unavailable version
leaves running containers untouched. It resolves each verified image to an
official repository digest and launches that immutable reference with
`--pull=never`, so a tag moving during an idle wait cannot change the build.
Docker retains the official names `ghcr.io/agora-build/vox-eval-agentd` and
`ghcr.io/agora-build/vox-clash-runner`, rather than a bare local image ID. The
`org.agora.vox.image` and `org.agora.vox.version` container labels record the
requested full image reference and tag/digest; the final container table includes
the selected version. A missing or mismatched official digest stops the operation
before any container is changed.
Old images and the persistent model cache are not deleted. Image rollback is
explicit, and failed replacements retain the old container for manual recovery
without automatically restarting it. Older builds must still be compatible with
the running Vox server and host setup.

The manager prints the full manual download command only for `self` (before the
update starts) and explicit help requests (`--help`, `-h` or `help`), not during
normal container installation or upgrades. The command saves `vox-manager.sh` in
the current directory and makes it executable. These instructions are printed
only; they do not add a prompt or run an extra download.

`self` downloads the latest script from the official Vox `main` branch over HTTPS,
checks its identity and Bash syntax, then atomically replaces the installed file
while preserving its permissions. Failed/invalid downloads leave it unchanged;
the downloaded script is not executed during self-update. The script file and its
directory must be writable; invoke the real path rather than a symlink.

`vox-manager.sh` is the only management script; there is no compatibility
launcher. For an existing installation, download it once using the installation
command above, then use `self` for future updates. The positional env-file form
(`./vox-manager.sh /path/.env`) remains supported; use `--env` for new commands.
Specify only one env file, not both forms together.

---

## API

The REST API lives under `/api/v1`. Full guide: [vox.agora.build/api-docs](https://vox.agora.build/api-docs). Interactive reference: `/api/docs` (Swagger UI).

**Getting a key:** sign in, open **Console → API Keys**, and create one. It is shown once; Vox stores only a hash.

```bash
curl -H "Authorization: Bearer vox_live_xxxxxxxxxxxx" \
  https://vox.agora.build/api/v1/eval-flows
```

| Endpoint | Key needed | Description |
|----------|------------|-------------|
| `GET /api/v1/user` | Yes | Current user |
| `GET /api/v1/projects` · `POST` | Yes | List / create projects |
| `GET /api/v1/eval-flows` · `POST` | Yes | List / create eval flows |
| `GET` · `PUT` · `DELETE /api/v1/eval-flows/:id` | Yes | Read / update / delete an eval flow |
| `POST /api/v1/eval-flows/:id/run` | Yes | Run an eval flow (creates a job) |
| `GET /api/v1/eval-sets` · `POST` | Yes | List / create eval sets |
| `GET /api/v1/eval-sets/:id` | Yes | Read an eval set |
| `GET /api/v1/jobs` | Yes | List jobs |
| `GET` · `DELETE /api/v1/jobs/:id` | Yes | Job status / cancel a pending job |
| `GET /api/v1/results` | Yes | List results (with P95) |
| `GET /api/v1/results/:id` | Yes | Result details |
| `GET /api/v1/providers` | No | All providers |
| `GET /api/v1/metrics/realtime` | No (`tier=mine`: Yes) | Recent results — `tier=mainline` (default) · `community` · `mine`, `transport=web` (default) · `phone`, `health=all` (default) · `strict`, `hours`, `limit`, `tag=key:value` (repeatable, e.g. `tag=access:lastmile`), `groupBy=key` (e.g. `groupBy=region`) |
| `GET /api/v1/metrics/leaderboard` | No (`tier=mine`: Yes) | Averages per provider and site — same `tier` / `transport` / `health` / `hours` / `tag` / `groupBy`; no `limit` parameter |

Both metrics endpoints include all otherwise eligible agent-health states by
default. Add `?health=strict` for fully monitored runs without detected network
changes. Response metadata reports `health`; there is no `network` alias.
Unsupported parameters (including `network`, `strict` and misspellings) return
400 with a list of supported parameters instead of being silently ignored.

Keyless calls to the public endpoints are limited to 12 per minute per IP (`PUBLIC_API_RATE_LIMIT_PER_MINUTE`); calls with an API key aren't counted. `access` (`lastmile`/`datacenter`/`unknown`) and `sim` are tags Vox sets itself from its own network detection — no eval flow or agent can set or override them. Full reference: `/api-docs`.

A **Native API**, for building evals and running them locally, is planned.

---

## User Plans

| Plan | Projects | Eval flows (console) | Eval flows (API) | Private resources | Own storage |
|------|----------|----------------------|------------------|-------------------|-------------|
| **Basic** | 5 | 10 per project | 50 total | No | No |
| **Premium** | 20 | 20 per project | 200 total | Yes | Yes |
| **Principal** | 20 | 20 per project | 200 total | Yes | Yes |
| **Fellow** | 20 | 20 per project | 200 total | Yes | Yes |

Principal and Fellow can also mark evals as *mainline*, which makes them eligible for the public dashboard.

---

## Console Pages

| Path | Description |
|------|-------------|
| `/console/projects` | Projects |
| `/console/eval-flows` | Eval flows (and `/console/eval-flows/:id` for detail) |
| `/console/eval-sets` | Eval sets |
| `/console/eval-jobs` | Schedules and jobs |
| `/console/eval-jobs/:id` | Job detail: metrics, turn data, audio, downloads |
| `/console/eval-agents` | Eval agents and agent tokens |
| `/console/secrets` | Encrypted secrets |
| `/console/api-keys` | API keys |
| `/console/storage-settings` | Own S3 storage (Premium+) |
| `/console/clash` | Clash: profiles, events, schedules, runners |
| `/console/organization` | Organization, members, billing, settings |
| `/console/users` · `providers` · `regions` · `brokers` · `organizations` | Admin only |

---

## Eval Agent System

1. Admins and non-basic users mint eval agent tokens.
2. Agents register with a token and send heartbeats. Vox detects an agent's region itself rather than trusting what the agent says; public-tier tokens can also be assigned a region.
3. Agents claim pending jobs for their region atomically. Phone jobs only go to agents that report the `phone` capability (a working DialF setup).
4. Agents run the eval with aeval and report median, SD, and P95 metrics. A failed run is reported as failed; partial results are never recorded.
5. Artifacts (recordings, logs, metrics) are uploaded to S3.

Some evals need a logged-in web session. Those credentials never reach an eval agent: a separate **auth-session broker** logs in on the server side and hands the agent a ready session instead. A **REST broker** runs any API calls a Setup step needs, under the same rule. See [vox_eval_agentd/README.md](vox_eval_agentd/README.md).

---

## Plugins

Optional backends load from `VOX_PLUGINS`. Each gets its own PostgreSQL schema, its own migrations, and routes under `/api/plugins/<id>/`.

| Plugin | Adds |
|--------|------|
| `organizations` | Organizations, membership, and org secrets |
| `oauth` | Sign in with GitHub and Google (each on when its credentials are set) |
| `credits` | Paid-dispatch ledger, personal Usage, one-time 100 credits, and protected admin grants |
| `payments` | Personal Stripe top-ups and Premium subscriptions (needs `credits`) |
| `notifications` | Email/Discord channels, scoped rules, isolated scripts, and optional LLM analysis |
| `shared-agents` | A marketplace for running evals on other people's eval agents |
| `sample` | A minimal example plugin |

`GET /api/plugins` lists what loaded.
Plugins remain opt-in. Preserve the existing list when adding one; keep
`credits` before `notifications` so its optional balance source is available.
Email needs SMTP configuration, while Discord uses user-configured official
webhooks. LLM rules remain unavailable until the server provider is configured.
See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for rollout and verification.

---

## Project Structure

```
Vox/
├── client/              # React frontend
├── server/              # Express backend (routes, storage, auth, migrations)
├── shared/              # Drizzle schema and types shared by client and server
├── plugins/             # Optional organizations, credits, payments, notifications, OAuth, and shared agents
├── packages/            # Plugin SDK
├── vox_eval_agentd/     # Eval agent daemon, plus the auth-session and REST broker images
├── vox_eval_sondad/     # Post-Eval worker: agent voice naturalness via Sonda's batch UTMOS endpoint (vox-eval-sondad image)
├── vox_rest_broker/     # REST broker
├── vox_clash_runner/    # Clash match runner
├── migrations/          # SQL migrations
├── docs/                # OpenAPI spec, legal pages
├── tests/               # Vitest suites and Playwright E2E (tests/e2e)
└── scripts/             # Dev, test, and upgrade scripts
```

---

## Tests

```bash
./scripts/dev-local-run.sh start   # integration and E2E tests need the local server running
./scripts/full-tests-run.sh        # the full gate: unit/integration + audio + E2E
./scripts/full-tests-run.sh unit   # or e2e / audio, one part at a time
npm test                           # Vitest only
```

A passing gate means all three parts pass. Run `./scripts/dev-local-run.sh clean-test-data --yes` if leftover test data from earlier runs starts tripping per-user limits.

---

## License

MIT — see [LICENSE](LICENSE).
