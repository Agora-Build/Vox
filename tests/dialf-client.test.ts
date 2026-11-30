import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { DialfClient, DialfResponseError, probeDialf, REQUIRED_DIALF_STEPS, simReportFrom, withSim } from "../vox_eval_agentd/dialf-client";

// Fake dialfd: a Unix-socket line-JSON server scripted per-op (DialF
// docs/INTEGRATION.md contract shapes, v0.3.8).

type OpHandler = (req: any) => any | null; // null = no response (timeout test)

function fakeDialfd(
  handlers: Record<string, OpHandler>,
  failures: Record<string, { error: string; data?: unknown }> = {},
): { server: net.Server; sockPath: string } {
  const sockPath = path.join(os.tmpdir(), `fake-dialfd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`);
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (c) => {
      buf += c.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req: any;
        try { req = JSON.parse(line); } catch {
          conn.write(JSON.stringify({ id: "", done: true, ok: false, error: "parse error" }) + "\n");
          continue;
        }
        const failure = failures[req.op];
        if (failure) {
          conn.write(JSON.stringify({ id: req.id, done: true, ok: false, ...failure }) + "\n");
          continue;
        }
        const h = handlers[req.op];
        if (!h) {
          // Unknown op arrives uncorrelatable per contract §3.
          conn.write(JSON.stringify({ id: "", done: true, ok: false, error: `unknown variant \`${req.op}\`` }) + "\n");
          continue;
        }
        const out = h(req);
        if (out === null) continue; // deliberately no response
        conn.write(JSON.stringify({ id: req.id, done: true, ok: true, data: out }) + "\n");
      }
    });
  });
  server.listen(sockPath);
  return { server, sockPath };
}

const HEALTHY: Record<string, OpHandler> = {
  "server.info": () => ({ version: "0.3.8", ten_vad: "1.0", config_path: "/x" }),
  "server.manifest": () => ({
    executor: "dialf", version: "0.3.8", spec_version: "0.1",
    steps: [...REQUIRED_DIALF_STEPS, "sms.send", "control.wait", "control.log"],
    inline_orchestrated: ["sms.send"], extensions: [],
  }),
  "devices.list": () => [{ id: "phone-1", name: "Pixel", addr: "10.0.0.9", last_seen_ms: 100 }],
};

describe("DialfClient", () => {
  let rig: { server: net.Server; sockPath: string };

  beforeAll(() => { rig = fakeDialfd(HEALTHY); });
  afterAll(() => { rig.server.close(); });

  it("one-shot call returns data; ok:false becomes an Error, connection stays usable", async () => {
    const rig2 = fakeDialfd({
      ...HEALTHY,
      "call.dial": () => { throw new Error("unused"); },
    });
    const c = new DialfClient(rig2.sockPath);
    await c.connect();
    const info = (await c.call("server.info")) as any;
    expect(info.version).toBe("0.3.8");
    // Unknown op → ok:false with id:"" — must reject, not hang or disconnect.
    await expect(c.call("job.status")).rejects.toThrow(/unknown variant/);
    // The connection is still usable after the failure (contract §3).
    const again = (await c.call("server.info")) as any;
    expect(again.version).toBe("0.3.8");
    c.close();
    rig2.server.close();
  });

  it("keeps only matching, typed call diagnostics from a v0.3.24 failure frame", async () => {
    const rig = fakeDialfd(HEALTHY, {
      "job.run": {
        error: "call ended before it was answered (Android Telecom disconnect cause 7)",
        data: { call_diagnostics: {
          job_name: "vox-job-42",
          reason: "disconnected",
          call_id: "ac-3",
          elapsed_ms: 10_690,
          remote_number: "+15550109876",
          transitions: [
            { state: "dialing", elapsed_ms: 21 },
            { state: "ended", disconnect_cause: 7, elapsed_ms: 10_553 },
          ],
        } },
      },
    });
    const client = new DialfClient(rig.sockPath);
    await client.connect();
    try {
      const error = await client.call("job.run", { name: "vox-job-42" }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(DialfResponseError);
      expect((error as DialfResponseError).message).toBe(
        "dialf job.run: call ended before it was answered (Android Telecom disconnect cause 7)",
      );
      expect((error as DialfResponseError).callDiagnostics).toEqual({
        reason: "disconnected", callId: "ac-3", disconnectCause: 7, dialfElapsedMs: 10_690,
      });
      await expect(client.call("job.run", { name: "vox-job-43" })).rejects.toMatchObject({
        callDiagnostics: undefined,
      });
    } finally {
      client.close();
      rig.server.close();
    }
  });

  it("times out per-call when the daemon never answers", async () => {
    const rig3 = fakeDialfd({ "server.info": () => null });
    const c = new DialfClient(rig3.sockPath, 200);
    await c.connect();
    await expect(c.call("server.info")).rejects.toThrow(/timed out/);
    c.close();
    rig3.server.close();
  });
});

describe("resolveDialfSocketPath", () => {
  it("VOX_DIALF_SOCKET env override wins over all resolution", async () => {
    const { resolveDialfSocketPath } = await import("../vox_eval_agentd/dialf-client");
    expect(resolveDialfSocketPath({ VOX_DIALF_SOCKET: "/x/dialfd.sock" } as any)).toBe("/x/dialfd.sock");
  });
});

describe("probeDialf", () => {
  it("healthy daemon probes ok; SIM number read from sims.list (default SIM preferred)", async () => {
    const rig = fakeDialfd({
      ...HEALTHY,
      "sims.list": () => ({
        sims: [
          { slot: 0, sub_id: 1, number: "+15550001111", is_default: false },
          { slot: 1, sub_id: 2, number: "+15550009999", is_default: true },
        ],
      }),
    });
    const out = await probeDialf(rig.sockPath);
    expect(out).toEqual({ ok: true, version: "0.3.8", phoneNumber: "+15550009999" });
    rig.server.close();
  });

  it("probe still ok when no SIM exposes a number (carriers often don't provision it)", async () => {
    const rig = fakeDialfd({ ...HEALTHY, "sims.list": () => ({ sims: [{ slot: 0, sub_id: 1 }] }) });
    const out = await probeDialf(rig.sockPath);
    expect(out.ok).toBe(true);
    expect(out.phoneNumber).toBeUndefined();
    rig.server.close();
  });

  it("reports the default SIM's operator (name + MCC/MNC) when DialF exposes it", async () => {
    const rig = fakeDialfd({
      ...HEALTHY,
      "sims.list": () => ({
        sims: [
          { slot: 0, number: "+15550001111", is_default: false, operator_name: "AT&T", mcc: "310", mnc: "410" },
          { slot: 1, number: "+15550009999", is_default: true, operator: "Mint", mcc: "310", mnc: "260" },
        ],
      }),
    });
    const out = await probeDialf(rig.sockPath);
    expect(out.sim).toEqual({ number: "+15550009999", mcc: "310", mnc: "260", operatorName: "Mint" });
    rig.server.close();
  });

  it("today's DialF (slot / number / default only) → no sim report at all", async () => {
    const rig = fakeDialfd({ ...HEALTHY, "sims.list": () => ({ sims: [{ slot: 0, number: "+15550009999", is_default: true }] }) });
    const out = await probeDialf(rig.sockPath);
    expect(out.phoneNumber).toBe("+15550009999");
    expect(out.sim).toBeUndefined();
    rig.server.close();
  });

  it("fails closed on: unreachable socket, stub VAD, wrong spec, missing step, no phone", async () => {
    const un = await probeDialf(path.join(os.tmpdir(), "definitely-missing.sock"));
    expect(un.ok).toBe(false);

    const stub = fakeDialfd({ ...HEALTHY, "server.info": () => ({ version: "0.3.8", ten_vad: "stub" }) });
    expect((await probeDialf(stub.sockPath)).reason).toContain("ten_vad=stub");
    stub.server.close();

    const spec = fakeDialfd({ ...HEALTHY, "server.manifest": () => ({ spec_version: "0.2", steps: [...REQUIRED_DIALF_STEPS] }) });
    expect((await probeDialf(spec.sockPath)).reason).toContain("spec 0.2");
    spec.server.close();

    const missing = fakeDialfd({
      ...HEALTHY,
      "server.manifest": () => ({ spec_version: "0.1", steps: ["call.dial", "audio.play"] }),
    });
    expect((await probeDialf(missing.sockPath)).reason).toContain("missing steps");
    missing.server.close();

    const nophone = fakeDialfd({ ...HEALTHY, "devices.list": () => [] });
    expect((await probeDialf(nophone.sockPath)).reason).toBe("no phone connected");
    nophone.server.close();
  });
});

describe("simReportFrom / withSim (the register/heartbeat `sim` field)", () => {
  it("needs a number and both codes; accepts operator or operator_name; a numeric operator is the code pair", () => {
    expect(simReportFrom([{ number: "+15550009999", is_default: true, operator_name: "T-Mobile", mcc: "310", mnc: "260" }]))
      .toEqual({ number: "+15550009999", mcc: "310", mnc: "260", operatorName: "T-Mobile" });
    expect(simReportFrom([{ number: "+15550009999", operator: "310260" }]))
      .toEqual({ number: "+15550009999", mcc: "310", mnc: "260" });
    expect(simReportFrom([{ number: "+1 555 000 9999", mcc: "310", mnc: "26" }]))
      .toEqual({ number: "+15550009999", mcc: "310", mnc: "26" });
    expect(simReportFrom([{ number: "+15550009999", operator: "Mint" }])).toBeUndefined(); // name alone: no code
    expect(simReportFrom([{ number: "+15550009999", mcc: "310" }])).toBeUndefined();
    expect(simReportFrom([{ number: "+15550009999", mcc: 310, mnc: 260 }])).toBeUndefined();
    expect(simReportFrom([{ number: "5550009999", mcc: "310", mnc: "260" }])).toBeUndefined();
    expect(simReportFrom([{ mcc: "310", mnc: "260" }])).toBeUndefined();
    expect(simReportFrom([])).toBeUndefined();
  });

  it("uses the default SIM, like the number lookup", () => {
    expect(simReportFrom([
      { number: "+15550001111", mcc: "310", mnc: "410" },
      { number: "+15550009999", is_default: true, mcc: "310", mnc: "260" },
    ])?.number).toBe("+15550009999");
  });

  it("withSim adds `sim` only when there is a report", () => {
    expect(withSim({ agentId: 1 }, undefined)).toEqual({ agentId: 1 });
    expect(withSim({ agentId: 1 }, { number: "+15550009999", mcc: "310", mnc: "260" }))
      .toEqual({ agentId: 1, sim: { number: "+15550009999", mcc: "310", mnc: "260" } });
  });
});
