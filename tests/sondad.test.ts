import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  checkSondaUrl, describeError, downloadRecording, InfraFailure, isPrivateAddress, JobFailure,
  poll, renewLease, sondaReady, toTenPointScale, validateClaim, work,
} from "../vox_eval_sondad/sondad.mjs";

/**
 * vox-eval-sondad (vox_eval_sondad/sondad.mjs) against stub Core and Sonda
 * HTTP servers. Covers what does not depend on how Sonda is asked to score:
 * the SONDA_URL rule, claim validation, the 0-100 → 0-10 scale, the recording
 * download and its hash check, lease renewal, claiming only while Sonda is
 * ready, and the infrastructure / per-job / lease-lost reports.
 */

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>;
interface Stub { url: URL; calls: Array<{ method: string; path: string; headers: IncomingMessage["headers"]; body: string }>; routes: Map<string, Handler>; server: Server }

async function stub(): Promise<Stub> {
  const calls: Stub["calls"] = [];
  const routes = new Map<string, Handler>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const path = new URL(req.url!, "http://stub").pathname;
    calls.push({ method: req.method!, path, headers: req.headers, body });
    const handler = routes.get(`${req.method} ${path}`);
    if (!handler) { res.statusCode = 404; res.end(); return; }
    await handler(req, res, body);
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
  afterEach(() => {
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

  it("reports Sonda readiness as an infrastructure failure", async () => {
    sonda.routes.set("GET /v1/profiles", status(503));
    expect(await rejection(sondaReady(sonda.url, new AbortController().signal))).toMatchObject({ name: "InfraFailure", reason: "scorer-unavailable" });
  });

  it("claims nothing while Sonda is not ready, backing off, and claims again once it is", async () => {
    let ready = false;
    const isReady = async () => {
      if (!ready) throw new InfraFailure("scorer-unavailable", "Sonda is not ready: TypeError: fetch failed");
      return { version: "1.0.0" };
    };
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", status(204));
    const state = { failures: 0 };
    const options = { vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, state, log, ready: isReady };
    expect(await poll(options)).toBe(5000);
    expect(await poll(options)).toBe(10_000);
    expect(await poll(options)).toBe(20_000);
    expect(core.calls).toEqual([]);
    expect(logs).toHaveLength(1); // logged once per outage, not per poll
    ready = true;
    expect(await poll(options)).toBe(5000); // idle: Core had nothing to claim
    expect(core.calls.map((call) => call.path)).toEqual(["/api/vox-eval-sondad/jobs/claim"]);
    expect(state.failures).toBe(0);
  });

  it("releases a job when storage is down, without counting an attempt, and backs off", async () => {
    core.routes.set("POST /api/vox-eval-sondad/jobs/claim", (_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(claim())); });
    core.routes.set(`GET ${jobPath}/recordings/0`, status(503));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    const state = { failures: 0 };
    const wait = await poll({ vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, state, log,
      ready: async () => ({ version: "1.0.0" }) });
    expect(wait).toBe(5000);
    expect(state.failures).toBe(1);
    expect(completions()).toEqual([{ released: true, reason: "storage-unavailable" }]);
    const complete = core.calls.find((call) => call.path === `${jobPath}/complete`)!;
    expect(complete.headers["x-vox-voice-lease"]).toBe(lease);
    expect(logs.join("\n")).toContain("Result 41 released (storage-unavailable)");
    expect(logs.join("\n")).not.toMatch(/https?:\/\//);
  });

  it("fails a job for its own recording or input, counting an attempt", async () => {
    core.routes.set(`GET ${jobPath}/recordings/0`, serve(Buffer.from("RIFF-agent-recordinx")));
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    const base = { vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, profile: { version: "1.0.0" }, log };
    expect(await work({ ...base, claim: claim() })).toEqual({ outcome: "failed", reason: "recording-mismatch" });
    expect(await work({ ...base, claim: claim({ agentChannel: 5 }) })).toEqual({ outcome: "failed", reason: "invalid-input" });
    expect(completions()).toEqual([{ failed: true, reason: "recording-mismatch" }, { failed: true, reason: "invalid-input" }]);
    expect(core.calls.filter((call) => call.path.endsWith("/recordings/0"))).toHaveLength(1); // nothing downloaded for the invalid claim
    expect(sonda.calls).toEqual([]);
  });

  it("reports nothing once the lease is lost, whether Core says so or the renewal does", async () => {
    core.routes.set(`POST ${jobPath}/complete`, status(204));
    core.routes.set(`GET ${jobPath}/recordings/0`, status(409));
    const base = { vox: core.url, sonda: sonda.url, auth, stop: new AbortController().signal, profile: { version: "1.0.0" }, log };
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
    expect(await work({ vox: core.url, sonda: sonda.url, auth, stop: stop.signal, profile: { version: "1.0.0" }, log, claim: claim() }))
      .toEqual({ outcome: "released", reason: "worker-stopping" });
    expect(completions()).toEqual([{ released: true, reason: "worker-stopping" }]);
  });
});
