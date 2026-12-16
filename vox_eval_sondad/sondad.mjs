// @ts-check
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
export const VOX_JOB_PATH = "/api/vox-eval-sondad/jobs";
/** Where the worker tells Core its scorer is unavailable (it claims nothing meanwhile). */
export const STATUS_PATH = "/api/vox-eval-sondad/status";
/**
 * How often the worker reports an unavailable Sonda to Core: well within
 * Core's 60 s contact window (POST_EVAL_ONLINE_SECONDS), so one lost report
 * doesn't make it look offline.
 */
export const STATUS_INTERVAL_MS = 20_000;
/** The longest reason the worker sends; Core stores at most this many characters. */
export const STATUS_REASON_MAX = 200;
/**
 * The Docker HEALTHCHECK's file: the polling loop's last view of Sonda,
 * written after every readiness check and lease renewal. `--health` reads it,
 * so the health check makes no network call.
 */
export const HEALTH_FILE = join(tmpdir(), "vox-eval-sondad-health.json");
/**
 * After this long without an update the health file is stale: the loop is
 * stuck. Longer than the loop's widest normal gap, its five-minute backoff
 * plus one readiness check (a probe batch may take a minute); during a job,
 * lease renewals keep the file fresh.
 */
export const HEALTH_STALE_MS = 10 * 60_000;

// Sonda's batch UTMOS endpoint (Agora-Build/Sonda, src/acoustic_batch.rs and
// src/main.rs score_utmos_batch). Scores from it are not comparable with the
// per-turn evaluation path this worker used before, hence a new scorer id.
export const SCORER_ID = "sonda-utmos-batch-v1";
/** SONDA_VERSION, when the deployment sets it (for example the Sonda image digest), is stored with the scores. */
export const SONDA_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const BATCH_PATH = "/v1/acoustics/utmos/batch";
/** The response contract this worker reads (acoustic_batch.rs `score`, speech.rs UTMOS_MODEL). */
const BATCH_SCHEMA = "1.0";
const BATCH_MODEL = "UTMOS22 Strong";
/** The worker sends the agent channel as 16 kHz mono, Sonda's speech rate (audio.rs SPEECH_RATE), so Sonda does not resample. */
export const SPEECH_RATE = 16_000;
/** A recording may last at most 300 s, counted in decoded frames; exactly 300 s is accepted (audio.rs MAX_SECONDS, decode). */
export const MAX_BATCH_FRAMES = 300 * SPEECH_RATE;
/** Sonda refuses a batch of more than 512 acoustic windows (acoustic_batch.rs MAX_WINDOWS); plan with headroom. */
const PLANNED_WINDOWS = 500;
/**
 * The batch is synchronous: Sonda answers when UTMOS has run. The floor covers
 * decoding (Sonda's own FFmpeg limits are 15 s + 45 s), its two nvidia-smi
 * checks and loading utmos.pt; each second of speech adds one second, enough
 * for UTMOS on the CPU when Sonda cannot take the GPU. A request holds at most
 * 300 s of audio, so the ceiling (floor + 300 s) only guards against a hang.
 */
const BATCH_TIMEOUT_FLOOR_MS = 60_000;
const BATCH_TIMEOUT_PER_SPEECH_SECOND_MS = 1000;
const BATCH_TIMEOUT_CEILING_MS = 6 * 60_000;
/**
 * The demuxers FFmpeg may use on a downloaded recording: those behind the
 * audio extensions Core queues for scoring (server/artifact-preview.ts
 * previewArtifact: wav, flac, mp3, ogg, mp4/m4a, webm, aac). FFmpeg picks a
 * demuxer by probing the content, not the name, so without this list a
 * recording would be read as any container FFmpeg knows, including
 * playlists (concat, HLS) that open other files.
 */
export const FFMPEG_DEMUXERS = "wav,flac,mp3,ogg,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aac";
const IDLE_DELAY_MS = 5000;
const MAX_BACKOFF_MS = 5 * 60_000;
const RENEW_INTERVAL_MS = 25_000;
const RENEW_RETRY_MS = 5000;
/** A completion Core did not answer (network error or 5xx) is sent once more after this pause. */
const COMPLETE_RETRY_MS = 2000;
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

/** Something outside the job: Sonda, artifact storage or Core unreachable, or this worker stopping. */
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
  /** @param {number} status @param {string} [detail] the service's own explanation, bounded */
  constructor(status, detail) {
    super(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
    this.name = "HttpError";
    this.status = status;
    this.detail = detail;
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
 * Classify a failed batch request. Unreachable, timed out, busy (503: its one
 * batch slot is taken) or any other 5xx, 408 and 429 are outages, and so is a
 * Sonda without the batch route (404/405: an older build). Any other refusal
 * (422 invalid input, 400 a malformed request, 413 too large) is about this
 * job's audio or spans; the message carries Sonda's own `detail`.
 * @param {unknown} error
 */
function sondaError(error) {
  if (error instanceof JobFailure || error instanceof InfraFailure || error instanceof LeaseLost) return error;
  if (error instanceof HttpError) {
    if (error.status === 404 || error.status === 405) {
      return new InfraFailure("scorer-unavailable", `Sonda has no UTMOS batch endpoint (${error.message})`);
    }
    if (error.status === 503) return new InfraFailure("scorer-unavailable", `Sonda's batch slot is busy (${error.message})`);
    if (error.status < 500 && error.status !== 408 && error.status !== 429) {
      return new JobFailure("scorer-rejected", `Sonda refused the batch: ${error.message}`);
    }
  }
  return new InfraFailure("scorer-unavailable", `Sonda is unavailable: ${describeError(error)}`);
}

/**
 * Classify a failed recording download from Core: 409/401 mean the lease is
 * gone; 404 (missing), 403 (the owner's own storage refused) and 422 (changed)
 * are this job's; 5xx (Core's storage unavailable), 408, 429 and network
 * errors are an outage.
 * @param {unknown} error
 */
function downloadError(error) {
  if (error instanceof JobFailure || error instanceof InfraFailure || error instanceof LeaseLost) return error;
  if (error instanceof HttpError) {
    if (error.status === 409 || error.status === 401) return new LeaseLost(`Recording download: ${error.message}`);
    if (error.status === 404) return new JobFailure("recording-unavailable", "Recording not found in artifact storage");
    if (error.status === 403) return new JobFailure("recording-unavailable", "The job owner's artifact storage refused the download");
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
 * channel 0 or 1 and every turn carries its agent speech spans, each finite,
 * non-negative, ordered and inside its turn — checked before any value
 * reaches an FFmpeg argument or a Sonda manifest.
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
      if (!Array.isArray(turn.spans)) throw invalid("Turn has no agent speech spans");
      for (const span of turn.spans) {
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
// Sonda batch UTMOS (POST /v1/acoustics/utmos/batch): one synchronous request
// per recording (per chunk of one, when it is longer than Sonda accepts) with
// the agent channel and each turn's speech spans.

/** @typedef {{ startS: number; endS: number }} Span */
/** @typedef {{ index: number; spans: Array<{ start_s: number; end_s: number }>; seconds: number }} BatchTurn */
/** @typedef {{ startFrame: number; endFrame: number; turns: BatchTurn[] }} Batch */

/** Whether a span rounds to no samples: Sonda drops such windows (acoustic_batch.rs into_windows), the worker drops such spans. */
const noSamples = (/** @type {number} */ startS, /** @type {number} */ endS) =>
  Math.round(startS * SPEECH_RATE) === Math.round(endS * SPEECH_RATE);

/**
 * How many acoustic windows Sonda makes of one merged span (turns.rs
 * acoustic_windows): one up to 15 s, else ceil(duration / 8) windows of 8 s.
 * An upper bound, since Sonda also drops windows without samples.
 * @param {number} startS @param {number} endS
 */
export function windowCount(startS, endS) {
  const duration = Math.round((endS - startS) * 1e6) / 1e6;
  return duration <= 15 ? 1 : Math.ceil(duration / 8);
}

/** Sorted spans with touching or overlapping ones merged, as Sonda merges them within a turn. @param {Span[]} spans */
function mergeSpans(spans) {
  /** @type {Span[]} */
  const merged = [];
  for (const span of [...spans].sort((a, b) => a.startS - b.startS)) {
    const last = merged[merged.length - 1];
    if (last && span.startS <= last.endS) last.endS = Math.max(last.endS, span.endS);
    else merged.push({ startS: span.startS, endS: span.endS });
  }
  return merged;
}

/** Intervals merged only where they strictly overlap, so a shared endpoint stays a valid cut. @param {Span[]} intervals */
function strictUnion(intervals) {
  /** @type {Span[]} */
  const union = [];
  for (const interval of [...intervals].sort((a, b) => a.startS - b.startS)) {
    const last = union[union.length - 1];
    if (last && interval.startS < last.endS) last.endS = Math.max(last.endS, interval.endS);
    else union.push({ startS: interval.startS, endS: interval.endS });
  }
  return union;
}

/** Whether `t` lies strictly inside one of the union's intervals. @param {Span[]} union @param {number} t */
function strictlyInside(union, t) {
  let low = 0;
  let high = union.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (union[middle].endS <= t) low = middle + 1;
    else if (union[middle].startS >= t) high = middle - 1;
    else return true;
  }
  return false;
}

/**
 * Plan the batch requests for one recording of `totalFrames` 16 kHz frames.
 * Each turn's spans are clamped to the recording, merged as Sonda merges them,
 * and dropped when nothing (or no sample) is left; a turn with no span left is
 * not sent and scores null. A recording within Sonda's limits (300 s and 512
 * windows per request) is one request carrying the spans as they are. A longer
 * one is cut into chunks within the limits, each cut placed where it splits no
 * turn if possible, else between two spans of one turn, else through a span.
 * A cut chunk starts at its first span and ends at its last one.
 * Every span sent is re-based to its chunk's start; a turn split across chunks
 * appears in each, with the seconds of speech it was sent there.
 * @param {Array<{ spans: Span[] }>} turns @param {number} totalFrames
 * @returns {Batch[]}
 */
export function planBatches(turns, totalFrames) {
  const totalS = totalFrames / SPEECH_RATE;
  /** @type {Array<Span & { index: number }>} */
  const pieces = [];
  /** @type {Span[]} */
  const envelopes = [];
  turns.forEach((turn, index) => {
    const spans = mergeSpans(turn.spans
      .map((span) => ({ startS: Math.max(0, span.startS), endS: Math.min(totalS, span.endS) }))
      .filter((span) => span.startS < span.endS))
      .filter((span) => !noSamples(span.startS, span.endS));
    for (const span of spans) pieces.push({ index, ...span });
    if (spans.length) envelopes.push({ startS: spans[0].startS, endS: Math.max(...spans.map((span) => span.endS)) });
  });
  pieces.sort((a, b) => a.startS - b.startS || a.endS - b.endS);
  const turnUnion = strictUnion(envelopes);
  const spanUnion = strictUnion(pieces);
  const boundaries = [...new Set(pieces.flatMap((piece) => [piece.startS, piece.endS]))].sort((a, b) => a - b);

  /** The pieces clipped to [startFrame, endFrame], re-based to its start, grouped by turn in claim order. */
  const clip = (/** @type {typeof pieces} */ list, /** @type {number} */ startFrame, /** @type {number} */ endFrame) => {
    const fromS = startFrame / SPEECH_RATE;
    // Sonda's own duration of the chunk (frames / rate), which every span end must not pass.
    const durationS = (endFrame - startFrame) / SPEECH_RATE;
    /** @type {Map<number, BatchTurn>} */
    const byTurn = new Map();
    for (const piece of list) {
      const startS = Math.max(piece.startS - fromS, 0);
      const endS = Math.min(piece.endS - fromS, durationS);
      if (!(startS < endS) || noSamples(startS, endS)) continue;
      const turn = byTurn.get(piece.index) ?? { index: piece.index, spans: [], seconds: 0 };
      turn.spans.push({ start_s: startS, end_s: endS });
      turn.seconds += endS - startS;
      byTurn.set(piece.index, turn);
    }
    return [...byTurn.values()].sort((a, b) => a.index - b.index);
  };
  const windowsIn = (/** @type {BatchTurn[]} */ batchTurns) =>
    batchTurns.reduce((total, turn) => total + turn.spans.reduce((sum, span) => sum + windowCount(span.start_s, span.end_s), 0), 0);

  /** @type {Batch[]} */
  const batches = [];
  const add = (/** @type {number} */ startFrame, /** @type {number} */ endFrame, /** @type {typeof pieces} */ list) => {
    const batchTurns = clip(list, startFrame, endFrame);
    if (batchTurns.length) batches.push({ startFrame, endFrame, turns: batchTurns });
  };
  let cursor = 0;
  for (;;) {
    const cursorS = cursor / SPEECH_RATE;
    const remaining = pieces.filter((piece) => piece.endS > cursorS
      && !noSamples(Math.max(piece.startS, cursorS) - cursorS, piece.endS - cursorS));
    if (!remaining.length) break;
    // Everything left fits one request: send the rest of the recording as it is.
    if (totalFrames - cursor <= MAX_BATCH_FRAMES && windowsIn(clip(remaining, cursor, totalFrames)) <= PLANNED_WINDOWS) {
      add(cursor, totalFrames, remaining);
      break;
    }
    const start = Math.max(cursor, Math.floor(remaining[0].startS * SPEECH_RATE));
    const startS = start / SPEECH_RATE;
    const limit = Math.min(totalFrames, start + MAX_BATCH_FRAMES);
    const limitS = limit / SPEECH_RATE;
    // The window budget ends where the first piece that would exceed it starts.
    let budgetS = limitS;
    let windows = 0;
    for (const piece of remaining) {
      const fromS = Math.max(piece.startS, startS);
      if (fromS >= limitS) break;
      const toS = Math.min(piece.endS, limitS);
      if (noSamples(fromS - startS, toS - startS)) continue;
      windows += windowCount(fromS - startS, toS - startS);
      if (windows > PLANNED_WINDOWS) {
        budgetS = fromS;
        break;
      }
    }
    if (windows <= PLANNED_WINDOWS && remaining.every((piece) => piece.endS <= limitS)) {
      const lastS = Math.max(...remaining.map((piece) => piece.endS));
      add(start, totalFrames <= limit ? totalFrames : Math.min(limit, Math.ceil(lastS * SPEECH_RATE)), remaining);
      break;
    }
    let cut;
    for (const union of [turnUnion, spanUnion]) {
      for (let i = boundaries.length - 1; i >= 0 && cut === undefined; i--) {
        const t = boundaries[i];
        if (t > budgetS) continue;
        if (Math.round(t * SPEECH_RATE) <= start) break;
        if (!strictlyInside(union, t)) cut = t;
      }
      if (cut !== undefined) break;
    }
    const end = Math.min(limit, Math.max(start + 1, Math.round((cut ?? budgetS) * SPEECH_RATE)));
    // The chunk ends where the last span it carries ends, not at the cut: the
    // silence up to the next turn is not uploaded. add() clips the spans to
    // the shortened chunk, so none passes its frames / rate.
    const sentEndS = Math.max(0, ...clip(remaining, start, end).flatMap((turn) => turn.spans.map((span) => span.end_s)));
    add(start, Math.min(end, Math.max(start + 1, start + Math.ceil(sentEndS * SPEECH_RATE))), remaining);
    cursor = end;
  }
  return batches;
}

/** A 16-bit mono 16 kHz WAV header for `frames` frames. @param {number} frames */
export function wavHeader(frames) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + frames * 2, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SPEECH_RATE, 24);
  header.writeUInt32LE(SPEECH_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(frames * 2, 40);
  return header;
}

/** One chunk of the extracted agent audio as a WAV upload. @param {import("node:fs/promises").FileHandle} file @param {number} startFrame @param {number} endFrame */
async function readWav(file, startFrame, endFrame) {
  const data = Buffer.alloc((endFrame - startFrame) * 2);
  for (let offset = 0; offset < data.length;) {
    const { bytesRead } = await file.read(data, offset, data.length - offset, startFrame * 2 + offset);
    if (!bytesRead) throw new JobFailure("audio-unreadable", "Agent audio ended early");
    offset += bytesRead;
  }
  return new Blob([wavHeader(endFrame - startFrame), data], { type: "audio/wav" });
}

/** The request timeout for a batch with this many seconds of speech (see BATCH_TIMEOUT_FLOOR_MS). @param {number} speechSeconds */
export function batchTimeoutMs(speechSeconds) {
  return Math.min(BATCH_TIMEOUT_CEILING_MS, BATCH_TIMEOUT_FLOOR_MS + Math.ceil(speechSeconds) * BATCH_TIMEOUT_PER_SPEECH_SECOND_MS);
}

/** Sonda's error `detail`, read from at most 4 KiB of the body, without control characters and bounded. @param {Response} response */
async function errorDetail(response) {
  try {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks = [];
    let size = 0;
    for (let next = await reader.read(); !next.done && size < 4096; next = await reader.read()) {
      chunks.push(next.value);
      size += next.value.length;
    }
    await reader.cancel();
    const detail = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.detail;
    return typeof detail === "string" ? detail.replace(/\p{Cc}+/gu, " ").slice(0, 160) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * POST one batch: the WAV in `file` (Sonda requires a file name) and the
 * manifest, whose keys Sonda checks strictly (deny_unknown_fields).
 * @param {URL} sonda @param {Blob} wav @param {object} manifest @param {AbortSignal} signal @param {number} timeoutMs
 */
async function postBatch(sonda, wav, manifest, signal, timeoutMs) {
  const body = new FormData();
  body.set("file", wav, "agent.wav");
  body.set("manifest", JSON.stringify(manifest));
  const response = await fetch(new URL(BATCH_PATH, sonda), {
    method: "POST", body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  if (!response.ok) throw new HttpError(response.status, await errorDetail(response));
  return response.json();
}

/** Whether a batch response has the contract this worker reads. @param {any} report */
function isBatchReport(report) {
  return report?.schema_version === BATCH_SCHEMA && report.model === BATCH_MODEL && report.agent_channel === 0
    && (report.device === null || report.device === "cuda" || report.device === "cpu")
    && typeof report.turns === "object" && report.turns !== null && !Array.isArray(report.turns);
}

/**
 * One turn's 0-10 score from a batch response, looked up by its id: null for
 * no speech, and for a turn Sonda left out or scored with anything but a
 * finite 0-100 naturalness_score — never a default (#217).
 * @param {Record<string, any>} turns @param {string} id
 */
export function turnScore(turns, id) {
  const entry = Object.hasOwn(turns, id) ? turns[id] : undefined;
  const score = entry?.naturalness_score;
  if (entry?.status !== "ok" || !finite(score) || score < 0 || score > 100) return null;
  return toTenPointScale(score);
}

/**
 * A turn's score from its parts (one per chunk it was sent in), weighted by the
 * seconds of speech sent in each; parts without a score carry no weight, and a
 * turn with no scored part is null.
 * @param {Array<{ score: number | null; seconds: number }>} parts
 */
export function combineParts(parts) {
  let weighted = 0;
  let seconds = 0;
  for (const part of parts) {
    if (part.score === null || !(part.seconds > 0)) continue;
    weighted += part.score * part.seconds;
    seconds += part.seconds;
  }
  return seconds ? Math.round(weighted / seconds * 1000) / 1000 : null;
}

/**
 * Send one planned batch. Turn ids are the turns' indexes in the claim: unique,
 * well under Sonda's 128-byte limit, and how the answer is mapped back.
 * @param {URL} sonda @param {Blob} wav @param {BatchTurn[]} turns @param {AbortSignal} signal
 * @param {(speechSeconds: number) => number} timeout
 */
async function scoreBatch(sonda, wav, turns, signal, timeout) {
  const manifest = {
    agent_channel: 0,
    turns: turns.map((turn) => ({ turn_id: turn.index, speech_spans: turn.spans })),
  };
  try {
    const report = await postBatch(sonda, wav, manifest, signal, timeout(turns.reduce((total, turn) => total + turn.seconds, 0)));
    if (!isBatchReport(report)) {
      throw new InfraFailure("scorer-unavailable", `Sonda's batch response is not schema ${BATCH_SCHEMA} from ${BATCH_MODEL}`);
    }
    return report;
  } catch (error) {
    if (signal.aborted) throw error;
    throw sondaError(error);
  }
}

/**
 * Score one downloaded recording: extract its agent channel as 16 kHz mono (no
 * user audio leaves the worker), send the planned batches and return one 0-10
 * score or null per claimed turn, in claim order.
 * @param {{
 *   sonda: URL; source: string; temp: string; signal: AbortSignal;
 *   recording: { agentChannel: 0 | 1; turns: Array<{ spans: Span[] }> };
 *   devices: Set<string>; stats: { unexpected: number };
 *   timeout: (speechSeconds: number) => number;
 * }} options
 */
async function scoreRecording({ sonda, source, temp, signal, recording, devices, stats, timeout }) {
  const pcm = join(temp, "agent.pcm");
  try {
    await run("ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-format_whitelist", FFMPEG_DEMUXERS, "-protocol_whitelist", "file,pipe",
      "-i", source, "-map", "0:a:0",
      "-af", `pan=mono|c0=c${recording.agentChannel}`, "-ar", String(SPEECH_RATE), "-f", "s16le", "-c:a", "pcm_s16le", pcm,
    ], { env: { PATH: process.env.PATH }, signal, timeout: 5 * 60_000 });
  } catch (error) {
    if (signal.aborted) throw error;
    // FFmpeg's first error line names the cause (for example a container not
    // on the demuxer list); the error's own message is mostly the command line.
    const stderr = String(/** @type {{ stderr?: unknown } | null} */ (error)?.stderr ?? "").split("\n").find((line) => line.trim());
    throw new JobFailure("audio-unreadable", `FFmpeg could not extract the agent channel: ${
      stderr ? describeError({ name: "FFmpeg", message: stderr }) : describeError(error)}`);
  }
  const totalFrames = Math.floor((await stat(pcm)).size / 2);
  if (!totalFrames) throw new JobFailure("audio-unreadable", "The recording has no audio on the agent channel");
  /** @type {Array<Array<{ score: number | null; seconds: number }>>} */
  const parts = recording.turns.map(() => []);
  const file = await open(pcm, "r");
  try {
    for (const batch of planBatches(recording.turns, totalFrames)) {
      const report = await scoreBatch(sonda, await readWav(file, batch.startFrame, batch.endFrame), batch.turns, signal, timeout);
      if (report.device) devices.add(report.device);
      for (const turn of batch.turns) {
        const id = String(turn.index);
        const score = turnScore(report.turns, id);
        if (score === null && report.turns[id]?.status !== "no_speech") stats.unexpected++;
        parts[turn.index].push({ score, seconds: turn.seconds });
      }
    }
  } finally {
    await file.close();
  }
  return parts.map(combineParts);
}

/**
 * The scorer behind a job's scores, stored with them: batch UTMOS through
 * Sonda, the response contract read, the device Sonda reported (null when it
 * ran no model, "mixed" when chunks differed) and SONDA_VERSION when set.
 * @param {Set<string>} devices @param {string} [sondaVersion]
 */
export function scorerFor(devices, sondaVersion) {
  const device = devices.size > 1 ? "mixed" : devices.size ? [...devices][0] : null;
  return { id: SCORER_ID, schemaVersion: BATCH_SCHEMA, model: BATCH_MODEL, device, ...(sondaVersion ? { sondaVersion } : {}) };
}

/** A one-second 220 Hz tone: the readiness probe's clip (digital silence is a degenerate UTMOS input). */
function probeClip() {
  const frames = SPEECH_RATE;
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) pcm.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 220 * i / SPEECH_RATE)), i * 2);
  return new Blob([wavHeader(frames), pcm], { type: "audio/wav" });
}

/**
 * Whether Sonda can score, checked before claiming so an outage never takes
 * work from the queue. Every check reads `/health`. With `probe` (at startup
 * and after an outage, not before every claim) it also requires the batch
 * route in this Sonda build's OpenAPI document and scores a one-second probe
 * clip, which loads utmos.pt: `/health` stays green when the model cannot
 * load. `busyIsReady` (the deploy check) accepts a 503 from the probe — the
 * route answered and its one slot is in use. Resolves the probe's device;
 * rejects with InfraFailure("scorer-unavailable").
 * @param {URL} sonda @param {AbortSignal} signal
 * @param {{ probe?: boolean; busyIsReady?: boolean }} [options]
 * @returns {Promise<{ device?: string | null }>}
 */
export async function sondaReady(sonda, signal, { probe = true, busyIsReady = false } = {}) {
  try {
    const health = await (await request(sonda, "/health", {}, signal, 5000)).json();
    if (health?.status !== "ok" || health.service !== "sonda") throw new Error("/health did not answer as Sonda");
    if (!probe) return {};
    const spec = await (await request(sonda, "/openapi.json", {}, signal, 5000)).json();
    if (!spec?.paths?.[BATCH_PATH]?.post) throw new Error("This Sonda build has no UTMOS batch endpoint");
    let report;
    try {
      report = await postBatch(sonda, probeClip(), {
        agent_channel: 0, turns: [{ turn_id: 0, speech_spans: [{ start_s: 0, end_s: 1 }] }],
      }, signal, BATCH_TIMEOUT_FLOOR_MS);
    } catch (error) {
      if (busyIsReady && error instanceof HttpError && error.status === 503) return {};
      throw error;
    }
    if (!isBatchReport(report)) throw new Error(`The probe batch response is not schema ${BATCH_SCHEMA} from ${BATCH_MODEL}`);
    if (turnScore(report.turns, "0") === null) throw new Error("The probe batch returned no UTMOS score");
    return { device: report.device };
  } catch (error) {
    if (signal.aborted) throw error;
    throw new InfraFailure("scorer-unavailable", `Sonda is not ready: ${describeError(error)}`);
  }
}

// ---------------------------------------------------------------------------
// One claimed job

/**
 * Score one claim and report it: a completion, a per-job failure, or a release
 * for an infrastructure failure (including this worker stopping). Nothing is
 * reported once the lease is lost.
 * @param {{
 *   vox: URL; sonda: URL; auth: Record<string, string>; claim: any; stop: AbortSignal;
 *   sondaVersion?: string; log?: (line: string) => void;
 *   renewIntervalMs?: number; renewRetryMs?: number; completeRetryMs?: number;
 *   batchTimeout?: (speechSeconds: number) => number; onRenew?: () => Promise<void> | void;
 * }} options `onRenew` runs after each renewed lease (the poll loop keeps the health file fresh with it)
 * @returns {Promise<{ outcome: "completed" | "failed" | "released" | "lease-lost"; reason?: string }>}
 */
export async function work({ vox, sonda, auth, claim, stop, sondaVersion, log = console.error,
  renewIntervalMs = RENEW_INTERVAL_MS, renewRetryMs = RENEW_RETRY_MS, completeRetryMs = COMPLETE_RETRY_MS,
  batchTimeout = batchTimeoutMs, onRenew }) {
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
      await onRenew?.();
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
  // The scores are sent once more after a network error or 5xx; when Core
  // still does not take them, that is Core's outage, not this job's, and the
  // job is released. A 409 on the second send can mean the first one landed.
  const complete = async (/** @type {object} */ body) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await report(body);
      } catch (error) {
        if (error instanceof HttpError && (error.status === 409 || error.status === 401)) {
          throw new LeaseLost(`Completion${attempt > 1 ? " retry (the first send may have landed)" : ""}: ${error.message}`);
        }
        if (error instanceof HttpError && error.status === 400) throw new JobFailure("invalid-score", "Core refused the scores");
        if (error instanceof HttpError && error.status < 500) throw error;
        if (attempt > 1) throw new InfraFailure("core-unavailable", `Core did not take the scores: ${describeError(error)}`);
        log(`[vox-eval-sondad] Result ${claim.id}: completion failed (${describeError(error)}); retrying once`);
        await delay(completeRetryMs);
      }
    }
  };
  let temp;
  try {
    temp = await mkdtemp(join(tmpdir(), "vox-naturalness-"));
    validateClaim(claim);
    const scores = [];
    /** @type {Set<string>} */
    const devices = new Set();
    const stats = { unexpected: 0 };
    for (const [index, recording] of claim.recordings.entries()) {
      const source = join(temp, "source");
      await downloadRecording(vox, `${jobPath}/recordings/${index}`, recording, source, headers, signal);
      scores.push(await scoreRecording({ sonda, source, temp, signal, recording, devices, stats, timeout: batchTimeout }));
    }
    signal.throwIfAborted();
    if (stats.unexpected) log(`[vox-eval-sondad] Result ${claim.id}: Sonda returned no valid score for ${stats.unexpected} turn part(s); they count as unrated`);
    if (devices.has("cpu")) log(`[vox-eval-sondad] Result ${claim.id}: Sonda ran UTMOS on the CPU, not CUDA`);
    await complete({ scorer: scorerFor(devices, sondaVersion), scores });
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
 * @typedef {{
 *   failures: number; sondaReady?: boolean; sondaVerified?: boolean;
 *   scorer?: { status: "ok" | "unavailable"; reason?: string; since: Date };
 *   reporter?: { timer?: ReturnType<typeof setTimeout>; sending: boolean; again: boolean };
 *   reportFailing?: boolean; healthFailing?: boolean;
 * }} LoopState The polling loop's state: its backoff, Sonda's readiness, and
 * the scorer status it reports to Core (`reporter`: the report timer) and
 * writes to the health file.
 */

/**
 * Write the health file `--health` reads: Sonda's state as the loop last saw
 * it and when. Replaced atomically; a failure is logged once and never stops
 * the worker (the file then goes stale, which reads as unhealthy).
 * @param {string | undefined} file @param {LoopState} state @param {(line: string) => void} log
 */
async function writeHealth(file, state, log) {
  if (!file || !state.scorer) return;
  const { status, reason, since } = state.scorer;
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({
      scorer: status, ...(reason ? { reason } : {}), since: since.toISOString(), updatedAt: new Date().toISOString(),
    }), { mode: 0o600 });
    await rename(temp, file);
    state.healthFailing = false;
  } catch (error) {
    if (!state.healthFailing) log(`[vox-eval-sondad] Could not write the health file: ${describeError(error)}`);
    state.healthFailing = true;
  }
}

/**
 * The Docker HEALTHCHECK (`sondad.mjs --health`), from the health file alone,
 * with no network call: healthy when the loop last found Sonda ready and wrote
 * the file within `staleMs`. Unhealthy when Sonda was unavailable (or busy) at
 * the last readiness check, and when the file is missing (no check yet),
 * unreadable or stale (the loop is stuck).
 * @param {string} [file] @param {number} [now] @param {number} [staleMs]
 * @returns {Promise<{ healthy: boolean; message: string }>}
 */
export async function checkHealth(file = HEALTH_FILE, now = Date.now(), staleMs = HEALTH_STALE_MS) {
  let health;
  try {
    health = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    const missing = /** @type {{ code?: unknown } | null} */ (error)?.code === "ENOENT";
    return { healthy: false, message: missing ? "No Sonda readiness check yet" : `Health file unreadable: ${describeError(error)}` };
  }
  const updated = Date.parse(health?.updatedAt);
  if (!Number.isFinite(updated) || (health.scorer !== "ok" && health.scorer !== "unavailable")) {
    return { healthy: false, message: "Health file unreadable" };
  }
  if (now - updated > staleMs) return { healthy: false, message: `Stale: the worker last checked Sonda at ${health.updatedAt}` };
  if (health.scorer !== "ok") {
    return { healthy: false, message: `Sonda unavailable since ${health.since}: ${String(health.reason ?? "no reason given")}` };
  }
  return { healthy: true, message: `Sonda ready (checked at ${health.updatedAt})` };
}

/**
 * Tell Core the scorer is unavailable, with the reason and since when. A
 * failure (Core down, or an older Core without the route) is logged once
 * until a report goes through.
 * @param {{ vox: URL; auth: Record<string, string>; stop: AbortSignal; state: LoopState; log: (line: string) => void }} options
 */
async function reportScorer({ vox, auth, stop, state, log }) {
  if (!state.scorer) return;
  const { status, reason, since } = state.scorer;
  try {
    await request(vox, STATUS_PATH, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ scorer: status, ...(reason ? { reason } : {}), since: since.toISOString() }),
    }, stop, 10_000);
    state.reportFailing = false;
  } catch (error) {
    if (stop.aborted) return;
    if (!state.reportFailing) log(`[vox-eval-sondad] Could not report the scorer's status to Core: ${describeError(error)}`);
    state.reportFailing = true;
  }
}

/**
 * Report the scorer's status to Core from a timer of its own while Sonda is
 * unavailable: at once, then every `intervalMs` until Sonda is ready again
 * (stopReports) or the worker stops. A worker whose Sonda is unavailable
 * claims nothing, so without these Core would stop hearing from it and show
 * it offline, like a dead worker. The timer runs beside the loop, so reports
 * keep coming while a readiness check waits on a hanging Sonda: `/health`,
 * the OpenAPI document and the probe batch can take 70 s between them, longer
 * than Core's contact window. One report at a time: the next is due
 * `intervalMs` after the previous one started and is sent only once that one
 * has finished. Called when an outage starts, which is reported at once (or
 * as soon as a report still in flight ends).
 * @param {{ vox: URL; auth: Record<string, string>; stop: AbortSignal; state: LoopState;
 *   log: (line: string) => void; intervalMs: number }} options
 */
function reportWhileUnavailable({ vox, auth, stop, state, log, intervalMs }) {
  if (!state.reporter) {
    state.reporter = { sending: false, again: false };
    stop.addEventListener("abort", () => stopReports(state), { once: true });
  }
  const reporter = state.reporter;
  clearTimeout(reporter.timer);
  reporter.timer = undefined;
  if (reporter.sending) {
    reporter.again = true;
    return;
  }
  const send = async () => {
    reporter.timer = undefined;
    reporter.again = false;
    if (stop.aborted || state.scorer?.status !== "unavailable") return;
    reporter.sending = true;
    const started = Date.now();
    await reportScorer({ vox, auth, stop, state, log });
    reporter.sending = false;
    if (stop.aborted || state.scorer?.status !== "unavailable") return;
    reporter.timer = setTimeout(send, reporter.again ? 0 : Math.max(0, started + intervalMs - Date.now()));
  };
  void send();
}

/**
 * Stop the reports (Sonda is ready again, or the worker stops). A report in
 * flight finishes; none follows it.
 * @param {LoopState} state
 */
function stopReports(state) {
  if (!state.reporter) return;
  clearTimeout(state.reporter.timer);
  state.reporter.timer = undefined;
  state.reporter.again = false;
}

/**
 * One turn of the loop: claim only when Sonda is ready, score what was
 * claimed, and return how long to wait before the next turn. Sonda outages
 * and claim errors back off exponentially up to five minutes; a released job
 * waits only the idle delay, so it never slows the jobs behind it.
 * Sonda's batch route and model are verified with a probe at startup and
 * again after Sonda was unavailable (`state.sondaVerified`); before other
 * claims only its `/health` is read. Each check's outcome is written to the
 * health file, and a change between ready and unavailable is logged once and
 * starts or stops the status reports to Core (reportWhileUnavailable).
 * @param {{
 *   vox: URL; sonda: URL; auth: Record<string, string>; stop: AbortSignal;
 *   state: LoopState; log?: (line: string) => void; healthFile?: string;
 *   ready?: (sonda: URL, signal: AbortSignal, options: { probe: boolean }) => Promise<{ device?: string | null }>;
 *   statusIntervalMs?: number; sondaVersion?: string; renewIntervalMs?: number; renewRetryMs?: number;
 *   batchTimeout?: (speechSeconds: number) => number;
 * }} options
 */
export async function poll({ vox, sonda, auth, stop, state, log = console.error, ready = sondaReady, healthFile,
  statusIntervalMs = STATUS_INTERVAL_MS, ...options }) {
  const backoff = () => Math.min(MAX_BACKOFF_MS, IDLE_DELAY_MS * 2 ** state.failures++);
  const probe = !state.sondaVerified;
  try {
    const { device } = await ready(sonda, stop, { probe });
    if (probe) {
      state.sondaVerified = true;
      if (device === "cpu") {
        log("[vox-eval-sondad] Sonda scored the probe on the CPU, not CUDA: check --gpus all --pid=host and 5 GiB free on GPU 0");
      }
    }
  } catch (error) {
    if (stop.aborted) return 0;
    // sondaReady's own message ("Sonda is not ready: ..."), bounded for Core.
    const reason = describeError(error).replace(/^InfraFailure: /, "").slice(0, STATUS_REASON_MAX);
    if (state.scorer?.status !== "unavailable") {
      log(`[vox-eval-sondad] Sonda is unavailable; not claiming work: ${reason}`);
      state.scorer = { status: "unavailable", reason, since: new Date() };
      reportWhileUnavailable({ vox, auth, stop, state, log, intervalMs: statusIntervalMs });
    } else {
      state.scorer.reason = reason;
    }
    state.sondaReady = false;
    state.sondaVerified = false;
    await writeHealth(healthFile, state, log);
    return backoff();
  }
  if (state.scorer?.status === "unavailable") {
    log(`[vox-eval-sondad] Sonda is ready again (unavailable since ${state.scorer.since.toISOString()}); claiming work`);
    stopReports(state);
  }
  if (state.scorer?.status !== "ok") state.scorer = { status: "ok", since: new Date() };
  state.sondaReady = true;
  await writeHealth(healthFile, state, log);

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
  const { outcome, reason } = await work({ vox, sonda, auth, claim, stop, log, ...options,
    onRenew: () => writeHealth(healthFile, state, log) });
  if (outcome === "released") {
    // A fixed pause, never the global backoff: Core holds the released job
    // back itself, so other jobs in the queue are taken at the normal pace.
    // A Sonda outage is caught by the readiness check (and its backoff)
    // before the next claim.
    if (reason === "scorer-unavailable") state.sondaVerified = false;
    return IDLE_DELAY_MS;
  }
  state.failures = 0;
  return 0;
}

async function main() {
  // The Docker HEALTHCHECK: the health file only, before any setting is read
  // or any address resolved.
  if (process.argv[2] === "--health" && process.argv.length === 3) {
    const { healthy, message } = await checkHealth();
    console.log(`[vox-eval-sondad] ${message}`);
    process.exitCode = healthy ? 0 : 1;
    return;
  }
  const vox = serviceUrl(process.env.VOX_SERVER || "https://vox.agora.build", "VOX_SERVER");
  const sonda = serviceUrl(process.env.SONDA_URL || "http://127.0.0.1:8765", "SONDA_URL");
  const token = process.env.VOX_SONDAD_TOKEN;
  if (!token) throw new Error("VOX_SONDAD_TOKEN is required");
  if (vox.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(vox.hostname)) {
    throw new Error("VOX_SERVER must use HTTPS outside loopback");
  }
  await checkSondaUrl(sonda);
  const sondaVersion = process.env.SONDA_VERSION || undefined;
  if (sondaVersion && !SONDA_VERSION_PATTERN.test(sondaVersion)) {
    throw new Error("SONDA_VERSION must be an image reference, tag or version (letters, digits and . _ : / @ + -, up to 200)");
  }
  const headers = { Authorization: `Bearer ${token}` };
  const stop = new AbortController();
  if (process.argv[2] === "--check" && process.argv.length === 3) {
    const response = await request(vox, `${VOX_JOB_PATH}/ready`, { headers }, stop.signal, 5000)
      .catch((error) => { throw new Error(`Core readiness check failed: ${describeError(error)}`); });
    if (response.status !== 204) throw new Error("Core did not return the scorer readiness response");
    await sondaReady(sonda, stop.signal, { probe: true, busyIsReady: true })
      .catch((error) => { throw new Error(`Sonda readiness check failed: ${describeError(error)}`); });
    return;
  }
  if (process.argv.length > 2) throw new Error("Usage: sondad.mjs [--check | --health]");
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  /** @type {LoopState} */
  const state = { failures: 0 };
  while (!stop.signal.aborted) {
    const wait = await poll({ vox, sonda, auth: headers, stop: stop.signal, state, sondaVersion, healthFile: HEALTH_FILE });
    await delay(wait, undefined, { signal: stop.signal }).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[vox-eval-sondad] ${error instanceof Error ? error.message : describeError(error)}`);
    process.exitCode = 1;
  });
}
