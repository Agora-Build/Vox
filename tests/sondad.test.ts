import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { postEvalWorkerStatusSchema } from "../shared/post-eval";
import {
  BATCH_PATH, batchTimeoutMs, checkHealth, checkSondaUrl, combineParts, describeError, downloadRecording, HEALTH_FILE,
  HEALTH_STALE_MS, InfraFailure, isPrivateAddress, JobFailure, MAX_BATCH_FRAMES, planBatches, poll, renewLease,
  SCORER_ID, scorerFor, sondaReady, SPEECH_RATE, STATUS_PATH, toTenPointScale, turnScore, validateClaim, windowCount, work,
} from "../vox_eval_sondad/sondad.mjs";

/**
 * vox-eval-sondad (vox_eval_sondad/sondad.mjs) against stub Core and Sonda
 * HTTP servers: the SONDA_URL rule, claim validation, the 0-100 → 0-10 scale,
 * the recording download and its hash check, lease renewal, and the
 * infrastructure / per-job / lease-lost reports; and Sonda's batch UTMOS
 * contract (Sonda src/acoustic_batch.rs, src/main.rs score_utmos_batch) —
 * the request (agent channel only, turn indexes as ids, clamped and merged
 * spans), chunking past 300 s and 512 windows, mapping results by id, the
 * readiness probe, and how each Sonda answer is classified.
 */

type Handler = (req: IncomingMessage, res: ServerResponse, body: string, raw: Buffer) => void | Promise<void>;
interface Call { method: string; path: string; headers: IncomingMessage["headers"]; body: string; raw: Buffer }
interface Stub { url: URL; calls: Call[]; routes: Map<string, Handler>; server: Server }

async function stub(): Promise<Stub> {
  const calls: Stub["calls"] = [];
  const routes = new Map<string, Handler>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const body = raw.toString();
    const path = new URL(req.url!, "http://stub").pathname;
    calls.push({ method: req.method!, path, headers: req.headers, body, raw });
    const handler = routes.get(`${req.method} ${path}`);
    if (!handler) { res.statusCode = 404; res.end(); return; }
    await handler(req, res, body, raw);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), calls, routes, server };
}
const status = (code: number): Handler => (_req, res) => { res.statusCode = code; res.end(); };
const bytes = Buffer.from("RIFF-agent-recording");
const recordingId = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const lease = "6f0c8a1e-4c55-4f0c-9d55-3f1f3f9d2a11";
const claim = (overrides: Record<string, unknown> = {}) => ({
  id: 41, lease,
  recordings: [{ name: "recordings/a.wav", size: bytes.length, recordingId, agentChannel: 1,
    turns: [{ id: "t0", startS: 1, endS: 3, spans: [{ startS: 1, endS: 2 }, { startS: 2.5, endS: 3 }] }], ...overrides }],
});

describe("SONDA_URL rule", () => {
  it("classifies loopback, RFC 1918, link-local and IPv6 unique-local addresses as private", () => {
    for (const address of ["127.0.0.1", "10.2.3.4", "172.16.0.1", "172.31.255.255", "192.168.1.20", "169.254.10.1",
      "::1", "[::1]", "fd12:3456::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.0.1", "100.64.0.1", "0.0.0.0",
      "2001:db8::1", "fec0::1", "::ffff:8.8.8.8", "sonda.internal"]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it("allows HTTP only to private addresses, and HTTPS to any host", async () => {
    const never = async () => { throw new Error("no lookup expected"); };
    for (const url of ["https://sonda.example.com", "https://8.8.8.8", "http://127.0.0.1:8765", "http://10.0.0.7:8765",
      "http://[fd00::7]:8765", "http://[fe80::1]:8765"]) {
      await expect(checkSondaUrl(new URL(url), never), url).resolves.toBeUndefined();
    }
    for (const url of ["http://8.8.8.8:8765", "http://172.32.0.1", "http://[2001:db8::1]:8765"]) {
      await expect(checkSondaUrl(new URL(url), never), url).rejects.toThrow(/SONDA_URL must use HTTPS/);
    }
  });

  it("resolves host names and requires every address to be private", async () => {
    const resolves = (...addresses: string[]) => async () => addresses.map((address) => ({ address }));
    await expect(checkSondaUrl(new URL("http://sonda:8765"), resolves("172.18.0.3"))).resolves.toBeUndefined();
    await expect(checkSondaUrl(new URL("http://localhost:8765"), resolves("127.0.0.1", "::1"))).resolves.toBeUndefined();
    await expect(checkSondaUrl(new URL("http://sonda:8765"), resolves("172.18.0.3", "203.0.113.9")))
      .rejects.toThrow(/sonda resolves to 203\.0\.113\.9/);
    await expect(checkSondaUrl(new URL("http://sonda:8765"), resolves())).rejects.toThrow(/no address/);
    await expect(checkSondaUrl(new URL("http://sonda:8765"), async () => { throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); }))
      .rejects.toThrow(/could not resolve sonda/);
  });

  it("fails closed at startup with a clear message", async () => {
    const result = await promisify(execFile)(process.execPath, ["vox_eval_sondad/sondad.mjs"], {
      env: { PATH: process.env.PATH, SONDA_URL: "http://8.8.8.8:8765", VOX_SERVER: "http://127.0.0.1:9", VOX_SONDAD_TOKEN: "pe_test" },
      timeout: 10_000,
    }).then(() => ({ code: 0, stderr: "" }), (error) => ({ code: error.code, stderr: String(error.stderr) }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("SONDA_URL must use HTTPS unless it points to a loopback or private-network address");
  });
});

describe("claim validation and scale", () => {
  it("accepts a well-formed claim and rejects channels and times FFmpeg must never see", () => {
    expect(() => validateClaim(claim())).not.toThrow();
    const bad: Array<Record<string, unknown>> = [
      { agentChannel: 2 }, { agentChannel: "1" }, { agentChannel: -1 }, { agentChannel: undefined },
      { turns: [] },
      { turns: [{ id: "t", startS: -1, endS: 2 }] },
      { turns: [{ id: "t", startS: 2, endS: 2 }] },
      { turns: [{ id: "t", startS: 3, endS: 2 }] },
      { turns: [{ id: "t", startS: 1, endS: Infinity }] },
      { turns: [{ id: "t", startS: Number.NaN, endS: 2 }] },
      { turns: [{ id: "t", startS: "1", endS: 2 }] },
      { turns: [{ id: "t", startS: 1, endS: 3, spans: [{ startS: 0.5, endS: 2 }] }] },
      { turns: [{ id: "t", startS: 1, endS: 3, spans: [{ startS: 2, endS: 1.5 }] }] },
      { turns: [{ id: "t", startS: 1, endS: 2 }] }, // no agent speech spans
      { recordingId: "sha256:short" }, { size: 0 },
    ];
    for (const overrides of bad) {
      let error: unknown;
      try { validateClaim(claim(overrides)); } catch (caught) { error = caught; }
      expect(error, JSON.stringify(overrides)).toBeInstanceOf(JobFailure);
      expect((error as JobFailure).reason).toBe("invalid-input");
    }
    expect(() => validateClaim({ id: 1, lease, recordings: [] })).toThrow(JobFailure);
  });

  it("maps Sonda's 0-100 naturalness score to 0-10 and keeps null as null", () => {
    expect(toTenPointScale(0)).toBe(0);
    expect(toTenPointScale(100)).toBe(10);
    expect(toTenPointScale(73.4)).toBeCloseTo(7.34);
    expect(toTenPointScale(null)).toBeNull();
    for (const score of [-0.1, 100.5, Number.NaN, Infinity]) {
      expect(() => toTenPointScale(score)).toThrow(JobFailure);
    }
  });

  it("logs errors by name and message without URLs", () => {
    const error = Object.assign(new TypeError("fetch failed for https://vox.example/api/x?lease=abc"), { cause: { code: "ECONNREFUSED" } });
    expect(describeError(error)).toBe("TypeError: fetch failed for <url> (ECONNREFUSED)");
    expect(describeError("plain")).toBe("Error: ");
  });
});

describe("Core and Sonda over HTTP", () => {
  let core: Stub;
  let sonda: Stub;
  let temp: string;
  const auth = { Authorization: `Bearer pe_${"a".repeat(64)}` };
  const jobPath = "/api/vox-eval-sondad/jobs/41";
  const logs: string[] = [];
  const log = (line: string) => { logs.push(line); };
  const completions = () => core.calls.filter((call) => call.path === `${jobPath}/complete`).map((call) => JSON.parse(call.body));

  beforeAll(async () => {
    [core, sonda] = await Promise.all([stub(), stub()]);
    temp = await mkdtemp(join(tmpdir(), "sondad-test-"));
  });
  // A worker whose Sonda is unavailable reports to Core from its own timer until
  // it stops: tests that leave Sonda down stop it, so no report reaches a later test.
  const stops: AbortController[] = [];
  const stopSignal = () => { const stop = new AbortController(); stops.push(stop); return stop.signal; };
  afterEach(() => {
    for (const stop of stops.splice(0)) stop.abort();
    core.calls.length = 0; core.routes.clear();
    sonda.calls.length = 0; sonda.routes.clear();
    logs.length = 0;
  });
  afterAll(async () => {
    core.server.close(); sonda.server.close();
    await rm(temp, { recursive: true, force: true });
  });

  const serve = (body: Buffer): Handler => (_req, res) => { res.setHeader("Content-Type", "application/octet-stream"); res.end(body); };
  const download = (signal = new AbortController().signal) => downloadRecording(core.url, `${jobPath}/recordings/0`,
    { size: bytes.length, recordingId }, join(temp, "source"), auth, signal);
  const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (error) => error);

  it("downloads a recording only when its size and SHA-256 match the evidence", async () => {
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(bytes));
    await download();
    expect(await readFile(join(temp, "source"))).toEqual(bytes);
    expect(core.calls[0].headers.authorization).toBe(auth.Authorization);

    // Same size, different bytes: only the hash can tell.
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(Buffer.from("RIFF-agent-recordinx")));
    expect(await rejection(download())).toMatchObject({ name: "JobFailure", reason: "recording-mismatch" });
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(Buffer.concat([bytes, Buffer.from("x")])));
    expect(await rejection(download())).toMatchObject({ name: "JobFailure", reason: "recording-mismatch" });
  });

  it("tells storage outages from missing or changed recordings and from a lost lease", async () => {
    const cases: Array<[number, string, string | undefined]> = [
      [503, "InfraFailure", "storage-unavailable"], [500, "InfraFailure", "storage-unavailable"],
      [429, "InfraFailure", "storage-unavailable"], [404, "JobFailure", "recording-unavailable"],
      [403, "JobFailure", "recording-unavailable"], // the owner's own storage refused
      [422, "JobFailure", "recording-mismatch"], [409, "LeaseLost", undefined], [401, "LeaseLost", undefined],
    ];
    for (const [code, name, reason] of cases) {
      core.routes.set(`GET ${jobPath}/recordings/0`, status(code));
      expect(await rejection(download()), String(code)).toMatchObject({ name, ...(reason ? { reason } : {}) });
    }
    const closed = await stub();
    closed.server.close();
    const error = await rejection(downloadRecording(closed.url, "/x", { size: 1, recordingId }, join(temp, "x"), auth, new AbortController().signal));
    expect(error).toBeInstanceOf(InfraFailure);
  });

  it("treats a body Core breaks off after the status as an outage, even when every byte arrived", async () => {
    // What Core does once bytes are out and the stored object turns out longer or shorter than
    // recorded (or its storage stream fails): it destroys the response instead of ending it.
    const breakOff = (body: Buffer): Handler => (_req, res) => {
      res.setHeader("Content-Type", "application/octet-stream");
      res.write(body, () => setTimeout(() => res.destroy(), 20));
    };
    for (const body of [bytes.subarray(0, 5), bytes]) {
      core.routes.set(`GET ${jobPath}/recordings/0`, breakOff(body));
      expect(await rejection(download()), String(body.length)).toMatchObject({ name: "InfraFailure", reason: "storage-unavailable" });
    }
  });

  it("retries a failed lease renewal once, but not a lost lease", async () => {
    const signal = new AbortController().signal;
    const sequence = (...codes: number[]) => {
      core.calls.length = 0;
      core.routes.set(`POST ${jobPath}/renew`, (req, res) => { res.statusCode = codes.shift() ?? 500; res.end(); });
    };
    const renews = () => core.calls.filter((call) => call.path === `${jobPath}/renew`).length;
    sequence(503, 204);
    await renewLease(core.url, `${jobPath}/renew`, auth, signal, 10);
    expect(renews()).toBe(2);
    sequence(503, 502);
    await expect(renewLease(core.url, `${jobPath}/renew`, auth, signal, 10)).rejects.toThrow("HTTP 502");
    expect(renews()).toBe(2);
    sequence(409);
    await expect(renewLease(core.url, `${jobPath}/renew`, auth, signal, 10)).rejects.toThrow("HTTP 409");
    expect(renews()).toBe(1);
  });


  it("claims nothing while Sonda is not ready, backing off, and claims again once it is", async () => {
    let ready = false;
    const isReady = async () => {
      if (!ready) throw new InfraFailure("scorer-unavailable", "Sonda is not ready: TypeError: fetch failed");
      return {};
    };
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", status(204));
    core.routes.set(`POST ${STATUS_PATH}`, status(204));
    const claims = () => core.calls.filter((call) => call.path !== STATUS_PATH).map((call) => call.path);
    const state = { failures: 0 };
    const options = { vox: core.url, sonda: sonda.url, auth, stop: stopSignal(), state, log, ready: isReady };
    expect(await poll(options)).toBe(5000);
    expect(await poll(options)).toBe(10_000);
    expect(await poll(options)).toBe(20_000);
    expect(claims()).toEqual([]);
    expect(logs).toHaveLength(1); // logged once per outage, not per poll
    ready = true;
    expect(await poll(options)).toBe(5000); // idle: Core had nothing to claim
    expect(claims()).toEqual(["/api/vox-eval-sondad/jobs/claim"]);
    expect(state.failures).toBe(0);
  });

  it("reports an unavailable Sonda to Core with its reason from its own timer, and stops once Sonda is ready", async () => {
    let ready = false;
    const isReady = async () => {
      if (!ready) throw new InfraFailure("scorer-unavailable", "Sonda is not ready: TypeError: fetch failed (ECONNREFUSED)");
      return {};
    };
    core.routes.set(`POST ${STATUS_PATH}`, status(204));
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", status(204));
    const healthFile = join(temp, "health.json");
    const stop = stopSignal();
    const state = { failures: 0 };
    const options = { vox: core.url, sonda: sonda.url, auth, stop, state, log, ready: isReady, healthFile, statusIntervalMs: 100 };
    const reports = () => core.calls.filter((call) => call.path === STATUS_PATH).map((call) => JSON.parse(call.body));
    const before = Date.now();
    expect(await poll(options)).toBe(5000);
    // A report at once, then one per interval, whatever the loop is doing.
    await vi.waitFor(() => expect(reports()).toHaveLength(3), { timeout: 2000, interval: 5 });
    expect(Date.now() - before).toBeGreaterThanOrEqual(190);
    const reason = "Sonda is not ready: TypeError: fetch failed (ECONNREFUSED)";
    expect(reports()[0]).toEqual({ scorer: "unavailable", reason, since: expect.any(String) });
    expect(postEvalWorkerStatusSchema.safeParse(reports()[0]).success).toBe(true);
    expect(core.calls.find((call) => call.path === STATUS_PATH)!.headers.authorization).toBe(auth.Authorization);
    const since = reports()[0].since;
    expect(Date.parse(since)).toBeGreaterThanOrEqual(before);
    expect(await checkHealth(healthFile)).toEqual({ healthy: false, message: `Sonda unavailable since ${since}: ${reason}` });

    // Still down: the backoff grows, the outage keeps its start, and nothing more is logged.
    expect(await poll(options)).toBe(10_000);
    await vi.waitFor(() => expect(reports().length).toBeGreaterThanOrEqual(5), { timeout: 2000, interval: 5 });
    expect(new Set(reports().map((body) => body.since))).toEqual(new Set([since]));
    expect(core.calls.filter((call) => call.path.endsWith("/claim"))).toEqual([]);
    expect(logs).toEqual([`[vox-eval-sondad] Sonda is unavailable; not claiming work: ${reason}`]);

    // Sonda is back: one line, a claim (which tells Core the scorer is ok), and no more reports.
    ready = true;
    expect(await poll(options)).toBe(5000);
    await new Promise((resolve) => setTimeout(resolve, 50)); // a report already in flight lands
    const reported = reports().length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reports()).toHaveLength(reported);
    expect(core.calls.filter((call) => call.path.endsWith("/claim"))).toHaveLength(1);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toBe(`[vox-eval-sondad] Sonda is ready again (unavailable since ${since}); claiming work`);
    expect((await checkHealth(healthFile)).healthy).toBe(true);
  });

  it("logs a failed status report once until one goes through, reports a new outage at once, and stops when the worker does", async () => {
    let answer = 503;
    core.routes.set(`POST ${STATUS_PATH}`, (_req, res) => { res.statusCode = answer; res.end(); });
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", status(204));
    const stop = new AbortController();
    const state = { failures: 0 };
    let ready = false;
    const options = { vox: core.url, sonda: sonda.url, auth, stop: stop.signal, state, log, statusIntervalMs: 50,
      ready: async () => { if (!ready) throw new InfraFailure("scorer-unavailable", "Sonda is not ready: HttpError: HTTP 503"); return {}; } };
    const reports = () => core.calls.filter((call) => call.path === STATUS_PATH).length;
    const failedReports = () => logs.filter((line) => line.includes("Could not report the scorer's status to Core: HttpError: HTTP 503"));
    // The next report after the one now counted has gone through (its answer read).
    const oneMore = async () => {
      const count = reports();
      await vi.waitFor(() => expect(reports()).toBeGreaterThan(count + 1), { timeout: 2000, interval: 5 });
    };
    try {
      await poll(options);
      await vi.waitFor(() => expect(reports()).toBeGreaterThanOrEqual(3), { timeout: 2000, interval: 5 });
      expect(failedReports()).toHaveLength(1);
      answer = 204;
      await oneMore();
      answer = 503;
      await oneMore();
      expect(failedReports()).toHaveLength(2);

      // Ready, then down again: the new outage is reported without waiting for the interval.
      answer = 204;
      ready = true;
      await poll(options);
      await new Promise((resolve) => setTimeout(resolve, 50)); // a report already in flight lands
      ready = false;
      const count = reports();
      await poll({ ...options, statusIntervalMs: 60_000 });
      await vi.waitFor(() => expect(reports()).toBe(count + 1), { timeout: 2000, interval: 5 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(reports()).toBe(count + 1);

      // The worker stops: no report after that, though Sonda is still down.
      ready = true;
      await poll(options);
      ready = false;
      await poll(options);
      await oneMore();
      stop.abort();
      const stopped = reports();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(reports()).toBe(stopped);
    } finally {
      stop.abort();
    }
  });

  it("keeps the health file fresh with each lease renewal while a job runs", async () => {
    const healthFile = join(temp, "renew-health.json");
    const updates: number[] = [];
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", (_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(claim())); });
    core.routes.set(`POST ${jobPath}/renew`, status(204));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    // The download takes 300 ms, then storage fails: the job is released.
    core.routes.set(`GET ${jobPath}/recordings/0`, async (_req, res) => {
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        updates.push(Date.parse(JSON.parse(await readFile(healthFile, "utf8")).updatedAt));
      }
      res.statusCode = 503; res.end();
    });
    const started = Date.now();
    expect(await poll({ vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, state: { failures: 0 }, log,
      ready: async () => ({}), healthFile, renewIntervalMs: 20, renewRetryMs: 10 })).toBe(5000);
    // Written at the readiness check, then again by renewals while the download ran.
    expect(updates[2]).toBeGreaterThanOrEqual(started + 150);
    expect(updates[2]).toBeGreaterThan(updates[0]);
    expect((await checkHealth(healthFile)).healthy).toBe(true);
  });

  it("releases a job when storage is down, without counting an attempt or raising the backoff", async () => {
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", (_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(claim())); });
    core.routes.set(`GET ${jobPath}/recordings/0`, status(503));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    const state = { failures: 0 };
    const wait = await poll({ vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, state, log,
      ready: async () => ({}) });
    expect(wait).toBe(5000);
    expect(state.failures).toBe(0);
    expect(completions()).toEqual([{ released: true, reason: "storage-unavailable" }]);
    const complete = core.calls.find((call) => call.path === `${jobPath}/complete`)!;
    expect(complete.headers["x-vox-voice-lease"]).toBe(lease);
    expect(logs.join("\n")).toContain("Result 41 released (storage-unavailable)");
    expect(logs.join("\n")).not.toMatch(/https?:\/\//);
  });

  it("fails a job for its own recording or input, counting an attempt", async () => {
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(Buffer.from("RIFF-agent-recordinx")));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    const base = { vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, log };
    expect(await work({ ...base, claim: claim() })).toEqual({ outcome: "failed", reason: "recording-mismatch" });
    expect(await work({ ...base, claim: claim({ agentChannel: 5 }) })).toEqual({ outcome: "failed", reason: "invalid-input" });
    expect(completions()).toEqual([{ failed: true, reason: "recording-mismatch" }, { failed: true, reason: "invalid-input" }]);
    expect(core.calls.filter((call) => call.path.endsWith("/recordings/0"))).toHaveLength(1); // nothing downloaded for the invalid claim
    expect(sonda.calls).toEqual([]);
  });

  it("reports nothing once the lease is lost, whether Core says so or the renewal does", async () => {
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    core.routes.set(`GET ${jobPath}/recordings/0`, status(409));
    const base = { vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, log };
    expect(await work({ ...base, claim: claim() })).toEqual({ outcome: "lease-lost" });

    // The download hangs; the renewal (every 20 ms here) is told the lease is gone.
    core.routes.set(`GET ${jobPath}/recordings/0`, (_req, res) => { setTimeout(() => res.end(bytes), 2000); });
    core.routes.set(`POST ${jobPath}/renew`, status(409));
    const started = Date.now();
    expect(await work({ ...base, claim: claim(), renewIntervalMs: 20, renewRetryMs: 10 })).toEqual({ outcome: "lease-lost" });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(completions()).toEqual([]);
  });

  it("releases its claim when the worker is stopping", async () => {
    core.routes.set(`GET ${jobPath}/recordings/0`, (_req, res) => { setTimeout(() => res.end(bytes), 2000); });
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await work({ vox: core.url, sonda: sonda.url, auth, stop: stop.signal, log, claim: claim() }))
      .toEqual({ outcome: "released", reason: "worker-stopping" });
    expect(completions()).toEqual([{ released: true, reason: "worker-stopping" }]);
  });

  // ---- Sonda's batch UTMOS endpoint

  const sondaVersion = `ghcr.io/agora-build/sonda@sha256:${"c".repeat(64)}`;
  const okTurn = (score: unknown) => ({ status: "ok", utmos: 3.5, mean: 3.6, p10: 3.2, naturalness_score: score, window_count: 1 });
  const noSpeech = { status: "no_speech", utmos: null, mean: null, p10: null, naturalness_score: null, window_count: 0 };
  /** A batch response as Sonda writes it: `turns` is a BTreeMap, so its keys come in lexicographic order ("10" before "2"). */
  const sondaReport = (turns: Record<string, unknown>, device: string | null = "cuda") => {
    const entries = Object.keys(turns).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(turns[key])}`);
    return `{"schema_version":"1.0","model":"UTMOS22 Strong","device":${JSON.stringify(device)},"duration_s":10,`
      + `"agent_channel":0,"turns":{${entries.join(",")}}}`;
  };
  /** The multipart request Sonda received: its fields, manifest and uploaded WAV. */
  const received = async (call: Call) => {
    const form = await new Response(call.raw, { headers: { "content-type": String(call.headers["content-type"]) } }).formData();
    const file = form.get("file") as File;
    const wav = Buffer.from(await file.arrayBuffer());
    const frames = wav.readUInt32LE(40) / 2;
    let peak = 0;
    for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
    return {
      fields: [...form.keys()], fileName: file.name, manifest: JSON.parse(String(form.get("manifest"))),
      channels: wav.readUInt16LE(22), rate: wav.readUInt32LE(24), bits: wav.readUInt16LE(34), frames, seconds: frames / SPEECH_RATE, peak,
    };
  };
  const batchCalls = () => sonda.calls.filter((call) => call.method === "POST" && call.path === BATCH_PATH);
  /** Answer each batch from `answer`, given the request's manifest and its number (0-based). */
  type Manifest = { agent_channel: number; turns: Array<{ turn_id: number; speech_spans: unknown[] }> };
  const serveBatches = (answer: (manifest: Manifest, index: number) => { status?: number; body: string }) => {
    let index = 0;
    sonda.routes.set(`POST ${BATCH_PATH}`, async (req, res, _body, raw) => {
      const form = await new Response(raw, { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
      const reply = answer(JSON.parse(String(form.get("manifest"))), index++);
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(reply.body);
    });
  };
  /** A 16-bit stereo WAV: channel 0 (the user) silent, channel 1 (the agent) a 1 kHz tone. */
  const stereoWav = (seconds: number, rate = 8000) => {
    const frames = Math.round(seconds * rate);
    const data = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) data.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 1000 * i / rate)), i * 4 + 2);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
    header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
    header.write("data", 36); header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  };
  const batchClaim = (wav: Buffer, turns: Array<Array<[number, number]>>, agentChannel = 1) => ({
    id: 41, lease,
    recordings: [{ name: "recordings/session.wav", size: wav.length, agentChannel,
      recordingId: `sha256:${createHash("sha256").update(wav).digest("hex")}`,
      turns: turns.map((spans, index) => ({ id: `t${index}`, startS: Math.min(...spans.map(([start]) => start)),
        endS: Math.max(...spans.map(([, end]) => end)), spans: spans.map(([startS, endS]) => ({ startS, endS })) })) }],
  });
  const runBatch = (wav: Buffer, turns: Array<Array<[number, number]>>, extra: Record<string, unknown> = {}) => {
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(wav));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    core.routes.set(`POST ${jobPath}/renew`, status(204));
    return work({ vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, log, sondaVersion,
      claim: batchClaim(wav, turns), ...extra });
  };

  it("sends one batch per recording: the agent channel only, turn indexes as ids, spans clamped, merged and dropped when empty", async () => {
    serveBatches(() => ({ body: sondaReport({ 0: okTurn(80), 1: noSpeech, 4: okTurn(50.5) }) }));
    const outcome = await runBatch(stereoWav(10), [
      [[1, 2], [1.5, 2.5]], // overlapping: merged into 1-2.5
      [[8, 12]], // runs past the 10 s recording: clamped
      [[11, 13]], // entirely past the end: nothing to score, not sent
      [[5, 5.00001]], // rounds to no samples: not sent
      [[3, 4], [4, 4.5]], // touching: merged into 3-4.5
    ]);
    expect(outcome).toEqual({ outcome: "completed" });
    expect(batchCalls()).toHaveLength(1);
    const request = await received(batchCalls()[0]);
    expect(request.fields.sort()).toEqual(["file", "manifest"]);
    expect(request.fileName).toBe("agent.wav");
    // The agent channel alone, as 16 kHz 16-bit mono: the user's silent channel would read as silence.
    expect({ channels: request.channels, rate: request.rate, bits: request.bits }).toEqual({ channels: 1, rate: 16000, bits: 16 });
    expect(request.peak).toBeGreaterThan(4000);
    expect(request.seconds).toBeCloseTo(10, 2);
    expect(request.manifest).toEqual({
      agent_channel: 0,
      turns: [
        { turn_id: 0, speech_spans: [{ start_s: 1, end_s: 2.5 }] },
        { turn_id: 1, speech_spans: [{ start_s: 8, end_s: request.seconds }] },
        { turn_id: 4, speech_spans: [{ start_s: 3, end_s: 4.5 }] },
      ],
    });
    // 0-100 → 0-10; no speech and unsent turns are null, never a default.
    expect(completions()).toEqual([{
      scorer: { id: SCORER_ID, schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda", sondaVersion },
      scores: [[8, null, null, null, 5.05]],
    }]);
  });

  it("maps results back by turn id, never by position, and leaves missing or invalid scores null", async () => {
    // 13 turns: Sonda's keys arrive as "0","1","10","11","12","2",…; "3" is missing, an extra "99" appears.
    const turns = Array.from({ length: 13 }, (_, index): Array<[number, number]> => [[index * 0.5, index * 0.5 + 0.4]]);
    serveBatches((manifest) => {
      const answer: Record<string, unknown> = { 99: okTurn(1) };
      for (const { turn_id: id } of manifest.turns) answer[id] = okTurn(40 + id);
      delete answer[3];
      answer[5] = okTurn(null); // "ok" without a score
      answer[6] = okTurn(150); // off the 0-100 scale
      answer[7] = { ...okTurn(70), status: "weird" };
      answer[8] = okTurn("70");
      return { body: sondaReport(answer) };
    });
    expect(await runBatch(stereoWav(10), turns)).toEqual({ outcome: "completed" });
    expect((await received(batchCalls()[0])).manifest.turns.map((turn: { turn_id: number }) => turn.turn_id))
      .toEqual(Array.from({ length: 13 }, (_, id) => id));
    const expected = turns.map((_, id) => ([3, 5, 6, 7, 8].includes(id) ? null : (40 + id) / 10));
    expect(completions()[0].scores).toEqual([expected]);
    expect(logs.join("\n")).toContain("no valid score for 5 turn part(s)");
  });

  it("splits a recording longer than 300 s into chunks, re-bases spans and weights a split turn by its speech", async () => {
    // t0 at 5-15 s; t1 spans 20-30 s and 310-325 s, longer than one request may be, so it must be split.
    serveBatches((manifest, index) => ({
      body: sondaReport(Object.fromEntries(manifest.turns.map((turn) =>
        [turn.turn_id, okTurn(turn.turn_id === 0 ? 70 : index === 1 ? 80 : 50)]))),
    }));
    expect(await runBatch(stereoWav(330), [[[5, 15]], [[20, 30], [310, 325]]])).toEqual({ outcome: "completed" });
    const requests = await Promise.all(batchCalls().map(received));
    expect(requests).toHaveLength(3);
    for (const request of requests) expect(request.frames).toBeLessThanOrEqual(MAX_BATCH_FRAMES);
    // Cuts fall at a turn boundary (20 s), then between t1's spans (310 s); spans are relative to each chunk,
    // and a cut chunk ends with its last span (15 s, 30 s), not with the silence up to the cut.
    expect(requests.map((request) => request.manifest.turns)).toEqual([
      [{ turn_id: 0, speech_spans: [{ start_s: 0, end_s: 10 }] }],
      [{ turn_id: 1, speech_spans: [{ start_s: 0, end_s: 10 }] }],
      [{ turn_id: 1, speech_spans: [{ start_s: 0, end_s: 15 }] }],
    ]);
    expect(requests.map((request) => Math.round(request.seconds))).toEqual([10, 10, 20]);
    // t1: 10 s at 8.0 and 15 s at 5.0 → 6.2.
    expect(completions()[0].scores).toEqual([[7, 6.2]]);
  }, 30_000);

  it("releases the job without spending an attempt when Sonda is busy, unreachable, timing out or failing", async () => {
    const cases: Array<[string, () => void, Record<string, unknown>?]> = [
      ["busy (503)", () => serveBatches(() => ({ status: 503, body: '{"detail":"A UTMOS batch is already running. Retry the batch."}' }))],
      ["model failure (500)", () => serveBatches(() => ({ status: 500, body: '{"detail":"Sonda could not complete the request."}' }))],
      ["no batch route (404)", () => sonda.routes.delete(`POST ${BATCH_PATH}`)],
      ["another contract", () => serveBatches(() => ({ body: sondaReport({ 0: okTurn(70) }).replace('"1.0"', '"2.0"') }))],
      ["timeout", () => sonda.routes.set(`POST ${BATCH_PATH}`, () => {}), { batchTimeout: () => 200 }],
    ];
    for (const [label, arrange, extra] of cases) {
      core.calls.length = 0;
      arrange();
      expect(await runBatch(stereoWav(4), [[[1, 2]]], extra), label).toEqual({ outcome: "released", reason: "scorer-unavailable" });
      expect(completions(), label).toEqual([{ released: true, reason: "scorer-unavailable" }]);
    }
    const closed = await stub();
    closed.server.close();
    core.calls.length = 0;
    expect(await runBatch(stereoWav(4), [[[1, 2]]], { sonda: closed.url })).toEqual({ outcome: "released", reason: "scorer-unavailable" });
  }, 20_000);

  it("fails the job, counting an attempt, when Sonda refuses its input, and logs Sonda's reason", async () => {
    const detail = 'Speech spans for turn "0" must satisfy 0 <= start_s < end_s <= the recording duration.';
    for (const code of [422, 400]) {
      core.calls.length = 0;
      logs.length = 0;
      serveBatches(() => ({ status: code, body: JSON.stringify({ detail }) }));
      expect(await runBatch(stereoWav(4), [[[1, 2]]])).toEqual({ outcome: "failed", reason: "scorer-rejected" });
      expect(completions()).toEqual([{ failed: true, reason: "scorer-rejected" }]);
      expect(logs.join("\n")).toContain(`HTTP ${code}: ${detail}`);
    }
  });

  it("sends the scores once more after a Core blip, and releases the job when Core still does not take them", async () => {
    const wav = stereoWav(4);
    serveBatches(() => ({ body: sondaReport({ 0: okTurn(70) }) }));
    const scored = { scorer: { id: SCORER_ID, schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda", sondaVersion }, scores: [[7]] };
    const attempt = (...answers: Array<number | "drop">) => {
      core.calls.length = 0;
      logs.length = 0;
      core.routes.set(`GET ${jobPath}/recordings/0`, serve(wav));
      core.routes.set(`POST ${jobPath}/renew`, status(204));
      core.routes.set(`POST ${jobPath}/complete`, (req, res) => {
        const answer = answers.shift() ?? 204;
        if (answer === "drop") return void req.socket.destroy(); // a network error
        res.statusCode = answer;
        res.end();
      });
      return work({ vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, log, sondaVersion,
        claim: batchClaim(wav, [[[1, 2]]]), completeRetryMs: 10 });
    };
    expect(await attempt(502, 204)).toEqual({ outcome: "completed" });
    expect(completions()).toEqual([scored, scored]);
    expect(logs.join("\n")).toContain("completion failed (HttpError: HTTP 502); retrying once");
    expect(await attempt("drop", 204)).toEqual({ outcome: "completed" });
    expect(completions()).toEqual([scored, scored]);
    // Still not taken: Core's outage, so the job is released rather than failed, and the scores are not reported as a failure.
    expect(await attempt(503, 500)).toEqual({ outcome: "released", reason: "core-unavailable" });
    expect(completions()).toEqual([scored, scored, { released: true, reason: "core-unavailable" }]);
    expect(await attempt("drop", "drop")).toEqual({ outcome: "released", reason: "core-unavailable" });
    expect(completions()).toEqual([scored, scored, { released: true, reason: "core-unavailable" }]);
    // A 409 on the second send: the first may have landed, and the lease is gone either way.
    expect(await attempt(502, 409)).toEqual({ outcome: "lease-lost" });
    expect(completions()).toEqual([scored, scored]);
    // Only Core not answering is retried: a refusal of the scores is still this job's failure.
    expect(await attempt(400)).toEqual({ outcome: "failed", reason: "invalid-score" });
    expect(completions()).toEqual([scored, { failed: true, reason: "invalid-score" }]);
    expect(await attempt(413)).toEqual({ outcome: "failed", reason: undefined });
    expect(completions()).toEqual([scored, { failed: true }]);
  });

  it("decodes recordings only in the containers Core queues, refusing any other FFmpeg demuxer", async () => {
    // Real FFmpeg: the recording containers previewArtifact accepts decode; other containers, and
    // playlists that would open other files, are refused before anything reaches Sonda.
    const dir = await mkdtemp(join(tmpdir(), "sondad-containers-"));
    try {
      const source = join(dir, "source.wav");
      await writeFile(source, stereoWav(4, 48_000));
      const encode = async (name: string, ...args: string[]) => {
        await promisify(execFile)("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", source, ...args, join(dir, name)]);
        return readFile(join(dir, name));
      };
      const allowed: Array<[string, Buffer]> = [
        ["wav", await readFile(source)],
        ["flac", await encode("a.flac", "-c:a", "flac")],
        ["mp3", await encode("a.mp3", "-c:a", "libmp3lame")],
        ["ogg (Vorbis)", await encode("a.ogg", "-c:a", "libvorbis")],
        ["ogg (Opus)", await encode("b.ogg", "-c:a", "libopus")],
        ["m4a", await encode("a.m4a", "-c:a", "aac")],
        ["mp4", await encode("a.mp4", "-c:a", "aac")],
        ["webm", await encode("a.webm", "-c:a", "libopus")],
        ["aac (ADTS)", await encode("a.aac", "-c:a", "aac")],
      ];
      for (const [label, recording] of allowed) {
        sonda.calls.length = 0;
        core.calls.length = 0;
        serveBatches(() => ({ body: sondaReport({ 0: okTurn(70) }) }));
        expect(await runBatch(recording, [[[1, 2]]]), label).toEqual({ outcome: "completed" });
        expect((await received(batchCalls()[0])).peak, label).toBeGreaterThan(4000); // the agent channel's tone
      }
      const refused: Array<[string, Buffer]> = [
        ["avi", await encode("a.avi", "-c:a", "pcm_s16le")],
        ["caf", await encode("a.caf", "-c:a", "pcm_s16le")],
        ["nut", await encode("a.nut", "-c:a", "pcm_s16le")],
        ["ffconcat playlist", Buffer.from(`ffconcat version 1.0\nfile '${source}'\n`)],
      ];
      for (const [label, recording] of refused) {
        sonda.calls.length = 0;
        core.calls.length = 0;
        logs.length = 0;
        expect(await runBatch(recording, [[[1, 2]]]), label).toEqual({ outcome: "failed", reason: "audio-unreadable" });
        expect(batchCalls(), label).toEqual([]);
        expect(logs.join("\n"), label).toContain("not on whitelist");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("verifies Sonda with a probe batch only at startup and after an outage, reading /health before every claim", async () => {
    sonda.routes.set("GET /health", (_req, res) => { res.end('{"status":"ok","service":"sonda"}'); });
    sonda.routes.set("GET /openapi.json", (_req, res) => { res.end(JSON.stringify({ paths: { [BATCH_PATH]: { post: {} } } })); });
    serveBatches(() => ({ body: sondaReport({ 0: okTurn(61) }) }));
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", status(204));
    const state: { failures: number; sondaVerified?: boolean } = { failures: 0 };
    const options = { vox: core.url, sonda: sonda.url, auth, stop: stopSignal(), state, log };
    for (let i = 0; i < 3; i++) expect(await poll(options)).toBe(5000);
    expect(sonda.calls.filter((call) => call.path === "/health")).toHaveLength(3);
    expect(batchCalls()).toHaveLength(1); // the startup probe, not one per claim
    const probe = await received(batchCalls()[0]);
    expect(probe.manifest).toEqual({ agent_channel: 0, turns: [{ turn_id: 0, speech_spans: [{ start_s: 0, end_s: 1 }] }] });
    expect(probe.seconds).toBe(1);

    // A claim released because Sonda failed: the next turn of the loop probes again before claiming.
    const wav = stereoWav(4);
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", (_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(batchClaim(wav, [[[1, 2]]]))); });
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(wav));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    serveBatches(() => ({ status: 503, body: "{}" }));
    expect(await poll(options)).toBe(5000); // released: the idle delay, not the backoff
    expect(state.sondaVerified).toBe(false);
    expect(batchCalls()).toHaveLength(2); // the job's batch
    expect(await poll(options)).toBe(5000); // the probe answers 503 too: not ready, the readiness backoff starts
    expect(state.failures).toBe(1);
    expect(batchCalls()).toHaveLength(3);
    expect(core.calls.filter((call) => call.path.endsWith("/claim"))).toHaveLength(4);
  });

  it("never lets released jobs delay a healthy one beyond the idle delay", async () => {
    // Four claims released (storage down, Sonda busy, storage down, Sonda failing), then a job that scores.
    const plan = ["storage", "busy", "storage", "failing", "ok"] as const;
    let claimed = -1;
    const wav = stereoWav(4);
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", (_req, res) => {
      claimed++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(batchClaim(wav, [[[1, 2]]])));
    });
    core.routes.set(`GET ${jobPath}/recordings/0`, (req, res, body, raw) =>
      (plan[claimed] === "storage" ? status(503) : serve(wav))(req, res, body, raw));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    serveBatches(() => (plan[claimed] === "busy" ? { status: 503, body: "{}" }
      : plan[claimed] === "failing" ? { status: 500, body: "{}" } : { body: sondaReport({ 0: okTurn(70) }) }));
    const state = { failures: 0 };
    const options = { vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, state, log,
      ready: async () => ({}) };
    const waits: number[] = [];
    for (let i = 0; i < plan.length; i++) {
      waits.push(await poll(options));
      expect(state.failures, `after claim ${i}`).toBe(0);
    }
    expect(waits).toEqual([5000, 5000, 5000, 5000, 0]);
    expect(completions().map((body) => body.reason ?? body.scores)).toEqual([
      "storage-unavailable", "scorer-unavailable", "storage-unavailable", "scorer-unavailable", [[7]],
    ]);
  });

  it("is not ready without Sonda's /health, its batch route, or a scored probe; the deploy check accepts a busy slot", async () => {
    const signal = new AbortController().signal;
    const notReady = async (options?: { probe?: boolean; busyIsReady?: boolean }) =>
      expect(await rejection(sondaReady(sonda.url, signal, options))).toMatchObject({ name: "InfraFailure", reason: "scorer-unavailable" });
    sonda.routes.set("GET /health", status(503));
    await notReady({ probe: false });
    sonda.routes.set("GET /health", (_req, res) => { res.end('{"status":"ok","service":"sonda"}'); });
    expect(await sondaReady(sonda.url, signal, { probe: false })).toEqual({});
    expect(sonda.calls.map((call) => call.path)).toEqual(["/health", "/health"]);
    // /health stays green while the model cannot load or the build predates the batch route.
    sonda.routes.set("GET /openapi.json", (_req, res) => { res.end(JSON.stringify({ paths: { "/v1/evaluations": { post: {} } } })); });
    await notReady();
    sonda.routes.set("GET /openapi.json", (_req, res) => { res.end(JSON.stringify({ paths: { [BATCH_PATH]: { post: {} } } })); });
    serveBatches(() => ({ status: 500, body: '{"detail":"Sonda could not complete the request."}' }));
    await notReady();
    serveBatches(() => ({ body: sondaReport({ 0: noSpeech }, null) }));
    await notReady();
    serveBatches(() => ({ status: 503, body: "{}" }));
    await notReady();
    expect(await sondaReady(sonda.url, signal, { busyIsReady: true })).toEqual({});
    serveBatches(() => ({ body: sondaReport({ 0: okTurn(55) }, "cpu") }));
    expect(await sondaReady(sonda.url, signal)).toEqual({ device: "cpu" });
  });
});

describe("Docker health check (--health)", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "sondad-health-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  const health = (fields: Record<string, unknown>) => JSON.stringify({ since: "2026-12-15T10:00:00.000Z", ...fields });

  it("is healthy only while the loop's last check found Sonda ready and its file is fresh", async () => {
    const file = join(dir, "health.json");
    const now = Date.parse("2026-12-15T10:30:00.000Z");
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    expect(await checkHealth(file, now)).toEqual({ healthy: false, message: "No Sonda readiness check yet" });
    await writeFile(file, health({ scorer: "ok", updatedAt: at(5000) }));
    expect(await checkHealth(file, now)).toEqual({ healthy: true, message: `Sonda ready (checked at ${at(5000)})` });
    await writeFile(file, health({ scorer: "ok", updatedAt: at(HEALTH_STALE_MS) }));
    expect((await checkHealth(file, now)).healthy).toBe(true);
    // The loop stopped writing: stuck, whatever Sonda last was.
    await writeFile(file, health({ scorer: "ok", updatedAt: at(HEALTH_STALE_MS + 1) }));
    expect(await checkHealth(file, now)).toEqual({ healthy: false, message: `Stale: the worker last checked Sonda at ${at(HEALTH_STALE_MS + 1)}` });
    await writeFile(file, health({ scorer: "unavailable", reason: "Sonda is not ready: HttpError: HTTP 503", updatedAt: at(1000) }));
    expect(await checkHealth(file, now)).toEqual({
      healthy: false, message: "Sonda unavailable since 2026-12-15T10:00:00.000Z: Sonda is not ready: HttpError: HTTP 503",
    });
    for (const bad of ["{", "null", health({ scorer: "ok" }), health({ scorer: "maybe", updatedAt: at(0) })]) {
      await writeFile(file, bad);
      expect((await checkHealth(file, now)).healthy, bad).toBe(false);
    }
  });

  it("runs from the image's HEALTHCHECK without any setting, exiting 0 only when healthy", async () => {
    // HEALTH_FILE is in the OS temp dir; point TMPDIR at a test dir.
    expect(HEALTH_FILE).toBe(join(tmpdir(), "vox-eval-sondad-health.json"));
    const file = join(dir, "vox-eval-sondad-health.json");
    const check = () => promisify(execFile)(process.execPath, ["vox_eval_sondad/sondad.mjs", "--health"], {
      env: { PATH: process.env.PATH, TMPDIR: dir }, timeout: 10_000,
    }).then(({ stdout }) => ({ code: 0, stdout }), (error) => ({ code: error.code, stdout: String(error.stdout) }));
    await writeFile(file, health({ scorer: "ok", updatedAt: new Date().toISOString() }));
    expect(await check()).toMatchObject({ code: 0, stdout: expect.stringContaining("Sonda ready") });
    await writeFile(file, health({ scorer: "unavailable", reason: "Sonda is not ready", updatedAt: new Date().toISOString() }));
    expect(await check()).toMatchObject({ code: 1, stdout: expect.stringContaining("Sonda unavailable since") });
    await rm(file);
    expect(await check()).toMatchObject({ code: 1, stdout: expect.stringContaining("No Sonda readiness check yet") });
    const dockerfile = readFileSync("vox_eval_sondad/Dockerfile", "utf8");
    expect(dockerfile).toMatch(/^HEALTHCHECK .*\\\n\s+CMD \["node", "\/app\/sondad\.mjs", "--health"\]$/m);
  });
});

/**
 * Sonda's acoustic windows, re-implemented here so the planner is checked
 * against Sonda's rule rather than the worker's own windowCount. From
 * Agora-Build/Sonda 960c0c3:
 * - src/turns.rs:245-258 `acoustic_windows`: a merged span whose length
 *   (rounded to 6 places, src/audio.rs:214 `round`) is at most 15 s is one
 *   window; a longer one is ceil(length / 8) windows of 8 s, strided evenly
 *   from its start to its end.
 * - src/acoustic_batch.rs:80-101 `into_windows`: each turn's spans are sorted
 *   and merged where one starts at or before the previous one's end; a window
 *   whose start and end round to the same 16 kHz sample is dropped; a batch
 *   may hold at most 512 windows.
 */
const sondaRound = (x: number, places: number) => Math.round(x * 10 ** places) / 10 ** places; // half away from zero, as Rust's for x >= 0
function sondaAcousticWindows(start: number, end: number): Array<[number, number]> {
  const duration = sondaRound(end - start, 6);
  if (duration <= 15) return [[start, end]];
  const count = Math.ceil(duration / 8);
  const stride = (end - start - 8) / (count - 1);
  return Array.from({ length: count }, (_, i): [number, number] => [start + i * stride, Math.min(start + i * stride + 8, end)]);
}
function sondaWindowCount(turns: Array<{ spans: Array<{ start_s: number; end_s: number }> }>) {
  let count = 0;
  for (const item of turns) {
    const merged: Array<[number, number]> = [];
    for (const span of [...item.spans].sort((a, b) => a.start_s - b.start_s)) {
      const last = merged[merged.length - 1];
      if (last && span.start_s <= last[1]) last[1] = Math.max(last[1], span.end_s);
      else merged.push([span.start_s, span.end_s]);
    }
    for (const [start, end] of merged) {
      for (const [from, to] of sondaAcousticWindows(start, end)) if (Math.round(from * 16_000) !== Math.round(to * 16_000)) count++;
    }
  }
  return count;
}

describe("batch planning and scoring rules", () => {
  const frames = (seconds: number) => Math.round(seconds * SPEECH_RATE);
  const turn = (...spans: Array<[number, number]>) => ({ spans: spans.map(([startS, endS]) => ({ startS, endS })) });
  /** Sonda's checks on one manifest (acoustic_batch.rs into_windows, audio.rs decode), plus the 300 s cap. */
  const checkBatch = (batch: ReturnType<typeof planBatches>[number], totalFrames: number) => {
    const length = batch.endFrame - batch.startFrame;
    expect(length).toBeGreaterThan(0);
    expect(length).toBeLessThanOrEqual(MAX_BATCH_FRAMES);
    expect(batch.endFrame).toBeLessThanOrEqual(totalFrames);
    const ids = batch.turns.map((item) => item.index);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    for (const item of batch.turns) {
      expect(item.spans.length).toBeGreaterThan(0);
      for (const span of item.spans) {
        expect(span.start_s).toBeGreaterThanOrEqual(0);
        expect(span.start_s).toBeLessThan(span.end_s);
        expect(span.end_s).toBeLessThanOrEqual(length / SPEECH_RATE);
      }
    }
    expect(sondaWindowCount(batch.turns)).toBeLessThanOrEqual(512);
  };

  it("never counts fewer windows than Sonda makes of a span", () => {
    for (const length of [0.5, 8, 14.9999999, 15, 15.0000004, 15.000001, 16, 16.0000001, 23.99, 24, 24.0000001, 40.5, 299.99, 300]) {
      for (const start of [0, 3.3, 101.123457]) {
        expect(windowCount(start, start + length), `${start}+${length}`)
          .toBeGreaterThanOrEqual(sondaWindowCount([{ spans: [{ start_s: start, end_s: start + length }] }]));
      }
    }
    expect(sondaWindowCount([{ spans: [{ start_s: 0, end_s: 16 }] }])).toBe(2);
    expect(sondaWindowCount([{ spans: [{ start_s: 0, end_s: 15 }] }])).toBe(1);
  });

  it("sends a recording within Sonda's limits whole, with the spans as they are", () => {
    expect(planBatches([turn([1, 2]), turn([3, 4])], frames(300))).toEqual([{
      startFrame: 0, endFrame: frames(300),
      turns: [{ index: 0, spans: [{ start_s: 1, end_s: 2 }], seconds: 1 }, { index: 1, spans: [{ start_s: 3, end_s: 4 }], seconds: 1 }],
    }]);
    expect(planBatches([turn([400, 410])], frames(300))).toEqual([]); // nothing inside the recording
  });

  it("cuts through a span only when a turn's single span is longer than a request may be", () => {
    const batches = planBatches([turn([10, 410])], frames(420));
    expect(batches).toEqual([
      { startFrame: frames(10), endFrame: frames(310), turns: [{ index: 0, spans: [{ start_s: 0, end_s: 300 }], seconds: 300 }] },
      { startFrame: frames(310), endFrame: frames(420), turns: [{ index: 0, spans: [{ start_s: 0, end_s: 100 }], seconds: 100 }] },
    ]);
  });

  it("ends a cut chunk at the last span it carries, uploading no silence up to the cut", () => {
    // t1 starts inside t0's request but ends past it, so the cut falls at t1's start (200 s);
    // the 150 s of silence between t0's end and the cut is not uploaded.
    expect(planBatches([turn([5, 50]), turn([200, 320])], frames(400))).toEqual([
      { startFrame: frames(5), endFrame: frames(50), turns: [{ index: 0, spans: [{ start_s: 0, end_s: 45 }], seconds: 45 }] },
      { startFrame: frames(200), endFrame: frames(400), turns: [{ index: 1, spans: [{ start_s: 0, end_s: 120 }], seconds: 120 }] },
    ]);
    // Between two spans of one turn: the chunk ends at the earlier span's end (12.25 s), not at the next span (290 s).
    const [first] = planBatches([turn([10, 12.25], [290, 330])], frames(340));
    expect(first).toEqual({ startFrame: frames(10), endFrame: frames(12.25), turns: [{ index: 0, spans: [{ start_s: 0, end_s: 2.25 }], seconds: 2.25 }] });
  });

  it("keeps each request under Sonda's 512-window limit, even within 300 s", () => {
    // 600 spans of 0.3 s every 0.45 s in two turns: one window each, 600 in all.
    const spans = (offset: number) => Array.from({ length: 300 }, (_, i): [number, number] => [offset + i * 0.45, offset + i * 0.45 + 0.3]);
    const totalFrames = frames(280);
    const batches = planBatches([turn(...spans(0)), turn(...spans(135))], totalFrames);
    expect(batches.length).toBe(2);
    for (const batch of batches) checkBatch(batch, totalFrames);
    const sent = batches.flatMap((batch) => batch.turns.flatMap((item) => item.spans)).length;
    expect(sent).toBe(600);
  });

  it("plans every recording within Sonda's checks and loses no speech", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let round = 0; round < 25; round++) {
      const totalS = 60 + random() * 3600;
      const turns: Array<ReturnType<typeof turn>> = [];
      for (let at = random() * 10; at < totalS + 20;) {
        const spans: Array<[number, number]> = [];
        const count = 1 + Math.floor(random() * (random() < 0.1 ? 60 : 6));
        for (let i = 0; i < count; i++) {
          const length = random() < 0.05 ? 20 + random() * 400 : 0.2 + random() * 6;
          spans.push([at, at + length]);
          at += length + random() * 1.5;
        }
        turns.push(turn(...spans));
        at += random() * (random() < 0.05 ? 400 : 8);
      }
      const totalFrames = frames(totalS);
      const batches = planBatches(turns, totalFrames);
      for (const batch of batches) checkBatch(batch, totalFrames);
      // Speech sent per turn equals its spans clamped to the recording, less at most a sample per cut.
      const sent = new Map<number, number>();
      for (const batch of batches) for (const item of batch.turns) sent.set(item.index, (sent.get(item.index) ?? 0) + item.seconds);
      turns.forEach((item, index) => {
        const expected = item.spans.reduce((total, span) => total + Math.max(0, Math.min(span.endS, totalFrames / SPEECH_RATE) - span.startS), 0);
        expect(sent.get(index) ?? 0).toBeCloseTo(expected, 2);
      });
    }
  });

  it("reads a turn's score by id: 0-100 becomes 0-10, anything else is null", () => {
    const turns = { 0: { status: "ok", naturalness_score: 73.4 }, 1: { status: "no_speech", naturalness_score: null },
      2: { status: "ok", naturalness_score: 101 }, 3: { status: "ok", naturalness_score: null }, 4: { status: "ok" } };
    expect(turnScore(turns, "0")).toBeCloseTo(7.34);
    for (const id of ["1", "2", "3", "4", "5", "toString", "__proto__"]) expect(turnScore(turns, id), id).toBeNull();
  });

  it("combines a split turn by seconds of speech and skips unscored parts", () => {
    expect(combineParts([{ score: 8, seconds: 10 }, { score: 5, seconds: 15 }])).toBe(6.2);
    expect(combineParts([{ score: 8, seconds: 10 }, { score: null, seconds: 15 }])).toBe(8);
    expect(combineParts([{ score: null, seconds: 10 }])).toBeNull();
    expect(combineParts([])).toBeNull();
  });

  it("derives the request timeout from the speech sent, between a floor and a ceiling", () => {
    expect(batchTimeoutMs(0)).toBe(60_000);
    expect(batchTimeoutMs(12.2)).toBe(73_000);
    expect(batchTimeoutMs(300)).toBe(360_000);
    expect(batchTimeoutMs(10_000)).toBe(360_000);
  });

  it("names the scorer: batch UTMOS, its contract, the device and SONDA_VERSION", () => {
    expect(scorerFor(new Set(["cuda"]), "v3.1.0-cuda"))
      .toEqual({ id: "sonda-utmos-batch-v1", schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda", sondaVersion: "v3.1.0-cuda" });
    expect(scorerFor(new Set(["cuda", "cpu"]))).toMatchObject({ device: "mixed" });
    expect(scorerFor(new Set())).toEqual({ id: "sonda-utmos-batch-v1", schemaVersion: "1.0", model: "UTMOS22 Strong", device: null });
  });

  it("has no per-turn profile machinery left", () => {
    expect(existsSync("vox_eval_sondad/profiles")).toBe(false);
    const worker = readFileSync("vox_eval_sondad/sondad.mjs", "utf8");
    for (const legacy of ["/v1/profiles", "/v1/evaluations", "vox_naturalness", "profileVersion"]) expect(worker).not.toContain(legacy);
    expect(readFileSync("vox_eval_sondad/Dockerfile", "utf8")).not.toContain("profiles");
    for (const file of ["docs/DEPLOYMENT.md", "README.md", "CLAUDE.md", "scripts/vox-manager.sh"]) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/vox_naturalness|Sonda profile|SONDA_PROFILES_DIR/);
    }
  });
});
