import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_CLIP_SECONDS = 290;
const VOX_JOB_PATH = "/api/vox-eval-sondad/jobs";
const PROFILE = "vox_naturalness";

function serviceUrl(value, name) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(`Invalid ${name}`);
  }
  return url;
}

async function request(base, path, options, signal, timeout = 30_000) {
  const response = await fetch(new URL(path, base), {
    ...options,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  return response;
}

async function readProfile(sonda, signal) {
  const response = await request(sonda, "/v1/profiles", {}, signal, 5000);
  const { profiles } = await response.json();
  const profile = Array.isArray(profiles) && profiles.find((entry) => entry?.id === PROFILE);
  if (typeof profile?.version !== "string" || !profile.version.trim()) {
    throw new Error(`Profile ${PROFILE} is unavailable`);
  }
  return profile;
}

async function downloadRecording(vox, jobPath, recording, output, headers, signal) {
  const response = await request(vox, jobPath, { headers }, signal, 5 * 60_000);
  const checksum = createHash("sha256");
  let bytes = 0;
  const hash = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > recording.size) return callback(new Error("Recording size changed"));
      checksum.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), hash, createWriteStream(output, { mode: 0o600 }), { signal });
  if (bytes !== recording.size || `sha256:${checksum.digest("hex")}` !== recording.recordingId) {
    throw new Error("Recording differs from aeval evidence");
  }
}

async function rateClip(sonda, profileVersion, clip, signal) {
  const body = new FormData();
  body.set("file", await openAsBlob(clip, { type: "audio/wav" }), "agent.wav");
  const created = await request(sonda, `/v1/evaluations?profile=${PROFILE}`, { method: "POST", body }, signal);
  const { result_url: resultPath } = await created.json();
  if (typeof resultPath !== "string" || !/^\/v1\/evaluations\/[\w-]+$/.test(resultPath)) {
    throw new Error("Unexpected Sonda poll route");
  }
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const response = await request(sonda, resultPath, {}, signal);
    const { status, report } = await response.json();
    if (status === "completed") {
      if (report?.profile_id !== PROFILE || report.profile_version !== profileVersion) {
        throw new Error("Unexpected Sonda profile in report");
      }
      const naturalness = report.overall?.perspectives?.naturalness;
      if (naturalness?.score === null) return { score: null, seconds: 0 };
      if (!Number.isFinite(naturalness?.score) || naturalness.score < 0 || naturalness.score > 100
        || !Number.isFinite(naturalness.scored_duration_sec) || naturalness.scored_duration_sec <= 0) {
        throw new Error("Invalid Sonda naturalness result");
      }
      return { score: naturalness.score / 10, seconds: naturalness.scored_duration_sec };
    }
    if (status !== "queued" && status !== "running") throw new Error("Sonda could not score the clip");
    await delay(1500, undefined, { signal });
  }
  throw new Error("Sonda scoring timed out");
}

async function rateTurn(sonda, profileVersion, source, channel, turn, clip, signal) {
  let weightedScore = 0;
  let ratedSeconds = 0;
  for (let start = turn.startS; start < turn.endS; start += MAX_CLIP_SECONDS) {
    const duration = Math.min(MAX_CLIP_SECONDS, turn.endS - start);
    await run("ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file,pipe",
      "-ss", String(start), "-i", source, "-t", String(duration), "-map", "0:a:0",
      "-af", `pan=mono|c0=c${channel}`, "-ar", "16000", "-c:a", "pcm_s16le", clip,
    ], { env: { PATH: process.env.PATH }, signal, timeout: 60_000 });
    const rating = await rateClip(sonda, profileVersion, clip, signal);
    if (rating.score !== null) {
      weightedScore += rating.score * rating.seconds;
      ratedSeconds += rating.seconds;
    }
  }
  return ratedSeconds ? Math.round(weightedScore / ratedSeconds * 100) / 100 : null;
}

async function work(vox, sonda, auth, claim, stop) {
  const lease = new AbortController();
  const signal = AbortSignal.any([stop, lease.signal, AbortSignal.timeout(60 * 60_000)]);
  const jobPath = `${VOX_JOB_PATH}/${claim.id}`;
  const headers = { ...auth, "X-Vox-Voice-Lease": claim.lease };
  const heartbeat = (async () => {
    while (!signal.aborted) {
      await delay(25_000, undefined, { signal, ref: false });
      await request(vox, `${jobPath}/renew`, { method: "POST", headers }, signal);
    }
  })().catch(() => lease.abort());

  const complete = (body) => request(vox, `${jobPath}/complete`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }, stop);
  let temp;
  try {
    temp = await mkdtemp(join(tmpdir(), "vox-naturalness-"));
    const profile = await readProfile(sonda, signal);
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
    if (!signal.aborted) await complete({ profileVersion: profile.version, scores });
  } catch {
    console.error(`[vox-eval-sondad] Scoring failed for result ${claim.id}`);
    if (!stop.aborted && !lease.signal.aborted) await complete({ failed: true }).catch(() => {});
  } finally {
    lease.abort();
    await heartbeat;
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const vox = serviceUrl(process.env.VOX_SERVER || "https://vox.agora.build", "VOX_SERVER");
  const sonda = serviceUrl(process.env.SONDA_URL || "http://127.0.0.1:8765", "SONDA_URL");
  const token = process.env.VOX_SONDAD_TOKEN;
  if (!token) throw new Error("VOX_SONDAD_TOKEN is required");
  if (vox.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(vox.hostname)) {
    throw new Error("VOX_SERVER must use HTTPS outside loopback");
  }
  const headers = { Authorization: `Bearer ${token}` };
  const stop = new AbortController();
  if (process.argv[2] === "--check" && process.argv.length === 3) {
    const response = await request(vox, `${VOX_JOB_PATH}/ready`, { headers }, stop.signal, 5000)
      .catch((error) => { throw new Error(`Core readiness check failed: ${error.message}`); });
    if (response.status !== 204) throw new Error("Core did not return the scorer readiness response");
    await readProfile(sonda, stop.signal)
      .catch((error) => { throw new Error(`Sonda readiness check failed: ${error.message}`); });
    return;
  }
  if (process.argv.length > 2) throw new Error("Usage: sondad.mjs [--check]");
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  while (!stop.signal.aborted) {
    try {
      const response = await request(vox, `${VOX_JOB_PATH}/claim`, { method: "POST", headers }, stop.signal);
      if (response.status !== 204) {
        await work(vox, sonda, headers, await response.json(), stop.signal);
        continue;
      }
    } catch (error) {
      if (!stop.signal.aborted) console.error(`[vox-eval-sondad] Claim failed: ${error.message}`);
    }
    await delay(5000, undefined, { signal: stop.signal }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[vox-eval-sondad] ${error.message}`);
  process.exitCode = 1;
});
