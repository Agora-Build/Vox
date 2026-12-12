// @ts-check
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_CLIP_SECONDS = 290;
export const VOX_JOB_PATH = "/api/vox-eval-sondad/jobs";
const PROFILE = "vox_naturalness";
const IDLE_DELAY_MS = 5000;
const MAX_BACKOFF_MS = 5 * 60_000;
const RENEW_INTERVAL_MS = 25_000;
const RENEW_RETRY_MS = 5000;
const JOB_TIMEOUT_MS = 60 * 60_000;

// ---------------------------------------------------------------------------
// Failure classes. Core counts a per-job failure toward the job's three
// attempts; an infrastructure failure releases the job without spending one.

/** Something about this job: its recording, its input, or the score for it. */
export class JobFailure extends Error {
  /** @param {string | undefined} reason one of Core's VOICE_FAILURE_REASONS @param {string} [message] */
  constructor(reason, message) {
    super(message ?? reason ?? "Scoring failed");
    this.name = "JobFailure";
    this.reason = reason;
  }
}

/** Something outside the job: Sonda or artifact storage unreachable, or this worker stopping. */
export class InfraFailure extends Error {
  /** @param {string} reason one of Core's VOICE_RELEASE_REASONS @param {string} [message] */
  constructor(reason, message) {
    super(message ?? reason);
    this.name = "InfraFailure";
    this.reason = reason;
  }
}

/** The claim's lease is gone (Core answered 409/401): there is nothing to report. */
export class LeaseLost extends Error {
  constructor(message = "Lease lost") {
    super(message);
    this.name = "LeaseLost";
  }
}

export class HttpError extends Error {
  /** @param {number} status */
  constructor(status) {
    super(`HTTP ${status}`);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * A log line for an error: its name and message, with any URL removed and the
 * length bounded. Request URLs never carry the worker token (it travels in the
 * Authorization header), and no request or response body is logged.
 * @param {unknown} error
 */
export function describeError(error) {
  const value = /** @type {{ name?: unknown; message?: unknown; cause?: { code?: unknown } } | null | undefined} */ (error);
  const name = typeof value?.name === "string" && value.name ? value.name : "Error";
  const message = String(value?.message ?? "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\s+/g, " ")
    .slice(0, 200);
  const code = typeof value?.cause?.code === "string" ? ` (${value.cause.code})` : "";
  return `${name}: ${message}${code}`;
}

// ---------------------------------------------------------------------------
// Service URLs

/** @param {string} value @param {string} name */
export function serviceUrl(value, name) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(`Invalid ${name}`);
  }
  return url;
}

/**
 * Loopback, RFC 1918, IPv4 link-local, IPv6 unique-local (fc00::/7) and
 * link-local (fe80::/10) addresses.
 * @param {string} address
 */
export function isPrivateAddress(address) {
  const host = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(host) !== 6) return false;
  if (host === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mapped) return isPrivateAddress(mapped[1]);
  const first = parseInt(host.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/**
 * SONDA_URL carries recordings of agent speech. Plain HTTP is accepted only to
 * a loopback or private-network address — the Sonda on this host or on its
 * private network; anything else needs HTTPS. A host name must resolve only to
 * such addresses.
 * @param {URL} url
 * @param {(host: string, options: { all: true }) => Promise<Array<{ address: string }>>} [lookup]
 */
export async function checkSondaUrl(url, lookup = dnsLookup) {
  if (url.protocol === "https:") return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const rule = "SONDA_URL must use HTTPS unless it points to a loopback or private-network address (RFC 1918, IPv6 unique-local or link-local)";
  let addresses;
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host, { all: true })).map((entry) => entry.address);
    } catch (error) {
      throw new Error(`${rule}; could not resolve ${host}: ${describeError(error)}`);
    }
  }
  const outside = addresses.filter((address) => !isPrivateAddress(address));
  if (!addresses.length || outside.length) {
    throw new Error(`${rule}; ${isIP(host) ? `${host} is a public address`
      : `${host} resolves to ${outside[0] ?? "no address"}`}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP

/**
 * @param {URL} base @param {string} path @param {RequestInit} options
 * @param {AbortSignal} signal @param {number} [timeout]
 */
async function request(base, path, options, signal, timeout = 30_000) {
  const response = await fetch(new URL(path, base), {
    ...options,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(response.status);
  }
  return response;
}

/**
 * Classify a failed Sonda call: unreachable, timed out, overloaded (5xx, 408,
 * 429) is an outage; any other HTTP refusal is about this job's audio.
 * @param {unknown} error
 */
function sondaError(error) {
  if (error instanceof JobFailure || error instanceof InfraFailure || error instanceof LeaseLost) return error;
  if (error instanceof HttpError && error.status < 500 && error.status !== 408 && error.status !== 429) {
    return new JobFailure("scorer-rejected", `Sonda refused the request: ${error.message}`);
  }
  return new InfraFailure("scorer-unavailable", `Sonda is unavailable: ${describeError(error)}`);
}

/**
 * Classify a failed recording download from Core.
 * @param {unknown} error
 */
function downloadError(error) {
  if (error instanceof JobFailure || error instanceof InfraFailure || error instanceof LeaseLost) return error;
  if (error instanceof HttpError) {
    if (error.status === 409 || error.status === 401) return new LeaseLost(`Recording download: ${error.message}`);
    if (error.status === 404) return new JobFailure("recording-unavailable", "Recording not found in artifact storage");
    if (error.status === 422) return new JobFailure("recording-mismatch", "Stored recording differs from aeval evidence");
    if (error.status < 500 && error.status !== 408 && error.status !== 429) {
      return new JobFailure("recording-unavailable", `Recording download refused: ${error.message}`);
    }
  }
  return new InfraFailure("storage-unavailable", `Recording download failed: ${describeError(error)}`);
}

// ---------------------------------------------------------------------------
// Claim validation (defense in depth: Core validates the same inputs)

const finite = (/** @type {unknown} */ value) => typeof value === "number" && Number.isFinite(value);

/**
 * Throws JobFailure("invalid-input") unless every recording names agent
 * channel 0 or 1 and every turn and span is finite, non-negative and ordered —
 * checked before any value reaches an FFmpeg argument or filter.
 * @param {any} claim
 */
export function validateClaim(claim) {
  const invalid = (/** @type {string} */ message) => new JobFailure("invalid-input", message);
  if (!Array.isArray(claim?.recordings) || !claim.recordings.length) throw invalid("Claim has no recordings");
  for (const recording of claim.recordings) {
    if (recording?.agentChannel !== 0 && recording?.agentChannel !== 1) throw invalid("Agent channel must be 0 or 1");
    if (!Number.isSafeInteger(recording.size) || recording.size <= 0) throw invalid("Invalid recording size");
    if (typeof recording.recordingId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(recording.recordingId)) {
      throw invalid("Invalid recording id");
    }
    if (!Array.isArray(recording.turns) || !recording.turns.length) throw invalid("Recording has no turns");
    for (const turn of recording.turns) {
      if (!finite(turn?.startS) || !finite(turn?.endS) || turn.startS < 0 || turn.endS <= turn.startS) {
        throw invalid("Turn times must be finite, non-negative and ordered");
      }
      for (const span of turn.spans ?? []) {
        if (!finite(span?.startS) || !finite(span?.endS) || span.startS < turn.startS || span.endS > turn.endS
          || span.endS <= span.startS) {
          throw invalid("Span times must be finite, ordered and inside their turn");
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Transport-independent pieces

/**
 * Sonda's naturalness score is on a 0-100 scale; Vox reports 0-10.
 * @param {number | null} score
 */
export function toTenPointScale(score) {
  if (score === null) return null;
  if (!finite(score) || score < 0 || score > 100) throw new JobFailure("invalid-score", "Sonda score is outside 0-100");
  return score / 10;
}

/**
 * Stream one recording from Core into `output`, checking its size and SHA-256
 * against the aeval evidence Core holds.
 * @param {URL} vox @param {string} jobPath
 * @param {{ size: number; recordingId: string }} recording
 * @param {string} output @param {Record<string, string>} headers @param {AbortSignal} signal
 */
export async function downloadRecording(vox, jobPath, recording, output, headers, signal) {
  try {
    const response = await request(vox, jobPath, { headers }, signal, 5 * 60_000);
    if (!response.body) throw new InfraFailure("storage-unavailable", "Recording download returned no data");
    const checksum = createHash("sha256");
    let bytes = 0;
    const hash = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > recording.size) return callback(new JobFailure("recording-mismatch", "Recording size changed"));
        checksum.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(/** @type {any} */ (response.body)), hash, createWriteStream(output, { mode: 0o600 }), { signal });
    if (bytes !== recording.size || `sha256:${checksum.digest("hex")}` !== recording.recordingId) {
      throw new JobFailure("recording-mismatch", "Recording differs from aeval evidence");
    }
  } catch (error) {
    if (signal.aborted) throw error;
    throw downloadError(error);
  }
}

/**
 * Renew the claim's lease, retrying once after `retryMs` on anything but a
 * definitive answer that the lease is gone (409, or 401 for a revoked token).
 * @param {URL} vox @param {string} path @param {Record<string, string>} headers
 * @param {AbortSignal} signal @param {number} [retryMs]
 */
export async function renewLease(vox, path, headers, signal, retryMs = RENEW_RETRY_MS) {
  const renew = () => request(vox, path, { method: "POST", headers }, signal, 10_000);
  try {
    await renew();
  } catch (error) {
    if (signal.aborted || (error instanceof HttpError && (error.status === 409 || error.status === 401))) throw error;
    await delay(retryMs, undefined, { signal, ref: false });
    await renew();
  }
}

// ---------------------------------------------------------------------------
// Per-turn Sonda evaluations (POST /v1/evaluations, then poll). Specific to
// the per-turn transport: readProfile, rateClip and rateTurn.

/** @param {URL} sonda @param {AbortSignal} signal */
async function readProfile(sonda, signal) {
  const response = await request(sonda, "/v1/profiles", {}, signal, 5000);
  const { profiles } = await response.json();
  const profile = Array.isArray(profiles) && profiles.find((entry) => entry?.id === PROFILE);
  if (typeof profile?.version !== "string" || !profile.version.trim()) {
    throw new Error(`Profile ${PROFILE} is unavailable`);
  }
  return /** @type {{ id: string; version: string }} */ (profile);
}

/**
 * Whether Sonda can score now, checked before claiming so an outage never
 * takes work from the queue. Resolves what scoring needs from Sonda (the
 * profile version); rejects with InfraFailure("scorer-unavailable").
 * @param {URL} sonda @param {AbortSignal} signal
 */
export async function sondaReady(sonda, signal) {
  try {
    return await readProfile(sonda, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new InfraFailure("scorer-unavailable", `Sonda is not ready: ${describeError(error)}`);
  }
}

/** @param {URL} sonda @param {string} profileVersion @param {string} clip @param {AbortSignal} signal */
async function rateClip(sonda, profileVersion, clip, signal) {
  try {
    const body = new FormData();
    body.set("file", await openAsBlob(clip, { type: "audio/wav" }), "agent.wav");
    const created = await request(sonda, `/v1/evaluations?profile=${PROFILE}`, { method: "POST", body }, signal);
    const { result_url: resultPath } = await created.json();
    if (typeof resultPath !== "string" || !/^\/v1\/evaluations\/[\w-]+$/.test(resultPath)) {
      throw new JobFailure("invalid-score", "Unexpected Sonda poll route");
    }
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      const response = await request(sonda, resultPath, {}, signal);
      const { status, report } = await response.json();
      if (status === "completed") {
        if (report?.profile_id !== PROFILE || report.profile_version !== profileVersion) {
          throw new JobFailure("profile-mismatch", "Unexpected Sonda profile in report");
        }
        const naturalness = report.overall?.perspectives?.naturalness;
        if (naturalness?.score === null) return { score: null, seconds: 0 };
        if (!finite(naturalness?.scored_duration_sec) || naturalness.scored_duration_sec <= 0) {
          throw new JobFailure("invalid-score", "Invalid Sonda naturalness result");
        }
        return { score: toTenPointScale(naturalness?.score), seconds: naturalness.scored_duration_sec };
      }
      if (status !== "queued" && status !== "running") throw new JobFailure("scorer-rejected", "Sonda could not score the clip");
      await delay(1500, undefined, { signal });
    }
    throw new InfraFailure("scorer-unavailable", "Sonda scoring timed out");
  } catch (error) {
    if (signal.aborted) throw error;
    throw sondaError(error);
  }
}

/**
 * @param {URL} sonda @param {string} profileVersion @param {string} source @param {0 | 1} channel
 * @param {{ startS: number; endS: number }} turn @param {string} clip @param {AbortSignal} signal
 */
async function rateTurn(sonda, profileVersion, source, channel, turn, clip, signal) {
  let weightedScore = 0;
  let ratedSeconds = 0;
  for (let start = turn.startS; start < turn.endS; start += MAX_CLIP_SECONDS) {
    const duration = Math.min(MAX_CLIP_SECONDS, turn.endS - start);
    try {
      await run("ffmpeg", [
        "-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file,pipe",
        "-ss", String(start), "-i", source, "-t", String(duration), "-map", "0:a:0",
        "-af", `pan=mono|c0=c${channel}`, "-ar", "16000", "-c:a", "pcm_s16le", clip,
      ], { env: { PATH: process.env.PATH }, signal, timeout: 60_000 });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new JobFailure("audio-unreadable", `FFmpeg could not cut the agent clip: ${describeError(error)}`);
    }
    const rating = await rateClip(sonda, profileVersion, clip, signal);
    if (rating.score !== null) {
      weightedScore += rating.score * rating.seconds;
      ratedSeconds += rating.seconds;
    }
  }
  return ratedSeconds ? Math.round(weightedScore / ratedSeconds * 100) / 100 : null;
}

// ---------------------------------------------------------------------------
// One claimed job

/**
 * Score one claim and report it: a completion, a per-job failure, or a release
 * for an infrastructure failure (including this worker stopping). Nothing is
 * reported once the lease is lost.
 * @param {{
 *   vox: URL; sonda: URL; auth: Record<string, string>; claim: any; stop: AbortSignal;
 *   profile: { version: string }; log?: (line: string) => void;
 *   renewIntervalMs?: number; renewRetryMs?: number;
 * }} options
 * @returns {Promise<{ outcome: "completed" | "failed" | "released" | "lease-lost"; reason?: string }>}
 */
export async function work({ vox, sonda, auth, claim, stop, profile, log = console.error,
  renewIntervalMs = RENEW_INTERVAL_MS, renewRetryMs = RENEW_RETRY_MS }) {
  const lease = new AbortController();
  const jobTimeout = AbortSignal.timeout(JOB_TIMEOUT_MS);
  const signal = AbortSignal.any([stop, lease.signal, jobTimeout]);
  const jobPath = `${VOX_JOB_PATH}/${claim.id}`;
  const headers = { ...auth, "X-Vox-Voice-Lease": claim.lease };
  let leaseLost = false;
  const heartbeat = (async () => {
    while (!signal.aborted) {
      await delay(renewIntervalMs, undefined, { signal, ref: false });
      await renewLease(vox, `${jobPath}/renew`, headers, signal, renewRetryMs);
    }
  })().catch((error) => {
    if (signal.aborted) return;
    leaseLost = true;
    log(`[vox-eval-sondad] Lease for result ${claim.id} lost: ${describeError(error)}`);
    lease.abort();
  });

  // Not tied to `stop`: a worker shutting down still releases its claim.
  const report = (/** @type {object} */ body) => request(vox, `${jobPath}/complete`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }, AbortSignal.timeout(15_000));
  let temp;
  try {
    temp = await mkdtemp(join(tmpdir(), "vox-naturalness-"));
    validateClaim(claim);
    const scores = [];
    for (const [index, recording] of claim.recordings.entries()) {
      const source = join(temp, "source");
      await downloadRecording(vox, `${jobPath}/recordings/${index}`, recording, source, headers, signal);
      const turns = [];
      for (const turn of recording.turns) {
        turns.push(await rateTurn(sonda, profile.version, source, recording.agentChannel, turn, join(temp, "turn.wav"), signal));
      }
      scores.push(turns);
    }
    signal.throwIfAborted();
    await report({ profileVersion: profile.version, scores }).catch((error) => {
      if (error instanceof HttpError && (error.status === 409 || error.status === 401)) throw new LeaseLost(`Completion: ${error.message}`);
      if (error instanceof HttpError && error.status === 400) throw new JobFailure("invalid-score", "Core refused the scores");
      throw error;
    });
    return { outcome: "completed" };
  } catch (error) {
    if (leaseLost || error instanceof LeaseLost) {
      if (!leaseLost) log(`[vox-eval-sondad] Lease for result ${claim.id} lost: ${describeError(error)}`);
      return { outcome: "lease-lost" };
    }
    const failure = stop.aborted ? new InfraFailure("worker-stopping")
      : jobTimeout.aborted ? new JobFailure(undefined, "Scoring exceeded the job time limit")
      : error instanceof InfraFailure || error instanceof JobFailure ? error
      : new JobFailure(undefined, describeError(error));
    const released = failure instanceof InfraFailure;
    log(`[vox-eval-sondad] Result ${claim.id} ${released ? "released" : "failed"} (${failure.reason ?? "unspecified"}): ${describeError(failure)}`);
    await report(released ? { released: true, reason: failure.reason } : { failed: true, reason: failure.reason })
      .catch((reportError) => log(`[vox-eval-sondad] Could not report result ${claim.id}: ${describeError(reportError)}`));
    return { outcome: released ? "released" : "failed", reason: failure.reason };
  } finally {
    lease.abort();
    await heartbeat;
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The polling loop

/**
 * One turn of the loop: claim only when Sonda is ready, score what was
 * claimed, and return how long to wait before the next turn. Sonda outages,
 * claim errors and released jobs back off exponentially up to five minutes.
 * @param {{
 *   vox: URL; sonda: URL; auth: Record<string, string>; stop: AbortSignal;
 *   state: { failures: number; sondaReady?: boolean }; log?: (line: string) => void;
 *   ready?: (sonda: URL, signal: AbortSignal) => Promise<{ version: string }>;
 *   renewIntervalMs?: number; renewRetryMs?: number;
 * }} options
 */
export async function poll({ vox, sonda, auth, stop, state, log = console.error, ready = sondaReady, ...timing }) {
  const backoff = () => Math.min(MAX_BACKOFF_MS, IDLE_DELAY_MS * 2 ** state.failures++);
  let profile;
  try {
    profile = await ready(sonda, stop);
  } catch (error) {
    if (stop.aborted) return 0;
    if (state.sondaReady !== false) log(`[vox-eval-sondad] Not claiming work: ${describeError(error)}`);
    state.sondaReady = false;
    return backoff();
  }
  if (state.sondaReady === false) log("[vox-eval-sondad] Sonda is ready; claiming work again");
  state.sondaReady = true;

  let claim;
  try {
    const response = await request(vox, `${VOX_JOB_PATH}/claim`, { method: "POST", headers: auth }, stop);
    if (response.status === 204) {
      state.failures = 0;
      return IDLE_DELAY_MS;
    }
    claim = await response.json();
  } catch (error) {
    if (stop.aborted) return 0;
    log(`[vox-eval-sondad] Claim failed: ${describeError(error)}`);
    return backoff();
  }
  if (!Number.isSafeInteger(claim?.id) || claim.id <= 0 || typeof claim.lease !== "string" || !/^[\w-]{1,64}$/.test(claim.lease)) {
    log("[vox-eval-sondad] Core returned a malformed claim");
    return backoff();
  }
  const { outcome } = await work({ vox, sonda, auth, claim, stop, profile, log, ...timing });
  if (outcome === "released") return backoff();
  state.failures = 0;
  return 0;
}

async function main() {
  const vox = serviceUrl(process.env.VOX_SERVER || "https://vox.agora.build", "VOX_SERVER");
  const sonda = serviceUrl(process.env.SONDA_URL || "http://127.0.0.1:8765", "SONDA_URL");
  const token = process.env.VOX_SONDAD_TOKEN;
  if (!token) throw new Error("VOX_SONDAD_TOKEN is required");
  if (vox.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(vox.hostname)) {
    throw new Error("VOX_SERVER must use HTTPS outside loopback");
  }
  await checkSondaUrl(sonda);
  const headers = { Authorization: `Bearer ${token}` };
  const stop = new AbortController();
  if (process.argv[2] === "--check" && process.argv.length === 3) {
    const response = await request(vox, `${VOX_JOB_PATH}/ready`, { headers }, stop.signal, 5000)
      .catch((error) => { throw new Error(`Core readiness check failed: ${describeError(error)}`); });
    if (response.status !== 204) throw new Error("Core did not return the scorer readiness response");
    await sondaReady(sonda, stop.signal)
      .catch((error) => { throw new Error(`Sonda readiness check failed: ${describeError(error)}`); });
    return;
  }
  if (process.argv.length > 2) throw new Error("Usage: sondad.mjs [--check]");
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const state = { failures: 0 };
  while (!stop.signal.aborted) {
    const wait = await poll({ vox, sonda, auth: headers, stop: stop.signal, state });
    if (wait) await delay(wait, undefined, { signal: stop.signal }).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[vox-eval-sondad] ${error instanceof Error ? error.message : describeError(error)}`);
    process.exitCode = 1;
  });
}
