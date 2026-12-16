import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { isSensitiveResponsePath } from "../server/sensitive-paths";
import { adminRouteFiles } from "./helpers/admin-route-files";

// server/routes.ts plus every other Core module that registers admin routes
// (server/post-eval-workers.ts issues worker tokens), discovered the same way
// as tests/admin-routes.test.ts.
const ROUTE_FILES = Array.from(new Set(["server/routes.ts", ...adminRouteFiles()]));

/**
 * Every route whose handler returns a plaintext credential, discovered by
 * scanning the source rather than listed by hand.
 *
 * The hand-written version of this test asserted five known-good paths and so
 * could not detect a credential route nobody had added to either file — which
 * is exactly how `/api/eval-agent-tokens` and `/api/admin/users/:id/activation-link`
 * stayed missing while the suite was green. A list is only as good as the thing
 * that checks it.
 */
function credentialReturningRoutes(file: string): { route: string; line: number; text: string }[] {
  const lines = readFileSync(file, "utf8").split("\n");
  const CREDENTIAL = /\b(token|mintSecret|activationUrl|apiKey|secretKey)\b\s*[,:}]/;
  // tokenHash is a digest; tokenId/hasToken are references, not the value.
  // `token: {` is an object literal/type-annotation shape (e.g. call-argument
  // `token: { id: ..., dispatchTier: ... }` or a type annotation like
  // `token: { siteId: ...; region: ...; dispatchTier: ... }`), never a
  // plaintext credential value.
  const NOT_A_VALUE = /tokenHash|hasToken|tokenId|token:\s*null|token:\s*\{/;

  const found: { route: string; line: number; text: string }[] = [];
  let route: string | null = null;
  lines.forEach((raw, i) => {
    const decl = /app\.(get|post|patch|put|delete)\("([^"]+)"/.exec(raw);
    if (decl) route = decl[2];
    if (!route) return;
    // `.json(`, not only `res.json(`: a chained `res.set(...).status(201).json(...)` is a response too.
    const isResponseShape = raw.includes(".json(") || /^\s*(token|mintSecret|activationUrl|apiKey)\s*[,:]/.test(raw);
    if (!isResponseShape || !CREDENTIAL.test(raw) || NOT_A_VALUE.test(raw)) return;
    found.push({ route, line: i + 1, text: raw.trim().slice(0, 80) });
  });
  return found;
}

/** `/api/admin/users/:id/activation-link` -> a path the matcher would really see. */
const concrete = (route: string) => route.replace(/:[A-Za-z0-9_]+/g, "42");

describe("response-body redaction list", () => {
  it("covers EVERY route in server/routes.ts and the other admin route modules that returns a credential", () => {
    expect(ROUTE_FILES).toEqual(expect.arrayContaining(["server/routes.ts", "server/post-eval-workers.ts"]));
    const routes = ROUTE_FILES.flatMap(credentialReturningRoutes);
    // Guard the guard: if the scan silently stops matching, this test would
    // pass vacuously.
    expect(routes.length).toBeGreaterThanOrEqual(8);
    // Worker creation and rotation both return the plaintext worker token.
    expect(credentialReturningRoutes("server/post-eval-workers.ts").map((r) => r.route)).toEqual([
      "/api/admin/post-eval/workers", "/api/admin/post-eval/workers/:id",
    ]);

    const uncovered = [...new Set(routes.map((r) => r.route))]
      .filter((r) => !isSensitiveResponsePath(concrete(r)));
    expect(uncovered, `credential-returning routes missing from SENSITIVE_PATHS: ${uncovered.join(", ")}`).toEqual([]);
  });

  it("covers both secrets routes, which are not prefixes of one another", () => {
    expect(isSensitiveResponsePath("/api/secrets")).toBe(true);
    expect(isSensitiveResponsePath("/api/org-secrets")).toBe(true);
    expect("/api/org-secrets".startsWith("/api/secrets")).toBe(false); // why it needs its own entry
  });

  it("covers per-name and per-job sub-routes by prefix", () => {
    expect(isSensitiveResponsePath("/api/admin/post-eval/workers/42")).toBe(true);
    expect(isSensitiveResponsePath("/api/secrets/AGORA_CONSOLE_PASSWORD")).toBe(true);
    expect(isSensitiveResponsePath("/api/eval-agent/jobs/123/secrets")).toBe(true);
    for (const route of ["/api/eval-agent/jobs/123/account-session", "/api/brokers/account-session"]) {
      for (const suffix of ["", "/restore", "/checkpoints", "/release"]) {
        expect(isSensitiveResponsePath(`${route}${suffix}`)).toBe(true);
      }
    }
  });

  it("does not redact ordinary routes", () => {
    for (const p of ["/api/eval-flows", "/api/metrics/realtime", "/api/eval-agents", "/api/config"]) {
      expect(isSensitiveResponsePath(p)).toBe(false);
    }
  });

  it("never logs browser frames, command responses, or verification-link outcomes", () => {
    for (const suffix of ["", "/viewers", "/viewers/private-grant/frame", "/viewers/private-grant/commands", "/cancel-job"]) {
      expect(isSensitiveResponsePath(`/api/eval-jobs/42/browser${suffix}`)).toBe(true);
    }
  });
});
