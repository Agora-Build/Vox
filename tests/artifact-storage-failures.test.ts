import dns from "node:dns";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ userConfig: vi.fn() }));
vi.mock("../server/storage", () => ({ storage: { getUserStorageConfig: mocks.userConfig }, decryptValue: (value: string) => value }));

import { artifactStorageFailure, getArtifactObjectStream } from "../server/s3";
import { StorageEndpointError } from "../server/storage-endpoint";

/**
 * How a failed artifact download is classified for the Post-Eval recording
 * route (server/voice-naturalness.ts answers missing → 404, refused → 403,
 * unavailable → 503). The real S3 SDK talks to a stub S3 server, so the error
 * objects are the ones Core sees. The owner's own bucket refusing (400/401/403,
 * or the SSRF guard) is that job's problem; the same answer from system
 * storage, throttling, 5xx and network failures are outages.
 */

let server: Server;
let endpoint: string;
let reply: { status: number; code?: string } = { status: 200 };

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    res.statusCode = reply.status;
    if (reply.code) {
      res.setHeader("Content-Type", "application/xml");
      res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${reply.code}</Code><Message>fixture</Message><RequestId>r1</RequestId></Error>`);
    } else res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

describe("artifact storage failure classes", () => {
  const owner = () => mocks.userConfig.mockResolvedValue({
    s3Endpoint: endpoint, s3Bucket: "owner-bucket", s3Region: "auto", s3AccessKeyId: "fixture-id", s3SecretAccessKey: "fixture-secret",
  });
  const system = () => {
    mocks.userConfig.mockResolvedValue(undefined);
    vi.stubEnv("S3_ENDPOINT", endpoint); vi.stubEnv("S3_BUCKET", "system-bucket");
    vi.stubEnv("S3_ACCESS_KEY_ID", "fixture-system-id"); vi.stubEnv("S3_SECRET_ACCESS_KEY", "fixture-system-secret");
  };
  const classify = async (answer: typeof reply) => {
    reply = answer;
    const error = await getArtifactObjectStream(7, "jobs/1/recordings/a.wav", new AbortController().signal)
      .then((object) => { object.close(); throw new Error("expected a storage failure"); }, (caught: unknown) => caught);
    return artifactStorageFailure(error);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Lets the owner's bucket be this loopback stub; the guard itself is checked below.
    vi.stubEnv("VOX_STORAGE_ALLOW_PRIVATE", "1");
    for (const name of ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) vi.stubEnv(name, "");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("counts the owner's own bucket refusing definitively against the job", async () => {
    owner();
    for (const answer of [
      { status: 403, code: "AccessDenied" }, { status: 403, code: "InvalidAccessKeyId" },
      { status: 403, code: "SignatureDoesNotMatch" }, { status: 400, code: "AuthorizationHeaderMalformed" },
      { status: 400, code: "InvalidBucketName" }, { status: 401 },
    ]) expect(await classify(answer), JSON.stringify(answer)).toBe("refused");
    expect(await classify({ status: 404, code: "NoSuchKey" })).toBe("missing");
  });

  it("treats throttling, 5xx, timing refusals and network failures from the owner's bucket as outages", async () => {
    owner();
    for (const answer of [
      { status: 503, code: "SlowDown" }, { status: 500, code: "InternalError" }, { status: 502 }, { status: 429 },
      { status: 400, code: "RequestTimeout" }, { status: 403, code: "RequestTimeTooSkewed" },
    ]) expect(await classify(answer), JSON.stringify(answer)).toBe("unavailable");
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    mocks.userConfig.mockResolvedValue({ s3Endpoint: `http://127.0.0.1:${port}`, s3Bucket: "b", s3Region: "auto", s3AccessKeyId: "i", s3SecretAccessKey: "s" });
    expect(await classify({ status: 200 })).toBe("unavailable");
  }, 30_000);

  it("refuses the job when the SSRF guard refuses the owner's endpoint, by URL or by what it resolves to", async () => {
    vi.stubEnv("VOX_STORAGE_ALLOW_PRIVATE", "");
    mocks.userConfig.mockResolvedValue({ s3Endpoint: "https://127.0.0.1", s3Bucket: "b", s3Region: "auto", s3AccessKeyId: "i", s3SecretAccessKey: "s" });
    expect(await classify({ status: 200 })).toBe("refused");
    // A public-looking name that resolves into the private network, refused on the connection itself.
    vi.spyOn(dns, "lookup").mockImplementation(((_host: string, _options: unknown, callback: (err: null, addresses: dns.LookupAddress[]) => void) =>
      callback(null, [{ address: "10.0.0.7", family: 4 }])) as unknown as typeof dns.lookup);
    mocks.userConfig.mockResolvedValue({ s3Endpoint: "https://storage.example.test", s3Bucket: "b", s3Region: "auto", s3AccessKeyId: "i", s3SecretAccessKey: "s" });
    reply = { status: 200 };
    const error = await getArtifactObjectStream(7, "k", new AbortController().signal).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(StorageEndpointError);
    expect(artifactStorageFailure(error)).toBe("refused");
  });

  it("treats system storage refusing Core, or not configured, as an outage for every job", async () => {
    system();
    for (const answer of [{ status: 403, code: "AccessDenied" }, { status: 403, code: "InvalidAccessKeyId" }, { status: 400, code: "AuthorizationHeaderMalformed" }]) {
      expect(await classify(answer), JSON.stringify(answer)).toBe("unavailable");
    }
    expect(await classify({ status: 404, code: "NoSuchKey" })).toBe("missing");
    for (const name of ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) vi.stubEnv(name, "");
    expect(await classify({ status: 200 })).toBe("unavailable");
  });
});
