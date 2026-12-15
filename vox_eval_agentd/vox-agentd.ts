#!/usr/bin/env npx tsx
/**
 * vox-agentd - Vox Evaluation Agent Daemon
 *
 * A standalone process that:
 * 1. Registers with Vox server using a token
 * 2. Sends periodic heartbeats
 * 3. Fetches and claims pending jobs
 * 4. Executes evaluation tests using aeval
 * 5. Reports results back to the server
 *
 * Config resolution (CLI args take precedence over env vars):
 *   token     = --token  || AGENT_TOKEN
 *   server    = --server || VOX_SERVER || 'http://localhost:5000'
 *   name      = --name   || VOX_AGENT_NAME || ''
 *   framework = EVAL_FRAMEWORK || 'aeval'   (the framework seam — aeval is
 *               currently the only implementation; jobs may override via
 *               config.framework, unsupported values fail loudly)
 *   headless  = HEADLESS !== 'false'  (default true)
 *
 * Usage:
 *   npx tsx vox_eval_agentd/vox-agentd.ts --token <TOKEN> [--server <URL>] [--name <NAME>]
 *
 * Docker:
 *   node vox-agentd.js  (compiled by esbuild, configured via env vars)
 */

import { spawn, execFileSync } from 'child_process';
import { createServer, type Server as HttpServer } from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { fillJobPlaceholders, jobConfigVars, secretNeedles, unresolvedSecretsError, scrubSecretsFromArtifacts, toYaml, shortSecretsError, createRedactingLineLogger, type FilledJob, type JobParts } from './placeholders';
import { redactValues } from '../shared/credentials';
import { summarizeAevalFailure, reduceUrlsSafely, createBoundedCapture } from './aeval-output';
import { describeFetchError, describeRequest, describeHttpFailure, createFailureLog, sendWithRetry } from './net-errors';
import { StringDecoder } from 'string_decoder';
import yaml from 'js-yaml';
import { injectStorageSession } from './session-inject';
import { newAccountExecutionId } from './account-checkpoints';
import { prepareAccountRuntime } from './account-session-runtime';
import { createAccountWorkspace, initializeAccountWorkspaces } from './account-workspace';
import { normalizeDialableNumber } from '../shared/steps';
import { DialfClient, probeDialf, resolveDialfSocketPath, withSim, type DialfProbe } from './dialf-client';
import { runPhoneJob, finishPhoneMetrics, type PhoneRunLog } from './phone-eval';
import { runAnalyzeUpload, capabilitiesFor, aevalOnPath, writeLimited } from './analyze-upload';
import { attachRecordingAnalysis } from './recording-analysis';
import { detectLinkType, withLinkType } from './link-type';
import { NetSignalsDetector, withNetSignals } from './net-signals';
import { claimFirstAvailable, claimOutcome, type ClaimOutcome } from './job-pick';
import { UNMEASURED_DEFAULTS } from './result-defaults';
import { NetworkEventBuffer } from './network-events';
import { NetworkObserver } from './network-observer';
import { HostResourceObserver } from './host-resource-observer';
import { HostResourceMonitor } from './host-resource-monitor';
import { LocalBrowserSessions } from './browser-control';
import { ReverseBrowserBridge } from './browser-bridge';
import { supportsBrowserAssistance } from '../shared/browser-assistance';
import { browserAssistanceTimeoutSeconds } from '../shared/browser-assistance-timeout';
import { SESSION_MINT_POLL_TIMEOUT_SECONDS } from '../shared/mint-timeout';
import { Readable } from 'stream';
import {
  CHUNK_SIZE,
  type ParsedScenario,
  type ScenarioStep,
  type SampleGroup,
  type ChunkGroup,
  type ChunkMetricsEntry,
  sanitizeForFilename,
  extractSampleGroups,
  groupSamplesByChunk,
  groupHasInterruptPhase,
  resolveCaseAnalysis,
  buildChunkYaml,
  composeScenarioYaml,
  mergeChunkMetrics,
  artifactDirLabels,
  chunkArtifactPrefixes,
  computePerCaseAndRates,
  enrichMetricsWithTurns,
  parseTurnsJson,
  headlineLatencyVals,
} from './chunking';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface EvalAgent {
  id: number;
  name: string;
  siteId: string | null;
  state: string;
  leaseId?: string;
  eventReportVersion?: number;
}

interface EvalJob {
  id: number;
  startedAt?: string;
  evalFlowId: number;
  evalSetId: number | null;
  siteId: string | null;
  status: string;
  config: Record<string, unknown> | null;
  // Conversation transport frozen on the job (Phase A); absent on legacy rows = web.
  transport?: string;
  // 'analyze' = an uploaded recording to analyze (Tools → Analyze); absent = eval.
  kind?: string;
}

interface EvalResult {
  // Latency is null when NOT measurable (agent produced no response/interrupt
  // turns). null = NA, distinct from a genuine 0 ms. The server stores NULL, so
  // a non-responsive agent stays out of latency averages/rankings instead of
  // looking like the fastest. Response rate (below) carries the "0% answered"
  // signal.
  responseLatencyMedian: number | null;
  responseLatencySd: number | null;
  responseLatencyP95: number | null;
  interruptLatencyMedian: number | null;
  interruptLatencySd: number | null;
  interruptLatencyP95: number | null;
  // Cross-chunk rates (0..1); null when sample counts are unknown (e.g.
  // control.for_each bodies) or no case of that kind ran.
  responseRate: number | null;
  interruptRate: number | null;
  falseInterruptRate: number | null;
  // Turn Success Rate (0..1): opportunity-weighted composite of the three rates
  // above (responded / stopped-on-interrupt / no-false-barge). Includes
  // no-response turns as failures, so it's the resilience signal. null when no
  // evaluable turns.
  turnSuccessRate: number | null;
  // null = not measured (Tools → Analyze reports these as such).
  networkResilience: number | null;
  naturalness: number | null;
  noiseReduction: number | null;
  rawData?: Record<string, unknown>;
}

/** One aeval run: its result and the output dir it wrote (null when it left none). */
interface AevalRun {
  result: EvalResult;
  outputDir: string | null;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface DaemonConfig {
  token: string;
  serverUrl: string;
  name: string;
  framework: string;
  headless: boolean;
}

const HEARTBEAT_INTERVAL = 30000; // 30 seconds
const JOB_POLL_INTERVAL = 10000;  // 10 seconds
// Hard ceiling on a single `aeval` invocation (per chunk — a chunked job runs
// one invocation per chunk, each bounded separately). Without it, a hung run
// (e.g. a login/select_agent step that never resolves) pins the daemon
// "occupied" forever — never completing, never claiming new work. On timeout we
// SIGTERM then SIGKILL the process group so the run fails, the job is released,
// and the agent frees up.
const AEVAL_RUN_TIMEOUT_MS = (() => {
  const v = Number(process.env.AEVAL_RUN_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 20 * 60 * 1000; // default 20 min; ignore junk/negative
})();

const AEVAL_DATA_PATH = path.resolve(__dirname, 'aeval-data');

// Shorten BUILD_TAG: "main/abc123def456..." → "main/abc123d"
function shortBuildTag(): string {
  const raw = process.env.BUILD_TAG || 'dev';
  const slash = raw.indexOf('/');
  if (slash > 0 && raw.length - slash > 8) {
    return raw.slice(0, slash) + '/' + raw.slice(slash + 1, slash + 8);
  }
  return raw;
}

const RESULT_DEFAULTS: EvalResult = {
  // Latencies default to null (NA). Parsing overwrites them only when real
  // turn-level data exists; "agent didn't respond" leaves them null.
  responseLatencyMedian: null,
  responseLatencySd: null,
  responseLatencyP95: null,
  interruptLatencyMedian: null,
  interruptLatencySd: null,
  interruptLatencyP95: null,
  responseRate: null,
  interruptRate: null,
  falseInterruptRate: null,
  turnSuccessRate: null,
  // Nothing measures these yet: N/A, never a placeholder number (#217).
  ...UNMEASURED_DEFAULTS,
};

// ---------------------------------------------------------------------------
// Daemon class
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// S3 Upload Types
// ---------------------------------------------------------------------------

interface UploadTask {
  jobId: number;
  // All aeval output dirs produced for this job — one per chunk for chunked
  // runs, a single entry otherwise.
  outputDirs: string[];
  scenarioName: string;
  retries: number;
}

const MAX_UPLOAD_RETRIES = 2;
const MAX_UPLOAD_QUEUE_SIZE = 50;

interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

// System-default S3 config from env vars
function getSystemS3Config(): S3Config | null {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKeyId = process.env.S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;

  return {
    endpoint,
    bucket,
    region: process.env.S3_REGION || 'auto',
    accessKeyId,
    secretAccessKey,
  };
}

class VoxEvalAgentDaemon {
  private config: DaemonConfig;
  private agentId: number | null = null;
  private leaseId: string | null = null;
  private hostEventsSupported = false;
  private siteId: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private jobPollTimer: NodeJS.Timeout | null = null;
  private isRunningJob = false;
  private aevalVersion: string = "unknown";
  private uploadQueue: UploadTask[] = [];
  private isUploading = false;
  private s3Warned = false;
  // Every output dir produced during the current job (one per chunk run), so
  // artifact upload covers ALL chunks — not just the last one.
  private jobOutputDirs: string[] = [];
  private healthServer: HttpServer | null = null;
  private startTime = Date.now();
  private currentJobId: number | null = null;
  private claimedJob: EvalJob | null = null;
  private browserSessions: LocalBrowserSessions | null = null;
  private browserBridge: ReverseBrowserBridge | null = null;
  private cancelRun: (() => void) | null = null;
  private executionCancelled = false;
  private stopping = false;
  private accountCompletion: Promise<void> | null = null;
  private runtimeAccountRevision: string | null = null;
  private browserObservation: "read_only" | "interactive" | null = null;
  private networkEvents = new NetworkEventBuffer();
  private networkObserver = new NetworkObserver();
  private networkTimer: NodeJS.Timeout | null = null;
  private resourceObserver = new HostResourceObserver();
  private resourceMonitor = new HostResourceMonitor();
  private resourceTimer: NodeJS.Timeout | null = null;

  private sampleResources(): void {
    for (const event of this.resourceMonitor.observe(this.resourceObserver.sample())) this.networkEvents.resource(event);
  }

  private sampleNetwork() {
    const sample = this.networkObserver.sample();
    if (sample.gap) this.networkEvents.gap();
    let observedChanges = 0;
    for (const observation of sample.observations) if (this.networkEvents.observe(observation)) observedChanges++;
    if ((sample.transitionCount ?? 0) > observedChanges) this.networkEvents.noteMissingChanges(sample.transitionCount! - observedChanges);
    return sample.observations.at(-1);
  }

  private finishNetwork(): void {
    if (this.networkTimer) clearInterval(this.networkTimer);
    this.networkTimer = null;
    this.sampleResources();
    this.networkEvents.resource({ event: 'host_end', data: this.resourceMonitor.snapshot() });
    this.networkEvents.finish(this.sampleNetwork());
  }
  // Decrypted values of the ACTIVE job's secrets, used only to scrub them out of
  // any error text we persist. The daemon runs one job at a time.
  private activeSecretValues: string[] = [];
  // DialF capability probe, cached briefly so register + every heartbeat don't
  // each pay 4 socket round-trips. A vanished DialF/phone drops the capability
  // on the next refresh (self-healing, Phase A semantics).
  private dialfProbeCache: { at: number; probe: DialfProbe } | null = null;

  // Holds the cloud-metadata 10-minute cache across register + every
  // heartbeat (design "Where it's computed and stored", Part-2 Task 3).
  private netSignalsDetector = new NetSignalsDetector();
  // callMetadata from the current phone job, sent with completeJob.
  private lastCallMetadata: Record<string, unknown> | null = null;

  constructor(config: DaemonConfig) {
    this.config = config;
  }

  // -------------------------------------------------------------------------
  // Version detection
  // -------------------------------------------------------------------------

  /**
   * Detect the installed aeval version by running `aeval --version`.
   * Falls back to "unknown" if the command fails.
   */
  async detectAevalVersion(): Promise<string> {
    try {
      const proc = spawn('aeval', ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
        timeout: 30000,
      });

      let output = '';
      proc.stdout.on('data', (data) => { output += data.toString(); });
      proc.stderr.on('data', (data) => { output += data.toString(); });

      const code = await new Promise<number | null>((resolve) => {
        proc.on('close', resolve);
        proc.on('error', () => resolve(null));
      });

      if (code === 0 && output.trim()) {
        // Expected: last line is "aeval 0.1.4" or "aeval v0.1.4"
        const match = output.match(/aeval\s+v?(\d+\.\d+\.\d+)/);
        if (match) {
          this.aevalVersion = `v${match[1]}`;
          return this.aevalVersion;
        }
      }
    } catch {
      // ignore — fall through to "unknown"
    }

    this.aevalVersion = "unknown";
    return this.aevalVersion;
  }

  // -------------------------------------------------------------------------
  // HTTP helpers
  // -------------------------------------------------------------------------

  private async fetch(urlPath: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
    const url = `${this.config.serverUrl}${urlPath}`;
    // Every call is bounded (#246 review): a Vox that accepts the connection
    // but never answers — or sends error headers and drips the body — must not
    // stall the agent. 60 s unless the caller sets its own signal or a longer
    // timeoutMs for a genuinely long call.
    const { timeoutMs, ...init } = options;
    try {
      return await fetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs ?? 60_000),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.token}`,
          ...init.headers,
        },
      });
    } catch (err) {
      // Every call to Vox goes through here, so every log line that quotes
      // this error says which request, to which server, and why — not
      // undici's bare "fetch failed".
      throw new Error(`${describeRequest(options.method, url)} failed: ${describeFetchError(err)}`, { cause: err });
    }
  }

  // The 10 s job poll logs a failure once (and when its reason changes), then
  // once on recovery — not six lines a minute through a Vox outage.
  private readonly noteJobPoll = createFailureLog('Job polling');

  // -------------------------------------------------------------------------
  // Registration & heartbeat
  // -------------------------------------------------------------------------

  private buildMetadata(): Record<string, string> {
    const metadata: Record<string, string> = {
      framework: this.config.framework,
      buildTag: shortBuildTag(),
      buildDate: process.env.BUILD_DATE || 'unknown',
    };
    metadata.sessionInjection = "1";
    if (supportsBrowserAssistance(this.aevalVersion)) metadata.browserAssistance = "1";
    if (this.aevalVersion !== "unknown") {
      metadata.frameworkVersion = this.aevalVersion;
    }
    if (process.env.AEVAL_DATA_COMMIT && process.env.AEVAL_DATA_COMMIT !== 'unknown') {
      metadata.aevalDataCommit = process.env.AEVAL_DATA_COMMIT;
      if (process.env.AEVAL_DATA_DATE && process.env.AEVAL_DATA_DATE !== 'unknown') {
        metadata.aevalDataDate = process.env.AEVAL_DATA_DATE;
      }
    }
    return metadata;
  }

  /** Current capability declaration (Phase A §8): ["phone"] iff a healthy
   *  DialF ≥0.3.8 with a connected phone answers the probe; cached 30s. */
  private async currentCapabilities(): Promise<string[]> {
    const now = Date.now();
    if (!this.dialfProbeCache || now - this.dialfProbeCache.at > 30_000) {
      const probe = await probeDialf().catch(() => ({ ok: false, reason: 'probe threw' } as DialfProbe));
      if (probe.ok !== this.dialfProbeCache?.probe.ok) {
        // The socket path goes in this local log line only — not in the reason,
        // which can reach a job's error (#250 review).
        console.log(`[Daemon] DialF probe: ${probe.ok ? `ok (v${probe.version})` : `unavailable (${probe.reason}) [socket ${resolveDialfSocketPath()}]`}`);
      }
      this.dialfProbeCache = { at: now, probe };
    }
    // 'analyze' whenever aeval runs here (Tools → Analyze) — always, in the image.
    return capabilitiesFor({ dialf: this.dialfProbeCache.probe.ok, aeval: aevalOnPath() });
  }

  /** Our SIM's number + operator code for Core's `sim` match (design "`sim`
   *  is system-only") — from the probe `currentCapabilities` just refreshed,
   *  and only while that probe is OK; undefined (field omitted) otherwise,
   *  including on today's DialF, whose sims.list carries no operator. */
  private currentSim() {
    const probe = this.dialfProbeCache?.probe;
    return probe?.ok ? probe.sim : undefined;
  }

  /** Current network link type (design "Detection" → link), refreshed on every
   *  register/heartbeat like capabilities — cheap, one `ip route get` exec.
   *  `VOX_LINK_TYPE` (vox-manager.sh's host-side answer, since a container
   *  only sees its own veth) wins; undefined on failure, never thrown. */
  private currentLinkType(): ReturnType<typeof detectLinkType> {
    if (process.env.VOX_NETWORK_STATUS_FILE) return this.sampleNetwork()?.link ?? undefined;
    return detectLinkType({
      env: process.env,
      platform: process.platform,
      sysRoot: '',
      // No shell: program + argument array (interface names come from OS output).
      exec: (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
    });
  }

  /** Current network signals (design "Last mile vs datacenter"): cloud
   *  metadata (cached 10 min) + whether the default-route interface itself
   *  holds a public address. `VOX_PUBLIC_IP_ON_IFACE` (vox-manager.sh's
   *  host-side answer, since a container only sees its own veth) wins for
   *  the latter; neither probe ever throws. */
  private async currentNetSignals() {
    const signals = await this.netSignalsDetector.detect({
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      env: process.env.VOX_NETWORK_STATUS_FILE ? { ...process.env, VOX_PUBLIC_IP_ON_IFACE: undefined } : process.env,
      platform: process.platform,
      sysRoot: '',
      // No shell: program + argument array (interface names come from OS output).
      exec: (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
    });
    return process.env.VOX_NETWORK_STATUS_FILE ? { ...signals, publicIpOnInterface: this.networkObserver.publicIpOnInterface } : signals;
  }

  async register(): Promise<boolean> {
    console.log(`[Daemon] Registering with Vox server: ${this.config.serverUrl}`);

    try {
      const metadata = this.buildMetadata();

      const response = await this.fetch('/api/eval-agent/register', {
        method: 'POST',
        signal: AbortSignal.timeout(30_000), // never hang startup on a silent server
        body: JSON.stringify(withSim(withNetSignals(withLinkType({ name: this.config.name, metadata, capabilities: await this.currentCapabilities() }, this.currentLinkType()), await this.currentNetSignals()), this.currentSim())),
      });

      if (!response.ok) {
        console.error(`[Daemon] Registration refused by Vox: ${await describeHttpFailure(response)}`);
        return false;
      }

      const agent: EvalAgent = await response.json();
      this.agentId = agent.id;
      this.siteId = agent.siteId;
      this.leaseId = agent.leaseId ?? null;
      this.hostEventsSupported = agent.eventReportVersion === 2;
      if (supportsBrowserAssistance(this.aevalVersion)) {
        this.browserBridge?.stop();
        this.browserBridge = new ReverseBrowserBridge({
          serverUrl: this.config.serverUrl, token: this.config.token, leaseId: () => this.leaseId,
          handle: async (execution, operation) => {
            if (this.currentJobId !== execution.jobId || this.claimedJob?.startedAt !== execution.startedAt) throw new Error('Stale browser execution');
            if (operation.action === 'cancel') {
              this.executionCancelled = true; this.cancelRun?.();
              return { cancelled: true };
            }
            if (!this.browserSessions) throw new Error('Browser unavailable');
            return this.browserSessions.handle(operation);
          },
        });
        this.browserBridge.connect();
      }

      console.log(`[Daemon] Registered successfully!`);
      console.log(`  - Agent ID: ${agent.id}`);
      console.log(`  - Name: ${agent.name}`);
      console.log(`  - Site: ${agent.siteId}`);

      // Reset any artifact uploads stuck in 'uploading' from a previous run
      try {
        const resetRes = await this.fetch('/api/eval-agent/artifacts/reset-stuck', {
          method: 'POST',
          body: JSON.stringify({ leaseId: this.leaseId }),
        });
        if (resetRes.ok) {
          const { reset } = await resetRes.json();
          if (reset > 0) console.log(`[Daemon] Reset ${reset} stuck artifact upload(s) to failed`);
        } else {
          console.warn(`[Daemon] Couldn't reset stuck artifact uploads: ${await describeHttpFailure(resetRes)}`);
        }
      } catch (e) {
        // Non-fatal, but say why (#246 review).
        console.warn(`[Daemon] Couldn't reset stuck artifact uploads: ${e instanceof Error ? e.message : String(e)}`);
      }

      return true;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Registration error:`, msg);
      return false;
    }
  }

  // A 403 with { superseded: true } means another instance (same token) took
  // over the lease — this process is fenced and must stop. Uses response.clone()
  // so the caller can still read the body.
  private async exitIfSuperseded(response: Response): Promise<void> {
    if (response.status !== 403) return;
    try {
      const body = await response.clone().json() as { superseded?: boolean };
      if (body?.superseded) {
        console.error('[Daemon] Superseded by a newer instance on the same token — exiting.');
        try { await this.stop(); } finally { process.exit(1); }
      }
    } catch { /* not a superseded response */ }
  }

  async sendHeartbeat(): Promise<void> {
    if (!this.agentId) return;

    try {
      const networkReport = this.networkEvents.report();
      const response = await this.fetch('/api/eval-agent/heartbeat', {
        method: 'POST',
        // Bounded (#246 review): a Vox that accepts the connection but never
        // answers would otherwise leave one pending request per interval.
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(withSim(withNetSignals(withLinkType({
          agentId: this.agentId,
          leaseId: this.leaseId,
          state: this.isRunningJob ? 'occupied' : 'idle',
          metadata: this.buildMetadata(),
          capabilities: await this.currentCapabilities(),
          networkReport,
          execution: this.currentJobId && this.claimedJob?.startedAt ? { jobId: this.currentJobId, startedAt: this.claimedJob.startedAt } : undefined,
        }, this.currentLinkType()), await this.currentNetSignals()), this.currentSim())),
      });

      await this.exitIfSuperseded(response);
      if (response.ok) {
        const body = await response.json();
        this.networkEvents.acknowledge(body.networkAck, networkReport);
        this.networkEvents.recover(body.networkReportStatus, networkReport);
        if (body.cancelExecution?.jobId === this.currentJobId && body.cancelExecution?.startedAt === this.claimedJob?.startedAt) {
          this.executionCancelled = true; this.cancelRun?.();
        }
        console.log(`[Daemon] Heartbeat sent (state: ${this.isRunningJob ? 'occupied' : 'idle'})`);
      } else {
        console.error(`[Daemon] Heartbeat rejected by Vox: ${await describeHttpFailure(response)}`);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Heartbeat error:`, msg);
    }
  }

  // -------------------------------------------------------------------------
  // Job queue
  // -------------------------------------------------------------------------

  async fetchJobs(): Promise<EvalJob[]> {
    // Job polling requires a registered agent, not a resolved site — Unverified
    // (non-public) agents legitimately register with siteId=null and must still
    // poll to take targeted jobs once trusted.
    if (!this.agentId) return [];

    try {
      // Bounded, like the heartbeat: the poll fires every 10 s regardless.
      const response = await this.fetch(`/api/eval-agent/jobs`, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        this.noteJobPoll(`Vox answered ${await describeHttpFailure(response)}`);
        return [];
      }
      const jobs = await response.json();
      this.noteJobPoll(null);
      return jobs;
    } catch (error: unknown) {
      this.noteJobPoll(error instanceof Error ? error.message : String(error));
      return [];
    }
  }

  async claimJob(jobId: number): Promise<ClaimOutcome> {
    try {
      const baseline = this.networkObserver.sample();
      const response = await this.fetch(`/api/eval-agent/jobs/${jobId}/claim`, {
        method: 'POST',
        body: JSON.stringify({ agentId: this.agentId, leaseId: this.leaseId, linkType: baseline.observations.at(-1)?.link }),
      });

      await this.exitIfSuperseded(response);
      const outcome = claimOutcome(response.status);
      if (outcome !== 'claimed') {
        console.error(`[Daemon] Failed to claim job ${jobId}: ${await describeHttpFailure(response)}`);
        return outcome;
      }

      this.claimedJob = await response.json();
      if (this.claimedJob?.kind !== 'analyze' && this.claimedJob?.startedAt) {
        this.sampleResources();
        const hostEvents = this.hostEventsSupported ? this.resourceMonitor.begin() : [];
        this.networkEvents.start(jobId, this.claimedJob.startedAt, baseline.gap ? undefined : baseline.observations.at(-1), hostEvents.length > 0);
        for (const event of hostEvents) this.networkEvents.resource(event);
        this.sampleNetwork();
        this.networkTimer = setInterval(() => this.sampleNetwork(), 1000);
      }
      console.log(`[Daemon] Claimed job ${jobId}`);
      return 'claimed';
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Error claiming job:`, msg);
      return 'error';
    }
  }

  async completeJob(jobId: number, results: EvalResult): Promise<boolean> {
    return this.reportJobCompletion(jobId, { results,
      // Phone jobs attach call detail (design §7); absent for web.
      ...(this.lastCallMetadata ? { callMetadata: this.lastCallMetadata } : {}),
    });
  }

  async failJob(jobId: number, reason: string): Promise<boolean> {
    console.log(`[Daemon] Failing job ${jobId}: ${reason}`);
    return this.reportJobCompletion(jobId, { error: reason });
  }

  private async reportJobCompletion(jobId: number, payload: Record<string, unknown>): Promise<boolean> {
    try {
      this.finishNetwork();
      const failure = await sendWithRetry(async () => {
        const networkReport = this.networkEvents.report();
        const response = await this.fetch(`/api/eval-agent/jobs/${jobId}/complete`, {
          method: 'POST',
          body: JSON.stringify({ agentId: this.agentId, leaseId: this.leaseId, startedAt: this.claimedJob?.startedAt, ...payload, networkReport }),
        });
        await this.exitIfSuperseded(response);
        if (response.ok) {
          const body = await response.clone().json();
          this.networkEvents.acknowledge(body.networkAck, networkReport);
          this.networkEvents.recover(body.networkReportStatus, networkReport);
        }
        return response;
      });
      if (!failure) {
        console.log(`[Daemon] Job ${jobId} completion accepted`);
        return true;
      } else {
        console.error(`[Daemon] Failed to report job ${jobId}: ${failure}`);
        return false;
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Error reporting job ${jobId}:`, msg);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Secrets
  // -------------------------------------------------------------------------

  async fetchSecrets(jobId: number): Promise<Record<string, string>> {
    this.runtimeAccountRevision = null;
    try {
      const response = await this.fetch(`/api/eval-agent/jobs/${jobId}/secrets?leaseId=${encodeURIComponent(this.leaseId ?? '')}`);
      if (!response.ok) {
        // Vox's own error says why (it never carries a secret value).
        console.warn(`[Daemon] Failed to fetch secrets for job ${jobId}: ${await describeHttpFailure(response)}`);
        return {};
      }
      const secrets: Record<string, string> = await response.json();
      const revision = response.headers.get('X-Vox-Account-Revision');
      this.runtimeAccountRevision = revision && /^[a-f0-9]{64}$/.test(revision) ? revision : null;
      const count = Object.keys(secrets).length;
      if (count > 0) {
        console.log(`[Daemon] Fetched ${count} secret(s) for job ${jobId}`);
      }
      return secrets;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[Daemon] Error fetching secrets:`, msg);
      return {};
    }
  }

  /**
   * Fetch the Core-minted session bundle for a session-injected job.
   * Polls while Core is minting (5s interval, shared login ceiling + 40s).
   * Returns: null (no session needed), a bundle, or throws (job must fail —
   * running a login-gated target unauthenticated would produce garbage metrics).
   */
  async fetchSession(jobId: number): Promise<{ storageState: unknown; platformId: string } | null> {
    // Outlast Core abort (+15s) and stale reclaim (+30s), even when this
    // host's configured login timeout is shorter than Core's.
    const deadline = Date.now() + SESSION_MINT_POLL_TIMEOUT_SECONDS * 1000;
    for (;;) {
      if (this.executionCancelled) throw new Error('Evaluation cancelled');
      const response = await this.fetch(`/api/eval-agent/jobs/${jobId}/session?leaseId=${encodeURIComponent(this.leaseId ?? '')}`);
      if (this.executionCancelled) throw new Error('Evaluation cancelled');
      if (response.status === 404) return null; // older Core without the endpoint
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.required === false) return null;
      if (response.ok && body.status === 'ready') {
        console.log(`[Daemon] Session bundle received for job ${jobId} (platform ${body.platformId})`);
        return { storageState: body.storageState, platformId: body.platformId };
      }
      if (response.status === 202) {
        if (Date.now() > deadline) throw new Error('session mint failed: timed out waiting for it');
        console.log(`[Daemon] Session minting for job ${jobId} — waiting...`);
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      // Not "target login failed": Core's error now says which part failed —
      // the target refused the login, Core couldn't reach its broker, or the
      // broker refused Core (#129). The prefix only says where it surfaced.
      // Core's generic reply (to an agent it doesn't show the cause) already
      // starts "session mint failed"; don't say it twice.
      const reason: string = body.error ?? `session fetch HTTP ${response.status}`;
      throw new Error(reason.startsWith('session mint failed') ? reason : `session mint failed: ${reason}`);
    }
  }

  // -------------------------------------------------------------------------
  // aeval framework
  // -------------------------------------------------------------------------

  /**
   * Execute aeval, splitting a lab.trace body into one file per (case_id,
   * chunk_id) — the file boundaries come from the data — then running each
   * sequentially and merging results. Bodies that aren't clean lab.trace
   * samples (e.g. control.for_each) run as a single composed file.
   */
  private async executeAevalWithChunking(
    scenario: string,
    config: { stepsPrefix?: string; stepsSuffix?: string },
    tempFiles: (string | null)[],
  ): Promise<EvalResult> {
    const parsed = yaml.load(scenario) as ParsedScenario;
    if (!parsed?.steps || !Array.isArray(parsed.steps)) {
      // No steps to split — run as-is
      const scenarioConfig = this.writeTempYaml(scenario, 'vox-scenario')!;
      tempFiles.push(scenarioConfig);
      return (await this.runAeval(scenarioConfig)).result;
    }

    const hasEvalFlowComposition = !!(config.stepsPrefix || config.stepsSuffix);

    // Parse evalFlow setup/teardown (from the evalFlow config), if provided.
    let evalFlowPrefix: ScenarioStep[] = [];
    let evalFlowSuffix: ScenarioStep[] = [];
    if (config.stepsPrefix) {
      const p = yaml.load(config.stepsPrefix);
      if (Array.isArray(p)) evalFlowPrefix = p as ScenarioStep[];
    }
    if (config.stepsSuffix) {
      const s = yaml.load(config.stepsSuffix);
      if (Array.isArray(s)) evalFlowSuffix = s as ScenarioStep[];
    }

    const { prefixSteps, suffixSteps, samples } = extractSampleGroups(parsed.steps);

    if (hasEvalFlowComposition) {
      // The eval set provides ONLY the body; the evalFlow provides setup/teardown.
      if (parsed.steps.length === 0) {
        throw new Error('Eval set scenario has no steps — nothing to run');
      }
      // Chunk only when the body is a clean set of lab.trace samples with no
      // leading/trailing non-sample steps. Otherwise (control.for_each, mixed,
      // or no lab.trace) compose the whole body into ONE file so nothing is lost.
      const canChunk = samples.length > 0 && prefixSteps.length === 0 && suffixSteps.length === 0;
      if (canChunk) {
        return this.runChunked(parsed, evalFlowPrefix, samples, evalFlowSuffix, tempFiles);
      }
      const composed = composeScenarioYaml(parsed, evalFlowPrefix, parsed.steps, evalFlowSuffix);
      const f = this.writeTempYaml(composed, 'vox-scenario')!;
      tempFiles.push(f);
      return (await this.runAeval(f)).result;
    }

    // No evalFlow composition → eval set is self-contained (backward compat).
    // Files are defined by the data's (case_id, chunk_id); no size-based split.
    const groups = groupSamplesByChunk(samples);
    const hasPerCaseAnalysis = !!(parsed.params?.lab as Record<string, unknown> | undefined)?.cases;

    // Keep the original single-file scenario unless its preset needs an audio
    // mode adjustment. Per-case analysis needs a separate YAML for each group.
    if (groups.length <= 1 && !hasPerCaseAnalysis) {
      const analysis = resolveCaseAnalysis(parsed, samples[0]?.caseId);
      const source = analysis === parsed.analysis ? scenario : toYaml({ ...parsed, analysis });
      const scenarioConfig = this.writeTempYaml(source, 'vox-scenario')!;
      tempFiles.push(scenarioConfig);
      const { result } = await this.runAeval(scenarioConfig);
      // Rates need sample counts, which only exist for lab.trace bodies.
      if (groups.length === 1 && result.rawData && typeof result.rawData === 'object') {
        this.attachRates(result, [{
          caseId: groups[0].caseId,
          chunkId: groups[0].chunkId,
          sampleCount: groups[0].samples.length,
          hasInterruptPhase: groupHasInterruptPhase(groups[0]),
          metrics: result.rawData as Record<string, unknown>,
        }]);
      }
      return result;
    }

    return this.runChunked(parsed, prefixSteps, samples, suffixSteps, tempFiles);
  }

  /**
   * Split samples into one aeval file per (case_id, chunk_id) — the file
   * boundaries come from the data — run each sequentially, and merge the
   * per-chunk metrics into one result. Each chunk is wrapped with the given
   * setup/teardown steps and gets its case's analysis preset. A group larger
   * than CHUNK_SIZE is run as-is with a warning (no forced split).
   */
  private async runChunked(
    parsed: ParsedScenario,
    setupSteps: ScenarioStep[],
    samples: SampleGroup[],
    teardownSteps: ScenarioStep[],
    tempFiles: (string | null)[],
  ): Promise<EvalResult> {
    const groups = groupSamplesByChunk(samples);
    const chunkFiles: { group: ChunkGroup; file: string }[] = [];
    for (const g of groups) {
      if (g.samples.length > CHUNK_SIZE) {
        console.warn(`[Daemon] Chunk ${g.caseId}/${g.chunkId} has ${g.samples.length} samples (recommended max ${CHUNK_SIZE}) — running as one file`);
      }
      const chunkYaml = buildChunkYaml(parsed, setupSteps, g.samples, teardownSteps, g.caseId, g.chunkId);
      // Sanitize case_id/chunk_id before using them in the temp filename —
      // untrusted input from job YAML must not enable path traversal.
      const safePrefix = `vox-${sanitizeForFilename(g.caseId)}-${sanitizeForFilename(g.chunkId)}`;
      const chunkFile = this.writeTempYaml(chunkYaml, safePrefix)!;
      tempFiles.push(chunkFile);
      chunkFiles.push({ group: g, file: chunkFile });
    }

    if (chunkFiles.length === 0) {
      throw new Error('No samples to run after grouping by case_id/chunk_id');
    }

    const caseCount = new Set(groups.map(g => g.caseId)).size;
    console.log(`[Daemon] Split ${samples.length} samples (${caseCount} case(s)) into ${chunkFiles.length} file(s)`);

    const entries: ChunkMetricsEntry[] = [];
    const chunkResults: EvalResult[] = [];
    const outputDirs: (string | null)[] = [];

    for (let i = 0; i < chunkFiles.length; i++) {
      const { group: g, file } = chunkFiles[i];
      console.log(`[Daemon] Running ${g.caseId}/${g.chunkId} (${i + 1}/${chunkFiles.length})`);
      // This run's own output dir: a run that left none contributes no recordings.
      const { result, outputDir } = await this.runAeval(file);
      chunkResults.push(result);
      outputDirs.push(outputDir);
      entries.push({
        caseId: g.caseId,
        chunkId: g.chunkId,
        sampleCount: g.samples.length,
        hasInterruptPhase: groupHasInterruptPhase(g),
        metrics: (result.rawData && typeof result.rawData === 'object')
          ? result.rawData as Record<string, unknown> : {},
      });
    }
    // Labelled from every run's dir, as the upload labels them: one dir left uploads flat.
    chunkArtifactPrefixes(outputDirs).forEach((prefix, i) => { entries[i].artifactPrefix = prefix; });

    console.log(`[Daemon] All ${chunkFiles.length} chunks complete — merging results`);
    const mergedRawData = mergeChunkMetrics(entries);

    // Recompute MED/SD/P95 from merged turn-level data using the existing parser.
    // Random name + 0600 (metrics may contain transcript data).
    const mergedJson = JSON.stringify(mergedRawData);
    const mergedFile = path.join(os.tmpdir(), `vox-merged-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(mergedFile, mergedJson, { encoding: 'utf-8', mode: 0o600 });
    tempFiles.push(mergedFile);

    const mergedResult = this.tryParseMetricsJson(mergedFile);
    const mergedHasData = !!mergedResult &&
      (mergedResult.responseLatencyMedian != null || mergedResult.interruptLatencyMedian != null);
    if (mergedHasData) {
      return mergedResult!;
    }

    // Merge produced no usable turn-level metrics (e.g. aeval emitted only
    // summary data). Fall back to a chunk result that actually has metrics.
    const usableChunk = chunkResults.find(
      r => r.responseLatencyMedian != null || r.interruptLatencyMedian != null,
    );
    if (usableChunk) {
      console.warn('[Daemon] Merged turn-level metrics empty — using a chunk result with data');
      if (usableChunk.rawData && mergedRawData.recording_analysis) {
        usableChunk.rawData.recording_analysis = mergedRawData.recording_analysis;
      }
      return usableChunk;
    }

    // No latency anywhere: the agent produced no response/interrupt turns. This
    // is a VALID "no response" outcome — return the merged result with null (NA)
    // latencies and response_rate carrying the real 0% signal (not a failure).
    console.warn('[Daemon] No usable latency from any chunk — returning NA latencies (no-response result)');
    return mergedResult ?? chunkResults[chunkResults.length - 1];
  }

  /**
   * Compute cross-chunk rates + per-case stats from chunk entries and attach
   * them to the result (fields and rawData), without replacing rawData.
   */
  private attachRates(result: EvalResult, entries: ChunkMetricsEntry[]): void {
    const { perCase, rates } = computePerCaseAndRates(entries);
    result.responseRate = rates.response_rate;
    result.interruptRate = rates.interrupt_rate;
    result.falseInterruptRate = rates.false_interrupt_rate;
    result.turnSuccessRate = rates.turn_success_rate;
    if (result.rawData && typeof result.rawData === 'object') {
      (result.rawData as Record<string, unknown>).per_case = perCase;
      (result.rawData as Record<string, unknown>).rates = rates;
    }
  }

  /**
   * Run aeval once. Resolves its result and the output dir this run wrote
   * (null when it left none), never a previous run's.
   */
  private async runAeval(scenarioConfig: string): Promise<AevalRun> {
    if (this.executionCancelled || this.stopping) throw new Error('Evaluation cancelled');
    let completed!: () => void;
    const completion = new Promise<void>(resolve => { completed = resolve; });
    this.accountCompletion = completion;
    const job = this.claimedJob;
    const sessionId = newAccountExecutionId(job?.id ?? this.currentJobId!);
    let account: Awaited<ReturnType<typeof prepareAccountRuntime>> = null;
    try {
      account = job?.startedAt && this.leaseId ? await prepareAccountRuntime({
        scenarioFile: scenarioConfig, sessionId, jobId: job.id, startedAt: job.startedAt, leaseId: this.leaseId,
        credentialRevision: this.runtimeAccountRevision,
        fetch: (url, options) => this.fetch(url, options), cancelled: () => this.executionCancelled,
      }) : null;
      return await this.runAevalProcess(account?.scenarioFile ?? scenarioConfig, sessionId);
    }
    finally {
      // Checkpoints represent confirmed authentication, even if evaluation or
      // analysis later failed. Persistence has its own bounded finalization.
      try { await account?.finish(); }
      catch { console.warn('[Daemon] Account-session cleanup incomplete; private workspace sweep will retry'); }
      completed(); if (this.accountCompletion === completion) this.accountCompletion = null;
    }
  }

  private runAevalProcess(scenarioConfig: string, sessionId: string): Promise<AevalRun> {
    if (this.executionCancelled) return Promise.reject(new Error('Evaluation cancelled'));
    let browserDir: string | null = null;
    if (supportsBrowserAssistance(this.aevalVersion)) {
      browserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-browser-'));
      this.browserSessions = new LocalBrowserSessions(path.join(browserDir, 'control.sock'));
    }
    return new Promise<AevalRun>((resolve, reject) => {
      const args = ['run', scenarioConfig, '--session-id', sessionId];
      if (browserDir) args.push('--browser-control-socket', path.join(browserDir, 'control.sock'), '--browser-assistance-timeout', String(browserAssistanceTimeoutSeconds()));

      if (!this.config.headless) {
        args.push('--headful');
      }

      console.log(`[Daemon] Running: aeval ${args.join(' ')}`);

      // detached: run aeval as its own process-group leader so a timeout can
      // kill the whole tree (aeval + the browser/driver children it spawns).
      // Killing only the parent would orphan those children, and because they
      // inherit the stdio pipes, 'close' would never fire → the promise (and the
      // agent) would stay hung despite the timeout.
      const proc = spawn('aeval', args, {
        cwd: AEVAL_DATA_PATH,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });

      // A StringDecoder per stream, not data.toString(): a UTF-8 sequence split
      // across two pipe reads decodes to U+FFFD on each side, so a non-ASCII
      // secret stops matching its needle in activeSecretValues and the fragment
      // survives into the job's persisted, user-visible error. This path
      // carries far more secret material than the broker's single login pair.
      // Capture is bounded for the same reason it is there: an unbounded buffer
      // is an OOM waiting for a noisy or stuck run.
      const outDec = new StringDecoder('utf8');
      const errDec = new StringDecoder('utf8');
      const outCap = createBoundedCapture();
      const errCap = createBoundedCapture();

      // Signal the whole process group (negative pid); if the group send fails
      // (unsupported / already gone), fall back to signalling the direct child.
      const killTree = (signal: NodeJS.Signals) => {
        try {
          if (proc.pid) { process.kill(-proc.pid, signal); return; }
        } catch { /* group send failed — fall through to a direct kill */ }
        try { proc.kill(signal); } catch { /* already gone */ }
      };
      // Settle exactly once. The forced-deadline timer below can reject even if
      // 'close' never fires (a surviving descendant holding the stdio pipes),
      // so the agent is guaranteed to free up.
      let settled = false;
      let sigkillTimer: NodeJS.Timeout | null = null;
      let forceTimer: NodeJS.Timeout | null = null;
      const clearTimers = () => {
        clearTimeout(killTimer);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        if (forceTimer) clearTimeout(forceTimer);
      };
      const finish = (fn: (v: AevalRun) => void, v: AevalRun) => {
        if (settled) return; settled = true; clearTimers(); fn(v);
      };
      const fail = (err: Error) => {
        if (settled) return; settled = true; clearTimers(); reject(err);
      };
      this.cancelRun = () => {
        if (settled || sigkillTimer) return;
        clearTimeout(killTimer);
        killTree('SIGTERM');
        sigkillTimer = setTimeout(() => {
          killTree('SIGKILL');
          forceTimer = setTimeout(() => {
            proc.stdout?.destroy(); proc.stderr?.destroy();
            fail(new Error('Evaluation cancelled'));
          }, 5000);
        }, 5000);
      };

      // Kill a run that overruns the ceiling so it can't pin the agent forever.
      let timedOut = false;
      const killTimer = setTimeout(() => {
        timedOut = true;
        console.error(`[Daemon] aeval run exceeded ${AEVAL_RUN_TIMEOUT_MS}ms — terminating`);
        killTree('SIGTERM');
        sigkillTimer = setTimeout(() => {
          killTree('SIGKILL');
          // Last resort: if 'close' still hasn't fired (a descendant is holding
          // the pipes open), destroy the streams and settle anyway.
          forceTimer = setTimeout(() => {
            try { proc.stdout?.destroy(); proc.stderr?.destroy(); } catch { /* ignore */ }
            // Best-effort: record the output dir so processJobs still uploads the
            // run's artifacts — the most useful evidence for diagnosing the hang.
            try {
              // NOTE: aeval prints "Session directory: ..." EARLY, and the
              // capture keeps the tail, so on a run exceeding the cap that line
              // is evicted and resolveAevalOutputDir falls back to newest-by-name.
              // That fallback is right for a single in-flight run, so this
              // degrades rather than breaks — but it is a change from the
              // previously unbounded buffer.
              const dir = this.resolveAevalOutputDir(scenarioConfig, outCap.text + errCap.text);
              if (dir && !this.jobOutputDirs.includes(dir)) this.jobOutputDirs.push(dir);
            } catch { /* best effort */ }
            console.error(`[Daemon] aeval did not exit after SIGKILL — forcing job failure`);
            fail(new Error(`aeval timed out after ${AEVAL_RUN_TIMEOUT_MS}ms (forced)`));
          }, 15000);
        }, 10000);
      }, AEVAL_RUN_TIMEOUT_MS);

      // aeval echoes filled steps, URLs and errors: every line is redacted
      // before it reaches the agent's logs.
      const outLog = createRedactingLineLogger((l) => console.log(`[aeval] ${l}`), this.activeSecretValues);
      const errLog = createRedactingLineLogger((l) => console.error(`[aeval] ${l}`), this.activeSecretValues);
      proc.stdout.on('data', (data) => {
        const text = outDec.write(data);
        outCap.push(text);
        outLog.write(text);
      });

      proc.stderr.on('data', (data) => {
        const text = errDec.write(data);
        errCap.push(text);
        errLog.write(text);
      });

      proc.on('close', (code) => {
        outLog.flush();
        errLog.flush();
        if (settled) return; // already force-failed by the deadline
        console.log(`[Daemon] aeval exited with code ${code}${timedOut ? ' (timed out)' : ''}`);

        // Always resolve output dir (artifacts exist even on failure). This
        // run's own: if it can't be resolved, it is null — never the dir a
        // previous run (another chunk) left behind.
        const allOutput = outCap.text + errCap.text;
        let outputDir: string | null = null;
        try {
          outputDir = this.resolveAevalOutputDir(scenarioConfig, allOutput);
          if (outputDir && !this.jobOutputDirs.includes(outputDir)) {
            this.jobOutputDirs.push(outputDir);
          }
        } catch { /* best effort */ }

        // Flush each decoder's held bytes, matching the broker's close path, so
        // a trailing multi-byte character isn't dropped from text we redact.
        outCap.push(outDec.end());
        errCap.push(errDec.end());

        if (timedOut || code !== 0) {
          // A non-zero aeval exit means we did NOT measure the product — the job
          // fails and records NO result. (A run that completes but the agent
          // didn't respond exits 0 and IS reported, with NA latencies + response
          // rate 0.) We deliberately don't salvage partial metrics here: a failed
          // run's numbers are statistically unreliable and would pollute metrics.
          // Say what aeval had reached before it hung — which step, which
          // selector — instead of only the deadline. Computed INSIDE the branch:
          // summarizing is a full pass over both buffers per needle, and the
          // non-timeout branch below does its own. completeText, not text: the
          // child is still mid-write, and a half-written line can hold a
          // fragment of a secret that matches no whole needle.
          const timeoutReason = () => {
            const out = outCap.completeText;
            const err = errCap.completeText;
            if (!out.trim() && !err.trim()) return `aeval timed out after ${AEVAL_RUN_TIMEOUT_MS}ms`;
            const detail = summarizeAevalFailure(
              reduceUrlsSafely(out, this.activeSecretValues),
              reduceUrlsSafely(err, this.activeSecretValues),
              this.activeSecretValues,
            );
            return `aeval timed out after ${AEVAL_RUN_TIMEOUT_MS}ms: ${detail}`;
          };
          const reason = timedOut
            ? timeoutReason()
            // Reduce URLs before summarizing, matching the broker: an aeval or
            // Playwright error can echo a URL whose query/path carries material
            // no needle models (?access_token=, an OAuth ?code=, a magic-link
            // path token), and this string is persisted as the job's
            // user-visible error. reduceUrlsSafely, not reduceUrlsToHost —
            // secrets on this path are routinely URLs themselves (a LiveKit
            // server URL, a webhook endpoint), and reducing one destroys the
            // needle that would have redacted it.
            : `aeval exited with code ${code}: ${summarizeAevalFailure(reduceUrlsSafely(outCap.text, this.activeSecretValues), reduceUrlsSafely(errCap.text, this.activeSecretValues), this.activeSecretValues)}`;
          fail(new Error(reason));
          return;
        }

        // A truncated capture must not reach the stdout metrics fallback.
        // parseAevalStdout walks the WHOLE event log with a phase state machine
        // that defaults to 'response' until it sees a phase marker — so on a
        // capture whose early markers were evicted it resumes mid-run in the
        // wrong phase, counting interrupt turns as response latencies and
        // dropping early turns. That is silently wrong numbers on the
        // exit-code-0 path, which contradicts the no-partial-metrics policy
        // above. metrics.json is unaffected (it is read from disk), so only the
        // fallback is refused.
        // Refuse to derive metrics from a truncated log — but decide on what
        // parseAevalResults actually USED, not on whether a file exists. A
        // present-but-structureless metrics.json (failing hasLatency() and
        // isAnalysisOutput()) or a report.json without latency both fall
        // through to parseAevalStdout, so an existsSync check would wave
        // through exactly the case this guards. A disk source is immune to
        // truncation; the stdout walk is not — its phase state machine defaults
        // to 'response' until it sees a marker, so an evicted prefix makes it
        // resume in the wrong phase and count interrupt turns as response
        // latencies, silently, on the exit-code-0 path.
        const results = this.parseAevalResults(outputDir, allOutput);
        if (this.lastResultsFromStdout && (outCap.truncated || errCap.truncated)) {
          fail(new Error(
            'aeval produced no usable metrics file and part of its console output was discarded ' +
            '(capture limit, or a single overlong line) — refusing to derive latencies from a partial log',
          ));
          return;
        }
        // A dir aeval never created (the last-resort guess) holds nothing that was uploaded.
        finish(resolve, { result: results, outputDir: outputDir && fs.existsSync(outputDir) ? outputDir : null });
      });

      proc.on('error', (error) => {
        fail(error);
      });
    }).finally(() => {
      if (this.browserSessions?.observation === 'interactive' || (this.browserSessions?.observation && !this.browserObservation)) this.browserObservation = this.browserSessions.observation;
      this.browserSessions?.destroy(); this.browserSessions = null; this.cancelRun = null;
      if (browserDir) fs.rmSync(browserDir, { recursive: true, force: true });
    });
  }

  /**
   * Resolve the aeval session output directory.
   * aeval writes to: output/<scenario-basename>/<session-id>/
   * We find the most recent session directory, or parse it from stdout.
   */
  private resolveAevalOutputDir(scenarioConfig: string, stdout: string): string {
    const scenarioBasename = path.basename(scenarioConfig, path.extname(scenarioConfig));
    const scenarioDir = path.join(AEVAL_DATA_PATH, 'output', scenarioBasename);

    // Try to extract session directory from stdout: "Session directory: output/.../<session-id>"
    const sessionMatch = stdout.match(/Session directory:\s*(.+)/);
    if (sessionMatch) {
      const sessionPath = sessionMatch[1].trim();
      // Could be relative (output/...) or absolute
      const resolved = path.isAbsolute(sessionPath)
        ? sessionPath
        : path.join(AEVAL_DATA_PATH, sessionPath);
      if (fs.existsSync(resolved)) {
        console.log(`[Daemon] Resolved aeval session dir from stdout: ${resolved}`);
        return resolved;
      }
    }

    // Fallback: find the most recent session directory (sorted by name = timestamp)
    if (fs.existsSync(scenarioDir)) {
      const entries = fs.readdirSync(scenarioDir)
        .filter((e) => fs.statSync(path.join(scenarioDir, e)).isDirectory())
        .sort()
        .reverse();
      if (entries.length > 0) {
        const sessionDir = path.join(scenarioDir, entries[0]);
        console.log(`[Daemon] Resolved aeval session dir (latest): ${sessionDir}`);
        return sessionDir;
      }
    }

    // Last resort: return the scenario-level directory
    return scenarioDir;
  }

  /** A latency was actually measured (not NA). null latency = agent didn't respond. */
  private hasLatency(r: EvalResult): boolean {
    return r.responseLatencyMedian != null || r.interruptLatencyMedian != null;
  }

  /**
   * The parsed result carries a genuine aeval analysis structure (even if it
   * measured no latency — a valid "no response" run). Distinguishes an
   * authoritative metrics.json from an empty/garbage file that should fall
   * through to other sources.
   */
  private isAnalysisOutput(r: EvalResult): boolean {
    const m = r.rawData as Record<string, unknown> | undefined;
    return !!m && typeof m === 'object' &&
      (m.response_metrics != null || m.interruption_metrics != null || m.aggregated_summary != null);
  }

  /**
   * Parse aeval's output into Vox result schema.
   *
   * Search order:
   *   1. metrics.json  — json_exporter analysis output (has computed latencies)
   *   2. report.json   — session report (may contain step execution timing)
   *   3. stdout        — extract timing from step execution logs
   */
  /**
   * True when the most recent parseAevalResults() fell through to the stdout
   * fallback rather than committing to an on-disk source. The caller pairs this
   * with the capture's `truncated` flag: a disk source is immune to truncation,
   * the stdout walk is not.
   */
  private lastResultsFromStdout = false;

  private parseAevalResults(outputDir: string | null, stdout: string): EvalResult {
    this.lastResultsFromStdout = false;
    if (!outputDir) {
      // No output dir for this run: only its console output is its own.
      console.warn(`[Daemon] aeval output dir not resolved — falling back to stdout parsing`);
      this.lastResultsFromStdout = true;
      return this.parseAevalStdout(stdout);
    }
    // List session dir contents for debugging
    if (fs.existsSync(outputDir)) {
      try {
        const files = fs.readdirSync(outputDir);
        console.log(`[Daemon] Session dir contents: ${files.join(', ')}`);
      } catch { /* ignore */ }
    }

    // Priority 1: metrics.json — the analysis pipeline's computed output
    for (const candidate of [
      path.join(outputDir, 'metrics.json'),
      path.join(outputDir, 'analysis', 'metrics.json'),
    ]) {
      if (fs.existsSync(candidate)) {
        const results = this.tryParseMetricsJson(candidate);
        // Accept metrics.json when it has real latency OR is a genuine analysis
        // output (has response/interruption/aggregated structure). The latter
        // covers a valid "no response" run — null latency but real rawData we
        // must keep for rate computation — so we don't fall through to stdout
        // and lose it. Only a structureless/garbage metrics.json falls through.
        if (results && (this.hasLatency(results) || this.isAnalysisOutput(results))) {
          // Best-effort: join turn boundaries + STT transcripts from the
          // sibling turns.json onto the turn-level data.
          try {
            const turnsPath = path.join(path.dirname(candidate), 'turns.json');
            if (results.rawData && fs.existsSync(turnsPath)) {
              const turns = parseTurnsJson(fs.readFileSync(turnsPath, 'utf-8'));
              if (turns) enrichMetricsWithTurns(results.rawData as Record<string, unknown>, turns);
            }
          } catch { /* transcripts are optional */ }
          console.log(`[Daemon] Parsed aeval results (${path.basename(candidate)}):`, results);
          return results;
        }
      }
    }

    // Priority 2: report.json — session report with step execution data
    const reportJson = path.join(outputDir, 'report.json');
    if (fs.existsSync(reportJson)) {
      const results = this.tryParseReportJson(reportJson);
      if (results && this.hasLatency(results)) {
        console.log(`[Daemon] Parsed aeval results (report.json step timing):`, results);
        return results;
      }
    }

    // Priority 3: stdout — extract timing from step execution logs
    console.warn(`[Daemon] No metrics in output files — falling back to stdout parsing`);
    console.warn(`[Daemon] (This likely means aeval's analysis pipeline failed)`);
    this.lastResultsFromStdout = true;
    return this.parseAevalStdout(stdout);
  }

  /**
   * Parse metrics.json (json_exporter output) — has computed latency metrics.
   *
   * Structure (v0.2.1 names; pre-v0.2.1 legacy names in parentheses):
   *   response_metrics.latency:
   *     summary:    { p50_latency_ms, p95_latency_ms, avg_latency_ms, ... }
   *     turn_level: [{ latency_ms, is_greeting, is_barge_in, ... }]
   *   interruption_metrics.latency:
   *     summary:    { p50_interrupt_action_ms (p50_reaction_time_ms), ... }
   *     turn_level: [{ interrupt_action_ms (reaction_time_ms),
   *                    reaction_time_ms_diagnostic — never consulted, ... }]
   *   aggregated_summary:
   *     { avg_response_latency_ms,
   *       avg_interruption_action_ms (avg_interruption_reaction_ms) }
   */
  private tryParseMetricsJson(filePath: string): EvalResult | null {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      console.log(`[Daemon] Reading ${path.basename(filePath)} (${raw.length} bytes)`);
      const metrics = JSON.parse(raw);
      if (metrics.analysis_execution && path.basename(path.dirname(filePath)) === 'analysis') {
        try { attachRecordingAnalysis(metrics, path.dirname(path.dirname(filePath))); }
        catch { console.warn('[Daemon] Unable to read optional aeval recording evidence'); }
      }
      console.log(`[Daemon] ${path.basename(filePath)} top-level keys: ${Object.keys(metrics).join(', ')}`);

      // --- Log raw aeval values ---
      const rlSummary = metrics.response_metrics?.latency?.summary;
      const rlTurns = metrics.response_metrics?.latency?.turn_level;
      const ilSummary = metrics.interruption_metrics?.latency?.summary;
      const ilTurns = metrics.interruption_metrics?.latency?.turn_level;
      const agg = metrics.aggregated_summary;

      console.log(`[Daemon] Raw aeval values:`);
      if (rlSummary) console.log(`[Daemon]   response_metrics.latency.summary: ${JSON.stringify(rlSummary)}`);
      if (rlTurns) console.log(`[Daemon]   response_metrics.latency.turn_level: ${JSON.stringify(rlTurns)}`);
      if (ilSummary) console.log(`[Daemon]   interruption_metrics.latency.summary: ${JSON.stringify(ilSummary)}`);
      if (ilTurns) console.log(`[Daemon]   interruption_metrics.latency.turn_level: ${JSON.stringify(ilTurns)}`);
      if (agg) console.log(`[Daemon]   aggregated_summary: ${JSON.stringify(agg)}`);

      const results: EvalResult = { ...RESULT_DEFAULTS, rawData: metrics };

      // Cross-chunk rates computed at merge time (mergeChunkMetrics) ride
      // through the merged metrics file — pick them up if present.
      const rates = metrics.rates as { response_rate?: number | null; interrupt_rate?: number | null; false_interrupt_rate?: number | null; turn_success_rate?: number | null } | undefined;
      if (rates && typeof rates === 'object') {
        results.responseRate = rates.response_rate ?? null;
        results.interruptRate = rates.interrupt_rate ?? null;
        results.falseInterruptRate = rates.false_interrupt_rate ?? null;
        results.turnSuccessRate = rates.turn_success_rate ?? null;
      }

      // Helper: compute median from array of numbers
      const median = (arr: number[]) => {
        if (arr.length === 0) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      };

      // Helper: compute population SD from array of numbers
      const sd = (arr: number[]) => {
        if (arr.length < 2) return 0;
        const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
        return Math.sqrt(arr.reduce((sum, v) => sum + (v - mean) ** 2, 0) / arr.length);
      };

      // Helper: compute 95th percentile from array of numbers
      const p95 = (arr: number[]) => {
        if (arr.length === 0) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        const idx = Math.ceil(sorted.length * 0.95) - 1;
        return sorted[Math.max(0, idx)];
      };

      // --- Primary: compute median & SD from turn-level data (ground truth).
      // Case-scoped (headlineLatencyVals): response latency from response-type
      // cases only; interrupt latency from true-interrupt cases only, using
      // interrupt_action_ms with the INTERRUPT_ACTION_MAX_MS threshold and
      // greeting turns excluded. Single-file runs (no case data) use all turns.
      const { respVals, intVals } = headlineLatencyVals(metrics);
      if (respVals.length > 0) {
        results.responseLatencyMedian = Math.round(median(respVals));
        results.responseLatencySd = Math.round(sd(respVals));
        results.responseLatencyP95 = Math.round(p95(respVals));
      }
      if (intVals.length > 0) {
        results.interruptLatencyMedian = Math.round(median(intVals));
        results.interruptLatencySd = Math.round(sd(intVals));
        results.interruptLatencyP95 = Math.round(p95(intVals));
      }

      // --- Fallback: p50/p95 from summary (if turn_level missing) ---
      // `== null` = "still unset (NA)": try the next source. A latency that was
      // measured as null (no turns) stays null through all fallbacks below.
      if (results.responseLatencyMedian == null && rlSummary && typeof rlSummary === 'object') {
        if (rlSummary.p50_latency_ms != null) {
          results.responseLatencyMedian = Math.round(rlSummary.p50_latency_ms);
        }
      }
      if (results.responseLatencyP95 == null && rlSummary && typeof rlSummary === 'object') {
        if (rlSummary.p95_latency_ms != null) {
          results.responseLatencyP95 = Math.round(rlSummary.p95_latency_ms);
        }
      }
      if (results.interruptLatencyMedian == null && ilSummary && typeof ilSummary === 'object') {
        // v0.2.1 name first; legacy name for pre-v0.2.1 output.
        const p50 = ilSummary.p50_interrupt_action_ms ?? ilSummary.p50_reaction_time_ms;
        if (p50 != null) {
          results.interruptLatencyMedian = Math.round(p50);
        }
      }
      if (results.interruptLatencyP95 == null && ilSummary && typeof ilSummary === 'object') {
        const p95v = ilSummary.p95_interrupt_action_ms ?? ilSummary.p95_reaction_time_ms;
        if (p95v != null) {
          results.interruptLatencyP95 = Math.round(p95v);
        }
      }

      // --- Last resort: aggregated_summary avg (better than NA) ---
      if (results.responseLatencyMedian == null && agg && typeof agg === 'object') {
        if (agg.avg_response_latency_ms != null) {
          results.responseLatencyMedian = Math.round(agg.avg_response_latency_ms);
        }
      }
      if (results.interruptLatencyMedian == null && agg && typeof agg === 'object') {
        const avgAct = agg.avg_interruption_action_ms ?? agg.avg_interruption_reaction_ms;
        if (avgAct != null) {
          results.interruptLatencyMedian = Math.round(avgAct);
        }
      }

      // --- Fallback: flat keys directly on metrics (future-proofing) ---
      if (results.responseLatencyMedian == null) {
        const rl = metrics.response_latency || metrics.responseLatency || {};
        if (rl.median_ms != null) results.responseLatencyMedian = Math.round(rl.median_ms);
        else if (rl.avg_latency_ms != null) results.responseLatencyMedian = Math.round(rl.avg_latency_ms);
      }
      if (results.interruptLatencyMedian == null) {
        const il = metrics.interrupt_latency || metrics.interruptLatency || {};
        if (il.median_ms != null) results.interruptLatencyMedian = Math.round(il.median_ms);
        else if (il.avg_latency_ms != null) results.interruptLatencyMedian = Math.round(il.avg_latency_ms);
      }

      if (metrics.network_resilience != null) results.networkResilience = metrics.network_resilience;
      if (metrics.naturalness != null) results.naturalness = metrics.naturalness;
      if (metrics.noise_reduction != null) results.noiseReduction = metrics.noise_reduction;

      return results;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Error parsing ${path.basename(filePath)}:`, msg);
      return null;
    }
  }

  /**
   * Parse report.json (session report) — may contain step execution results with timing.
   * Searches for latency data in nested structures: metrics, analysis, results, steps.
   */
  private tryParseReportJson(filePath: string): EvalResult | null {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      console.log(`[Daemon] Reading report.json (${raw.length} bytes)`);
      const data = JSON.parse(raw);
      const topKeys = Object.keys(data);
      console.log(`[Daemon] report.json top-level keys: ${topKeys.join(', ')}`);

      // Try direct metrics (if report.json IS the metrics output)
      const direct = this.tryParseMetricsJson(filePath);
      if (direct && this.hasLatency(direct)) {
        return direct;
      }

      // Try nested paths where metrics might live
      for (const key of ['metrics', 'analysis', 'results', 'summary']) {
        if (data[key] && typeof data[key] === 'object') {
          console.log(`[Daemon] Checking report.json.${key} keys: ${Object.keys(data[key]).join(', ')}`);
          const nested = data[key];
          const rl = nested.response_latency || nested.responseLatency || {};
          const il = nested.interrupt_latency || nested.interruptLatency || {};
          if (rl.median_ms != null || rl.median != null || il.median_ms != null || il.median != null) {
            const results: EvalResult = { ...RESULT_DEFAULTS };
            if (rl.median_ms != null) results.responseLatencyMedian = Math.round(rl.median_ms);
            else if (rl.median != null) results.responseLatencyMedian = Math.round(rl.median);
            if (il.median_ms != null) results.interruptLatencyMedian = Math.round(il.median_ms);
            else if (il.median != null) results.interruptLatencyMedian = Math.round(il.median);
            return results;
          }
        }
      }

      // Try to extract latencies from step execution results
      // aeval may record step results with timing (wait_for_speech duration = latency)
      const stepResults = data.step_results || data.steps_results || data.execution?.steps;
      if (Array.isArray(stepResults)) {
        return this.extractLatenciesFromStepResults(stepResults);
      }

      // Deep-scan: look for any array of objects with duration/latency/elapsed fields
      for (const key of topKeys) {
        const val = data[key];
        if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'object') {
          const sample = val[0];
          if (sample.duration_ms != null || sample.latency_ms != null || sample.elapsed_ms != null) {
            console.log(`[Daemon] Found timing array at report.json.${key} (${val.length} items)`);
            return this.extractLatenciesFromStepResults(val);
          }
        }
      }

      return null;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Error parsing report.json:`, msg);
      return null;
    }
  }

  /**
   * Extract latencies from an array of step execution results.
   * Each step result may have duration_ms, latency_ms, or elapsed_ms fields.
   */
  private extractLatenciesFromStepResults(steps: Record<string, unknown>[]): EvalResult | null {
    const responseTimes: number[] = [];
    const interruptTimes: number[] = [];

    for (const step of steps) {
      const type = (step.type || step.step_type || '') as string;
      const duration = (step.duration_ms ?? step.latency_ms ?? step.elapsed_ms) as number | undefined;

      if (duration == null || typeof duration !== 'number') continue;

      if (type.includes('wait_for_speech')) {
        // Heuristic: steps in interrupt phases have "interrupt" context
        const desc = ((step.description || '') as string).toLowerCase();
        if (desc.includes('interrupt') || desc.includes('recover')) {
          interruptTimes.push(duration);
        } else {
          responseTimes.push(duration);
        }
      }
    }

    if (responseTimes.length === 0 && interruptTimes.length === 0) return null;

    console.log(`[Daemon] Step timing — response samples: ${responseTimes.length}, interrupt samples: ${interruptTimes.length}`);
    return this.computeLatencyStats(responseTimes, interruptTimes);
  }

  /**
   * Compute median, stddev, and p95 from latency samples.
   */
  private computeLatencyStats(responseTimes: number[], interruptTimes: number[]): EvalResult {
    const results: EvalResult = { ...RESULT_DEFAULTS };

    const median = (arr: number[]) => {
      if (arr.length === 0) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    const stddev = (arr: number[]) => {
      if (arr.length < 2) return 0;
      const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
      return Math.sqrt(arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length);
    };
    const p95 = (arr: number[]) => {
      if (arr.length === 0) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      const idx = Math.ceil(sorted.length * 0.95) - 1;
      return sorted[Math.max(0, idx)];
    };

    if (responseTimes.length > 0) {
      results.responseLatencyMedian = Math.round(median(responseTimes));
      results.responseLatencySd = Math.round(stddev(responseTimes));
      results.responseLatencyP95 = Math.round(p95(responseTimes));
    }
    if (interruptTimes.length > 0) {
      results.interruptLatencyMedian = Math.round(median(interruptTimes));
      results.interruptLatencySd = Math.round(stddev(interruptTimes));
      results.interruptLatencyP95 = Math.round(p95(interruptTimes));
    }

    return results;
  }

  /**
   * Fallback: extract latencies from aeval stdout by parsing timestamped log lines.
   *
   * aeval logs structured lines like:
   *   2026-03-03 12:13:44.362 | INFO     | Audio playback completed
   *   2026-03-03 12:14:01.910 | INFO     | Complete speech detected successfully
   *   2026-03-03 12:15:01.110 | INFO     | Speech start detected
   *   2026-03-03 12:14:51.126 | INFO     | Phase 1 (response latency) completed.
   *   2026-03-03 12:15:42.271 | INFO     | Phase 2 (interrupt handling) completed.
   *
   * Response latency = time from "Audio playback completed" to next speech detection.
   * We track phases via "Phase N (...) completed." markers.
   */
  private parseAevalStdout(stdout: string): EvalResult {
    const results: EvalResult = { ...RESULT_DEFAULTS };

    // Parse timestamped events from log lines
    // Format: "YYYY-MM-DD HH:MM:SS.mmm | LEVEL | message"
    const tsRegex = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s*\|\s*\w+\s*\|\s*(.+)/g;

    interface LogEvent { ts: number; msg: string }
    const events: LogEvent[] = [];

    let match;
    while ((match = tsRegex.exec(stdout)) !== null) {
      const ts = new Date(match[1].replace(' ', 'T') + 'Z').getTime();
      if (!isNaN(ts)) {
        events.push({ ts, msg: match[2].trim() });
      }
    }

    if (events.length === 0) {
      console.warn(`[Daemon] No timestamped log events found in stdout — results will be zeroed`);
      return results;
    }

    console.log(`[Daemon] Parsed ${events.length} timestamped events from stdout`);

    // Walk events: pair "Audio playback completed" → next speech detection
    // Track current phase via phase markers
    const responseTimes: number[] = [];
    const interruptTimes: number[] = [];
    let currentPhase = 'response'; // default phase until we see a phase marker
    let lastPlaybackTs: number | null = null;
    let pendingInterrupt = false; // set when we detect interrupt-phase audio plays

    for (const evt of events) {
      const msg = evt.msg;

      // Phase completion markers — "Phase N (...) completed." means that phase JUST ENDED.
      // Switch to the NEXT phase's category.
      if (/Phase \d+.*response.*completed|Phase \d+.*latency.*completed/i.test(msg)) {
        currentPhase = 'interrupt'; // after response phase → interrupt comes next
      } else if (/Phase \d+.*interrupt.*completed/i.test(msg)) {
        currentPhase = 'response'; // after interrupt phase → context recall / response
      }

      // Track audio playback completion
      if (msg === 'Audio playback completed') {
        lastPlaybackTs = evt.ts;
        pendingInterrupt = currentPhase === 'interrupt';
        continue;
      }

      // Speech detection events (pair with last playback)
      if (lastPlaybackTs != null) {
        const isSpeechEvent =
          msg.includes('Complete speech detected') ||
          msg.includes('Speech start detected');

        if (isSpeechEvent) {
          const delta = evt.ts - lastPlaybackTs;
          // Sanity: 100ms < latency < 120s
          if (delta > 100 && delta < 120000) {
            if (pendingInterrupt) {
              interruptTimes.push(delta);
            } else {
              responseTimes.push(delta);
            }
          }
          lastPlaybackTs = null;
        }
      }
    }

    if (responseTimes.length > 0 || interruptTimes.length > 0) {
      const computed = this.computeLatencyStats(responseTimes, interruptTimes);
      Object.assign(results, computed);
      console.log(`[Daemon] Parsed from stdout timestamps — response: [${responseTimes.map(t => t + 'ms').join(', ')}], interrupt: [${interruptTimes.map(t => t + 'ms').join(', ')}]`);
    } else {
      console.warn(`[Daemon] No playback→speech pairs found in stdout — results will be zeroed`);
    }

    console.log(`[Daemon] Final aeval results (stdout fallback):`, results);
    return results;
  }

  // -------------------------------------------------------------------------
  // Temp file helpers
  // -------------------------------------------------------------------------

  private writeTempYaml(content: string, prefix = 'vox-config'): string | null {
    if (!content) return null;
    // Defense-in-depth: strip any path separators from the prefix so it can
    // never escape os.tmpdir(), even if a caller forgets to sanitize.
    const safePrefix = path.basename(prefix);
    const tmpFile = path.join(os.tmpdir(), `${safePrefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.yaml`);
    fs.writeFileSync(tmpFile, content, { encoding: 'utf-8', mode: 0o600 });
    console.log(`[Daemon] Wrote temp YAML: ${tmpFile}`);
    return tmpFile;
  }

  private cleanupTempFiles(...files: (string | null)[]): void {
    for (const f of files) {
      if (!f) continue;
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  }

  // -------------------------------------------------------------------------
  // S3 Artifact Upload (runs when daemon is idle)
  // -------------------------------------------------------------------------

  private async updateArtifactStatus(jobId: number, status: string): Promise<void> {
    // Non-fatal, but say why it didn't land.
    try {
      const res = await this.fetch(`/api/eval-agent/jobs/${jobId}/artifact-status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, leaseId: this.leaseId }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) console.warn(`[Daemon] Couldn't set artifact status '${status}' for job ${jobId}: ${await describeHttpFailure(res)}`);
    } catch (e) {
      console.warn(`[Daemon] Couldn't set artifact status '${status}' for job ${jobId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private queueUpload(task: UploadTask): void {
    if (this.uploadQueue.length >= MAX_UPLOAD_QUEUE_SIZE) {
      console.warn(`[Daemon] Upload queue full (${MAX_UPLOAD_QUEUE_SIZE}), dropping oldest task`);
      const dropped = this.uploadQueue.shift()!;
      this.updateArtifactStatus(dropped.jobId, 'failed');
    }
    this.uploadQueue.push(task);
    console.log(`[Daemon] Queued artifact upload for job ${task.jobId} (queue: ${this.uploadQueue.length})`);
  }

  private async getS3ConfigForJob(jobId: number): Promise<S3Config | null> {
    // Try per-user config from Vox server
    try {
      const response = await this.fetch(`/api/eval-agent/jobs/${jobId}/storage-config?leaseId=${encodeURIComponent(this.leaseId ?? '')}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        console.warn(`[Daemon] Per-user storage config for job ${jobId} unavailable, using system defaults: ${await describeHttpFailure(response)}`);
      } else {
        const data = await response.json();
        if (data.source === 'user') {
          return {
            endpoint: data.s3Endpoint,
            bucket: data.s3Bucket,
            region: data.s3Region,
            accessKeyId: data.s3AccessKeyId,
            secretAccessKey: data.s3SecretAccessKey,
          };
        }
      }
    } catch (e) {
      console.warn(`[Daemon] Failed to fetch per-user storage config for job ${jobId}, using system defaults: ${e instanceof Error ? e.message : String(e)}`);
    }

    // Fall back to system defaults
    return getSystemS3Config();
  }

  private async processUploadQueue(): Promise<void> {
    if (this.uploadQueue.length === 0 || this.isUploading) return;

    this.isUploading = true;
    const task = this.uploadQueue.shift()!;

    try {
      await this._processUploadTask(task);
    } finally {
      this.isUploading = false;
    }
  }

  private async _processUploadTask(task: UploadTask): Promise<void> {
    const s3Config = await this.getS3ConfigForJob(task.jobId);

    if (!s3Config) {
      if (!this.s3Warned) {
        console.warn('[Daemon] S3 not configured — artifact upload disabled. Configure S3 on the Vox server to enable.');
        this.s3Warned = true;
      }
      // Re-queue if this was a transient server failure (not permanent "not configured")
      if (task.retries < MAX_UPLOAD_RETRIES) {
        this.uploadQueue.push({ ...task, retries: task.retries + 1 });
      }
      return;
    }

    // Single-dir jobs keep the historical flat layout; multi-chunk jobs
    // namespace each chunk by its scenario dir name (vox-<case>-<chunk>-...).
    // The same rule labels recordings in a chunked result (artifactDirLabels).
    const labels = artifactDirLabels(task.outputDirs.filter(d => fs.existsSync(d)));
    const dirs = [...labels.keys()];
    for (const missing of task.outputDirs.filter(d => !labels.has(d))) {
      console.warn(`[Daemon] Output dir not found for job ${task.jobId}: ${missing} — files may have been lost after restart`);
    }
    if (dirs.length === 0) {
      await this.updateArtifactStatus(task.jobId, 'failed');
      return;
    }
    const labelFor = (d: string) => labels.get(d) ?? '';

    try {
      console.log(`[Daemon] Uploading artifacts for job ${task.jobId}...`);

      // Mark status as uploading
      await this.updateArtifactStatus(task.jobId, 'uploading');

      // Dynamic import to avoid crash if SDK not installed
      const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');

      const client = new S3Client({
        endpoint: s3Config.endpoint,
        region: s3Config.region,
        credentials: {
          accessKeyId: s3Config.accessKeyId,
          secretAccessKey: s3Config.secretAccessKey,
        },
        forcePathStyle: true,
      });

      const prefix = `jobs/${task.jobId}`;
      const uploadedFiles: Array<{ name: string; url: string; size: number; contentType: string }> = [];

      // Upload all files recursively from the output directory
      const scanDir = (dir: string, relPrefix: string = '') => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const files: Array<{ filePath: string; relPath: string }> = [];
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            files.push(...scanDir(fullPath, rel));
          } else if (entry.isFile() && entry.name !== '.DS_Store') {
            files.push({ filePath: fullPath, relPath: rel });
          }
        }
        return files;
      };

      const allFiles: Array<{ filePath: string; relPath: string }> = [];
      for (const dir of dirs) {
        allFiles.push(...scanDir(dir, labelFor(dir)));
      }
      for (const { filePath: fp, relPath } of allFiles) {
        try {
          const body = fs.readFileSync(fp);
          if (body.length === 0) continue; // skip empty files
          const key = `${prefix}/${relPath}`;
          const ext = path.extname(relPath).toLowerCase();
          const contentType = ext === '.json' ? 'application/json'
            : ext === '.webm' ? 'audio/webm'
            : ext === '.wav' ? 'audio/wav'
            : ext === '.png' ? 'image/png'
            : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
            : ext === '.html' ? 'text/html'
            : ext === '.log' || ext === '.txt' ? 'text/plain'
            : ext === '.yaml' || ext === '.yml' ? 'text/yaml'
            : 'application/octet-stream';

          await client.send(new PutObjectCommand({
            Bucket: s3Config.bucket,
            Key: key,
            Body: body,
            ContentType: contentType,
          }));

          uploadedFiles.push({ name: relPath, url: key, size: body.length, contentType });
          console.log(`[Daemon] Uploaded ${relPath} (${body.length} bytes)`);
        } catch (e) {
          console.warn(`[Daemon] Failed to upload ${relPath}: ${e instanceof Error ? e.message : e}`);
        }
      }

      // Create one zip covering every chunk's output dir. Single-dir jobs zip
      // flat (historical layout); multi-chunk entries are prefixed with the
      // chunk's scenario dir name so cases stay separable.
      const zipPath = path.join(os.tmpdir(), `vox-artifacts-${task.jobId}.zip`);
      try { fs.unlinkSync(zipPath); } catch { /* stale zip from a retry */ }
      if (dirs.length === 1) {
        await this.createZip(dirs[0], zipPath);
      } else {
        for (const dir of dirs) {
          // cwd two levels up so entries are <scenarioBase>/<session>/...
          await this.zipAppend(path.dirname(path.dirname(dir)),
            path.join(path.basename(path.dirname(dir)), path.basename(dir)), zipPath);
        }
      }

      if (fs.existsSync(zipPath)) {
        let refused: string | null;
        try {
          const zipBody = fs.readFileSync(zipPath);
          const zipKey = `${prefix}/artifacts.zip`;
          await client.send(new PutObjectCommand({
            Bucket: s3Config.bucket,
            Key: zipKey,
            Body: zipBody,
            ContentType: 'application/zip',
          }));
          console.log(`[Daemon] Uploaded artifacts.zip (${zipBody.length} bytes)`);

          // Report the keys to Vox. Only this POST is retried, and only on a
          // network failure or 5xx (#246 review) — the files are already in S3,
          // so re-running the whole upload would send them all again, and a 4xx
          // (refused lease or job) won't change on a retry.
          refused = await sendWithRetry(() => this.fetch(`/api/eval-agent/jobs/${task.jobId}/artifacts`, {
            method: 'POST',
            body: JSON.stringify({ zipUrl: zipKey, files: uploadedFiles, leaseId: this.leaseId }),
            signal: AbortSignal.timeout(15000),
          }));
        } finally {
          try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
        }
        if (refused) {
          // Not 'uploaded': Vox doesn't have the keys, so the job page couldn't show the files.
          // Its files stay in S3 unreferenced: say where, for a manual cleanup.
          console.error(`[Daemon] Vox didn't store the artifact URLs for job ${task.jobId}: ${refused}. The uploaded files remain at s3://${s3Config.bucket}/${prefix}/`);
          await this.updateArtifactStatus(task.jobId, 'failed');
          return;
        }
        console.log(`[Daemon] Artifact URLs stored for job ${task.jobId}`);
      }

      await this.updateArtifactStatus(task.jobId, 'uploaded');
      console.log(`[Daemon] Artifact upload complete for job ${task.jobId} (${uploadedFiles.length} files)`);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[Daemon] Artifact upload failed for job ${task.jobId} (attempt ${task.retries + 1}):`, msg);
      if (task.retries < MAX_UPLOAD_RETRIES) {
        this.uploadQueue.push({ ...task, retries: task.retries + 1 });
        console.log(`[Daemon] Re-queued job ${task.jobId} for retry (${task.retries + 1}/${MAX_UPLOAD_RETRIES})`);
      } else {
        console.warn(`[Daemon] Giving up on artifact upload for job ${task.jobId} after ${MAX_UPLOAD_RETRIES + 1} attempts`);
        await this.updateArtifactStatus(task.jobId, 'failed');
      }
    }
  }

  /** Add `relPath` (relative to `cwd`) to the archive, creating it if absent. */
  private zipAppend(cwd: string, relPath: string, outputPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn('zip', ['-r', '-q', outputPath, relPath], { cwd });
      const timeout = setTimeout(() => {
        proc.kill();
        reject(new Error('zip timed out after 120s'));
      }, 120000);
      proc.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(new Error(`zip exited with code ${code}`));
      });
      proc.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }

  private createZip(sourceDir: string, outputPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn('zip', ['-r', '-q', outputPath, '.'], { cwd: sourceDir });
      const timeout = setTimeout(() => {
        proc.kill();
        reject(new Error('zip timed out after 120s'));
      }, 120000);
      proc.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(new Error(`zip exited with code ${code}`));
      });
      proc.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }

  // -------------------------------------------------------------------------
  // Job execution
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Phone transport (design 2026-09-21 §6; DialF ≥ v0.3.8)
  // -------------------------------------------------------------------------

  // id → absolute file, set → ids; from aeval-data/config/corpus/*.yaml. Loaded
  // once per process — corpus data only changes with an image/submodule bump.
  private corpusIndex: { files: Map<string, string>; sets: Map<string, string[]> } | null = null;

  private loadCorpusIndex(): { files: Map<string, string>; sets: Map<string, string[]> } {
    if (this.corpusIndex) return this.corpusIndex;
    const files = new Map<string, string>();
    const sets = new Map<string, string[]>();
    const dir = path.join(AEVAL_DATA_PATH, 'config', 'corpus');
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.yaml') && !f.endsWith('.yml')) continue;
        const doc = yaml.load(fs.readFileSync(path.join(dir, f), 'utf-8')) as {
          items?: Array<{ id?: string; file?: string }>;
          corpus_sets?: Record<string, { items?: string[] }>;
        };
        for (const item of doc?.items ?? []) {
          if (item.id && item.file) files.set(item.id, path.resolve(AEVAL_DATA_PATH, item.file));
        }
        for (const [name, set] of Object.entries(doc?.corpus_sets ?? {})) {
          if (Array.isArray(set?.items)) sets.set(name, set.items);
        }
      }
    } catch (e) {
      console.warn(`[Daemon] corpus index load failed:`, e instanceof Error ? e.message : e);
    }
    this.corpusIndex = { files, sets };
    return this.corpusIndex;
  }

  /** `aeval analyze <sessionDir>` with the phone preset — non-zero exit throws
   *  (failure policy). The preset drops the browser-only pipeline stages. */
  private runAevalAnalyze(sessionDir: string): Promise<void> {
    const preset = path.resolve(__dirname, 'analysis-presets', 'phone.yaml');
    return new Promise((resolve, reject) => {
      const proc = spawn('aeval', ['analyze', sessionDir, '-c', preset], { cwd: AEVAL_DATA_PATH, stdio: ['ignore', 'pipe', 'pipe'] });
      const outCap = createBoundedCapture();
      const errCap = createBoundedCapture();
      proc.stdout.on('data', (d) => outCap.push(d.toString()));
      proc.stderr.on('data', (d) => errCap.push(d.toString()));
      // 30-min default: first analyze in a fresh container downloads the
      // whisper model, then transcribes the whole call on CPU — 10 minutes
      // proved too tight in prod. The timeout error carries the captured
      // output so a hang is diagnosable from the job error alone.
      const timeoutMs = parseInt(process.env.VOX_ANALYZE_TIMEOUT_MS || '', 10) || 30 * 60 * 1000;
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        const detail = summarizeAevalFailure(
          reduceUrlsSafely(outCap.text, this.activeSecretValues),
          reduceUrlsSafely(errCap.text, this.activeSecretValues),
          this.activeSecretValues,
        );
        reject(new Error(`aeval analyze exceeded ${Math.round(timeoutMs / 60000)} minutes${detail ? `; last output: ${detail}` : ''}`));
      }, timeoutMs);
      proc.on('close', (code) => {
        clearTimeout(timer);
        // Nothing here may throw: an exception inside this handler is an
        // uncaught process crash, not a rejected promise.
        try {
          if (code === 0) { resolve(); return; }
          const detail = summarizeAevalFailure(
            reduceUrlsSafely(outCap.text, this.activeSecretValues),
            reduceUrlsSafely(errCap.text, this.activeSecretValues),
            this.activeSecretValues,
          );
          reject(new Error(`aeval analyze exited ${code}: ${detail}`));
        } catch (e) {
          reject(new Error(`aeval analyze exited ${code}; failure summary itself failed: ${e instanceof Error ? e.message : e}`));
        }
      });
      proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
  }

  /**
   * Execute the Setup restful.request step at stepIndex through Core's trusted
   * endpoint. Core resolves the template from the FROZEN job snapshot (never
   * from anything this daemon sends) and dispatches via a restful broker; the
   * daemon supplies only the whitelisted phoneNumber variable (our SIM).
   */
  private async executeRestfulStep(jobId: number, stepIndex: number, phoneNumber?: string): Promise<void> {
    // Core enforces the dialable shape on this variable (it substitutes into
    // a URL) — normalize the carrier-reported format first; if it still
    // doesn't fit, omit it rather than 400 every trigger.
    const normalized = phoneNumber ? normalizeDialableNumber(phoneNumber) : null;
    if (phoneNumber && !normalized) {
      console.warn(`[Daemon] SIM number '${phoneNumber}' is not dialable-shaped — omitting \${phoneNumber}`);
    }
    const res = await this.fetch(`/api/eval-agent/jobs/${jobId}/restful`, {
      method: 'POST',
      body: JSON.stringify({
        leaseId: this.leaseId,
        stepIndex,
        variables: normalized ? { phoneNumber: normalized } : {},
      }),
      timeoutMs: 180_000, // Core bounds the broker's call; this only backstops it
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`restful.request step ${stepIndex} failed: ${body?.error ?? `HTTP ${res.status}`}`);
    }
    if (body?.ok === false) {
      throw new Error(`restful.request step ${stepIndex}: target returned status ${body?.status ?? '?'}`);
    }
    console.log(`[Daemon] restful.request step ${stepIndex} executed (status ${body?.status})`);
  }

  /**
   * Best-effort end-the-call rescue (unified-steps §2, Q2 scope): job.cancel
   * then call.hangup on a FRESH connection — the job connection may be
   * poisoned by the read-timeout that got us here. All errors swallowed; when
   * the call already ended both ops are cheap no-ops.
   */
  private async dialfSafetyHangup(jobId: number, log: PhoneRunLog): Promise<void> {
    let rescue: DialfClient | null = null;
    try {
      rescue = new DialfClient(resolveDialfSocketPath());
      await rescue.connect();
      const cancel = await rescue.call('job.cancel', { name: `vox-job-${jobId}` }, 5_000)
        .then((data) => {
          const cancelled = (data as { cancelled?: unknown } | null)?.cancelled;
          return { cancelAcknowledged: true, cancelled: typeof cancelled === 'boolean' ? cancelled : null };
        }, () => ({ cancelAcknowledged: false, cancelled: null }));
      const hangupAcknowledged = await rescue.call('call.hangup', {}, 10_000)
        .then(() => true, () => false);
      log('DialF cleanup finished', { ...cancel, hangupAcknowledged });
    } catch {
      log('DialF cleanup unavailable', { cancelAcknowledged: false, hangupAcknowledged: false });
    } finally {
      rescue?.close();
    }
  }

  /**
   * The first step of every job, web and phone alike: fetch the runtime
   * secrets, fill ${config.*} / ${secrets.*} (vox_eval_agentd/placeholders.ts),
   * and record the secret values so processJobs redacts them from any error.
   * Returns the parsed parts before and after filling.
   */
  private async fillJob(job: EvalJob): Promise<{ parsed: JobParts; filled: FilledJob; evalSetSecrets: boolean }> {
    const config = (job.config || {}) as Record<string, unknown>;
    const parse = (t: unknown) => (typeof t === 'string' && t.trim() !== '' ? yaml.load(t) : undefined);
    const parsed: JobParts = {
      scenario: parse(config.scenario),
      stepsPrefix: parse(config.stepsPrefix),
      stepsSuffix: parse(config.stepsSuffix),
    };
    // Stamped by Vox at job creation (strip-then-stamp): may the eval set use
    // the eval flow owner's secrets? Absent (an older job) means no.
    const evalSetSecrets = config.evalSetSecrets === true;
    const secrets = await this.fetchSecrets(job.id);
    const filled = fillJobPlaceholders(parsed, jobConfigVars(config), secrets, { evalSetSecrets });
    // Redact exactly what this job filled. The server releases only that
    // (#203, secretsJobFills); an older server sends every runtime secret of
    // the owner, and scrubbing unrelated values would mangle artifacts.
    const used = Object.fromEntries(filled.used.map((n) => [n, secrets[n]]));
    // Fail closed before anything runs: a value too short to redact would
    // otherwise reach logs, errors and artifacts.
    const tooShort = shortSecretsError(used);
    if (tooShort) throw new Error(tooShort);
    this.activeSecretValues = secretNeedles(used);
    return { parsed, filled, evalSetSecrets };
  }

  async executePhoneJob(job: EvalJob): Promise<EvalResult> {
    console.log(`[Daemon] Executing PHONE job ${job.id} (DialF)`);
    const probe = await probeDialf();
    if (!probe.ok) throw new Error(`phone capability unavailable: ${probe.reason}`);
    const dialfVersion = /^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(probe.version ?? '') ? probe.version : null;
    const log: PhoneRunLog = (event, details) => {
      console.log(`[Daemon] Phone call ${JSON.stringify({
        event, at: new Date().toISOString(), jobId: job.id, agentId: this.agentId,
        dialfJob: `vox-job-${job.id}`, dialfVersion, ...details,
      })}`);
    };

    const config = (job.config || {}) as Record<string, unknown>;
    if (typeof config.scenario !== 'string') throw new Error('job.config.scenario is required');

    // Unified steps model: Setup/Teardown are the same YAML step lists the web
    // path uses; phone specifics (call.dial, restful.request) live inside them.
    const { filled, evalSetSecrets } = await this.fillJob(job);
    const unresolved = unresolvedSecretsError(filled, filled.parts, { evalSetSecrets });
    if (unresolved) throw new Error(unresolved);
    const { scenario, stepsPrefix, stepsSuffix } = filled.parts;
    const scenarioSteps = (scenario as { steps?: unknown } | undefined)?.steps;
    if (!Array.isArray(scenarioSteps)) throw new Error('phone scenario has no steps');
    const stepList = (v: unknown, field: string): unknown[] => {
      if (v === null || v === undefined) return [];
      if (!Array.isArray(v)) throw new Error(`job.config.${field} is not a YAML step list`);
      return v;
    };
    const prefixSteps = stepList(stepsPrefix, 'stepsPrefix');
    const suffixSteps = stepList(stepsSuffix, 'stepsSuffix');

    const corpus = this.loadCorpusIndex();
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vox-phone-${job.id}-`));

    const client = new DialfClient(resolveDialfSocketPath());
    await client.connect();
    try {
      const out = await runPhoneJob(
        {
          jobId: job.id,
          prefixSteps,
          scenarioSteps,
          suffixSteps,
          resolveCorpusFile: (id) => corpus.files.get(id) ?? null,
          resolveCorpusSet: (name) => corpus.sets.get(name) ?? null,
          // aeval scenario convention: relative file refs resolve against the data root.
          resolveRelativeFile: (rel) => {
            const abs = path.resolve(AEVAL_DATA_PATH, rel);
            return fs.existsSync(abs) ? abs : null;
          },
          // Docker↔host bridge (design §6): identical-path bind mount, set by vox-manager.sh.
          exchangeDir: process.env.VOX_DIALF_EXCHANGE_DIR ?? null,
        },
        {
          dialfCall: (op, fields, timeoutMs) => client.call(op, fields, timeoutMs),
          executeRestful: (stepIndex) => this.executeRestfulStep(job.id, stepIndex, probe.phoneNumber),
          log,
          safetyHangup: () => this.dialfSafetyHangup(job.id, log),
          analyze: (dir) => this.runAevalAnalyze(dir),
          parseMetrics: (dir) => {
            const metricsFile = path.join(dir, 'analysis', 'metrics.json');
            return fs.existsSync(metricsFile)
              ? (this.tryParseMetricsJson(metricsFile) as Record<string, unknown> | null)
              : null;
          },
          workDir,
        },
      );
      this.lastCallMetadata = out.callMetadata;
      this.jobOutputDirs.push(out.sessionDir); // artifact upload covers the session

      // Transcripts + TSR/rates on the REPORTED metrics (#206: they used to be
      // joined into a throwaway copy, so phone jobs showed no transcripts).
      // Rates attribute analyzed turns to eval-set samples via the DialF step
      // timeline, then reuse the web path's computation. Soft-fail: latencies
      // still report, rates stay NA.
      try {
        const rawData = (out.result as unknown as EvalResult).rawData as Record<string, unknown>;
        const entries = finishPhoneMetrics(rawData, out.sessionDir);
        if (entries.length > 0) {
          this.attachRates(out.result as unknown as EvalResult, entries);
        } else {
          console.warn('[Daemon] phone rates: no attributable sample markers — TSR stays NA');
        }
      } catch (e) {
        console.warn('[Daemon] phone rate computation failed (metrics kept, rates NA):', e instanceof Error ? e.message : e);
      }

      return out.result as unknown as EvalResult;
    } finally {
      client.close();
    }
  }

  /** Tools → Analyze: fetch the uploaded recording from Core and run the same
   *  `aeval analyze` + phone preset the phone path uses on its mix. TSR and the
   *  rates stay NA: a free-form recording has no eval-set sample timeline. */
  async executeAnalyzeJob(job: EvalJob): Promise<EvalResult> {
    console.log(`[Daemon] Executing ANALYZE job ${job.id} (uploaded recording)`);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `vox-analyze-${job.id}-`));
    const out = await runAnalyzeUpload({
      workDir,
      download: async (dest) => {
        const res = await this.fetch(`/api/eval-agent/jobs/${job.id}/upload?leaseId=${encodeURIComponent(this.leaseId ?? '')}`, {
          timeoutMs: 600_000, // a recording can be large
        });
        if (!res.ok || !res.body) {
          throw new Error(`could not fetch the uploaded recording: ${res.ok ? 'empty body' : await describeHttpFailure(res)}`);
        }
        // Core states what it recorded at upload; the file must match it.
        const sizeBytes = Number(res.headers.get('content-length'));
        const sha256 = res.headers.get('x-vox-upload-sha256') ?? '';
        if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || !sha256) throw new Error('Core sent the recording without its size and checksum');
        await writeLimited(Readable.fromWeb(res.body as import('stream/web').ReadableStream), dest, sizeBytes);
        return { sizeBytes, sha256 };
      },
      analyze: (dir) => this.runAevalAnalyze(dir),
      parseMetrics: (dir) => {
        const metricsFile = path.join(dir, 'analysis', 'metrics.json');
        return fs.existsSync(metricsFile)
          ? (this.tryParseMetricsJson(metricsFile) as Record<string, unknown> | null)
          : null;
      },
    });
    // No artifacts: the work dir is already gone (see runAnalyzeUpload).
    return out.result as unknown as EvalResult;
  }

  async executeJob(job: EvalJob): Promise<EvalResult> {
    // Before the phone branch: an analysis of a phone recording has transport
    // 'phone', but its call has already happened.
    if (job.kind === 'analyze') return this.executeAnalyzeJob(job);
    if (job.transport === 'phone') return this.executePhoneJob(job);

    console.log(`[Daemon] Executing job ${job.id}`);
    console.log(`  - EvalFlow ID: ${job.evalFlowId}`);
    console.log(`  - Site: ${job.siteId}`);

    const config = (job.config || {}) as { framework?: string; scenario?: string; stepsPrefix?: string; stepsSuffix?: string };

    // Per-job framework override, falling back to daemon default
    const framework = config.framework || this.config.framework;
    console.log(`  - Framework: ${framework}`);

    if (!config.scenario) {
      throw new Error('job.config.scenario is required');
    }

    const { parsed, filled, evalSetSecrets } = await this.fillJob(job);
    // Back to the YAML aeval reads. A part with nothing filled stays byte-for-byte
    // as written; the others are re-written (web already re-writes Setup +
    // scenario + Teardown when composing them).
    const toText = (original: string | undefined, before: unknown, after: unknown) =>
      original === undefined || JSON.stringify(before) === JSON.stringify(after)
        ? original
        : toYaml(after);
    const scenario = toText(config.scenario, parsed.scenario, filled.parts.scenario)!;
    let stepsPrefix = toText(config.stepsPrefix, parsed.stepsPrefix, filled.parts.stepsPrefix);
    const stepsSuffix = toText(config.stepsSuffix, parsed.stepsSuffix, filled.parts.stepsSuffix);

    const tempFiles: (string | null)[] = [];
    const accountWorkspaces: ReturnType<typeof createAccountWorkspace>[] = [];

    try {
      // session-injected jobs get a Core-minted storageState instead of
      // login credentials (which the server structurally withholds).
      const sessionCfg = (job.config as Record<string, unknown> | null)?.sessionInjection;
      if (sessionCfg) {
        const bundle = await this.fetchSession(job.id); // throws → job fails before any eval time
        if (bundle && stepsPrefix) {
          const workspace = createAccountWorkspace();
          accountWorkspaces.push(workspace);
          const storageFile = workspace.storageFile;
          fs.writeFileSync(storageFile, JSON.stringify(bundle.storageState), { mode: 0o600 });
          tempFiles.push(storageFile);
          const injectResult = injectStorageSession(stepsPrefix, storageFile);
          // Fail LOUD: the server marked this job session-injected and handed us a
          // storageState, but the stepsPrefix had no platform.setup step to rewrite.
          // Running anyway would either use login credentials we deliberately don't
          // have, or silently ignore the minted session — never proceed on a false
          // "injected" signal.
          if (!injectResult.injected) {
            throw new Error('Session-injected job has no platform.setup step to rewrite — refusing to run without applying the Core-minted session');
          }
          stepsPrefix = injectResult.yaml;
          console.log(`[Daemon] Forced platform.setup to storage mode (session injection)`);
        } else if (bundle && !stepsPrefix) {
          throw new Error('Session bundle received but the job has no stepsPrefix to inject into — refusing to run without applying the Core-minted session');
        }
      }

      // Fail fast on any ${secrets.X} left in what aeval will read. aeval aborts
      // on an unresolved placeholder with "Unknown variable source: secrets",
      // and its PyInstaller wrapper prints a generic banner as the LAST stderr
      // line — so without this the job's recorded error is a packaging
      // artifact instead of the cause.
      //
      // Placed AFTER session injection, deliberately: a session-injected job's
      // brokered login secrets are structurally withheld from /jobs/:id/secrets
      // (the agent must never hold durable credentials), and injectStorageSession
      // rewrites platform.setup to storage mode — removing those references. A
      // scan before that rewrite would fail every brokered-login job.
      // Core rejects this at dispatch; this catches a secret deleted in between.
      const parse = (t: string | undefined) => (t && t.trim() !== '' ? yaml.load(t) : undefined);
      const unresolved = unresolvedSecretsError(
        filled,
        { scenario: parse(scenario), stepsPrefix: parse(stepsPrefix), stepsSuffix: parse(stepsSuffix) },
        { evalSetSecrets },
      );
      if (unresolved) throw new Error(unresolved);

      let results: EvalResult;

      switch (framework) {
        case 'aeval': {
          results = await this.executeAevalWithChunking(scenario, { stepsPrefix, stepsSuffix }, tempFiles);
          break;
        }
        default:
          // The framework seam: new frameworks plug in as cases here (plus
          // SUPPORTED_FRAMEWORKS server-side). voice-agent-tester was removed
          // 2026-09 — a legacy job carrying it fails loudly here.
          throw new Error(`Unsupported eval framework: '${framework}'. Supported: aeval`);
      }

      console.log(`[Daemon] Job ${job.id} results:`, results);
      return results;
    } finally {
      // Errors propagate so processJobs reports the job as failed (and redacts).
      this.cleanupTempFiles(...tempFiles);
      for (const workspace of accountWorkspaces) {
        try { workspace.close(); } catch { console.warn('[Daemon] Account workspace cleanup pending'); }
      }
    }
  }

  /** Unscrubbed output must not stay on disk either — best effort. */
  private removeOutputDirs(): void {
    for (const d of this.jobOutputDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  // -------------------------------------------------------------------------
  // Job processing loop
  // -------------------------------------------------------------------------

  async processJobs(): Promise<void> {
    if (this.isRunningJob || this.stopping) return;

    const jobs = await this.fetchJobs();

    // When idle, process upload queue (never crashes — errors are caught)
    if (jobs.length === 0) {
      if (this.uploadQueue.length > 0) {
        try {
          await this.processUploadQueue();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`[Daemon] Upload queue error (non-fatal):`, msg);
        }
      }
      return;
    }

    console.log(`[Daemon] Found ${jobs.length} pending job(s)`);

    // The first job that accepts the claim, not always jobs[0]: a refused
    // claim must not stall this agent on one row (#216).
    // Reserve locally while claiming too: a slow poll/claim must not start
    // two runs (and two monitoring queues) on this daemon.
    if (this.isRunningJob) return;
    this.isRunningJob = true;
    this.claimedJob = null;
    const pendingJob = await claimFirstAvailable(jobs, (j) => this.claimJob(j.id));
    if (!pendingJob) { this.isRunningJob = false; return; }
    const job = this.claimedJob ?? pendingJob;

    this.isRunningJob = true;
    this.currentJobId = job.id;
    this.executionCancelled = false;
    this.browserObservation = null;
    this.jobOutputDirs = [];
    this.lastCallMetadata = null;
    try {
      const results = await this.executeJob(job);
      if (this.executionCancelled) throw new Error('Evaluation cancelled');
      if (this.browserObservation) results.rawData = { ...results.rawData, browser_observation: { mode: this.browserObservation } };
      await this.completeJob(job.id, results);
    } catch (error: unknown) {
      // The one redaction point for job errors, web and phone: whatever raised
      // it, no reported error carries a secret value (e.g. a call.dial number
      // kept as a secret that failed the dialable check).
      const msg = redactValues(error instanceof Error ? error.message : String(error), this.activeSecretValues);
      console.error(`[Daemon] Job execution error:`, msg);

      // A failed run records NO result — partial metrics from a failed run are
      // statistically unreliable and would pollute the leaderboard.
      try {
        await this.failJob(job.id, msg);
      } catch (reportError: unknown) {
        const reportMsg = reportError instanceof Error ? reportError.message : String(reportError);
        console.error(`[Daemon] Failed to report job failure:`, reportMsg);
      }
    } finally {
      try {
        // No secret value leaves this agent in an artifact: scrub every file in
        // the job's output before it is queued for upload. Fail-closed — if any
        // file could not be checked or removed, nothing is uploaded.
        const scrub = scrubSecretsFromArtifacts(this.jobOutputDirs, this.activeSecretValues);
        if (scrub.changed.length > 0) console.log(`[Daemon] Removed secret values from ${scrub.changed.length} artifact file(s)`);
        if (scrub.deleted.length > 0) {
          console.warn(`[Daemon] Deleted ${scrub.deleted.length} artifact file(s) that held a secret: ${scrub.deleted.map((f) => path.basename(f)).join(', ')}`);
        }
        if (scrub.failed.length > 0) {
          console.error(`[Daemon] Could not scrub ${scrub.failed.length} artifact path(s) — not uploading job ${job.id}'s artifacts`);
          this.removeOutputDirs();
        } else if (this.jobOutputDirs.length > 0) {
          // Queue artifact upload (whether job succeeded or failed) — covers
          // every chunk's output dir, not just the last run's.
          this.queueUpload({
            jobId: job.id,
            outputDirs: [...this.jobOutputDirs],
            scenarioName: (job.config as Record<string, string>)?.scenario?.slice(0, 50) || 'unknown',
            retries: 0,
          });
        }
      } catch (e) {
        console.error(`[Daemon] Artifact scrub failed — not uploading job ${job.id}'s artifacts:`, e instanceof Error ? e.message : e);
        this.removeOutputDirs();
      } finally {
        // Always reset, or the daemon would stay "busy" forever.
        this.activeSecretValues = []; // don't retain decrypted values past the job
        this.isRunningJob = false;
        this.currentJobId = null;
        if (this.networkTimer) clearInterval(this.networkTimer);
        this.networkTimer = null;
        this.networkEvents.clear();
        this.claimedJob = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    initializeAccountWorkspaces();
    const buildDate = process.env.BUILD_DATE || 'unknown';
    console.log(`[Daemon] Starting vox_eval_agentd`);
    console.log(`  - Build: ${shortBuildTag()} (${buildDate})`);
    console.log(`  - Server: ${this.config.serverUrl}`);
    console.log(`  - Agent Name: ${this.config.name || '(inherits from token)'}`);
    console.log(`  - Headless: ${this.config.headless}`);
    console.log(`  - Eval Framework: ${this.config.framework}`);
    console.log(`  - S3 Artifacts: resolved per-job from Vox server`);
    console.log('');

    // Keep the five-minute comparison warm between jobs; only condition events
    // during an active evaluation enter its bounded reporting queue.
    this.sampleResources();
    this.resourceTimer = setInterval(() => this.sampleResources(), 1000);
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL);

    this.jobPollTimer = setInterval(() => {
      this.processJobs();
    }, JOB_POLL_INTERVAL);

    // Initial poll
    setTimeout(() => this.processJobs(), 2000);

    // Health endpoint
    const healthPort = parseInt(process.env.HEALTH_PORT || '8099');
    this.healthServer = createServer((req, res) => {
      if (req.url === '/health' && req.method === 'GET') {
        const status = this.isRunningJob ? 'occupied' : this.isUploading ? 'uploading' : 'idle';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status,
          uptime: Math.round((Date.now() - this.startTime) / 1000),
          buildTag: shortBuildTag(),
          buildDate: process.env.BUILD_DATE || 'unknown',
          currentJobId: this.currentJobId,
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    this.healthServer.listen(healthPort, () => {
      console.log(`[Daemon] Health endpoint: http://0.0.0.0:${healthPort}/health`);
    });

    console.log(`[Daemon] Agent daemon started. Press Ctrl+C to stop.`);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.executionCancelled = true;
    this.browserBridge?.stop();
    this.browserSessions?.destroy();
    this.cancelRun?.();
    console.log(`[Daemon] Stopping...`);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.jobPollTimer) clearInterval(this.jobPollTimer);
    if (this.networkTimer) clearInterval(this.networkTimer);
    if (this.resourceTimer) clearInterval(this.resourceTimer);
    if (this.healthServer) this.healthServer.close();
    let drainTimer: NodeJS.Timeout | undefined;
    await Promise.race([this.accountCompletion, new Promise(resolve => { drainTimer = setTimeout(resolve, 16_000); })]);
    clearTimeout(drainTimer);
  }
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(): DaemonConfig {
  const args = process.argv.slice(2);

  let token = process.env.AGENT_TOKEN || '';
  let serverUrl = process.env.VOX_SERVER || 'http://localhost:5000';
  let name = process.env.VOX_AGENT_NAME || '';
  const framework = process.env.EVAL_FRAMEWORK || 'aeval';
  // The framework seam's daemon-side gate. An unsupported value (a host .env
  // still saying voice-agent-tester) is reported HERE, in docker logs, rather
  // than one claimed job at a time. It FALLS BACK rather than exiting: this
  // env var is only a per-agent DEFAULT, every job may override it, and aeval
  // is the only framework — so the fallback can never run a wrong eval, while
  // exiting would crash-loop any host that sets the var outside
  // vox-manager.sh (its own compose file, systemd, k8s) the moment it pulls
  // this image. Same resolution vox-manager.sh applies before starting us.
  if (framework !== 'aeval') {
    console.warn(`[Daemon] Unsupported EVAL_FRAMEWORK '${framework}' — using 'aeval' (the only supported framework). Remove it from your env to silence this.`);
  }
  const headless = process.env.HEADLESS !== 'false';

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--token':
      case '-t':
        token = args[++i];
        break;
      case '--server':
      case '-s':
        serverUrl = args[++i];
        break;
      case '--name':
      case '-n':
        name = args[++i];
        break;
      case '--help':
      case '-h':
        console.log(`
Vox Evaluation Agent Daemon

Usage:
  npx tsx vox_eval_agentd/vox-agentd.ts --token <TOKEN> [options]

Options:
  -t, --token <TOKEN>   Agent registration token (required, or set AGENT_TOKEN)
  -s, --server <URL>    Vox server URL (default: \${VOX_SERVER || 'http://localhost:5000'})
  -n, --name <NAME>     Agent name (default: inherits from token)
  -h, --help            Show this help message

Environment Variables:
  AGENT_TOKEN           Agent registration token (fallback if --token not given)
  VOX_SERVER            Vox server URL (fallback if --server not given)
  VOX_AGENT_NAME        Agent name (fallback if --name not given)
  EVAL_FRAMEWORK        Default eval framework (currently only 'aeval')
  HEADLESS              Run browser in headless mode (default: true)

Example:
  npx tsx vox_eval_agentd/vox-agentd.ts --token vox_agent_xxx --name "NA-Agent-1"
`);
        process.exit(0);
    }
  }

  if (!token) {
    console.error('[Daemon] Error: --token or AGENT_TOKEN is required');
    console.error('Run with --help for usage information');
    process.exit(1);
  }

  return { token, serverUrl, name, framework: 'aeval', headless };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const config = parseArgs();

  console.log(`[Daemon] Eval framework: ${config.framework}`);

  const daemon = new VoxEvalAgentDaemon(config);

  // Detect aeval version before registration so it can be sent as metadata
  if (config.framework === 'aeval') {
    const ver = await daemon.detectAevalVersion();
    const aevalDataCommit = process.env.AEVAL_DATA_COMMIT || 'unknown';
    const aevalDataDate = process.env.AEVAL_DATA_DATE || 'unknown';
    console.log(`[Daemon] Detected aeval version: ${ver}, data: ${aevalDataCommit} (${aevalDataDate})`);
  }

  const registered = await daemon.register();
  if (!registered) {
    console.error('[Daemon] Failed to register, exiting');
    process.exit(1);
  }

  let shuttingDown = false;
  const shutdown = async () => { if (shuttingDown) return; shuttingDown = true; await daemon.stop(); process.exit(0); };
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });

  daemon.start();
}

main().catch((error) => {
  console.error('[Daemon] Fatal error:', error);
  process.exit(1);
});
