import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { randomUUID, createHash } from "crypto";
import { type Server } from "http";
import { z } from "zod";
import { storage, hashToken, generateSecureToken, generateEvalAgentToken, generateBrokerRegistrationToken, mergeEvalConfig, buildJobSnapshot, validateEvalFlowConfig, validateEvalSetConfig, encryptValue, decryptValue, isEncryptionConfigured, JobExecutionIdentityError, type MetricSourceRow, type RegionQueryScope, type MetricTier } from "./storage";
import { parseNextCronRun } from "./cron";
import { compareVersions } from "./aeval-seed";
import { effectiveDispatchIdentity, agentListFilter, explainWaiting, type WaitAgent } from "./job-wait";
import { STALE_THRESHOLD_MINUTES } from "./scheduler"; // the online window the reapers use
import { settleEndedJobsNow } from "./settle-now";
import { leaderboardGroupKey, parseMetricsWindow, parseMetricsTransport, parseMetricsTags, validateMetricsQuery, tagsCacheKey, groupValue, emptyGroupValue, accessColumn, wantsAccessColumns } from "./metrics-params";
import { clientIp } from "./client-ip"; // the real caller behind Cloudflare/Traefik
import { SECRET_NAME_PATTERN, collectSecretRefs, secretValueError } from "@shared/secrets";
import { parseTags, LINK_VALUES, effectiveTags, publicLineLookup, type TagBoard } from "@shared/tags";
import { publicEvalFlow, publicEvalJob } from "./network-response";
import { deriveScheduleStatus } from "@shared/schedule-status";
import { regionSiteSequence } from "@shared/regions";
import { parseMetricsDetailWindow } from "@shared/metrics-window";
import { MetricsCache } from "./metrics-cache";
import rateLimit from "express-rate-limit";
import { registerApiV1Routes } from "./routes-api-v1";
import { generateSignedUrlForUser, getArtifactObjectStream, userBucket, putObject, getObjectStream, deleteObject, type UserBucket } from "./s3";
import { artifactPreviewUrl, registerArtifactPreviewRoutes } from "./artifact-preview";
import { getVoiceNaturalness, registerVoiceNaturalnessRoutes, voiceInputs } from "./voice-naturalness";
import { registerPostEvalWorkerRoutes } from "./post-eval-workers";
import { checkStorageEndpoint, StorageEndpointError } from "./storage-endpoint";
import { parseWavHeader, analyzeWavError, ANALYZE_MAX_BYTES, ANALYZE_HEADER_BYTES } from "@shared/wav";
import type { EvalJob, InsertEvalJob, InsertEvalResult, JobSnapshot } from "@shared/schema";
import { forAgentJobList, pipeToResponse } from "./analyze";
import { validateTierChoice, resolveTargetedDispatch, filterDispatchableAgents } from "./dispatch";
import { getMarketplace } from "./marketplace";
import { isAlreadyMemberError, getOrganizations, requireOrganizations, type Membership, type OrgSecretRow } from "./organizations";
import { fingerprintCredential, formatLastFailedHttpStatus, parseLastFailedHttpStatus } from "@shared/credentials";
import { parseNetSignalsUpdate } from "./net-signals-update";
import { noteSimReport } from "./sim-carrier";
import { receiveAgentNetworkEvents, getJobNetworkHistory, NetworkReportError } from "./network-events";
import { sessionScopeForEvalFlow, ensureSession, stampOwnerSession, credentialKeyFor, SESSION_FRESH_MARGIN_SECONDS, classifyReferencedSecrets, findBrokeredMisuse, resolveBrokerType, type SessionNeed, detectSessionNeed, resolvableSecretSources, secretGate, evalSetMayUseSecrets, secretsJobFills, runDialogEvalSetProblem, missingEvalFlowSecrets, runtimeSecretsForRun, ownedCredentialPoolViolation } from "./auth-session";
import { credentialAgentViolation, credentialPoolViolation, ownsCredentialScope, isPersonalCredentialAgent } from "./credential-policy";
import { createCredentialTrialJob, findCredentialTrialJob, getCredentialTrialAllowance, CredentialTrialError, jobMayUseCredentials } from "./credential-trials";
import { registerCredentialTrialRoutes } from "./routes-credential-trials";
import { registerAccountSessionRoutes } from "./routes-account-sessions";
import { accountSessionStore, runtimeAccountAuthority, runtimeAccountCredentialDelivery } from "./account-session-service";
import { accountProvider, accountSetupForJob } from "@shared/account-session-setup";
import { AccountSessionError } from "./account-session-binding";
import { registerBrowserAssistanceRoutes, canAccessJobBrowser } from "./routes-browser-assistance";
import { hasBrowserAssistance } from "./browser-agent-bridge";
import { BrowserAccessError, resolveBrowserTarget } from "./browser-target";
import { flowTrialLimitsSchema } from "@shared/credential-trials";
import { validateRegisterPayload, publishBrokerMintSecret, getBrokerTarget, routeToBroker, executeViaBroker, KNOWN_BROKER_TYPES, probeAndRecordBroker } from "./broker-registry";
import { resolveRestfulTemplate } from "./restful-exec";
import { validateRestfulTrigger, parseStepsScript, stepsContainCallDial, unsupportedFrameworkError } from "./storage";
import { PHONE_NUMBER_RE } from "@shared/steps";
import { deriveApiKeyStatus } from "./api-key-status";
import { isStaleOfflineAgent } from "./agent-liveness";
import { runAgentLocationCheck, LOCATION_RECHECK_HOURS, getGeoipAttribution, reloadGeoReaders } from "./location";
import {
  refreshGeoipDatabases,
  getGeoipRefreshStatus,
  getMaxmindKey,
  resolveGeoipSource,
  saveMaxmindKey,
  clearMaxmindKey,
  validateMaxmindKeyInput,
  GEOIP_DIR,
} from "./geoip-refresh";
import {
  getTwilioCredentials,
  saveTwilioCredentials,
  clearTwilioCredentials,
  validateTwilioCredentialsInput,
  maskAccountSid,
  lookupAndStoreFlowLine,
  startFlowLineRefresh,
  withLineLookupState,
} from "./number-lookup";
import { promises as fsp } from "fs";
import path from "path";
import {
  hashPassword,
  verifyPassword,
  generateToken,
  getInitCode,
  isSystemInitialized,
  markSystemInitialized,
  getCurrentUser,
  requireAuth,
  requireAdmin,
  requirePrincipal,
  requireOrgAdmin,
  requireAuthOrApiKey,
  generateApiKey,
} from "./auth";
import { calculateSeatPrice } from "./pricing";
import {
  isAgoraConfigured,
  isModeratorConfigured,
  generateRtcToken,
  generateEventChannelName,
  MODERATOR_UID,
  startModerator,
  stopModerator,
  speakModerator,
  buildAnnouncementPrompt,
  buildBriefingPrompt,
  buildStartPrompt,
  buildEndPrompt,
} from "./agora";
import {
  isStripeConfigured,
  isStripeTestMode,
  createStripeCustomer,
  createSetupIntent,
  createPaymentIntent,
  getPaymentMethodDetails,
  attachPaymentMethod,
  detachPaymentMethod,
  constructWebhookEvent,
  getStripePublishableKey,
} from "./stripe";

// Org resource permission helpers live in ./permissions so the background
// scheduler shares the exact same authorization logic as the API.
import {
  canAccessResource,
  canEditResource,
  isOwnerOrOrgManager,
  canCreateEvalFlowSecrets,
  canRunEvalFlow,
  canScheduleEvalFlow,
  sameOrg,
  isSessionServable, isOwnerOperatedAgent,
  hasOrg,
  canViewJob,
  canCancelJob,
  parseJobScope,
  jobListFilter,
} from "./permissions";

// Schedule lifecycle: a schedule is created with a 90-day expiry and can be
// Extended by the same window. Past expiry the scheduler stops firing it.
const SCHEDULE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

// Computed per-request, never stored: an org-owned evalFlow's schedule can't
// dispatch on an instance without the organizations plugin/feature installed.
export function scheduleDispatchBlocked(evalFlowOrganizationId: number | null) {
  return getOrganizations() === null && evalFlowOrganizationId != null
    ? { reason: "organizations-unavailable", detail: "Organization plugin/feature not enabled" }
    : null;
}

type RegionLocationRecord = Awaited<ReturnType<typeof storage.getAllRegionLocations>>[number];

function locationForRegion(siteId: string, locations: RegionLocationRecord[]): RegionLocationRecord | undefined {
  return [...locations]
    .sort((a, b) => b.baseId.length - a.baseId.length)
    .find((location) => regionSiteSequence(siteId, location.baseId) !== null);
}

function regionMetadata(siteId: string | null, locations: RegionLocationRecord[]) {
  if (!siteId) return {
    regionLabel: siteId,
    regionBaseId: null,
    city: null,
    countryCode: null,
    countryName: null,
    macroRegionCode: null,
    macroRegionName: null,
  };
  const location = locationForRegion(siteId, locations);
  if (!location) return {
    regionLabel: siteId,
    regionBaseId: null,
    city: null,
    countryCode: null,
    countryName: null,
    macroRegionCode: null,
    macroRegionName: null,
  };
  const sequence = siteId.slice(location.baseId.length + 1);
  return {
    regionLabel: `${location.displayName} ${sequence.padStart(2, "0")}`,
    regionBaseId: location.baseId,
    city: location.city,
    countryCode: location.countryCode,
    countryName: location.countryName,
    macroRegionCode: location.macroRegionCode,
    macroRegionName: location.macroRegionName,
  };
}

function serializeRegionLocation(location: RegionLocationRecord) {
  return {
    ...location,
    allocatedRegions: Array.from(
      { length: Math.max(0, location.nextSequence - 1) },
      (_, index) => `${location.baseId}-${String(index + 1).padStart(2, "0")}`,
    ),
  };
}

async function parseRegionQueryScope(query: {
  siteId?: unknown;
  location?: unknown;
  country?: unknown;
  macroRegion?: unknown;
  regionScope?: unknown;
}): Promise<{ scope?: RegionQueryScope; cacheKey: string } | { error: string }> {
  if (query.regionScope !== undefined) {
    if ([query.siteId, query.location, query.country, query.macroRegion].some((value) => value !== undefined && value !== "")) {
      return { error: "regionScope cannot be combined with siteId, location, country, or macroRegion" };
    }
    const rawScopes = Array.isArray(query.regionScope) ? query.regionScope : [query.regionScope];
    const scopes = rawScopes.flatMap((value) => typeof value === "string" ? value.split(",") : []);
    if (scopes.length === 0 || scopes.some((value) => !value.trim())) {
      return { error: "regionScope must contain one or more hierarchy scopes" };
    }

    // "unverified" is a literal scope entry (no level:value pair) selecting
    // results with no siteId at all — self-hosted/unverified agents. It can
    // stand alone or combine with hierarchy scopes (OR'd together).
    let unverified = false;
    const hierScopes = scopes.filter((s) => {
      if (s.trim() === "unverified") { unverified = true; return false; }
      return true;
    });

    if (hierScopes.length === 0) {
      if (!unverified) return { error: "regionScope must contain one or more hierarchy scopes" };
      return { scope: { unverified: true }, cacheKey: "unverified" };
    }

    const locations = await storage.getAllRegionLocations();
    const baseIds = new Set<string>();
    for (const rawScope of hierScopes) {
      const [level, rawValue, extra] = rawScope.trim().split(":");
      if (extra !== undefined || !rawValue || !["macro", "country", "location"].includes(level)) {
        return { error: "regionScope entries must be macro:<code>, country:<code>, location:<baseId>, or unverified" };
      }
      const value = level === "country" ? rawValue.toUpperCase() : rawValue.toLowerCase();
      const matches = locations.filter((entry) =>
        level === "macro" ? entry.macroRegionCode === value
          : level === "country" ? entry.countryCode === value
          : entry.baseId === value
      );
      if (matches.length === 0) return { error: `Unknown regionScope: ${rawScope}` };
      for (const match of matches) baseIds.add(match.baseId);
    }
    const sortedBaseIds = Array.from(baseIds).sort();
    return {
      scope: { baseIds: sortedBaseIds, ...(unverified ? { unverified } : {}) },
      cacheKey: `scopes:${sortedBaseIds.join(",")}${unverified ? "+unverified" : ""}`,
    };
  }

  const supplied = [
    ["siteId", query.siteId],
    ["location", query.location],
    ["country", query.country],
    ["macroRegion", query.macroRegion],
  ].filter(([, value]) => value !== undefined && value !== "");
  if (supplied.length > 1) {
    return { error: "Use only one region filter: siteId, location, country, or macroRegion" };
  }
  if (supplied.length === 0) return { cacheKey: "all" };

  const [kind, rawValue] = supplied[0];
  if (typeof rawValue !== "string") return { error: `${kind} must be a string` };
  const value = rawValue.trim();
  if (!value) return { error: `${kind} cannot be empty` };

  if (kind === "siteId") {
    if (!(await storage.isAllocatedSite(value, false))) {
      return { error: "siteId must be an exact allocated site ID" };
    }
    return { scope: { siteId: value }, cacheKey: `siteId:${value}` };
  }

  const locations = await storage.getAllRegionLocations();
  if (kind === "location") {
    const location = locations.find((entry) => entry.baseId === value);
    if (!location) return { error: "Unknown region location" };
    return { scope: { baseIds: [location.baseId] }, cacheKey: `location:${location.baseId}` };
  }
  if (kind === "country") {
    const countryCode = value.toUpperCase();
    const baseIds = locations
      .filter((entry) => entry.countryCode === countryCode)
      .map((entry) => entry.baseId);
    if (baseIds.length === 0) return { error: "Unknown country code" };
    return { scope: { baseIds }, cacheKey: `country:${baseIds.slice().sort().join(",")}` };
  }

  const macroRegionCode = value.toLowerCase();
  const baseIds = locations
    .filter((entry) => entry.macroRegionCode === macroRegionCode)
    .map((entry) => entry.baseId);
  if (baseIds.length === 0) return { error: "Unknown macro-region code" };
  return { scope: { baseIds }, cacheKey: `macroRegion:${baseIds.slice().sort().join(",")}` };
}

// Elo rating calculation for Clash matches
// Lower latency = better. Compare median response latency to determine winner.
async function updateClashEloRatings(
  agentAId: number,
  agentBId: number,
  metricsA: { responseLatencyMedian?: number | null; turnCount?: number | null },
  metricsB: { responseLatencyMedian?: number | null; turnCount?: number | null },
) {
  const K = 32; // Standard Elo K-factor

  const ratingA = await storage.getClashEloRating(agentAId);
  const ratingB = await storage.getClashEloRating(agentBId);
  const ra = ratingA?.rating ?? 1500;
  const rb = ratingB?.rating ?? 1500;

  // Expected scores
  const ea = 1 / (1 + Math.pow(10, (rb - ra) / 400));
  const eb = 1 / (1 + Math.pow(10, (ra - rb) / 400));

  // Determine outcome: lower latency wins, draw if within 10%
  let sa: number, sb: number;
  let aWin = 0, aLoss = 0, aDraw = 0;
  let bWin = 0, bLoss = 0, bDraw = 0;

  const latA = metricsA.responseLatencyMedian;
  const latB = metricsB.responseLatencyMedian;

  if (latA != null && latB != null && latA > 0 && latB > 0) {
    const ratio = latA / latB;
    if (ratio < 0.9) {
      // A wins (lower latency)
      sa = 1; sb = 0; aWin = 1; bLoss = 1;
    } else if (ratio > 1.1) {
      // B wins
      sa = 0; sb = 1; aLoss = 1; bWin = 1;
    } else {
      // Draw
      sa = 0.5; sb = 0.5; aDraw = 1; bDraw = 1;
    }
  } else {
    // Can't determine, draw
    sa = 0.5; sb = 0.5; aDraw = 1; bDraw = 1;
  }

  const newRa = Math.round(ra + K * (sa - ea));
  const newRb = Math.round(rb + K * (sb - eb));

  await storage.upsertClashEloRating(agentAId, {
    rating: newRa,
    matchCount: (ratingA?.matchCount ?? 0) + 1,
    winCount: (ratingA?.winCount ?? 0) + aWin,
    lossCount: (ratingA?.lossCount ?? 0) + aLoss,
    drawCount: (ratingA?.drawCount ?? 0) + aDraw,
  });

  await storage.upsertClashEloRating(agentBId, {
    rating: newRb,
    matchCount: (ratingB?.matchCount ?? 0) + 1,
    winCount: (ratingB?.winCount ?? 0) + bWin,
    lossCount: (ratingB?.lossCount ?? 0) + bLoss,
    drawCount: (ratingB?.drawCount ?? 0) + bDraw,
  });
}

/**
 * The org-runtime decrypt tail, moved here verbatim from
 * storage.getDecryptedOrgRuntimeSecrets (now deleted): the ciphertext rows come
 * from the `vox.organizations` seam, which traffics in ciphertext only, so the
 * decrypt has to happen on the Core side of the boundary — `decryptValue` and
 * the key never cross it.
 *
 * RUNTIME rows only. A `brokerType != null` row is a Core-only login credential
 * and is structurally excluded here — it never reaches an agent by any path.
 *
 * NO internal fence: this is a bare decrypt tail, and its safety depends
 * entirely on `orgRuntimeSecretsForJob` below being its ONLY caller. That
 * invariant is pinned by tests/organizations-boundary.test.ts (Ruling H), which
 * scans source for references to this identifier.
 *
 * Not exported, and a decrypt failure propagates rather than being swallowed —
 * both exactly as the storage method behaved.
 */
function decryptOrgRuntimeRows(rows: OrgSecretRow[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const s of rows) {
    if (s.brokerType != null) continue; // Core-only — never sent to agents
    result[s.name] = decryptValue(s.encryptedValue);
  }
  return result;
}

/**
 * R3 — THE ORG-CREDENTIAL FENCE. This is the check that stops one organization
 * from spending another organization's credentials, so it lives in Core: the
 * decision is authorization, and Core authorizes (design §4). Storage supplies
 * the job→evalFlow→org scope (`getJobOrgSecretScope`) and decides nothing; the
 * secret ROWS come from the seam and are decrypted here, in Core.
 *
 * The creator's membership comes from the `vox.organizations` seam; the
 * evalFlow's owning org (`evalFlowOrgId`) is a Core FK column compared as an
 * opaque integer. Verdicts are identical to the pre-seam
 * `creator.organizationId !== evalFlow.organizationId`:
 *   - creator in the evalFlow's org  → the org's runtime secrets
 *   - creator in ANOTHER org         → {}   (cross-org spend, never allowed)
 *   - creator in no org / unknown    → {}
 *   - no org scope (personal/pooled) → {}   (caller uses the personal path)
 *   - provider ABSENT                → {}   fail closed, and never a throw:
 *     this path can tolerate "no org", and a job losing its secrets is strictly
 *     safer than a job getting someone else's.
 * Provider FAILURE still propagates (the caller's 500) — "cannot answer" is not
 * "no".
 */
export async function orgRuntimeSecretsForJob(jobId: number): Promise<Record<string, string>> {
  const scope = await storage.getJobOrgSecretScope(jobId);
  if (!scope) return {};
  // The fence's SINGLE absence exit, resolved once and reused for both seam
  // reads below. `{}`, not a throw — and note the DELIBERATE asymmetry with
  // server/auth-session.ts, where the same absence throws: this fence is a
  // dispatch-tier FILTER whose safe answer is "no secrets" (a job losing its
  // secrets beats a job getting someone else's), whereas a mint is a committed
  // org operation whose failure must be loud and land in webSessions.lastError
  // instead of silently producing a credential-less browse.
  //
  // Hoisted deliberately: a per-read `getOrganizations()` check on the
  // verdict-pass side would be DEAD code, because an absent provider makes
  // `creatorMembership` null and `null?.organizationId !== evalFlowOrgId` already
  // returns below. One reachable exit beats two, one of which never runs.
  const orgs = getOrganizations();
  if (!orgs) return {};
  const creatorMembership = scope.createdBy != null
    ? await orgs.getMembership(scope.createdBy)
    : null;
  if (creatorMembership?.organizationId !== scope.evalFlowOrgId) {
    const job = await storage.getEvalJob(jobId);
    if (!job || !await jobMayUseCredentials(job)) return {};
  }
  return decryptOrgRuntimeRows(await orgs.listOrgSecrets(scope.evalFlowOrgId));
}

/**
 * The trusted-exec sibling of orgRuntimeSecretsForJob (design 2026-09-21 §5):
 * SAME fence (creator's seam membership must equal the evalFlow's org; provider
 * absence fails closed to {}), but decrypts ALL classes — brokered rows
 * included — because the caller is the Core→broker restful path, where nothing
 * but the sanitized result ever reaches an agent. Never expose its output on
 * an agent-visible response.
 */
export async function orgAllSecretsForTrustedExec(jobId: number): Promise<Record<string, string>> {
  const scope = await storage.getJobOrgSecretScope(jobId);
  if (!scope) return {};
  const orgs = getOrganizations();
  if (!orgs) return {};
  const creatorMembership = scope.createdBy != null
    ? await orgs.getMembership(scope.createdBy)
    : null;
  if (creatorMembership?.organizationId !== scope.evalFlowOrgId) {
    const job = await storage.getEvalJob(jobId);
    if (!job || !await jobMayUseCredentials(job)) return {};
  }
  const result: Record<string, string> = {};
  for (const s of await orgs.listOrgSecrets(scope.evalFlowOrgId)) {
    result[s.name] = decryptValue(s.encryptedValue);
  }
  return result;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  registerCredentialTrialRoutes(app);
  registerAccountSessionRoutes(app);
  registerBrowserAssistanceRoutes(app);
  registerVoiceNaturalnessRoutes(app);
  registerPostEvalWorkerRoutes(app);
  registerArtifactPreviewRoutes(app, {
    user: getCurrentUser,
    job: (id) => storage.getEvalJob(id),
    flow: (id) => storage.getEvalFlow(id),
    results: (id) => storage.getEvalResultsByJob(id),
    canView: canViewJob,
    open: getArtifactObjectStream,
  });
  
  // ==================== AUTH ROUTES ====================

  app.get("/api/auth/status", async (req, res) => {
    try {
      const initialized = await isSystemInitialized();
      const user = await getCurrentUser(req);
      res.json({
        initialized,
        user: user ? {
          id: user.id,
          username: user.username,
          email: user.email,
          plan: user.plan,
          isAdmin: user.isAdmin,
          isEnabled: user.isEnabled,
          emailVerified: !!user.emailVerifiedAt,
          organizationId: user.membership?.organizationId ?? null,
          orgRole: user.membership?.role ?? null,
          hasPassword: !!user.passwordHash,
        } : null
      });
    } catch (error) {
      console.error("Error getting auth status:", error);
      res.status(500).json({ error: "Failed to get auth status" });
    }
  });

  app.post("/api/auth/init", async (req, res) => {
    try {
      const initialized = await isSystemInitialized();
      if (initialized) {
        return res.status(400).json({ error: "System already initialized" });
      }

      const { code, adminEmail, adminPassword, adminUsername } = req.body;
      
      if (!code || !adminEmail || !adminPassword || !adminUsername) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      if (adminPassword.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters" });
      }

      const expectedCode = getInitCode();
      if (code !== expectedCode) {
        return res.status(403).json({ error: "Invalid initialization code" });
      }

      const existingUser = await storage.getUserByEmail(adminEmail);
      if (existingUser) {
        return res.status(400).json({ error: "Email already registered" });
      }

      const existingUsername = await storage.getUserByUsername(adminUsername);
      if (existingUsername) {
        return res.status(400).json({ error: "Username already taken" });
      }

      const passwordHash = await hashPassword(adminPassword);
      
      const admin = await storage.createUser({
        username: adminUsername,
        email: adminEmail,
        passwordHash,
        plan: "principal",
        isAdmin: true,
        isEnabled: true,
        emailVerifiedAt: new Date(),
      });

      const scout = await storage.createUser({
        username: "Scout",
        email: "scout@vox.internal",
        passwordHash: null,
        plan: "principal",
        isAdmin: false,
        isEnabled: false,
        emailVerifiedAt: null,
      });

      // Create default providers (ID is generated automatically).
      // Idempotent by name: `npm start` runs the migration runner BEFORE the app,
      // so on a fresh instance any seed-inserting migration has already run first
      // (0003 → ElevenLabs, 0014 → Custom). init is a post-boot call, so it must
      // skip providers that already exist — otherwise a brand-new instance ends up
      // with duplicate rows. Covers every seed-migrated provider, not just Custom.
      const seedProviders = [
        { name: "Agora ConvoAI Engine", sku: "convoai" as const, description: "Agora's Conversational AI Engine", brandColor: "#099DFD", platformId: "agora" },
        { name: "LiveKit Agents", sku: "convoai" as const, description: "LiveKit's Real-time Communication Agents", brandColor: "#1FD5F9", platformId: "livekit" },
        { name: "ElevenLabs Agents", sku: "convoai" as const, description: "ElevenLabs Conversational AI Agents", brandColor: "#A8A29E", platformId: "elevenlabs" },
        { name: "Custom", sku: "convoai" as const, description: "Custom / self-hosted conversational AI agent" },
      ];
      for (const p of seedProviders) {
        // getProviderByName is unfiltered by isActive, so a deactivated seed
        // provider can't slip past the guard and create a duplicate row.
        const existing = await storage.getProviderByName(p.name);
        if (!existing) await storage.createProvider(p);
      }

      // Set default pricing config (prices in cents)
      await storage.setPricingConfig({ name: "Solo Premium", pricePerSeat: 500, minSeats: 1, maxSeats: 1, discountPercent: 0, isActive: true });
      await storage.setPricingConfig({ name: "Org Premium (1-2 seats)", pricePerSeat: 600, minSeats: 1, maxSeats: 2, discountPercent: 0, isActive: true });
      await storage.setPricingConfig({ name: "Org Premium (3-5 seats)", pricePerSeat: 600, minSeats: 3, maxSeats: 5, discountPercent: 10, isActive: true });
      await storage.setPricingConfig({ name: "Org Premium (6-10 seats)", pricePerSeat: 600, minSeats: 6, maxSeats: 10, discountPercent: 15, isActive: true });
      await storage.setPricingConfig({ name: "Org Premium (11+ seats)", pricePerSeat: 600, minSeats: 11, maxSeats: 9999, discountPercent: 25, isActive: true });

      await markSystemInitialized();

      req.session.userId = admin.id;

      res.json({ 
        message: "System initialized successfully",
        admin: { id: admin.id, username: admin.username, email: admin.email },
        scout: { id: scout.id, username: scout.username },
      });
    } catch (error) {
      console.error("Error initializing system:", error);
      res.status(500).json({ error: "Failed to initialize system" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password } = req.body;
      
      if (!email || !password) {
        return res.status(400).json({ error: "Email and password required" });
      }

      const user = await storage.getUserByEmail(email);
      if (!user) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      if (!user.isEnabled) {
        return res.status(403).json({ error: "Account is disabled" });
      }

      if (!user.passwordHash) {
        return res.status(401).json({ error: "Account requires activation" });
      }

      const valid = await verifyPassword(password, user.passwordHash);
      if (!valid) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      req.session.userId = user.id;

      // Explicitly save session to ensure cookie is set before response
      req.session.save((err) => {
        if (err) {
          console.error("Error saving session:", err);
          return res.status(500).json({ error: "Failed to save session" });
        }
        res.json({
          user: {
            id: user.id,
            username: user.username,
            email: user.email,
            plan: user.plan,
            isAdmin: user.isAdmin,
            emailVerified: !!user.emailVerifiedAt,
          }
        });
      });
    } catch (error) {
      console.error("Error logging in:", error);
      res.status(500).json({ error: "Failed to login" });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy((err) => {
      if (err) {
        return res.status(500).json({ error: "Failed to logout" });
      }
      res.json({ message: "Logged out successfully" });
    });
  });

  // ==================== ADMIN USER ROUTES ====================

  // One page of users at a time (#209): ?limit= (default 50, at most 200),
  // ?offset=, ?q= (email or username contains). Newest first. The summary
  // counts cover all users.
  app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
    try {
      const num = (v: unknown, fallback: number) => (v === undefined || v === "" ? fallback : Number(v));
      const limit = num(req.query.limit, 50);
      const offset = num(req.query.offset, 0);
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) {
        return res.status(400).json({ error: "limit must be a positive integer and offset a non-negative integer" });
      }
      const q = typeof req.query.q === "string" && req.query.q.trim() !== "" ? req.query.q.trim().slice(0, 200) : undefined;
      const [{ rows: users, total }, stats] = await Promise.all([
        storage.listUsersPage({ limit: Math.min(limit, 200), offset, q }),
        storage.userStats(),
      ]);
      // Other users' affiliation comes from the seam, not their raw rows — one
      // batch lookup, response shape unchanged. Absent provider ⇒ empty map,
      // same downstream effect as no member having an org.
      const memberships = (await getOrganizations()?.getMemberships(users.map(u => u.id))) ?? new Map<number, Membership>();
      res.json({
        data: users.map(u => ({
          id: u.id,
          username: u.username,
          email: u.email,
          plan: u.plan,
          personalPremium: u.personalPremium,
          isAdmin: u.isAdmin,
          isEnabled: u.isEnabled,
          emailVerified: !!u.emailVerifiedAt,
          organizationId: memberships.get(u.id)?.organizationId ?? null,
          createdAt: u.createdAt,
        })),
        total,
        stats,
      });
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  app.patch("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { isEnabled, isAdmin, plan } = req.body;

      // Prevent self-lockout server-side (the UI also disables these toggles for
      // your own row, but that can't be the only guard): an admin can't remove
      // their own admin access or disable their own account. Plan is harmless.
      const currentUser = await getCurrentUser(req);
      if (currentUser && currentUser.id === parseInt(id)) {
        if (isAdmin === false) return res.status(400).json({ error: "You cannot remove your own admin access" });
        if (isEnabled === false) return res.status(400).json({ error: "You cannot disable your own account" });
      }

      const updates: Record<string, unknown> = {};
      if (typeof isEnabled === "boolean") updates.isEnabled = isEnabled;
      if (typeof isAdmin === "boolean") updates.isAdmin = isAdmin;
      if (plan && ["basic", "premium", "principal", "fellow"].includes(plan)) updates.plan = plan;
      
      const updated = await storage.updateUser(parseInt(id), updates);
      if (!updated) {
        return res.status(404).json({ error: "User not found" });
      }
      
      res.json({ 
        id: updated.id,
        username: updated.username,
        email: updated.email,
        plan: updated.plan,
        isAdmin: updated.isAdmin,
        isEnabled: updated.isEnabled,
      });
    } catch (error) {
      console.error("Error updating user:", error);
      res.status(500).json({ error: "Failed to update user" });
    }
  });

  app.post("/api/admin/invite", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { email, plan, isAdmin } = req.body;
      const currentUser = await getCurrentUser(req);
      
      if (!email) {
        return res.status(400).json({ error: "Email required" });
      }

      const existing = await storage.getUserByEmail(email);
      if (existing) {
        return res.status(400).json({ error: "Email already registered" });
      }

      const token = generateToken();
      const tokenHash = hashToken(token);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      
      await storage.createInviteToken(
        email, 
        (plan || "basic") as "basic" | "premium" | "principal" | "fellow", 
        isAdmin || false, 
        tokenHash, 
        currentUser?.id || null, 
        expiresAt
      );

      res.json({ 
        message: "Invite created",
        token,
        expiresAt,
      });
    } catch (error) {
      console.error("Error creating invite:", error);
      res.status(500).json({ error: "Failed to create invite" });
    }
  });

  app.post("/api/admin/users/:id/activation-link", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { email } = req.body;
      
      const user = await storage.getUser(parseInt(id));
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (email && email !== user.email) {
        const existingEmail = await storage.getUserByEmail(email);
        if (existingEmail) {
          return res.status(400).json({ error: "Email already in use" });
        }
        await storage.updateUser(parseInt(id), { email });
      }

      const token = generateToken();
      const tokenHash = hashToken(token);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      
      await storage.createActivationToken(parseInt(id), tokenHash, expiresAt);

      res.json({ 
        message: "Activation link created",
        token,
        activationUrl: `/activate/${token}`,
        expiresAt,
      });
    } catch (error) {
      console.error("Error creating activation link:", error);
      res.status(500).json({ error: "Failed to create activation link" });
    }
  });

  app.get("/api/auth/activation/:token", async (req, res) => {
    try {
      const { token } = req.params;
      const tokenHash = hashToken(token);
      
      const activation = await storage.getActivationTokenByHash(tokenHash);
      if (!activation) {
        return res.status(400).json({ error: "Invalid activation token" });
      }
      
      if (activation.usedAt) {
        return res.status(400).json({ error: "Activation link already used" });
      }
      
      if (new Date() > activation.expiresAt) {
        return res.status(400).json({ error: "Activation link expired" });
      }

      const user = await storage.getUser(activation.userId);
      if (!user) {
        return res.status(400).json({ error: "User not found" });
      }

      res.json({ 
        valid: true,
        username: user.username,
        email: user.email,
      });
    } catch (error) {
      console.error("Error verifying activation token:", error);
      res.status(500).json({ error: "Failed to verify activation token" });
    }
  });

  app.post("/api/auth/activate", async (req, res) => {
    try {
      const { token, password } = req.body;
      
      if (!token || !password) {
        return res.status(400).json({ error: "Token and password required" });
      }

      if (password.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters" });
      }

      const tokenHash = hashToken(token);
      const activation = await storage.getActivationTokenByHash(tokenHash);
      if (!activation) {
        return res.status(400).json({ error: "Invalid activation token" });
      }
      
      if (activation.usedAt) {
        return res.status(400).json({ error: "Activation link already used" });
      }
      
      if (new Date() > activation.expiresAt) {
        return res.status(400).json({ error: "Activation link expired" });
      }

      const passwordHashNew = await hashPassword(password);
      
      await storage.updateUser(activation.userId, { 
        passwordHash: passwordHashNew,
        isEnabled: true,
        emailVerifiedAt: new Date(),
      });

      await storage.markActivationTokenUsed(tokenHash);

      const user = await storage.getUser(activation.userId);

      req.session.userId = activation.userId;

      res.json({ 
        message: "Account activated successfully",
        user: user ? {
          id: user.id,
          username: user.username,
          email: user.email,
          plan: user.plan,
          isAdmin: user.isAdmin,
        } : null,
      });
    } catch (error) {
      console.error("Error activating account:", error);
      res.status(500).json({ error: "Failed to activate account" });
    }
  });

  app.post("/api/auth/register", async (req, res) => {
    try {
      const { token, username, password } = req.body;
      
      if (!token || !username || !password) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      if (password.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters" });
      }

      const tokenHash = hashToken(token);
      const invite = await storage.getInviteTokenByHash(tokenHash);
      if (!invite) {
        return res.status(400).json({ error: "Invalid invite token" });
      }
      
      if (invite.usedAt) {
        return res.status(400).json({ error: "Invite already used" });
      }
      
      if (new Date() > invite.expiresAt) {
        return res.status(400).json({ error: "Invite expired" });
      }

      const existingUsername = await storage.getUserByUsername(username);
      if (existingUsername) {
        return res.status(400).json({ error: "Username already taken" });
      }

      // Provider-absence check hoisted above createUser: BASE's single INSERT
      // meant a failure here left no user row at all, and this restores that
      // for the "feature not enabled" case at zero cost (present-provider path
      // is unaffected).
      let orgs: ReturnType<typeof getOrganizations> = null;
      if (invite.organizationId != null) {
        orgs = getOrganizations();
        if (!orgs) {
          return res.status(400).json({ error: "Organizations feature not enabled" });
        }
      }

      const passwordHashNew = await hashPassword(password);

      const user = await storage.createUser({
        username,
        email: invite.email,
        passwordHash: passwordHashNew,
        plan: invite.plan as "basic" | "premium" | "principal" | "fellow",
        isAdmin: invite.isAdmin,
        isEnabled: true,
        emailVerifiedAt: new Date(),
      });

      if (orgs) {
        try {
          await orgs.addMember(invite.organizationId!, user.id, "member");
        } catch (error) {
          // createUser and addMember are two statements, not one transaction
          // (BASE was a single INSERT) — best-effort unwind so a failed org
          // write never leaves an orphaned, loginable account behind.
          await storage.deleteUser(user.id).catch((cleanupError) => {
            console.error("Error cleaning up orphaned user after failed org membership write:", cleanupError);
          });
          // Name-based, not `instanceof`: the provider is a plugin and throws
          // its own copy of the class (see isAlreadyMemberError).
          if (isAlreadyMemberError(error)) {
            return res.status(400).json({ error: "Already a member of an organization" });
          }
          throw error;
        }
      }

      await storage.markInviteTokenUsed(tokenHash);

      req.session.userId = user.id;

      res.json({ 
        user: { 
          id: user.id, 
          username: user.username, 
          email: user.email,
          plan: user.plan, 
          isAdmin: user.isAdmin,
        } 
      });
    } catch (error) {
      console.error("Error registering:", error);
      res.status(500).json({ error: "Failed to register" });
    }
  });

  // ==================== PROVIDER ROUTES ====================

  app.get("/api/providers", async (req, res) => {
    try {
      const providers = await storage.getAllProviders();
      res.json(providers);
    } catch (error) {
      console.error("Error fetching providers:", error);
      res.status(500).json({ error: "Failed to fetch providers" });
    }
  });

  // Provider writes are admin-only, so they live under /api/admin like every
  // admin-only route (tests/admin-routes.test.ts); reads stay public at
  // GET /api/providers for the eval-flow pages and run pickers.
  app.post("/api/admin/providers", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { name, sku, description } = req.body;
      
      if (!name || !sku) {
        return res.status(400).json({ error: "Name and SKU required" });
      }

      if (!["convoai", "rtc"].includes(sku)) {
        return res.status(400).json({ error: "Invalid SKU. Must be convoai or rtc" });
      }

      const provider = await storage.createProvider({
        name,
        sku,
        description,
      });

      res.json(provider);
    } catch (error) {
      console.error("Error creating provider:", error);
      res.status(500).json({ error: "Failed to create provider" });
    }
  });

  app.patch("/api/admin/providers/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description, brandColor, platformId, isActive } = req.body;

      const existing = await storage.getProvider(id);
      if (!existing) {
        return res.status(404).json({ error: "Provider not found" });
      }

      if (brandColor !== undefined && brandColor !== null && !/^#[0-9A-Fa-f]{6}$/.test(brandColor)) {
        return res.status(400).json({ error: "brandColor must be a valid hex color (e.g. #099DFD) or null" });
      }

      if (platformId !== undefined && platformId !== null && !/^[a-z0-9_-]+$/.test(platformId)) {
        return res.status(400).json({ error: "platformId must be a lowercase slug (e.g. agora, livekit) or null" });
      }

      const updates: Record<string, unknown> = {};
      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description;
      if (brandColor !== undefined) updates.brandColor = brandColor;
      if (platformId !== undefined) updates.platformId = platformId;
      if (isActive !== undefined) updates.isActive = isActive;

      const updated = await storage.updateProvider(id, updates);
      res.json(updated);
    } catch (error) {
      console.error("Error updating provider:", error);
      res.status(500).json({ error: "Failed to update provider" });
    }
  });

  // ==================== REGION LOCATION ROUTES ====================

  app.get("/api/region-locations", async (_req, res) => {
    try {
      // Include inactive definitions so historical site IDs keep human labels.
      // Clients exclude inactive locations from creation selectors.
      const locations = await storage.getAllRegionLocations();
      res.json(locations.map(serializeRegionLocation));
    } catch (error) {
      console.error("Error fetching region locations:", error);
      res.status(500).json({ error: "Failed to fetch region locations" });
    }
  });

  app.get("/api/admin/region-locations", requireAuth, requireAdmin, async (_req, res) => {
    try {
      const locations = await storage.getAllRegionLocations();
      res.json(locations.map(serializeRegionLocation));
    } catch (error) {
      console.error("Error fetching admin region locations:", error);
      res.status(500).json({ error: "Failed to fetch region locations" });
    }
  });

  app.post("/api/admin/region-locations", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { baseId, displayName, city, countryCode, countryName, macroRegionCode, macroRegionName } = req.body;
      const required = { baseId, displayName, city, countryCode, countryName, macroRegionCode, macroRegionName };
      if (Object.values(required).some((value) => typeof value !== "string" || !value.trim())) {
        return res.status(400).json({ error: "All region location fields are required" });
      }

      const normalizedBaseId = baseId.trim().toLowerCase();
      const normalizedCountryCode = countryCode.trim().toUpperCase();
      const normalizedMacroCode = macroRegionCode.trim().toLowerCase();
      if (!/^[A-Z]{2}$/.test(normalizedCountryCode)) {
        return res.status(400).json({ error: "countryCode must be a two-letter code" });
      }
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalizedMacroCode)) {
        return res.status(400).json({ error: "macroRegionCode must be a lowercase ID" });
      }
      const expectedBasePrefix = `${normalizedMacroCode}-${normalizedCountryCode.toLowerCase()}`;
      if (
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalizedBaseId) ||
        (normalizedBaseId !== expectedBasePrefix && !normalizedBaseId.startsWith(expectedBasePrefix + "-"))
      ) {
        return res.status(400).json({ error: "baseId must start with the macro-region and country codes" });
      }
      if (await storage.getRegionLocationByBaseId(normalizedBaseId)) {
        return res.status(409).json({ error: "A region location with this baseId already exists" });
      }
      const locations = await storage.getAllRegionLocations();
      const existingCountry = locations.find((entry) => entry.countryCode === normalizedCountryCode);
      if (existingCountry && (
        existingCountry.countryName !== countryName.trim() ||
        existingCountry.macroRegionCode !== normalizedMacroCode
      )) {
        return res.status(409).json({ error: "Country code must reuse its existing country name and macro-region" });
      }
      const existingMacro = locations.find((entry) => entry.macroRegionCode === normalizedMacroCode);
      if (existingMacro && existingMacro.macroRegionName !== macroRegionName.trim()) {
        return res.status(409).json({ error: "Macro-region code must reuse its existing display name" });
      }

      const location = await storage.createRegionLocation({
        baseId: normalizedBaseId,
        displayName: displayName.trim(),
        city: city.trim(),
        countryCode: normalizedCountryCode,
        countryName: countryName.trim(),
        macroRegionCode: normalizedMacroCode,
        macroRegionName: macroRegionName.trim(),
        isActive: true,
      });
      res.status(201).json(serializeRegionLocation(location));
    } catch (error) {
      console.error("Error creating region location:", error);
      res.status(500).json({ error: "Failed to create region location" });
    }
  });

  app.patch("/api/admin/region-locations/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const existing = await storage.getRegionLocation(id);
      if (!existing) return res.status(404).json({ error: "Region location not found" });

      const updates: Partial<RegionLocationRecord> = {};
      for (const field of ["displayName", "city"] as const) {
        if (req.body[field] !== undefined) {
          if (typeof req.body[field] !== "string" || !req.body[field].trim()) {
            return res.status(400).json({ error: `${field} cannot be empty` });
          }
          updates[field] = req.body[field].trim();
        }
      }
      // Hierarchy metadata is permanent because changing it would reclassify historical data.
      if (typeof req.body.isActive === "boolean") updates.isActive = req.body.isActive;
      if (typeof req.body.isMainline === "boolean") updates.isMainline = req.body.isMainline;
      for (const field of ["latitude", "longitude"] as const) {
        if (req.body[field] !== undefined) {
          if (req.body[field] !== null && typeof req.body[field] !== "number") {
            return res.status(400).json({ error: `${field} must be a number or null` });
          }
          updates[field] = req.body[field];
        }
      }
      // `source` stays server-controlled — never accepted from the client.

      const updated = await storage.updateRegionLocation(id, updates);
      res.json(serializeRegionLocation(updated!));
    } catch (error) {
      console.error("Error updating region location:", error);
      res.status(500).json({ error: "Failed to update region location" });
    }
  });

  // Removing a location is a soft delete so historical reports keep their labels.
  app.delete("/api/admin/region-locations/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const existing = await storage.getRegionLocation(id);
      if (!existing) return res.status(404).json({ error: "Region location not found" });
      const updated = await storage.updateRegionLocation(id, { isActive: false });
      res.json(serializeRegionLocation(updated!));
    } catch (error) {
      console.error("Error removing region location:", error);
      res.status(500).json({ error: "Failed to remove region location" });
    }
  });

  // ==================== GEOIP DATABASE REFRESH (ADMIN) ====================
  // See server/geoip-refresh.ts for the source-resolution and download logic.
  // The MaxMind key request bodies below are never echoed back and never
  // logged — the request-logging middleware in server/index.ts only ever
  // captures the RESPONSE json (see isSensitiveResponsePath), never the
  // request body, so there is nothing to add to server/sensitive-paths.ts
  // here: these routes' responses never carry the key value either.

  app.get("/api/admin/geoip/status", requireAuth, requireAdmin, async (_req, res) => {
    try {
      const { key: maxmindKey, source: keySource } = await getMaxmindKey();
      const source = resolveGeoipSource(maxmindKey);
      const dbFiles: Array<{ label: "City" | "ASN"; names: string[] }> = [
        { label: "City", names: ["City.mmdb", "GeoLite2-City.mmdb"] },
        { label: "ASN", names: ["ASN.mmdb", "GeoLite2-ASN.mmdb"] },
      ];
      const databases = await Promise.all(dbFiles.map(async ({ label, names }) => {
        for (const name of names) {
          try {
            const stat = await fsp.stat(path.join(GEOIP_DIR, name));
            return { name: label, present: true, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
          } catch { /* try the next name */ }
        }
        return { name: label, present: false, sizeBytes: null, modifiedAt: null };
      }));
      const { state, lastResult } = getGeoipRefreshStatus();
      res.json({
        source,
        dir: GEOIP_DIR,
        state,
        databases,
        lastRefresh: lastResult,
        attribution: getGeoipAttribution(),
        maxmindKey: { configured: !!maxmindKey, source: keySource },
      });
    } catch (error) {
      console.error("Error fetching geoip status:", error);
      res.status(500).json({ error: "Failed to fetch geoip status" });
    }
  });

  app.post("/api/admin/geoip/refresh", requireAuth, requireAdmin, async (_req, res) => {
    try {
      const { state } = getGeoipRefreshStatus();
      if (state === "refreshing") return res.status(409).json({ error: "A refresh is already in progress" });
      void refreshGeoipDatabases({ reload: reloadGeoReaders });
      res.status(202).json({ started: true });
    } catch (error) {
      console.error("Error starting geoip refresh:", error);
      res.status(500).json({ error: "Failed to start geoip refresh" });
    }
  });

  app.put("/api/admin/geoip/maxmind-key", requireAuth, requireAdmin, async (req, res) => {
    try {
      const validated = validateMaxmindKeyInput(req.body?.key);
      if (!validated.ok) return res.status(400).json({ error: validated.error });
      await saveMaxmindKey(validated.key);
      const { state } = getGeoipRefreshStatus();
      if (state === "refreshing") {
        return res.status(202).json({ started: false, note: "A refresh is already in progress; the new key will be used on the next refresh." });
      }
      void refreshGeoipDatabases({ reload: reloadGeoReaders });
      res.status(202).json({ started: true });
    } catch (error) {
      console.error("Error saving MaxMind key:", error);
      res.status(500).json({ error: "Failed to save MaxMind key" });
    }
  });

  app.delete("/api/admin/geoip/maxmind-key", requireAuth, requireAdmin, async (_req, res) => {
    try {
      await clearMaxmindKey();
      res.json({ deleted: true });
    } catch (error) {
      console.error("Error clearing MaxMind key:", error);
      res.status(500).json({ error: "Failed to clear MaxMind key" });
    }
  });

  // ==================== NUMBER LOOKUP (line tag) CREDENTIALS ====================
  // Twilio Lookup credentials for the `line` number lookup (server/number-lookup.ts),
  // stored encrypted in systemConfig like the MaxMind key. The Auth Token is
  // never returned or logged: GET reports only whether a pair is configured
  // and a masked Account SID; PUT's response carries neither.

  app.get("/api/admin/number-lookup/twilio", requireAuth, requireAdmin, async (_req, res) => {
    try {
      const creds = await getTwilioCredentials();
      res.json({ configured: !!creds, accountSidMasked: creds ? maskAccountSid(creds.accountSid) : null });
    } catch (error) {
      console.error("Error reading Twilio lookup credentials:", error instanceof Error ? error.name : "error");
      res.status(500).json({ error: "Failed to read Twilio lookup credentials" });
    }
  });

  app.put("/api/admin/number-lookup/twilio", requireAuth, requireAdmin, async (req, res) => {
    try {
      const validated = validateTwilioCredentialsInput(req.body);
      if (!validated.ok) return res.status(400).json({ error: validated.error });
      await saveTwilioCredentials(validated);
      res.json({ configured: true, accountSidMasked: maskAccountSid(validated.accountSid) });
    } catch (error) {
      console.error("Error saving Twilio lookup credentials:", error instanceof Error ? error.name : "error");
      res.status(500).json({ error: "Failed to save Twilio lookup credentials" });
    }
  });

  app.delete("/api/admin/number-lookup/twilio", requireAuth, requireAdmin, async (_req, res) => {
    try {
      await clearTwilioCredentials();
      res.json({ deleted: true });
    } catch (error) {
      console.error("Error clearing Twilio lookup credentials:", error instanceof Error ? error.name : "error");
      res.status(500).json({ error: "Failed to clear Twilio lookup credentials" });
    }
  });

  // ==================== USER PROFILE (SELF) ROUTES ====================

  // Update own display name (username)
  app.patch("/api/user/profile", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { username } = req.body;
      if (typeof username !== "string" || username.trim().length < 2) {
        return res.status(400).json({ error: "Name must be at least 2 characters" });
      }
      const clean = username.trim();
      if (clean.length > 50) return res.status(400).json({ error: "Name must be 50 characters or fewer" });

      const existing = await storage.getUserByUsername(clean);
      if (existing && existing.id !== user.id) {
        return res.status(400).json({ error: "That name is already taken" });
      }

      let updated;
      try {
        updated = await storage.updateUser(user.id, { username: clean });
      } catch (e) {
        // username has a UNIQUE constraint; a concurrent claim races past the
        // check above and surfaces as a Postgres unique violation (23505).
        if (e && typeof e === "object" && (e as { code?: string }).code === "23505") {
          return res.status(400).json({ error: "That name is already taken" });
        }
        throw e;
      }
      if (!updated) return res.status(404).json({ error: "User not found" });
      res.json({ id: updated.id, username: updated.username, email: updated.email, isAdmin: updated.isAdmin });
    } catch (error) {
      console.error("Error updating profile:", error);
      res.status(500).json({ error: "Failed to update profile" });
    }
  });

  // Change own password. If the account has no password yet (OAuth-only), a new
  // one can be set without a current password; otherwise the current is verified.
  app.post("/api/user/change-password", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { currentPassword, newPassword } = req.body;
      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return res.status(400).json({ error: "New password must be at least 8 characters" });
      }

      if (user.passwordHash) {
        if (typeof currentPassword !== "string" || !(await verifyPassword(currentPassword, user.passwordHash))) {
          return res.status(400).json({ error: "Current password is incorrect" });
        }
      }

      // Harden the session BEFORE the irreversible password write, so a failure
      // here returns an error with the password still unchanged (fail closed,
      // consistent state — the old password keeps working on retry). These steps
      // are REQUIRED, not best-effort:
      //   1. Regenerate the caller's own session id (defends against fixation).
      //   2. Revoke every OTHER session for this user (evicts stale/stolen ones).
      await new Promise<void>((resolve, reject) =>
        req.session.regenerate((err) => (err ? reject(err) : resolve())),
      );
      req.session.userId = user.id;
      await new Promise<void>((resolve, reject) =>
        req.session.save((err) => (err ? reject(err) : resolve())),
      );
      await storage.deleteOtherUserSessions(user.id, req.sessionID);

      // Commit the new password only after session hardening has succeeded.
      const passwordHash = await hashPassword(newPassword);
      await storage.updateUser(user.id, { passwordHash });

      res.json({ message: "Password updated", hadPassword: !!user.passwordHash });
    } catch (error) {
      console.error("Error changing password:", error);
      res.status(500).json({ error: "Failed to change password" });
    }
  });

  // ==================== API KEY ROUTES ====================

  // List user's API keys
  app.get("/api/user/api-keys", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const keys = await storage.getApiKeysByUser(user.id);
      // Return keys without the hash (only show metadata)
      res.json(keys.map(k => ({
        id: k.id,
        name: k.name,
        keyPrefix: k.keyPrefix,
        usageCount: k.usageCount,
        lastUsedAt: k.lastUsedAt,
        expiresAt: k.expiresAt,
        isRevoked: k.isRevoked,
        status: deriveApiKeyStatus(k),
        createdAt: k.createdAt,
      })));
    } catch (error) {
      console.error("Error fetching API keys:", error);
      res.status(500).json({ error: "Failed to fetch API keys" });
    }
  });

  // Create a new API key
  app.post("/api/user/api-keys", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { name, expiresInDays } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Name is required" });
      }

      // Generate the API key with prefix
      const { key, prefix } = generateApiKey();
      const keyHash = hashToken(key);

      // Calculate expiration if provided
      let expiresAt: Date | undefined;
      if (expiresInDays && typeof expiresInDays === "number" && expiresInDays > 0) {
        expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
      }

      const apiKey = await storage.createApiKey({
        name,
        keyHash,
        keyPrefix: prefix,
        createdBy: user.id,
        isRevoked: false,
        expiresAt,
      });

      // Return the full key only once - it cannot be retrieved again
      res.json({
        id: apiKey.id,
        name: apiKey.name,
        key, // Full key - only shown once!
        keyPrefix: apiKey.keyPrefix,
        expiresAt: apiKey.expiresAt,
        createdAt: apiKey.createdAt,
        message: "Store this key securely - it will not be shown again!",
      });
    } catch (error) {
      console.error("Error creating API key:", error);
      res.status(500).json({ error: "Failed to create API key" });
    }
  });

  // Revoke an API key
  app.post("/api/user/api-keys/:id/revoke", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const apiKey = await storage.getApiKey(parseInt(id));

      if (!apiKey || apiKey.isDeleted) {
        return res.status(404).json({ error: "API key not found" });
      }

      // Users can only revoke their own keys (unless admin)
      if (apiKey.createdBy !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized to revoke this key" });
      }

      await storage.revokeApiKey(parseInt(id), user.id);
      res.json({ message: "API key revoked successfully" });
    } catch (error) {
      console.error("Error revoking API key:", error);
      res.status(500).json({ error: "Failed to revoke API key" });
    }
  });

  // Delete an API key (soft delete — row retained for auditing)
  app.delete("/api/user/api-keys/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const apiKey = await storage.getApiKey(parseInt(id));

      if (!apiKey || apiKey.isDeleted) {
        return res.status(404).json({ error: "API key not found" });
      }

      // Users can only delete their own keys (unless admin)
      if (apiKey.createdBy !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized to delete this key" });
      }

      await storage.deleteApiKey(parseInt(id), user.id);
      res.json({ message: "API key deleted successfully" });
    } catch (error) {
      console.error("Error deleting API key:", error);
      res.status(500).json({ error: "Failed to delete API key" });
    }
  });

  // ==================== USER STORAGE CONFIG ROUTES ====================

  app.get("/api/user/storage-config", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const config = await storage.getUserStorageConfig(user.id);
      if (!config) return res.json(null);

      // Mask sensitive keys
      res.json({
        id: config.id,
        s3Endpoint: config.s3Endpoint,
        s3Bucket: config.s3Bucket,
        s3Region: config.s3Region,
        s3AccessKeyId: "****" + decryptValue(config.s3AccessKeyId).slice(-4),
        createdAt: config.createdAt,
        updatedAt: config.updatedAt,
      });
    } catch (error) {
      console.error("Error fetching storage config:", error);
      res.status(500).json({ error: "Failed to fetch storage config" });
    }
  });

  app.put("/api/user/storage-config", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      if (user.plan === "basic") {
        return res.status(403).json({ error: "Premium or higher plan required" });
      }

      const { s3Endpoint, s3Bucket, s3Region, s3AccessKeyId, s3SecretAccessKey } = req.body;
      if (!s3Endpoint || !s3Bucket || !s3AccessKeyId || !s3SecretAccessKey) {
        return res.status(400).json({ error: "s3Endpoint, s3Bucket, s3AccessKeyId, and s3SecretAccessKey are required" });
      }

      const config = await storage.upsertUserStorageConfig(user.id, {
        s3Endpoint,
        s3Bucket,
        s3Region: s3Region || "auto",
        s3AccessKeyId: encryptValue(s3AccessKeyId),
        s3SecretAccessKey: encryptValue(s3SecretAccessKey),
      });

      res.json({ message: "Storage config saved", id: config.id });
    } catch (error) {
      console.error("Error saving storage config:", error);
      res.status(500).json({ error: "Failed to save storage config" });
    }
  });

  app.delete("/api/user/storage-config", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      await storage.deleteUserStorageConfig(user.id);
      res.json({ message: "Storage config removed" });
    } catch (error) {
      console.error("Error removing storage config:", error);
      res.status(500).json({ error: "Failed to remove storage config" });
    }
  });

  // ==================== TOOLS → ANALYZE ====================
  // An uploaded stereo recording (L = user, R = agent), analyzed by an eval
  // agent as a hidden job of kind 'analyze'. The file lives in the user's own
  // bucket (Storage page) — no system fallback. Design:
  // designs/2026-09-30-tools-analyze-design.md.
  const ANALYZE_DAILY_CAP = 50;
  // Uploads Core is reading right now. A whole file is held in memory while
  // it's checked and stored, so: one at a time per user (which also keeps the
  // daily cap exact), and a few in total.
  const ANALYZE_MAX_UPLOADS_IN_FLIGHT = 3; // ≤ 100 MB each: ~300 MB at most
  // userId → the request holding that user's slot.
  const analyzeUploadsInFlight = new Map<number, symbol>();

  // What the Analyze pages show about one analysis, from its frozen snapshot.
  const analyzeView = (job: EvalJob, hasResult: boolean) => {
    const snap = job.snapshot as JobSnapshot | null;
    return {
      id: job.id,
      status: job.status,
      error: job.error,
      fileName: snap?.analyze?.fileName ?? null,
      provider: snap?.provider ?? null,
      recordingRegion: snap?.analyze?.recordingRegion ?? null,
      source: snap?.transport ?? "web",
      durationSec: snap?.analyze?.durationSec ?? null,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      // Paid analyses are dispatched to one marketplace agent.
      runOn: job.targetTokenId != null ? "marketplace" as const : "vox" as const,
      hasResult,
    };
  };

  // Whether a token's agent reports the analyze capability (its latest agent).
  const agentCanAnalyze = async (tokenId: number) => {
    const agents = await storage.getEvalAgentsByTokenId(tokenId);
    const caps = agents[0]?.capabilities;
    return Array.isArray(caps) && (caps as string[]).includes("analyze");
  };

  // The analysis if the caller may see it: its uploader's; an admin's only
  // where `allowAdmin` (deleting, as moderation). Anything else reads as absent.
  const findAnalyzeJob = async (rawId: string, user: { id: number; isAdmin: boolean }, allowAdmin = false) => {
    const id = Number(rawId);
    const job = Number.isInteger(id) && id > 0 ? await storage.getEvalJob(id) : undefined;
    if (!job || job.kind !== "analyze" || job.deletedAt) return undefined;
    if (job.createdBy === user.id || (allowAdmin && user.isAdmin)) return job;
    return undefined;
  };

  // The uploader's storage as ONE resolved handle (null: none set, or an
  // endpoint Core may not connect to). Each operation checks and uses this
  // same handle, so the bucket it compares is the bucket it touches. Any other
  // failure (the database, a credential that won't decrypt) is not "storage
  // moved": it propagates, so the caller answers with a retryable error and
  // keeps the row (and the key to the file) (#219).
  const ownersBucket = (userId: number) =>
    userBucket(userId).catch((e) => { if (e instanceof StorageEndpointError) return null; throw e; });
  // Whether the recording isn't in that bucket: the user changed or removed
  // their storage since the upload. (Rows from before the location was
  // recorded: only "no usable storage" counts.)
  const recordingMoved = (b: UserBucket | null, a: NonNullable<JobSnapshot["analyze"]>) =>
    !b || (!!a.storage && (b.endpoint !== a.storage.endpoint || b.bucket !== a.storage.bucket));
  const movedMessage = (a: NonNullable<JobSnapshot["analyze"]>) => a.storage
    ? `Your storage settings changed since this recording was uploaded: it is in bucket "${a.storage.bucket}" at ${a.storage.endpoint}.`
    : "Your storage settings changed since this recording was uploaded.";

  type AnalyzeInput = {
    provider: NonNullable<Awaited<ReturnType<typeof storage.getProvider>>>;
    region: NonNullable<Awaited<ReturnType<typeof storage.getRegionLocationByBaseId>>>;
    source: "web" | "phone";
    fileName: string;
    paidToken: { id: number; siteId: string | null } | null;
  };

  // Who may upload at all — checked before the body parser, so neither a
  // stranger nor a user who'd be refused can make Core buffer 100 MB.
  const analyzeUploadGate = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      if (user.plan === "basic") {
        return res.status(409).json({ error: "Analyze needs Premium: recordings are kept in your own storage, a Premium feature.", needs: "premium" });
      }
      const storageConfig = await storage.getUserStorageConfig(user.id);
      if (!storageConfig) {
        return res.status(409).json({ error: "Set up your storage first: recordings are kept in your own bucket.", needs: "storage" });
      }
      try {
        checkStorageEndpoint(storageConfig.s3Endpoint); // Core connects to it itself
      } catch (e) {
        return res.status(409).json({ error: e instanceof Error ? e.message : "Storage endpoint not allowed", needs: "storage" });
      }
      // What is being uploaded, checked here — before the body (up to 100 MB)
      // is read — so a request that will be refused costs nothing.
      const q = req.query;
      const provider = typeof q.provider === "string" ? await storage.getProvider(q.provider) : undefined;
      if (!provider) return res.status(400).json({ error: "Choose a provider." });
      const region = typeof q.region === "string" ? await storage.getRegionLocationByBaseId(q.region) : undefined;
      // Active regions only: a retired one takes no new results.
      if (!region || !region.isActive) return res.status(400).json({ error: "Choose the region the recording was made in." });
      const source = q.source;
      if (source !== "web" && source !== "phone") return res.status(400).json({ error: "Choose the recording's source: web or phone." });
      const fileName = (typeof q.fileName === "string" ? path.basename(q.fileName) : "").slice(0, 200) || "recording.wav";

      // Paid: a marketplace agent the uploader picked. Its operator receives
      // the recording, so that needs the uploader's explicit consent.
      let paidToken: { id: number; siteId: string | null } | null = null;
      if (typeof q.agent === "string" && q.agent !== "") {
        const tokenId = Number(q.agent);
        const token = Number.isInteger(tokenId) && tokenId > 0 ? await storage.getEvalAgentToken(tokenId) : undefined;
        if (!token || token.isRevoked || token.dispatchTier !== "shared" || !getMarketplace()) {
          return res.status(400).json({ error: "Choose a marketplace agent from the list." });
        }
        if (!(await agentCanAnalyze(token.id))) return res.status(400).json({ error: "That agent can't run analyses. Choose another." });
        if (q.consent !== "1") {
          return res.status(400).json({ error: "Confirm that the agent's operator will receive your recording (consent)." });
        }
        paidToken = { id: token.id, siteId: token.siteId };
      }
      res.locals.analyzeInput = { provider, region, source, fileName, paidToken } satisfies AnalyzeInput;

      // Deleted analyses count too: deleting one doesn't give back a slot.
      if (await storage.countAnalyzeJobsSince(user.id, new Date(Date.now() - 24 * 60 * 60 * 1000)) >= ANALYZE_DAILY_CAP) {
        return res.status(429).json({ error: `You can analyze up to ${ANALYZE_DAILY_CAP} recordings a day.` });
      }
      if (analyzeUploadsInFlight.has(user.id)) {
        return res.status(429).json({ error: "One upload at a time: wait for your current upload to finish." });
      }
      if (analyzeUploadsInFlight.size >= ANALYZE_MAX_UPLOADS_IN_FLIGHT) {
        return res.status(503).json({ error: "Vox is busy receiving other uploads. Try again in a minute." });
      }
      // Each request frees only its own slot: its late "finish"/"close" must
      // not free the slot of the user's next upload.
      const slot = Symbol("analyze-upload");
      analyzeUploadsInFlight.set(user.id, slot);
      const free = () => { if (analyzeUploadsInFlight.get(user.id) === slot) analyzeUploadsInFlight.delete(user.id); };
      res.locals.freeAnalyzeSlot = free;
      // The handler frees it as it answers (its finally). These cover a request
      // that never reaches it: a too-large body, or a dropped connection.
      // (Events alone are too late: a client can send its next upload before
      // "finish" fires.)
      res.on("finish", free);
      res.on("close", free);
      next();
    } catch (error) {
      console.error("Error checking an analysis upload:", error);
      res.status(500).json({ error: "Failed to queue the analysis" });
    }
  };

  // Upload one WAV (the raw file is the body) and queue its analysis.
  app.post("/api/tools/analyze", requireAuth, analyzeUploadGate, express.raw({ type: "audio/wav", limit: ANALYZE_MAX_BYTES }), async (req, res) => {
    const user = await getCurrentUser(req);
    if (!user) return res.status(401).json({ error: "Not authenticated" });
    try {

      // Checked by analyzeUploadGate before the body was read.
      const { provider, region, source, fileName, paidToken } = res.locals.analyzeInput as AnalyzeInput;

      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return res.status(400).json({ error: "Send the WAV file as the request body (Content-Type: audio/wav)." });
      }
      // The same first-1-MB view the browser and the agent check.
      const info = parseWavHeader(new Uint8Array(body.buffer, body.byteOffset, Math.min(body.length, ANALYZE_HEADER_BYTES)), body.length);
      const wavError = analyzeWavError(info, body.length);
      if (wavError || "error" in info) return res.status(400).json({ error: wavError });

      const s3Key = `vox-analyze/${user.id}/${randomUUID()}.wav`;
      const bucket = await ownersBucket(user.id);
      if (!bucket) return res.status(409).json({ error: "Set up your storage first: recordings are kept in your own bucket.", needs: "storage" });
      const location = { endpoint: bucket.endpoint, bucket: bucket.bucket };
      try {
        await putObject(bucket, s3Key, body, "audio/wav");
      } catch (err) {
        console.error(`[analyze] storing an upload for user ${user.id} failed:`, err instanceof Error ? err.message : err);
        return res.status(502).json({ error: "Couldn't store the file in your storage. Check the settings on the Storage page." });
      }

      // Paid: hold the price (one unit at the agent's listed price) now; it's
      // captured when a result comes back and refunded otherwise.
      let settlementContext: unknown = undefined;
      if (paidToken) {
        const authz = await getMarketplace()!.authorizeDispatch(user.id, paidToken.id, {
          evalFlowId: null, evalSetId: null, region: paidToken.siteId, createdBy: user.id,
        });
        if (!authz.ok) {
          await deleteObject(bucket, s3Key).catch(() => {});
          return res.status(402).json({ error: authz.reason ?? "Not enough credits for this agent." });
        }
        settlementContext = authz.settlementContext;
      }

      let job: EvalJob | null;
      try {
        const jobValues = {
        kind: "analyze",
        evalFlowId: null,
        evalSetId: null,
        triggerType: 2, // manual
        createdBy: user.id,
        creatorOrgId: user.membership?.organizationId ?? null,
        siteId: null,
        targetRegion: null,
        targetTier: null,
        targetTokenId: paidToken?.id ?? null,
        config: {},
        snapshot: {
          ...(settlementContext !== undefined ? { settlementContext, recordingConsent: true } : {}),
          provider: { id: provider.id, name: provider.name, platformId: provider.platformId ?? null },
          evalFlow: null,
          evalSet: null,
          creatorPlan: user.plan,
          transport: source,
          analyze: {
            fileName,
            s3Key,
            sha256: createHash("sha256").update(body).digest("hex"),
            sizeBytes: body.length,
            durationSec: info.durationSec,
            recordingRegion: region.baseId,
            storage: location,
          },
        },
        status: "pending",
        // Behind eval runs: an agent always takes a waiting eval run first.
        priority: -10,
        retryCount: 0,
        maxRetries: 3,
      } as InsertEvalJob;
        // Paid: only while the agent's token is live, locked against a
        // concurrent revoke (#214).
        job = paidToken ? await storage.createEvalJobForLiveToken(jobValues, paidToken.id) : await storage.createEvalJob(jobValues);
      } catch (err) {
        // No job to settle: release the hold now instead of leaving it to the
        // leak reaper.
        if (settlementContext !== undefined) {
          await getMarketplace()?.voidDispatch(settlementContext).catch((e) =>
            console.error("[analyze] voiding a paid dispatch after a failed insert failed:", e));
        }
        // No row will ever point at the file: take it back out of the bucket.
        await deleteObject(bucket, s3Key).catch((e) =>
          console.error(`[analyze] removing ${s3Key} after a failed insert failed:`, e instanceof Error ? e.message : e));
        throw err;
      }
      if (!job) {
        if (settlementContext !== undefined) await getMarketplace()?.voidDispatch(settlementContext).catch(() => {});
        await deleteObject(bucket, s3Key).catch(() => {});
        return res.status(409).json({ error: "That agent was revoked. Choose another." });
      }
      res.status(201).json(analyzeView(job, false));
    } catch (error) {
      console.error("Error queueing an analysis:", error);
      res.status(500).json({ error: "Failed to queue the analysis" });
    } finally {
      (res.locals.freeAnalyzeSlot as (() => void) | undefined)?.(); // same tick as the answer
    }
  });

  app.get("/api/tools/analyze", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const rows = await storage.getAnalyzeJobs(user.id);
      res.json(rows.map((r) => analyzeView(r.job, r.result != null)));
    } catch (error) {
      console.error("Error listing analyses:", error);
      res.status(500).json({ error: "Failed to list analyses" });
    }
  });

  // Marketplace agents that can run an analysis, with their price per file.
  app.get("/api/tools/analyze/agents", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const marketplace = getMarketplace();
      if (!marketplace) return res.json([]);
      const listed = await marketplace.listDispatchable(user.id);
      const ids = listed.map((l) => l.tokenId);
      const [live, caps] = await Promise.all([storage.getLiveEvalAgentTokenIds(ids), storage.getLatestAgentCapabilities(ids)]);
      res.json(listed
        .filter((l) => live.has(l.tokenId) && (caps.get(l.tokenId) ?? []).includes("analyze"))
        .map((l) => ({ tokenId: l.tokenId, siteId: l.region, pricePerUnit: l.pricePerUnit })));
    } catch (error) {
      console.error("Error listing analysis agents:", error);
      res.status(500).json({ error: "Failed to list agents" });
    }
  });

  app.get("/api/tools/analyze/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const job = await findAnalyzeJob(req.params.id, user);
      if (!job) return res.status(404).json({ error: "Analysis not found" });
      const result = (await storage.getEvalResultsByJob(job.id))[0] ?? null;
      res.json({ job: analyzeView(job, result != null), result });
    } catch (error) {
      console.error("Error fetching an analysis:", error);
      res.status(500).json({ error: "Failed to fetch the analysis" });
    }
  });

  app.get("/api/tools/analyze/:id/recording", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const job = await findAnalyzeJob(req.params.id, user);
      const a = (job?.snapshot as JobSnapshot | null)?.analyze;
      if (!job || !a) return res.status(404).json({ error: "Analysis not found" });
      const bucket = await ownersBucket(job.createdBy!);
      if (recordingMoved(bucket, a)) return res.status(409).json({ error: movedMessage(a) });
      const { body, contentLength } = await getObjectStream(bucket!, a.s3Key);
      res.setHeader("Content-Type", "audio/wav");
      // ASCII fallback plus the real (UTF-8) name, RFC 6266 — a raw non-Latin-1
      // name in a header would make Node throw.
      const asciiName = a.fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
      res.setHeader("Content-Disposition", `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(a.fileName)}`);
      if (contentLength != null) res.setHeader("Content-Length", String(contentLength));
      pipeToResponse(body, res, `recording of analysis ${job.id}`);
    } catch (error) {
      console.error("Error downloading a recording:", error instanceof Error ? error.message : error);
      if (!res.headersSent) res.status(502).json({ error: "Couldn't read the recording from your storage" });
    }
  });

  app.delete("/api/tools/analyze/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const found = await findAnalyzeJob(req.params.id, user, true);
      if (!found) return res.status(404).json({ error: "Analysis not found" });
      // 1. Stop it, atomically, unless an agent is running it right now. Use
      //    the row the stop returns from here on: a completion that committed
      //    since `found` was read (job + result together, #94) shows up in it,
      //    and settling from the stale 'running' would skip the capture and
      //    then delete the result the operator is owed for.
      const job = await storage.stopAnalyzeJobForDelete(found.id);
      if (!job) {
        return res.status(409).json({ error: "The analysis is running. Delete it once it finishes (if its eval agent stopped, the analysis is back in the queue within a few minutes)." });
      }
      // A finished paid analysis whose payment wasn't settled yet (its
      // settle threw on completion): capture it now, while its result still
      // exists — deleting first would leave the sweep to refund real work.
      const settlementContext = (job.snapshot as JobSnapshot | null)?.settlementContext;
      const marketplace = getMarketplace();
      if (job.status === "completed" && settlementContext !== undefined && !job.settlementDoneAt) {
        // Without the marketplace the payment can't be captured now; deleting
        // the result would leave a later sweep to refund real work.
        if (!marketplace) return res.status(503).json({ error: "Payments are unavailable right now. Try deleting this analysis later." });
        try {
          // A completed job and its result commit together (#94), so this is
          // final: no result means the run produced none, and it's refunded.
          const hasResult = (await storage.getEvalResultsByJob(job.id)).length > 0;
          await marketplace.settle({ jobId: job.id, status: job.status, hasResult, settlementContext });
          await storage.markSettlementDone(job);
        } catch (err) {
          console.error(`[analyze] settling analysis ${job.id} before its delete failed:`, err);
          return res.status(503).json({ error: "Settling this analysis's payment failed. Try deleting it again in a minute." });
        }
      }
      // 2. The recording leaves the bucket. If that fails, the row (and the
      //    key to the file) stays, so deleting again retries.
      const a = (job.snapshot as JobSnapshot | null)?.analyze;
      const bucket = a ? await ownersBucket(job.createdBy!) : null;
      if (a && recordingMoved(bucket, a)) {
        // The file isn't in the storage Vox can reach now; it's in the
        // user's own old bucket. Remove the analysis from Vox and say where
        // the file is, rather than claim it was deleted.
        await storage.finishAnalyzeJobDelete(job.id);
        return res.json({ leftInStorage: { endpoint: a.storage?.endpoint ?? null, bucket: a.storage?.bucket ?? null, key: a.s3Key } });
      }
      if (a) {
        try {
          await deleteObject(bucket!, a.s3Key);
        } catch (err) {
          console.warn(`[analyze] removing ${a.s3Key} failed:`, err instanceof Error ? err.message : err);
          return res.status(502).json({ error: "Couldn't remove the recording from your storage, so the analysis wasn't deleted (if it was still queued, it has been cancelled). Check the Storage page, then delete again." });
        }
      }
      // 3. Its result goes; the row stays, marked deleted, for the daily cap.
      await storage.finishAnalyzeJobDelete(job.id);
      res.status(204).end();
    } catch (error) {
      console.error("Error deleting an analysis:", error);
      res.status(500).json({ error: "Failed to delete the analysis" });
    }
  });

  // ==================== MOVE RESOURCES TO ORG ====================

  app.post("/api/organizations/move-resources", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      if (!user.membership) return res.status(403).json({ error: "Organization membership required" });

      const { projectIds, evalFlowIds, evalSetIds, scheduleIds } = req.body;
      const orgId = user.membership.organizationId;
      const moved = { projects: 0, evalFlows: 0, evalSets: 0, schedules: 0 };

      // Move projects (and their child evalFlows)
      if (Array.isArray(projectIds) && projectIds.length > 0) {
        for (const id of projectIds) {
          const project = await storage.getProject(id);
          if (project && project.ownerId === user.id && !project.organizationId) {
            await storage.updateProject(id, { organizationId: orgId });
            moved.projects++;
            // Move child evalFlows too
            const childEvalFlows = await storage.getEvalFlowsByProject(id);
            for (const w of childEvalFlows) {
              if (w.ownerId === user.id && !w.organizationId) {
                await storage.updateEvalFlow(w.id, { organizationId: orgId });
                moved.evalFlows++;
              }
            }
          }
        }
      }

      // Move standalone evalFlows
      if (Array.isArray(evalFlowIds) && evalFlowIds.length > 0) {
        for (const id of evalFlowIds) {
          const evalFlow = await storage.getEvalFlow(id);
          if (evalFlow && evalFlow.ownerId === user.id && !evalFlow.organizationId) {
            await storage.updateEvalFlow(id, { organizationId: orgId });
            moved.evalFlows++;
          }
        }
      }

      // Move eval sets
      if (Array.isArray(evalSetIds) && evalSetIds.length > 0) {
        for (const id of evalSetIds) {
          const evalSet = await storage.getEvalSet(id);
          if (evalSet && evalSet.ownerId === user.id && !evalSet.organizationId) {
            await storage.updateEvalSet(id, { organizationId: orgId });
            moved.evalSets++;
          }
        }
      }

      // Move schedules
      if (Array.isArray(scheduleIds) && scheduleIds.length > 0) {
        for (const id of scheduleIds) {
          const schedule = await storage.getEvalSchedule(id);
          if (schedule && schedule.createdBy === user.id && !schedule.organizationId) {
            await storage.updateEvalSchedule(id, { organizationId: orgId });
            moved.schedules++;
          }
        }
      }

      res.json({ message: "Resources moved to organization", moved });
    } catch (error) {
      console.error("Error moving resources:", error);
      res.status(500).json({ error: "Failed to move resources" });
    }
  });

  // ==================== PROJECT ROUTES ====================

  app.get("/api/projects", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const projects = await storage.getProjectsByOwner(user.id);

      // Add evalFlow counts
      const projectsWithCounts = await Promise.all(
        projects.map(async (project) => ({
          ...project,
          evalFlowCount: await storage.countEvalFlowsByProject(project.id),
        }))
      );

      res.json(projectsWithCounts);
    } catch (error) {
      console.error("Error fetching projects:", error);
      res.status(500).json({ error: "Failed to fetch projects" });
    }
  });

  app.post("/api/projects", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { name, description } = req.body;
      
      if (!name) {
        return res.status(400).json({ error: "Name required" });
      }

      // Check project limits
      const projectCount = await storage.countProjectsByOwner(user.id);
      const maxProjects = user.plan === "basic" ? 5 : 20;
      
      if (projectCount >= maxProjects) {
        return res.status(403).json({ error: `Maximum ${maxProjects} projects allowed for ${user.plan} plan` });
      }

      const project = await storage.createProject({
        name,
        description,
        ownerId: user.id,
        organizationId: user.membership?.organizationId ?? null,
      });

      res.json(project);
    } catch (error) {
      console.error("Error creating project:", error);
      res.status(500).json({ error: "Failed to create project" });
    }
  });

  app.get("/api/projects/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const project = await storage.getProject(parseInt(req.params.id));
      if (!project) {
        return res.status(404).json({ error: "Project not found" });
      }
      if (project.ownerId !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Access denied" });
      }
      res.json(project);
    } catch (error) {
      console.error("Error fetching project:", error);
      res.status(500).json({ error: "Failed to fetch project" });
    }
  });

  app.patch("/api/projects/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const project = await storage.getProject(parseInt(id));

      if (!project) {
        return res.status(404).json({ error: "Project not found" });
      }

      if (project.ownerId !== user.id) {
        return res.status(403).json({ error: "Not authorized to update this project" });
      }

      const { name, description } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Name required" });
      }

      const updated = await storage.updateProject(parseInt(id), { name, description });
      res.json(updated);
    } catch (error) {
      console.error("Error updating project:", error);
      res.status(500).json({ error: "Failed to update project" });
    }
  });

  app.delete("/api/projects/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const project = await storage.getProject(parseInt(id));

      if (!project) {
        return res.status(404).json({ error: "Project not found" });
      }

      if (project.ownerId !== user.id) {
        return res.status(403).json({ error: "Not authorized to delete this project" });
      }

      // Check if project has evalFlows
      const evalFlowCount = await storage.countEvalFlowsByProject(parseInt(id));
      if (evalFlowCount > 0) {
        return res.status(400).json({ error: `Cannot delete project with ${evalFlowCount} evalFlow(s). Delete evalFlows first.` });
      }

      await storage.deleteProject(parseInt(id));
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting project:", error);
      res.status(500).json({ error: "Failed to delete project" });
    }
  });

  // ==================== EVAL_FLOW ROUTES ====================

  app.get("/api/eval-flows", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const ownEvalFlows = await storage.getEvalFlowsByOwner(user.id);

      // Include org evalFlows if user is in an org
      let orgEvalFlows: typeof ownEvalFlows = [];
      if (user.membership) {
        const all = await storage.getEvalFlowsByOrganization(user.membership.organizationId);
        const ownIds = new Set(ownEvalFlows.map(w => w.id));
        orgEvalFlows = all.filter(w => !ownIds.has(w.id));
      }

      // Attach the server's own authorization decision so the client doesn't have
      // to re-derive it (and risk getting it wrong): canSchedule gates the
      // recurring-schedule UI, matching the schedule route's canScheduleEvalFlow.
      // missingSecrets (#130): only on flows the caller can fix — they create
      // the secrets in their own (or, as an org owner/admin, their org's)
      // scope; for anyone else it's not theirs to act on, and not theirs to know.
      const withPerms = async (list: typeof ownEvalFlows) => {
        const missing = await missingEvalFlowSecrets(list.filter((w) => canCreateEvalFlowSecrets(user, w)));
        return list.map(w => ({
          ...publicEvalFlow(w),
          canSchedule: canScheduleEvalFlow(user, w),
          ...(missing.has(w.id) ? { missingSecrets: missing.get(w.id) } : {}),
        }));
      };

      if (req.query.includePublic === "true") {
        const publicEvalFlows = await storage.getPublicEvalFlows();
        const seenIds = new Set([...ownEvalFlows, ...orgEvalFlows].map(w => w.id));
        const merged = [...ownEvalFlows, ...orgEvalFlows, ...publicEvalFlows.filter(w => !seenIds.has(w.id))];
        return res.json(await withPerms(merged));
      }

      res.json(await withPerms([...ownEvalFlows, ...orgEvalFlows]));
    } catch (error) {
      console.error("Error fetching evalFlows:", error);
      res.status(500).json({ error: "Failed to fetch evalFlows" });
    }
  });

  app.get("/api/eval-flows/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const evalFlow = await storage.getEvalFlow(parseInt(req.params.id));
      if (!evalFlow) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }
      if (!canAccessResource(user, evalFlow)) {
        return res.status(403).json({ error: "Access denied" });
      }
      // Owner display name, same shape as a job's creatorName: the detail page
      // shows who owns the flow, and a public flow is readable by people who
      // can't look the id up themselves.
      const owner = evalFlow.ownerId != null ? await storage.getUser(evalFlow.ownerId) : undefined;
      // Same rule as the list (#130): only for someone who can fix it.
      const missingSecrets = canCreateEvalFlowSecrets(user, evalFlow)
        ? (await missingEvalFlowSecrets([evalFlow])).get(evalFlow.id)
        : undefined;
      res.json({ ...publicEvalFlow(evalFlow), ownerName: owner?.username ?? null, ...(missingSecrets !== undefined ? { missingSecrets } : {}) });
    } catch (error) {
      console.error("Error fetching evalFlow:", error);
      res.status(500).json({ error: "Failed to fetch evalFlow" });
    }
  });

  app.post("/api/eval-flows", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { name, description, projectId, providerId, visibility, organizationId, transport } = req.body;
      const config = req.body.config;
      const trialLimits = flowTrialLimitsSchema.safeParse(req.body);
      if (!trialLimits.success) return res.status(400).json({ error: "Trial limits must be whole numbers from 0 to 10,000" });
      if (Object.values(trialLimits.data).some((v) => v !== undefined) && !canCreateEvalFlowSecrets(user, { ownerId: user.id, organizationId: organizationId || null })) {
        return res.status(403).json({ error: "Only credential owners or organization secret managers can change trial limits" });
      }

      if (!name || !String(name).trim()) {
        return res.status(400).json({ error: "Name required" });
      }

      if (transport !== undefined && !["web", "phone"].includes(transport)) {
        return res.status(400).json({ error: "Invalid transport" });
      }

      // Hand-set tags describing the TARGET under test (design "Data model").
      // Validated with the one shared parser so the client, Core and the
      // agent can't disagree on what counts as a valid tag.
      const parsedTags = parseTags(req.body.tags, { end: "flow" }); // line + custom keys; isp/link belong to the agent, access/sim to Vox
      if ("error" in parsedTags) {
        return res.status(400).json({ error: parsedTags.error });
      }
      const cleanName = String(name).trim();

      if (!providerId) {
        return res.status(400).json({ error: "Provider required" });
      }
      const provider = await storage.getProvider(providerId);
      if (!provider) {
        return res.status(404).json({ error: "Provider not found" });
      }

      if (config) {
        const v = validateEvalFlowConfig(config, transport === "phone" ? "phone" : "web");
        if (!v.valid) return res.status(400).json({ error: v.error });
      }

      if (visibility === "private" && user.plan === "basic") {
        return res.status(403).json({ error: "Premium plan required for private evalFlows" });
      }

      // Check evalFlow limits per project
      if (projectId) {
        const evalFlowCount = await storage.countEvalFlowsByProject(projectId);
        const maxEvalFlows = user.plan === "basic" ? 10 : 20;

        if (evalFlowCount >= maxEvalFlows) {
          return res.status(403).json({ error: `Maximum ${maxEvalFlows} evalFlows per project allowed for ${user.plan} plan` });
        }
      }

      // Validate org membership if org resource
      if (organizationId && (user.membership?.organizationId ?? null) !== organizationId) {
        return res.status(403).json({ error: "Not a member of this organization" });
      }

      const evalFlow = await storage.createEvalFlow({
        name: cleanName,
        description,
        ownerId: user.id,
        projectId,
        providerId,
        organizationId: organizationId || null,
        visibility: visibility || "public",
        isMainline: false,
        transport: transport || "web",
        config: config || {},
        ...trialLimits.data,
      });

      // tags is omitted from InsertEvalFlow (drizzle-zod typing, see schema.ts)
      // — set it via its own update, same path as PATCH, when the caller sent any.
      const withTags = req.body.tags !== undefined
        ? await storage.updateEvalFlow(evalFlow.id, { tags: parsedTags.tags })
        : evalFlow;

      // Phone flow: look up the dialled number's line provider (design
      // "Number lookup") IN THE BACKGROUND — the save never waits for the
      // provider; `lineLookupPending` tells the console to show "Looking up…"
      // and refetch. Never throws (the editor's paid-lookup cap applies).
      const saved = withTags ?? evalFlow;
      const line = await startFlowLineRefresh(saved, user.id);
      res.json(publicEvalFlow(withLineLookupState(saved, line)));
    } catch (error) {
      console.error("Error creating evalFlow:", error);
      res.status(500).json({ error: "Failed to create evalFlow" });
    }
  });

  app.patch("/api/eval-flows/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const evalFlow = await storage.getEvalFlow(parseInt(id));
      
      if (!evalFlow) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }

      // Editing is owner/org only — a system admin has no special power over
      // another user's evalFlow (deleting for moderation stays admin-capable).
      if (!isOwnerOrOrgManager(user, evalFlow)) {
        return res.status(403).json({ error: "Only the evalFlow's owner can edit it" });
      }

      const { name, description, visibility, projectId, providerId, transport } = req.body;
      const config = req.body.config;
      const trialLimits = flowTrialLimitsSchema.safeParse(req.body);
      if (!trialLimits.success) return res.status(400).json({ error: "Trial limits must be whole numbers from 0 to 10,000" });
      if (Object.values(trialLimits.data).some((v) => v !== undefined) && !canCreateEvalFlowSecrets(user, evalFlow)) {
        return res.status(403).json({ error: "Only credential owners or organization secret managers can change trial limits" });
      }
      if (transport !== undefined && !["web", "phone"].includes(transport)) {
        return res.status(400).json({ error: "Invalid transport" });
      }
      // Tags, same validator as create. Absent (`undefined`) leaves the
      // stored tags unchanged — this is a PATCH, not a replace-all.
      const parsedTags = parseTags(req.body.tags, { end: "flow" }); // line + custom keys; isp/link belong to the agent, access/sim to Vox
      if ("error" in parsedTags) {
        return res.status(400).json({ error: parsedTags.error });
      }
      // Steps vocabulary is transport-scoped, so validate the RESULTING pair:
      // a new config against the (possibly changed) transport, and — when only
      // the transport flips — the existing config against the new mode.
      const resultingTransport = (transport ?? evalFlow.transport ?? "web") as "web" | "phone";
      const configToValidate = config ?? (transport !== undefined ? evalFlow.config : undefined);
      if (configToValidate) {
        const v = validateEvalFlowConfig(configToValidate, resultingTransport);
        if (!v.valid) {
          // A transport-only flip re-validates the EXISTING config — say so,
          // or the error reads like the (unchanged) config suddenly broke.
          const hint = config === undefined && transport !== undefined
            ? ` (the existing config is invalid for transport '${resultingTransport}' — send a rewritten config with the transport change)`
            : "";
          return res.status(400).json({ error: `${v.error}${hint}` });
        }
      }
      const updates: Record<string, unknown> = { ...trialLimits.data };
      if (transport !== undefined) {
        // Live-row edit only — every existing job froze its own copy (design §3).
        updates.transport = transport;
      }
      if (name && String(name).trim()) updates.name = String(name).trim();
      if (description !== undefined) updates.description = description;
      if (config) updates.config = config;
      if (req.body.tags !== undefined) updates.tags = parsedTags.tags;
      if (providerId !== undefined) {
        const provider = await storage.getProvider(providerId);
        if (!provider) {
          return res.status(404).json({ error: "Provider not found" });
        }
        updates.providerId = providerId;
      }
      if (visibility) {
        if (visibility === "private" && user.plan === "basic") {
          return res.status(403).json({ error: "Premium plan required for private evalFlows" });
        }
        updates.visibility = visibility;
      }
      if (projectId !== undefined) {
        if (evalFlow.projectId) {
          return res.status(400).json({ error: "EvalFlow is already attached to a project and cannot be reassigned" });
        }
        const project = await storage.getProject(projectId);
        if (!project) {
          return res.status(404).json({ error: "Project not found" });
        }
        if (project.ownerId !== user.id && !user.isAdmin) {
          return res.status(403).json({ error: "Not authorized to attach to this project" });
        }
        updates.projectId = projectId;
      }

      const updated = await storage.updateEvalFlow(parseInt(id), updates);
      // Phone flow whose dialled number changed (or never looked up): refresh
      // its line lookup — in the background, never fails the save. A flow
      // moved away from phone keeps its line_lookup (job snapshots still copy
      // it): harmless, the claim emits a detected `line` only for jobs whose
      // stamped transport is phone (server/job-tags.ts).
      // Started in the background; the response carries the current
      // lineLookup plus `lineLookupPending` when a lookup is running.
      const line = updated ? await startFlowLineRefresh(updated, user.id) : null;
      res.json(updated ? publicEvalFlow(line ? withLineLookupState(updated, line) : updated) : updated);
    } catch (error) {
      console.error("Error updating evalFlow:", error);
      res.status(500).json({ error: "Failed to update evalFlow" });
    }
  });

  // "Look up again" for a phone flow's line provider. Flow editors only (the
  // PATCH rule — an admin is not a flow editor). Uses the 30-day per-number
  // cache like a save does, and the same paid-lookup caps (per editor + the
  // global day); returns { lineLookup } or { skipped: reason }. A skip
  // (`rate-limited`, `timeout`, ...) leaves the stored lookup untouched.
  app.post("/api/eval-flows/:id/line-lookup", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const evalFlow = await storage.getEvalFlow(parseInt(req.params.id));
      if (!evalFlow) return res.status(404).json({ error: "Eval Flow not found" });
      if (!isOwnerOrOrgManager(user, evalFlow)) {
        return res.status(403).json({ error: "Only the evalFlow's owner can edit it" });
      }
      if (evalFlow.transport !== "phone") {
        return res.status(400).json({ error: "Line lookup applies to phone eval flows only" });
      }
      // A skip stores nothing; `timeout` keeps the stored lookup and finishes
      // in the background; the write is conditional on the flow still
      // dialling the looked-up number (server/number-lookup.ts).
      const lookup = await lookupAndStoreFlowLine(evalFlow, user.id);
      res.json("lineLookup" in lookup ? { lineLookup: publicLineLookup(lookup.lineLookup) } : lookup);
    } catch (error) {
      console.error("Error looking up evalFlow line:", error instanceof Error ? error.name : "error");
      res.status(500).json({ error: "Failed to look up the line provider" });
    }
  });

  app.patch("/api/eval-flows/:id/mainline", requireAuth, requirePrincipal, async (req, res) => {
    try {
      const { id } = req.params;
      const { isMainline } = req.body;
      
      const evalFlow = await storage.getEvalFlow(parseInt(id));
      if (!evalFlow) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }

      if (isMainline && evalFlow.visibility === "private") {
        return res.status(400).json({ error: "Mainline evalFlows must be public" });
      }

      const updated = await storage.updateEvalFlow(parseInt(id), { 
        isMainline,
        visibility: isMainline ? "public" : evalFlow.visibility,
      });
      
      res.json(updated ? publicEvalFlow(updated) : updated);
    } catch (error) {
      console.error("Error updating evalFlow mainline:", error);
      res.status(500).json({ error: "Failed to update evalFlow" });
    }
  });

  app.delete("/api/eval-flows/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const evalFlow = await storage.getEvalFlow(parseInt(id));

      if (!evalFlow) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }

      if (!canEditResource(user, evalFlow)) {
        return res.status(403).json({ error: "Not authorized to delete this evalFlow" });
      }

      // Block deletion while an active schedule still points at this evalFlow —
      // otherwise it would be orphaned. Tell the user exactly what to do first.
      const activeSchedules = await storage.countActiveSchedulesForEvalFlow(parseInt(id));
      if (activeSchedules > 0) {
        return res.status(409).json({
          error: `This evalFlow has ${activeSchedules} active schedule${activeSchedules === 1 ? "" : "s"}. Pause or delete ${activeSchedules === 1 ? "it" : "them"} first (Eval Jobs → Schedules), then delete the evalFlow.`,
        });
      }

      await storage.deleteEvalFlow(parseInt(id));
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting evalFlow:", error);
      res.status(500).json({ error: "Failed to delete evalFlow" });
    }
  });

  // Clone a public evalFlow
  app.post("/api/eval-flows/:id/clone", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const source = await storage.getEvalFlow(parseInt(req.params.id));
      if (!source) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }

      if (source.visibility !== "public" && source.ownerId !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Can only clone public eval flows" });
      }

      // Cloning would mint a NEW inoperable row — and hand it to someone who
      // wasn't around when the framework was removed. Same shared check as
      // the run routes and the scheduler tick.
      {
        const frameworkError = unsupportedFrameworkError(source.config);
        if (frameworkError) return res.status(400).json({ error: frameworkError });
      }

      const cloned = await storage.createEvalFlow({
        name: `Clone of ${source.name}`,
        description: source.description,
        ownerId: user.id,
        providerId: source.providerId,
        visibility: "public",
        isMainline: false,
        // Transport decides how the flow runs (browser vs a real phone call)
        // and which Setup/Teardown steps its config may hold; a clone must keep
        // it or a phone flow silently becomes a web flow. Project, org,
        // visibility and mainline are the cloner's own and reset on purpose.
        transport: source.transport,
        config: source.config || {},
      });

      // A clone copies ${secrets.X} references, not values: secrets resolve in
      // the new owner's scope, so say which ones they must create (#130)
      // rather than let them find out from a refused run.
      // null (couldn't be checked) stays null: never reported as "nothing missing".
      const missingSecrets = (await missingEvalFlowSecrets([cloned])).get(cloned.id) ?? null;
      res.json({ ...cloned, missingSecrets });
    } catch (error) {
      console.error("Error cloning evalFlow:", error);
      res.status(500).json({ error: "Failed to clone evalFlow" });
    }
  });

  // ==================== EVAL SET ROUTES ====================

  app.get("/api/eval-sets", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const ownSets = await storage.getEvalSetsByOwner(user.id);

      // Include org eval sets if user is in an org
      let orgSets: typeof ownSets = [];
      if (user.membership) {
        const all = await storage.getEvalSetsByOrganization(user.membership.organizationId);
        const ownIds = new Set(ownSets.map(s => s.id));
        orgSets = all.filter(s => !ownIds.has(s.id));
      }

      if (req.query.includePublic === "true") {
        const publicSets = await storage.getPublicEvalSets();
        const seenIds = new Set([...ownSets, ...orgSets].map(s => s.id));
        const merged = [...ownSets, ...orgSets, ...publicSets.filter(s => !seenIds.has(s.id))];
        return res.json(merged);
      }

      res.json([...ownSets, ...orgSets]);
    } catch (error) {
      console.error("Error fetching eval sets:", error);
      res.status(500).json({ error: "Failed to fetch eval sets" });
    }
  });

  app.get("/api/eval-sets/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const evalSet = await storage.getEvalSet(parseInt(req.params.id));
      if (!evalSet) {
        return res.status(404).json({ error: "Eval set not found" });
      }
      if (!canAccessResource(user, evalSet)) {
        return res.status(403).json({ error: "Access denied" });
      }
      res.json(evalSet);
    } catch (error) {
      console.error("Error fetching eval set:", error);
      res.status(500).json({ error: "Failed to fetch eval set" });
    }
  });

  app.post("/api/eval-sets", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { name, description, visibility, organizationId } = req.body;
      const config = req.body.config;

      if (!name || !String(name).trim()) {
        return res.status(400).json({ error: "Name required" });
      }
      const cleanName = String(name).trim();

      if (config) {
        const v = validateEvalSetConfig(config);
        if (!v.valid) return res.status(400).json({ error: v.error });
      }

      if (visibility === "private" && user.plan === "basic") {
        return res.status(403).json({ error: "Premium plan required for private eval sets" });
      }

      if (organizationId && (user.membership?.organizationId ?? null) !== organizationId) {
        return res.status(403).json({ error: "Not a member of this organization" });
      }

      // `builtIn` is a server-only marker for seeded system templates — never
      // accept it from a create request, or a user could lock their own eval set
      // to admin-only editing.
      const createCfg: Record<string, unknown> = config && typeof config === "object" ? { ...config } : {};
      delete createCfg.builtIn;
      const evalSet = await storage.createEvalSet({
        name: cleanName,
        description,
        ownerId: user.id,
        organizationId: organizationId || null,
        visibility: visibility || "public",
        isMainline: false,
        config: createCfg,
      });

      res.json(evalSet);
    } catch (error) {
      console.error("Error creating eval set:", error);
      res.status(500).json({ error: "Failed to create eval set" });
    }
  });

  app.patch("/api/eval-sets/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const evalSet = await storage.getEvalSet(parseInt(id));

      if (!evalSet) {
        return res.status(404).json({ error: "Eval set not found" });
      }

      // Built-in eval sets are system templates — only admins may edit them
      // (everyone else clones). User-owned eval sets are owner/org only: a system
      // admin has no special power over another user's content.
      if ((evalSet.config as Record<string, unknown>)?.builtIn === true) {
        if (!user.isAdmin) {
          return res.status(403).json({ error: "Built-in eval sets cannot be edited. Use clone instead." });
        }
      } else if (!isOwnerOrOrgManager(user, evalSet)) {
        return res.status(403).json({ error: "Only the owner can edit this eval set" });
      }

      const { name, description, visibility } = req.body;
      const config = req.body.config;
      if (config !== undefined && config !== null) {
        const v = validateEvalSetConfig(config);
        if (!v.valid) return res.status(400).json({ error: v.error });
      }
      const updates: Record<string, unknown> = {};
      if (name && String(name).trim()) updates.name = String(name).trim();
      if (description !== undefined) updates.description = description;
      if (config !== undefined) {
        // `builtIn` is a server-controlled marker (system templates), not client
        // input — preserve the record's existing value so a user can't promote
        // their eval set to a template (which would flip edit rights to admin).
        const cfg: Record<string, unknown> = config && typeof config === "object" ? { ...config } : {};
        if ((evalSet.config as Record<string, unknown>)?.builtIn === true) cfg.builtIn = true; else delete cfg.builtIn;
        updates.config = cfg;
      }
      if (visibility) {
        if (visibility === "private" && user.plan === "basic") {
          return res.status(403).json({ error: "Premium plan required for private eval sets" });
        }
        updates.visibility = visibility;
      }

      const updated = await storage.updateEvalSet(parseInt(id), updates);
      res.json(updated);
    } catch (error) {
      console.error("Error updating eval set:", error);
      res.status(500).json({ error: "Failed to update eval set" });
    }
  });

  app.patch("/api/eval-sets/:id/mainline", requireAuth, requirePrincipal, async (req, res) => {
    try {
      const { id } = req.params;
      const { isMainline } = req.body;
      
      const evalSet = await storage.getEvalSet(parseInt(id));
      if (!evalSet) {
        return res.status(404).json({ error: "Eval set not found" });
      }

      if (isMainline && evalSet.visibility === "private") {
        return res.status(400).json({ error: "Mainline eval sets must be public" });
      }

      const updated = await storage.updateEvalSet(parseInt(id), { 
        isMainline,
        visibility: isMainline ? "public" : evalSet.visibility,
      });
      
      res.json(updated);
    } catch (error) {
      console.error("Error updating eval set mainline:", error);
      res.status(500).json({ error: "Failed to update eval set" });
    }
  });

  // Clone a public eval set (with optional name/config overrides)
  app.post("/api/eval-sets/:id/clone", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const source = await storage.getEvalSet(parseInt(req.params.id));
      if (!source) {
        return res.status(404).json({ error: "Eval set not found" });
      }

      if (source.visibility !== "public" && source.ownerId !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Can only clone public eval sets" });
      }

      const { name } = req.body || {};
      const config = req.body?.config;

      if (config) {
        const v = validateEvalSetConfig(config);
        if (!v.valid) return res.status(400).json({ error: v.error });
      }

      // Strip builtIn flag from cloned config so clones are always editable
      const cloneConfig = { ...(config || source.config || {}) };
      delete (cloneConfig as Record<string, unknown>).builtIn;

      const cloned = await storage.createEvalSet({
        name: name || `Clone of ${source.name}`,
        description: source.description,
        ownerId: user.id,
        visibility: user.plan === "basic" ? "public" : "private",
        isMainline: false,
        config: cloneConfig,
      });

      res.json(cloned);
    } catch (error) {
      console.error("Error cloning eval set:", error);
      res.status(500).json({ error: "Failed to clone eval set" });
    }
  });

  // Delete eval set (owner or admin, blocked if jobs reference it)
  app.delete("/api/eval-sets/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const evalSet = await storage.getEvalSet(parseInt(req.params.id));
      if (!evalSet) return res.status(404).json({ error: "Eval set not found" });

      if (!canEditResource(user, evalSet)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      // Jobs referencing this eval set survive its deletion (FK is SET NULL and each
      // job carries an immutable snapshot), so deletion is no longer blocked.
      await storage.deleteEvalSet(evalSet.id);
      res.json({ message: "Eval set deleted" });
    } catch (error) {
      console.error("Error deleting eval set:", error);
      res.status(500).json({ error: "Failed to delete eval set" });
    }
  });

  // ==================== EVAL SCHEDULE ROUTES ====================

  // List all schedules for current user
  app.get("/api/eval-schedules", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      // Org managers additionally see (and can Extend) schedules on their org's
      // evalFlows; regular members see only their own to avoid exposing other
      // members' schedule metadata.
      const isOrgManager = user.membership?.role === "owner" || user.membership?.role === "admin";
      const schedules = user.isAdmin
        ? await storage.getAllEvalSchedulesWithEvalFlow()
        : await storage.getEvalSchedulesWithEvalFlow(user.id, isOrgManager ? (user.membership?.organizationId ?? null) : null);
      // Server-computed UI flags + lifecycle status, so the client never offers an
      // action that would 403 and shows a consistent status badge:
      //  - canManage: owner-only run/resume (matches run-now/enable routes)
      //  - canExtend: owner OR org manager (matches the extend route)
      //  - status: inactive (expired) → paused (disabled) → active; expiringSoon
      //    is an active schedule within 14 days of expiry (amber warning).
      const withPerms = schedules.map(s => {
        const wfRef = { ownerId: s.evalFlowOwnerId, organizationId: s.evalFlowOrganizationId };
        return {
          ...s,
          canManage: canScheduleEvalFlow(user, wfRef),
          canExtend: isOwnerOrOrgManager(user, wfRef),
          dispatchBlocked: scheduleDispatchBlocked(s.evalFlowOrganizationId),
          ...deriveScheduleStatus(s.isEnabled, s.expiresAt),
        };
      });
      res.json(withPerms);
    } catch (error) {
      console.error("Error fetching eval schedules:", error);
      res.status(500).json({ error: "Failed to fetch eval schedules" });
    }
  });

  // Get a specific schedule
  app.get("/api/eval-schedules/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const schedule = await storage.getEvalSchedule(parseInt(req.params.id));
      if (!schedule) {
        return res.status(404).json({ error: "Schedule not found" });
      }
      if (!canEditResource(user, schedule)) {
        return res.status(403).json({ error: "Access denied" });
      }
      res.json(schedule);
    } catch (error) {
      console.error("Error fetching eval schedule:", error);
      res.status(500).json({ error: "Failed to fetch eval schedule" });
    }
  });

  // Create a new schedule (one-time or recurring)
  app.post("/api/eval-schedules", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { name, evalFlowId, evalSetId, scheduleType, cronExpression, timezone, runAt, maxRuns, organizationId } = req.body;
      const region = req.body.region != null ? String(req.body.region) : null;
      const targetTier = req.body.targetTier != null ? String(req.body.targetTier) : null;

      if (!name || !evalFlowId || !region || !targetTier) {
        return res.status(400).json({ error: "Name, evalFlowId, region, and targetTier are required" });
      }
      if (targetTier === "shared" || !["private", "team", "public"].includes(targetTier)) {
        return res.status(400).json({ error: targetTier === "shared" ? "Pooled shared dispatch is not available" : "Invalid targetTier" });
      }
      if (targetTier === "team" && !hasOrg(user)) {
        return res.status(400).json({ error: "Join an organization to use team agents" });
      }
      const regionLoc = await storage.getRegionLocationByBaseId(region);
      if (!regionLoc || !regionLoc.isActive) {
        return res.status(400).json({ error: "region must be an active region" });
      }

      // A recurring schedule runs the evalFlow repeatedly on the OWNER's bound
      // secrets, so scheduling is restricted to the evalFlow's owner/creator — a
      // system admin and org managers are NOT exempt, since that would spend the
      // owner's secrets. Applies to deferred one-time schedules here too; the
      // always-open path is the separate immediate /api/eval-flows/:id/run route.
      const evalFlow = await storage.getEvalFlow(evalFlowId);
      if (!evalFlow) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }
      if (!canScheduleEvalFlow(user, evalFlow)) {
        return res.status(403).json({ error: "Only the eval flow owner can schedule recurring evaluations" });
      }

      // A schedule on an unrunnable eval flow would arrive already dead: the
      // scheduler disables it on the first tick. Refuse it here instead.
      {
        const frameworkError = unsupportedFrameworkError(evalFlow.config);
        if (frameworkError) return res.status(400).json({ error: frameworkError });
      }

      // Verify eval set
      if (!evalSetId) {
        return res.status(400).json({ error: "Eval set required" });
      }
      const evalSet = await storage.getEvalSet(evalSetId);
      if (!evalSet) {
        return res.status(404).json({ error: "Eval set not found" });
      }
      if (!canAccessResource(user, evalSet)) {
        return res.status(403).json({ error: "Access denied to eval set" });
      }

      // Session-injection composition (spec §5): single source of truth is
      // sessionPoolViolation — same rule the run route and the scheduler tick
      // enforce. (canScheduleEvalFlow above already guarantees creator ==
      // owner, so the dispatcher gate the helper deliberately omits holds.)
      {
        const violation = await ownedCredentialPoolViolation(evalFlow, evalSet, targetTier, {
          id: user.id, organizationId: user.membership?.organizationId ?? null,
        });
        if (violation) return res.status(403).json({ error: violation });
      }

      // Same secret gate as the run route: a schedule referencing an
      // unconfigured (or, from an eval set, unusable) secret would emit a
      // doomed job on every tick.
      {
        const { error } = await secretGate(evalFlow, evalSet);
        if (error) return res.status(400).json({ error });
      }

      const type = scheduleType || "once";
      let nextRunAt: Date | null = null;

      if (type === "once") {
        // One-time schedule: run immediately or at specified time
        nextRunAt = runAt ? new Date(runAt) : new Date();
      } else if (type === "recurring") {
        // Recurring schedule: requires cron expression
        if (!cronExpression) {
          return res.status(400).json({ error: "cronExpression is required for recurring schedules" });
        }
        // Validate cron expression (basic check)
        const cronParts = cronExpression.trim().split(/\s+/);
        if (cronParts.length !== 5) {
          return res.status(400).json({ error: "Invalid cron expression. Must have 5 parts: minute hour day month weekday" });
        }
        // Calculate first run time
        nextRunAt = parseNextCronRun(cronExpression);
      }

      const schedule = await storage.createEvalSchedule({
        name,
        evalFlowId,
        evalSetId,
        region,
        targetTier: targetTier as "private" | "team" | "public",
        scheduleType: type,
        cronExpression: cronExpression || null,
        timezone: timezone || "UTC",
        isEnabled: true,
        nextRunAt,
        expiresAt: new Date(Date.now() + SCHEDULE_TTL_MS), // 90-day lifecycle; owner can Extend
        maxRuns: maxRuns || null,
        createdBy: user.id,
        organizationId: organizationId || null,
      });

      res.json(schedule);
    } catch (error) {
      console.error("Error creating eval schedule:", error);
      res.status(500).json({ error: "Failed to create eval schedule" });
    }
  });

  // Update a schedule
  app.patch("/api/eval-schedules/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const scheduleId = parseInt(req.params.id);
      const schedule = await storage.getEvalSchedule(scheduleId);

      if (!schedule) {
        return res.status(404).json({ error: "Schedule not found" });
      }
      if (!canEditResource(user, schedule)) {
        return res.status(403).json({ error: "Access denied" });
      }

      const { name, isEnabled, cronExpression, maxRuns, nextRunAt } = req.body;
      const region = req.body.region != null ? String(req.body.region) : undefined;
      const targetTier = req.body.targetTier != null ? String(req.body.targetTier) : undefined;

      // Same validation as schedule create (spec §4/§5) for the pool being
      // requested — applied whenever the field is present, before the
      // owner-gate below (which needs the evalFlow to check session composition).
      if (targetTier !== undefined) {
        if (targetTier === "shared" || !["private", "team", "public"].includes(targetTier)) {
          return res.status(400).json({ error: targetTier === "shared" ? "Pooled shared dispatch is not available" : "Invalid targetTier" });
        }
        if (targetTier === "team" && !hasOrg(user)) {
          return res.status(400).json({ error: "Join an organization to use team agents" });
        }
      }
      if (region !== undefined) {
        const regionLoc = await storage.getRegionLocationByBaseId(region);
        if (!regionLoc || !regionLoc.isActive) {
          return res.status(400).json({ error: "region must be an active region" });
        }
      }

      // Enabling, rescheduling, advancing nextRunAt, changing the run cap, or
      // repointing the target pool all affect how/where runs execute on the
      // evalFlow OWNER's secrets, so they need owner rights (a system admin
      // isn't exempt). Gate on an ACTUAL change, not mere presence — the Edit
      // dialog resends cron/maxRuns even on a name-only edit, and
      // disable/rename must stay open to the schedule's manager for cleanup.
      const wantsEnable = isEnabled === true && !schedule.isEnabled;
      const cronChanged = cronExpression !== undefined && cronExpression !== schedule.cronExpression;
      const capChanged = maxRuns !== undefined && (maxRuns ?? null) !== (schedule.maxRuns ?? null);
      const nextRunChanged = nextRunAt !== undefined; // an explicit override always advances the schedule
      const regionChanged = region !== undefined && region !== schedule.region;
      const tierChanged = targetTier !== undefined && targetTier !== schedule.targetTier;
      if (wantsEnable || cronChanged || capChanged || nextRunChanged || regionChanged || tierChanged) {
        const wf = schedule.evalFlowId != null ? await storage.getEvalFlow(schedule.evalFlowId) : undefined;
        if (!wf) {
          return res.status(409).json({ error: "This schedule's evalFlow was deleted, so it can't be resumed or rescheduled. Delete the schedule instead." });
        }
        if (!canScheduleEvalFlow(user, wf)) {
          return res.status(403).json({ error: "Only the eval flow owner can enable or reschedule this schedule" });
        }
        // Re-enabling an unsupported-framework schedule just re-arms the
        // scheduler's own disable — refuse rather than let it flap.
        {
          const frameworkError = unsupportedFrameworkError(wf.config);
          if (frameworkError) return res.status(400).json({ error: frameworkError });
        }
        // Session-injection composition (spec §5): re-check against the
        // EFFECTIVE tier this update leaves the schedule with — on a tier
        // change AND on re-enable. Without the re-enable arm, a schedule the
        // scheduler auto-disabled for a pool violation could be re-enabled and
        // silently disabled again next tick (a flap whose only signal is a
        // server log); this returns the actionable 403 instead. Single source
        // of truth: sessionPoolViolation.
        // Re-enabling with a missing secret would 200 here and be silently
        // disabled again on the next tick (only a server log to show for it) —
        // the same flap PR #123 closed for pool violations. Includes the EVAL
        // SET config: the scheduler checks both, so omitting it here would
        // leave exactly the flap this is meant to close.
        // Keyed on wantsEnable ALONE: secret resolution has nothing to do with
        // region or tier, and blocking those would stop an owner from
        // repointing an already-broken (already disabled) schedule — i.e. from
        // fixing the very thing they came for.
        if (wantsEnable) {
          const schedEvalSet = schedule.evalSetId != null ? await storage.getEvalSet(schedule.evalSetId) : undefined;
          const { error } = await secretGate(wf, schedEvalSet);
          if (error) return res.status(400).json({ error });
        }
        if (tierChanged || wantsEnable) {
          const effectiveTier = (targetTier ?? schedule.targetTier) as "private" | "team" | "public" | "shared";
          const schedEvalSet = schedule.evalSetId != null ? await storage.getEvalSet(schedule.evalSetId) : undefined;
          const violation = await ownedCredentialPoolViolation(wf, schedEvalSet, effectiveTier, {
            id: user.id, organizationId: user.membership?.organizationId ?? null,
          });
          if (violation) return res.status(403).json({ error: `${violation}. Change the schedule's tier before re-enabling.` });
        }
      }

      const updates: Record<string, unknown> = {};

      if (name !== undefined) updates.name = name;
      if (isEnabled !== undefined) updates.isEnabled = isEnabled;
      if (maxRuns !== undefined) updates.maxRuns = maxRuns;
      if (region !== undefined) updates.region = region;
      if (targetTier !== undefined) updates.targetTier = targetTier;

      // If enabling a disabled schedule, recalculate next run time
      if (isEnabled === true && !schedule.isEnabled) {
        if (schedule.scheduleType === "recurring" && schedule.cronExpression) {
          updates.nextRunAt = parseNextCronRun(schedule.cronExpression);
        } else if (schedule.scheduleType === "once") {
          updates.nextRunAt = new Date();
        }
      }

      // Update cron expression and recalculate next run
      if (cronExpression !== undefined && schedule.scheduleType === "recurring") {
        const cronParts = cronExpression.trim().split(/\s+/);
        if (cronParts.length !== 5) {
          return res.status(400).json({ error: "Invalid cron expression" });
        }
        updates.cronExpression = cronExpression;
        if (schedule.isEnabled || isEnabled === true) {
          updates.nextRunAt = parseNextCronRun(cronExpression);
        }
      }

      // Allow manual override of nextRunAt
      if (nextRunAt !== undefined) {
        updates.nextRunAt = nextRunAt ? new Date(nextRunAt) : null;
      }

      const updated = await storage.updateEvalSchedule(scheduleId, updates);
      res.json(updated);
    } catch (error) {
      console.error("Error updating eval schedule:", error);
      res.status(500).json({ error: "Failed to update eval schedule" });
    }
  });

  // Delete a schedule
  app.delete("/api/eval-schedules/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const scheduleId = parseInt(req.params.id);
      const schedule = await storage.getEvalSchedule(scheduleId);

      if (!schedule) {
        return res.status(404).json({ error: "Schedule not found" });
      }
      if (!canEditResource(user, schedule)) {
        return res.status(403).json({ error: "Access denied" });
      }

      await storage.deleteEvalSchedule(scheduleId);
      res.json({ message: "Schedule deleted" });
    } catch (error) {
      console.error("Error deleting eval schedule:", error);
      res.status(500).json({ error: "Failed to delete eval schedule" });
    }
  });

  // Run a schedule immediately (creates a job now, doesn't affect the schedule's timing)
  app.post("/api/eval-schedules/:id/run-now", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const scheduleId = parseInt(req.params.id);
      const schedule = await storage.getEvalSchedule(scheduleId);

      if (!schedule) {
        return res.status(404).json({ error: "Schedule not found" });
      }
      if (!canEditResource(user, schedule)) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Merge evalFlow + evalSet configs
      if (schedule.evalFlowId == null || schedule.evalSetId == null) {
        return res.status(404).json({ error: "Schedule references a deleted evalFlow or eval set" });
      }
      const evalFlow = await storage.getEvalFlow(schedule.evalFlowId);
      if (!evalFlow) {
        return res.status(404).json({ error: "Schedule references a deleted evalFlow" });
      }
      // run-now fires a job on the evalFlow OWNER's secrets, so it needs the same
      // owner-only gate as scheduling — a system admin isn't exempt.
      if (!canScheduleEvalFlow(user, evalFlow)) {
        return res.status(403).json({ error: "Only the eval flow owner can run this schedule" });
      }
      {
        const frameworkError = unsupportedFrameworkError(evalFlow.config);
        if (frameworkError) return res.status(400).json({ error: frameworkError });
      }
      // Same absence arm as the run route, and the same widening as the
      // scheduler tick: the guard keys on what the RESULTING JOB needs, not on
      // who owns the evalFlow. No org provider ⇒ an org evalFlow's secrets
      // can't be fenced, AND a team-tier job (legal on a personal evalFlow —
      // an org member may schedule their own evalFlow onto their org's agents)
      // would be stamped creator_org_id NULL and stay unclaimable by the team
      // arm forever. Don't create the job at all (§7).
      if ((evalFlow.organizationId != null || schedule.targetTier === "team") && !getOrganizations()) {
        return res.status(501).json({ error: "Organizations feature not enabled" });
      }
      const evalSet = await storage.getEvalSet(schedule.evalSetId);

      // run-now fires a job on the evalFlow OWNER's secrets, exactly
      // like the scheduler tick — so it takes the same owner-dispatched session
      // path. An evalFlow whose platform.setup references login-class secrets is
      // Core-minted (never handed durable credentials to the agent); a
      // split-class pair is rejected outright rather than leaking the
      // runtime-class secret. No cross-user dispatch-trust gates here: run-now
      // is canScheduleEvalFlow-gated (owner/creator only).
      // Secrets can be deleted after the schedule was created — re-check.
      const gate = await secretGate(evalFlow, evalSet);
      if (gate.error) return res.status(400).json({ error: gate.error });
      const jobConfig = mergeEvalConfig(evalFlow.config, evalSet?.config, { evalSetSecrets: gate.evalSetSecrets });
      // Same TOCTOU as the scheduler tick: the schedule's targetTier was
      // validated at write time, but the evalFlow's secrets are mutable — a
      // later-added credentials may invalidate a Private/Team pool. Check
      // with the PURE detector BEFORE stampOwnerSession (which pre-warms a
      // broker mint) and reject interactively instead of minting + queueing an
      // unclaimable job.
      const runNowSessionReq = await detectSessionNeed(evalFlow);
      const violation = await ownedCredentialPoolViolation(evalFlow, evalSet, schedule.targetTier, {
        id: user.id, organizationId: user.membership?.organizationId ?? null,
      });
      if (violation) return res.status(400).json({ error: `This schedule's pool is no longer valid: ${violation}. Edit the schedule's tier first.` });
      const stamp = await stampOwnerSession(evalFlow, jobConfig as Record<string, unknown>, runNowSessionReq);
      if (stamp.kind === "misconfigured") {
        return res.status(400).json({ error: stamp.reason });
      }

      const provider = await storage.getProvider(evalFlow.providerId);
      const baseSnapshot = buildJobSnapshot(evalFlow, evalSet, provider, user.plan);
      baseSnapshot.scheduledRun = null;
      const snapshot = stamp.snapshotInjection
        ? { ...baseSnapshot, sessionInjection: stamp.snapshotInjection }
        : baseSnapshot;
      const job = await storage.createEvalJob({
        scheduleId: schedule.id,
        triggerType: 1, // scheduled (run-now off an existing schedule)
        evalFlowId: schedule.evalFlowId,
        evalSetId: schedule.evalSetId,
        createdBy: user.id,
        // R2 (§11): freeze the creator's org here, from the seam-resolved membership.
        creatorOrgId: user.membership?.organizationId ?? null,
        siteId: null,
        targetRegion: schedule.region,
        targetTier: schedule.targetTier,
        config: jobConfig,
        snapshot,
        status: "pending",
        priority: 0,
        retryCount: 0,
        maxRetries: 3,
      });

      res.json({ message: "Job created", job });
    } catch (error) {
      console.error("Error running schedule:", error);
      res.status(500).json({ error: "Failed to run schedule" });
    }
  });

  // Extend a schedule's 90-day lifecycle. Owner OR org manager of the evalFlow
  // (extending resumes/prolongs runs on the evalFlow's secrets). Re-activates an
  // already-expired schedule by pushing expiresAt back into the future.
  app.post("/api/eval-schedules/:id/extend", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const scheduleId = parseInt(req.params.id);
      const schedule = await storage.getEvalSchedule(scheduleId);
      if (!schedule) return res.status(404).json({ error: "Schedule not found" });

      const evalFlow = schedule.evalFlowId != null ? await storage.getEvalFlow(schedule.evalFlowId) : undefined;
      if (!evalFlow) {
        return res.status(409).json({ error: "This schedule's evalFlow was deleted, so it can't be extended. Delete the schedule instead." });
      }
      if (!isOwnerOrOrgManager(user, evalFlow)) {
        return res.status(403).json({ error: "Only the evalFlow's owner or org can extend this schedule" });
      }

      const scheduleUpdates: Record<string, unknown> = {
        expiresAt: new Date(Date.now() + SCHEDULE_TTL_MS),
      };
      // If a recurring schedule lapsed with a stale (past) nextRunAt, resume at the
      // next cron occurrence instead of firing an immediate catch-up run.
      if (
        schedule.scheduleType === "recurring" &&
        schedule.cronExpression &&
        (!schedule.nextRunAt || schedule.nextRunAt.getTime() <= Date.now())
      ) {
        scheduleUpdates.nextRunAt = parseNextCronRun(schedule.cronExpression);
      }
      const updated = await storage.updateEvalSchedule(scheduleId, scheduleUpdates);
      res.json(updated);
    } catch (error) {
      console.error("Error extending schedule:", error);
      res.status(500).json({ error: "Failed to extend schedule" });
    }
  });

  // ==================== SECRETS ROUTES ====================

  // List user's secrets (names + timestamps only, never values)
  /**
   * Fingerprint a stored secret for display to its owner: length + a truncated
   * MD5 they can reproduce locally with
   *   printf %s 'value' | md5sum | cut -c1-10
   *
   * Decryption happens here rather than at write time deliberately: storing the
   * fingerprint would need a column, a migration, and a backfill that decrypts
   * every existing row anyway. Listing is owner-scoped and capped at 50 secrets
   * per user, so the cost is bounded.
   *
   * Fails soft. A secret encrypted under a rotated key must still LIST — the
   * whole point of the page is to let the owner see and replace it — so a
   * decrypt failure yields no fingerprint rather than a 500.
   */
  function secretFingerprint(encryptedValue: string): { valueLength: number; valueFingerprint: string } | Record<string, never> {
    try {
      const fp = fingerprintCredential(decryptValue(encryptedValue));
      return { valueLength: fp.length, valueFingerprint: fp.md5_10 };
    } catch {
      return {};
    }
  }

  // A runtime secret stored before the value rule (secretValueError: at least 4
  // characters, and each line with letters or digits) makes every job that
  // uses it fail before it runs. Flag it on the list so the owner can update
  // it — the message only, never the value. Brokered secrets never reach an
  // agent, so no job fails on them.
  function secretValueProblem(s: { encryptedValue: string; brokerType: string | null }): { valueProblem?: string } {
    if (s.brokerType != null) return {};
    try {
      const problem = secretValueError(decryptValue(s.encryptedValue));
      return problem ? { valueProblem: problem } : {};
    } catch {
      return {};
    }
  }

  app.get("/api/secrets", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const encrypted = isEncryptionConfigured();
      if (!encrypted) {
        return res.json({ encryptionConfigured: false, secrets: [] });
      }

      const userSecrets = await storage.getSecretsByUserId(user.id);
      res.json({
        encryptionConfigured: true,
        secrets: userSecrets.map(s => ({
          id: s.id,
          name: s.name,
          brokerType: s.brokerType,
          isTestAccount: s.isTestAccount,
          // Comparison fingerprint, never the value. Answers "is the value I
          // stored the one that actually works?" without anyone decrypting a
          // secret in a production container, which is how every login failure
          // has had to be diagnosed so far. Safe here because the query is
          // keyed by user.id: these are the caller's OWN secrets.
          ...secretFingerprint(s.encryptedValue),
          ...secretValueProblem(s),
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
      });
    } catch (error) {
      console.error("Error listing secrets:", error);
      res.status(500).json({ error: "Failed to list secrets" });
    }
  });

  // Create or update a secret (upsert by name)
  app.post("/api/secrets", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { name, value } = req.body;
      if (!name || typeof name !== "string" || !name.trim()) {
        return res.status(400).json({ error: "Secret name is required" });
      }
      const valueError = secretValueError(value);
      if (valueError) return res.status(400).json({ error: valueError });
      const trimmedName = name.trim();
      if (!SECRET_NAME_PATTERN.test(trimmedName)) {
        return res.status(400).json({ error: "Secret name must be uppercase letters, digits, and underscores (e.g., YOUR_EMAIL)" });
      }
      if (trimmedName.length > 256) {
        return res.status(400).json({ error: "Secret name too long (max 256 characters)" });
      }
      const bodyBrokerType = req.body.brokerType === undefined ? undefined : req.body.brokerType;
      const isTestAccount = req.body.isTestAccount === undefined ? undefined : req.body.isTestAccount === true;

      // Per-user limit: check if this is a new secret (not an upsert of existing)
      const existing = await storage.getSecretsByUserId(user.id);
      const isUpdate = existing.some(s => s.name === trimmedName);
      if (!isUpdate && existing.length >= 50) {
        return res.status(400).json({ error: "Maximum of 50 secrets per user" });
      }

      const existingRow = existing.find(s => s.name === trimmedName);
      let resolvedBrokerType: string | null;
      if (existingRow && bodyBrokerType === undefined) {
        resolvedBrokerType = existingRow.brokerType; // preserve on value-only update
      } else {
        const resolved = resolveBrokerType(trimmedName, bodyBrokerType);
        if (!resolved.ok) return res.status(400).json({ error: resolved.error });
        resolvedBrokerType = resolved.brokerType;
      }
      if (existingRow && existingRow.brokerType != null && resolvedBrokerType === null) {
        return res.status(400).json({ error: "A brokered secret cannot be reclassified to runtime — delete and recreate it instead" });
      }

      const encrypted = encryptValue(value);
      const secret = await storage.createOrUpdateSecret(user.id, trimmedName, encrypted, {
        brokerType: resolvedBrokerType,
        isTestAccount,
      });
      res.json({ id: secret.id, name: secret.name, brokerType: secret.brokerType, isTestAccount: secret.isTestAccount, createdAt: secret.createdAt, updatedAt: secret.updatedAt });
    } catch (error) {
      console.error("Error creating secret:", error);
      if (error instanceof Error && error.message.includes("CREDENTIAL_ENCRYPTION_KEY")) {
        return res.status(500).json({ error: "Server encryption not configured" });
      }
      res.status(500).json({ error: "Failed to create secret" });
    }
  });

  // Delete a secret by name
  app.delete("/api/secrets/:name", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const deleted = await storage.deleteSecret(user.id, req.params.name);
      if (!deleted) {
        return res.status(404).json({ error: "Secret not found" });
      }
      res.json({ message: "Secret deleted" });
    } catch (error) {
      console.error("Error deleting secret:", error);
      res.status(500).json({ error: "Failed to delete secret" });
    }
  });

  // ==================== ORG SECRETS ====================

  // List org secrets (all members see names, admins see full)
  app.get("/api/org-secrets", requireAuth, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user || !user.membership) {
        return res.status(403).json({ error: "Organization membership required" });
      }
      const secrets = await orgs.listOrgSecrets(user.membership.organizationId);
      // NO fingerprint here, deliberately. Personal secrets are unambiguous —
      // the row is keyed by user_id, so the caller entered the value. Org
      // secrets are not: the provider's upsertOrgSecret (this route's writer,
      // Core-backed by storage.upsertOrgSecretRow) preserves the ORIGINAL createdBy on
      // update, so after a rotation the first creator would be shown a hash of
      // a value they never set and would "verify" it against their stale copy,
      // getting a false mismatch — which causes exactly the wrong action, and
      // is the failure this whole feature exists to prevent. Meanwhile whoever
      // actually set the current value would see nothing. Needs an updatedBy
      // column to do correctly; tracked separately.
      // The value flag goes to those who can update the value (org owner/admin).
      const canUpdate = user.membership.role === "owner" || user.membership.role === "admin";
      res.json(secrets.map(s => ({
        name: s.name,
        brokerType: s.brokerType,
        isTestAccount: s.isTestAccount,
        ...(canUpdate ? secretValueProblem(s) : {}),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })));
    } catch (error) {
      console.error("Error fetching org secrets:", error);
      res.status(500).json({ error: "Failed to fetch org secrets" });
    }
  });

  // Create/update org secret (admin/owner only)
  app.post("/api/org-secrets", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user || !user.membership) {
        return res.status(403).json({ error: "Organization membership required" });
      }
      const { name, value } = req.body;
      if (!name || typeof name !== "string") {
        return res.status(400).json({ error: "Name and value are required" });
      }
      const valueError = secretValueError(value);
      if (valueError) return res.status(400).json({ error: valueError });
      const trimmedName = name.trim();
      if (!SECRET_NAME_PATTERN.test(trimmedName)) {
        return res.status(400).json({ error: "Name must be uppercase letters, digits, and underscores (e.g., MY_SECRET)" });
      }
      if (trimmedName.length > 100) {
        return res.status(400).json({ error: "Name too long (max 100 characters)" });
      }
      if (!isEncryptionConfigured()) {
        return res.status(503).json({ error: "Encryption not configured on server" });
      }
      const bodyBrokerType = req.body.brokerType === undefined ? undefined : req.body.brokerType;
      const isTestAccount = req.body.isTestAccount === undefined ? undefined : req.body.isTestAccount === true;

      const existingRow = (await orgs.listOrgSecrets(user.membership.organizationId)).find(s => s.name === trimmedName);
      let resolvedBrokerType: string | null;
      if (existingRow && bodyBrokerType === undefined) {
        resolvedBrokerType = existingRow.brokerType; // preserve on value-only update
      } else {
        const resolved = resolveBrokerType(trimmedName, bodyBrokerType);
        if (!resolved.ok) return res.status(400).json({ error: resolved.error });
        resolvedBrokerType = resolved.brokerType;
      }
      if (existingRow && existingRow.brokerType != null && resolvedBrokerType === null) {
        return res.status(400).json({ error: "A brokered secret cannot be reclassified to runtime — delete and recreate it instead" });
      }
      // Provider's upsertOrgSecret always writes isTestAccount (no partial-update
      // semantics like storage.upsertOrgSecret used to have) — preserve on
      // value-only update ourselves, same pattern as resolvedBrokerType above.
      const resolvedIsTestAccount = existingRow && isTestAccount === undefined
        ? existingRow.isTestAccount
        : (isTestAccount ?? false);

      const encrypted = encryptValue(value);
      const secret = await orgs.upsertOrgSecret(user.membership.organizationId, {
        name: trimmedName,
        encryptedValue: encrypted,
        brokerType: resolvedBrokerType,
        isTestAccount: resolvedIsTestAccount,
        createdBy: user.id,
      });
      res.json({ message: "Org secret saved", brokerType: secret.brokerType, isTestAccount: secret.isTestAccount });
    } catch (error) {
      console.error("Error saving org secret:", error);
      res.status(500).json({ error: "Failed to save org secret" });
    }
  });

  // Delete org secret (admin/owner only)
  app.delete("/api/org-secrets/:name", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user || !user.membership) {
        return res.status(403).json({ error: "Organization membership required" });
      }
      await orgs.deleteOrgSecret(user.membership.organizationId, decodeURIComponent(req.params.name));
      res.json({ message: "Org secret deleted" });
    } catch (error) {
      console.error("Error deleting org secret:", error);
      res.status(500).json({ error: "Failed to delete org secret" });
    }
  });

  // ==================== EVAL AGENT TOKEN ROUTES (User-facing) ====================

  app.get("/api/eval-agent-tokens", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      // Admin sees all tokens, non-admin sees only their own
      const tokens = user.isAdmin
        ? await storage.getAllEvalAgentTokens()
        : await storage.getEvalAgentTokensByUser(user.id);

      const locations = await storage.getAllRegionLocations();
      res.json(tokens.map(t => ({
        id: t.id,
        name: t.name,
        siteId: t.siteId,
        siteLabel: regionMetadata(t.siteId, locations).regionLabel,
        dispatchTier: t.dispatchTier,
        isRevoked: t.isRevoked,
        lastUsedAt: t.lastUsedAt,
        createdAt: t.createdAt,
        createdBy: t.createdBy,
      })));
    } catch (error) {
      console.error("Error fetching eval agent tokens:", error);
      res.status(500).json({ error: "Failed to fetch eval agent tokens" });
    }
  });

  app.post("/api/eval-agent-tokens", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      // Basic users cannot create tokens
      if (user.plan === "basic" && !user.isAdmin) {
        return res.status(403).json({ error: "Premium or higher plan required to create eval agent tokens" });
      }

      const { name, regionLocationBaseId, dispatchTier: requestedTier, pricePerUnit } = req.body;
      const requestedLocation = regionLocationBaseId;

      if (!name) {
        return res.status(400).json({ error: "Name required" });
      }

      // Default: admin → public (today's admin default), non-admin → private.
      const dispatchTier = (requestedTier as string) || (user.isAdmin ? "public" : "private");
      if (!["private", "team", "public", "shared"].includes(dispatchTier)) {
        return res.status(400).json({ error: "Invalid dispatchTier" });
      }

      const marketplace = getMarketplace();
      const decision = validateTierChoice({
        user: { id: user.id, isAdmin: user.isAdmin, plan: user.plan, membership: user.membership },
        isOwner: true,
        newTier: dispatchTier as "private" | "team" | "public" | "shared",
        marketplacePresent: marketplace !== null,
        pricePerUnit: pricePerUnit ?? null,
      });
      if (!decision.ok) return res.status(decision.status).json({ error: decision.reason });

      const token = generateEvalAgentToken();
      const tokenHash = hashToken(token);

      let evalAgentToken;
      if (dispatchTier === "public") {
        if (!requestedLocation) return res.status(400).json({ error: "Region location required for public agents" });
        const location = await storage.getRegionLocationByBaseId(String(requestedLocation));
        if (!location || !location.isActive) {
          return res.status(400).json({ error: "Invalid or inactive region location" });
        }
        evalAgentToken = await storage.createEvalAgentTokenForLocation(location.baseId, {
          name,
          tokenHash,
          dispatchTier: dispatchTier as "private" | "team" | "public" | "shared",
          createdBy: user.id,
          isRevoked: false,
        });
      } else {
        // Zero trust: users never assert a region for non-public agents.
        if (requestedLocation) {
          return res.status(400).json({ error: "Region cannot be set for private/team/shared agents — it is detected automatically when the agent connects" });
        }
        evalAgentToken = await storage.createEvalAgentTokenWithoutLocation({
          name,
          tokenHash,
          dispatchTier: dispatchTier as "private" | "team" | "public" | "shared",
          createdBy: user.id,
          isRevoked: false,
        });
      }

      // Shared: register the marketplace listing (mirrors the PATCH path).
      if (marketplace && dispatchTier === "shared") {
        await marketplace.setListing(evalAgentToken.id, pricePerUnit ?? null, { ownerId: user.id, region: evalAgentToken.siteId });
      }

      res.json({
        id: evalAgentToken.id,
        name: evalAgentToken.name,
        token,
        siteId: evalAgentToken.siteId,
        dispatchTier: evalAgentToken.dispatchTier,
        createdAt: evalAgentToken.createdAt,
      });
    } catch (error) {
      console.error("Error creating eval agent token:", error);
      res.status(500).json({ error: "Failed to create eval agent token" });
    }
  });

  // A revoked token must stop being offered on the marketplace (#93). The
  // revoke is what matters and has already happened, so a failure here is
  // logged, not returned — and the dispatchable listing below also skips
  // revoked tokens, so a stale listing is never shown to renters.
  async function unlistRevokedToken(tokenId: number): Promise<void> {
    const marketplace = getMarketplace();
    if (!marketplace) return;
    try {
      await marketplace.setListing(tokenId, null);
    } catch (err) {
      console.error(`[marketplace] failed to deactivate the listing of revoked token ${tokenId}:`, err);
    }
  }

  // The jobs AIMED at a revoked token (targeted runs, paid analyses) can never
  // run: its agent is refused on every path. Fail them now and settle the paid
  // ones, so the renter is refunded at once instead of after a reaper or the
  // 24h backstop (#214). Jobs created concurrently are covered by
  // createEvalJobForLiveToken's lock. Pooled jobs the token's agent was running
  // aren't touched: the reaper requeues them for another agent.
  async function failJobsOfRevokedToken(tokenId: number): Promise<void> {
    let failed: EvalJob[];
    try {
      failed = await storage.failOpenJobsForToken(tokenId);
    } catch (err) {
      // The revoke itself has happened; don't report it as failed. The jobs
      // fall to the reapers and the sweep then refunds them.
      console.error(`[revoke] failing the jobs of revoked token ${tokenId} failed:`, err);
      return;
    }
    await settleEndedJobsNow(failed, `revoked-token ${tokenId}`);
  }

  app.post("/api/eval-agent-tokens/:id/revoke", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const token = await storage.getEvalAgentToken(parseInt(id));

      if (!token) {
        return res.status(404).json({ error: "Token not found" });
      }

      // Only owner or admin can revoke
      if (token.createdBy !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized to revoke this token" });
      }

      await storage.revokeEvalAgentToken(parseInt(id));
      // Its jobs first: their refunds mustn't depend on the unlist step.
      await failJobsOfRevokedToken(parseInt(id));
      await unlistRevokedToken(parseInt(id));
      res.json({ message: "Eval agent token revoked" });
    } catch (error) {
      console.error("Error revoking eval agent token:", error);
      res.status(500).json({ error: "Failed to revoke eval agent token" });
    }
  });

  app.patch("/api/eval-agent-tokens/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const id = parseInt(req.params.id, 10);
      const token = await storage.getEvalAgentToken(id);
      if (!token) return res.status(404).json({ error: "Token not found" });

      const bodySchema = z.object({
        dispatchTier: z.enum(["private", "team", "public", "shared"]),
        pricePerUnit: z.number().int().positive().nullable().optional(),
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid request" });
      const { dispatchTier, pricePerUnit } = parsed.data;

      // A region-less token has no configured (admin-trusted) identity — public
      // dispatch requires one, and there's no detection path that could
      // backfill it after the fact. Refuse the promotion instead of minting a
      // public token that structurally fails every region-pooled match.
      if (dispatchTier === "public" && token.region == null) {
        return res.status(400).json({ error: "Cannot switch a region-less token to public — public agents require a configured region; mint a public token instead" });
      }

      const marketplace = getMarketplace();
      const decision = validateTierChoice({
        user: { id: user.id, isAdmin: user.isAdmin, plan: user.plan, membership: user.membership },
        isOwner: token.createdBy === user.id,
        newTier: dispatchTier,
        marketplacePresent: marketplace !== null,
        pricePerUnit: pricePerUnit ?? null,
      });
      if (!decision.ok) return res.status(decision.status).json({ error: decision.reason });
      // A revoked token stays off the marketplace (#93): switching it back to
      // shared would reactivate its listing.
      if (token.isRevoked) return res.status(409).json({ error: "This token is revoked" });

      // Core writes only its own column.
      await storage.updateEvalAgentTokenDispatchTier(id, dispatchTier);

      // Money lives only in the plugin: set/clear the listing via the seam.
      // NOTE: token.siteId is ALWAYS null for non-public mints (region is
      // public-tier-only at mint; other tiers are detected later via agent
      // register/heartbeat) — use the token's EFFECTIVE dispatch identity
      // (the agent's detected siteId for non-public tiers) so a price-change
      // PATCH on an already-trusted shared agent doesn't overwrite its good
      // region with NULL and delist it.
      if (marketplace) {
        if (dispatchTier === "shared") {
          const agents = await storage.getEvalAgentsByTokenId(id);
          const eff = effectiveDispatchIdentity(token, agents[0]);
          await marketplace.setListing(id, pricePerUnit ?? null, { ownerId: token.createdBy, region: eff.siteId });
        } else {
          await marketplace.setListing(id, null); // switching away from shared deactivates the listing
        }
      }

      return res.json({ id, dispatchTier });
    } catch (error) {
      console.error("Error updating eval agent token dispatch tier:", error);
      res.status(500).json({ error: "Failed to update eval agent token" });
    }
  });

  // ==================== EVAL AGENT TOKEN ROUTES (Admin only) ====================

  app.get("/api/admin/eval-agent-tokens", requireAuth, requireAdmin, async (req, res) => {
    try {
      const tokens = await storage.getAllEvalAgentTokens();
      res.json(tokens.map(t => ({
        id: t.id,
        name: t.name,
        siteId: t.siteId,
        dispatchTier: t.dispatchTier,
        isRevoked: t.isRevoked,
        lastUsedAt: t.lastUsedAt,
        createdAt: t.createdAt,
      })));
    } catch (error) {
      console.error("Error fetching eval agent tokens:", error);
      res.status(500).json({ error: "Failed to fetch eval agent tokens" });
    }
  });

  app.post("/api/admin/eval-agent-tokens", requireAuth, requireAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { name, regionLocationBaseId, dispatchTier: requestedTier, pricePerUnit } = req.body;
      const requestedLocation = regionLocationBaseId;
      if (!name) {
        return res.status(400).json({ error: "Name required" });
      }
      const dispatchTier = (requestedTier as string) || "public";
      if (!["private", "team", "public", "shared"].includes(dispatchTier)) {
        return res.status(400).json({ error: "Invalid dispatchTier" });
      }
      const marketplace = getMarketplace();
      const decision = validateTierChoice({
        user: { id: user.id, isAdmin: user.isAdmin, plan: user.plan, membership: user.membership },
        isOwner: true,
        newTier: dispatchTier as "private" | "team" | "public" | "shared",
        marketplacePresent: marketplace !== null,
        pricePerUnit: pricePerUnit ?? null,
      });
      if (!decision.ok) return res.status(decision.status).json({ error: decision.reason });

      const token = generateEvalAgentToken();
      const tokenHash = hashToken(token);

      let evalAgentToken;
      if (dispatchTier === "public") {
        if (!requestedLocation) return res.status(400).json({ error: "Region location required for public agents" });
        const location = await storage.getRegionLocationByBaseId(String(requestedLocation));
        if (!location || !location.isActive) {
          return res.status(400).json({ error: "Invalid or inactive region location" });
        }
        evalAgentToken = await storage.createEvalAgentTokenForLocation(location.baseId, {
          name,
          tokenHash,
          dispatchTier: dispatchTier as "private" | "team" | "public" | "shared",
          createdBy: user.id,
          isRevoked: false,
        });
      } else {
        // Zero trust: users never assert a region for non-public agents.
        if (requestedLocation) {
          return res.status(400).json({ error: "Region cannot be set for private/team/shared agents — it is detected automatically when the agent connects" });
        }
        evalAgentToken = await storage.createEvalAgentTokenWithoutLocation({
          name,
          tokenHash,
          dispatchTier: dispatchTier as "private" | "team" | "public" | "shared",
          createdBy: user.id,
          isRevoked: false,
        });
      }
      if (marketplace && dispatchTier === "shared") {
        await marketplace.setListing(evalAgentToken.id, pricePerUnit ?? null, { ownerId: user.id, region: evalAgentToken.siteId });
      }
      res.json({
        id: evalAgentToken.id,
        name: evalAgentToken.name,
        token,
        siteId: evalAgentToken.siteId,
        dispatchTier: evalAgentToken.dispatchTier,
        createdAt: evalAgentToken.createdAt,
      });
    } catch (error) {
      console.error("Error creating eval agent token:", error);
      res.status(500).json({ error: "Failed to create eval agent token" });
    }
  });

  app.post("/api/admin/eval-agent-tokens/:id/revoke", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.revokeEvalAgentToken(parseInt(id));
      // Its jobs first: their refunds mustn't depend on the unlist step.
      await failJobsOfRevokedToken(parseInt(id));
      await unlistRevokedToken(parseInt(id));
      res.json({ message: "Eval agent token revoked" });
    } catch (error) {
      console.error("Error revoking eval agent token:", error);
      res.status(500).json({ error: "Failed to revoke eval agent token" });
    }
  });

  // ==================== BROKER REGISTRY ROUTES ====================

  app.get("/api/admin/broker-tokens", requireAuth, requireAdmin, async (req, res) => {
    try {
      const tokens = await storage.getAllBrokerRegistrationTokens();
      res.json(tokens.map(t => ({
        id: t.id,
        name: t.name,
        isRevoked: t.isRevoked,
        lastUsedAt: t.lastUsedAt,
        createdAt: t.createdAt,
      })));
    } catch (error) {
      console.error("Error fetching broker registration tokens:", error);
      res.status(500).json({ error: "Failed to fetch broker registration tokens" });
    }
  });

  app.post("/api/admin/broker-tokens", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { name } = req.body ?? {};
      if (typeof name !== "string" || !name) return res.status(400).json({ error: "name required" });
      const token = generateBrokerRegistrationToken();
      const row = await storage.createBrokerRegistrationToken({
        name, tokenHash: hashToken(token), createdBy: (await getCurrentUser(req))!.id, isRevoked: false, expiresAt: null,
      });
      res.json({ id: row.id, name: row.name, token }); // plaintext once
    } catch (error) {
      console.error("Error creating broker registration token:", error);
      res.status(500).json({ error: "Failed to create broker registration token" });
    }
  });

  app.post("/api/admin/broker-tokens/:id/revoke", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.revokeBrokerRegistrationToken(parseInt(id));
      res.json({ message: "Broker registration token revoked" });
    } catch (error) {
      console.error("Error revoking broker registration token:", error);
      res.status(500).json({ error: "Failed to revoke broker registration token" });
    }
  });

  app.get("/api/admin/brokers", requireAuth, requireAdmin, async (req, res) => {
    try {
      const brokers = await storage.getAllBrokers();
      res.json(brokers.map(b => ({
        id: b.id,
        name: b.name,
        tokenId: b.tokenId,
        brokerType: b.brokerType,
        url: b.url,
        state: b.state,
        currentLeaseId: b.currentLeaseId,
        lastSeenAt: b.lastSeenAt,
        reachabilityCheckedAt: b.reachabilityCheckedAt,
        reachabilityError: b.reachabilityError,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
      })));
    } catch (error) {
      console.error("Error fetching brokers:", error);
      res.status(500).json({ error: "Failed to fetch brokers" });
    }
  });

  // Broker types currently serviceable (distinct type of live, non-offline
  // brokers). Drives the secret broker-type dropdown: EVERY known class is
  // offered — a secret class is configuration, and configuring ahead of broker
  // deployment is legitimate (execution fails visibly at run time when none is
  // live) — with `live` flagging which types a non-offline broker currently
  // services, so the UI can label unserviced ones.
  app.get("/api/broker-types", requireAuth, async (_req, res) => {
    try {
      const live = new Set(await storage.getLiveBrokerTypes());
      res.json(KNOWN_BROKER_TYPES.map((id) => ({ id, live: live.has(id) })));
    } catch (error) {
      console.error("Error fetching broker types:", error);
      res.status(500).json({ error: "Failed to fetch broker types" });
    }
  });

  app.post("/api/brokers/register", async (req, res) => {
    try {
      const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      if (!bearer) return res.status(401).json({ error: "missing token" });
      const tok = await storage.getBrokerRegistrationTokenByHash(hashToken(bearer));
      if (!tok || tok.isRevoked || (tok.expiresAt && tok.expiresAt < new Date())) return res.status(401).json({ error: "invalid token" });
      const v = validateRegisterPayload(req.body ?? {});
      if (!v.ok) return res.status(400).json({ error: v.error });
      // The token is type-agnostic; the broker declares its own type here
      // (validateRegisterPayload already rejects unknown types). That
      // self-reported type is what lands on the brokers row (the routing key).
      const mintSecret = generateSecureToken(32);
      const leaseId = generateSecureToken(16);
      // Upsert by tokenId: reuse this token's broker row on re-register instead of
      // inserting a duplicate (Core restart / broker restart / superseded lease all
      // re-register). Mirrors the eval-agent register upsert.
      const existing = await storage.getBrokersByTokenId(tok.id);
      let broker;
      if (existing.length > 0) {
        broker = existing[0];
        // A new advertised URL hasn't been checked: don't show (or log
        // against) the old URL's answer (#227 review).
        const urlChanged = broker.url !== v.url;
        await storage.updateBroker(broker.id, {
          name: v.name, url: v.url, state: "idle", currentLeaseId: leaseId, lastSeenAt: new Date(),
          ...(urlChanged ? { reachabilityCheckedAt: null, reachabilityError: null } : {}),
        });
        if (urlChanged) broker = { ...broker, url: v.url, reachabilityCheckedAt: null, reachabilityError: null };
      } else {
        broker = await storage.createBroker({
          name: v.name, tokenId: tok.id, brokerType: v.brokerType, url: v.url,
          state: "idle", currentLeaseId: leaseId, lastSeenAt: new Date(),
        });
      }
      await publishBrokerMintSecret(broker.id, leaseId, mintSecret);
      storage.updateBrokerObservedIp(broker.id, clientIp(req) ?? ""); // fire-and-forget
      storage.updateBrokerRegistrationTokenLastUsed(tok.id);
      res.json({ brokerId: broker.id, leaseId, mintSecret }); // mintSecret returned once
      // #129: check Core can reach what it advertised — heartbeats only prove
      // the other direction. After the response, and briefly delayed: a
      // broker that registers before it listens (images before #129) gets a
      // moment, and the maintenance worker re-probes every minute anyway.
      const registered = { id: broker.id, name: v.name, url: v.url, reachabilityCheckedAt: broker.reachabilityCheckedAt ?? null, reachabilityError: broker.reachabilityError ?? null };
      setTimeout(() => { void probeAndRecordBroker(registered); }, 2_000).unref();
    } catch (error) {
      console.error("Error registering broker:", error);
      res.status(500).json({ error: "Failed to register broker" });
    }
  });

  app.post("/api/brokers/heartbeat", async (req, res) => {
    try {
      const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const tok = bearer ? await storage.getBrokerRegistrationTokenByHash(hashToken(bearer)) : undefined;
      if (!tok || tok.isRevoked || (tok.expiresAt && tok.expiresAt < new Date())) return res.status(401).json({ error: "invalid token" });
      const { brokerId, leaseId, state } = req.body ?? {};
      const broker = await storage.getBroker(brokerId);
      if (!broker) return res.status(404).json({ error: "unknown broker" });
      if (broker.tokenId !== tok.id) return res.status(403).json({ error: "invalid broker owner" });
      if (broker.currentLeaseId && leaseId !== broker.currentLeaseId) return res.json({ superseded: true });
      if (!await getBrokerTarget(broker)) return res.json({ reregister: true });
      await storage.updateBrokerHeartbeat(broker.id);
      if (state && state !== broker.state) await storage.updateBroker(broker.id, { state });
      storage.updateBrokerObservedIp(broker.id, clientIp(req) ?? "");
      res.json({ ok: true });
    } catch (error) {
      console.error("Error processing broker heartbeat:", error);
      res.status(500).json({ error: "Failed to process broker heartbeat" });
    }
  });

  // ==================== EVAL AGENT ROUTES ====================

  app.get("/api/eval-agents", async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      const agents = await storage.getEvalAgentsWithTokenTier();
      const now = new Date();
      // public-tier agents visible to all; others only to their owner or admins.
      // Stale-offline agents (offline + unseen >24h) are hidden from the list and
      // its derived counts — the row is kept in the DB, never deleted.
      const visible = agents.filter(a =>
        !isStaleOfflineAgent(a, now) && (
          a.tokenDispatchTier === "public" ||
          (user && (user.id === a.tokenCreatedBy || user.isAdmin))
        )
      );
      const locations = await storage.getAllRegionLocations();
      res.json(visible.map(a => ({
        id: a.id,
        name: a.name,
        siteId: a.siteId,
        siteLabel: regionMetadata(a.siteId, locations).regionLabel,
        region: a.region,
        locationTrust: a.locationTrust,
        state: a.state,
        metadata: a.metadata,
        lastSeenAt: a.lastSeenAt,
        lastJobAt: a.lastJobAt,
        createdAt: a.createdAt,
        dispatchTier: a.tokenDispatchTier,
        capabilities: a.capabilities ?? [],
        // Hand-set tags + reported link type (design "Data model"); editable
        // only by the TOKEN's creator (its operator) — never an admin, same
        // rule as PATCH /api/eval-agents/:id/tags. Never observedIp — that
        // stays Core-internal (see the comment on the eval_agents column).
        tags: a.tags ?? [],
        linkType: a.linkType ?? null,
        canEditTags: !!user && user.id === a.tokenCreatedBy,
        // Access (design "Agent badge follows access"): the class and the
        // classifier's reason (signal names, never the IP or the agent's raw
        // netSignals), and the matched SIM carrier slug — never the number.
        accessClass: a.accessClass ?? null,
        accessReason: a.accessReason ?? null,
        simCarrier: a.simCarrier ?? null,
      })));
    } catch (error) {
      console.error("Error fetching eval agents:", error);
      res.status(500).json({ error: "Failed to fetch eval agents" });
    }
  });

  // Hand-set tags are a correction/addition to the agent's VANTAGE-POINT
  // detection (design "Data model"), so only the agent's OPERATOR — the
  // creator of its token — may set them. Not the agent's own owner field
  // (there isn't one; eval_agents has no ownerId), not an org manager, and
  // NOT an admin (permission model: admin powers are user mgmt + provider
  // config + delete-moderation only, never a super-editor over someone
  // else's resource).
  app.patch("/api/eval-agents/:id/tags", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const agent = await storage.getEvalAgent(parseInt(req.params.id));
      if (!agent) {
        return res.status(404).json({ error: "Eval agent not found" });
      }

      const token = await storage.getEvalAgentToken(agent.tokenId);
      if (!token || token.createdBy !== user.id) {
        return res.status(403).json({ error: "Only the agent's token creator can edit its tags" });
      }

      // A tags PATCH has one job: an absent field must never mean "clear".
      if (req.body?.tags === undefined) {
        return res.status(400).json({ error: "tags is required — send [] to clear" });
      }
      // The agent end: isp/link + custom keys; `line` belongs to the flow and
      // access/sim are system-only (shared/tags.ts SYSTEM_TAG_KEYS).
      const parsedTags = parseTags(req.body.tags, { end: "agent" });
      if ("error" in parsedTags) {
        return res.status(400).json({ error: parsedTags.error });
      }

      const updated = await storage.updateEvalAgent(agent.id, { tags: parsedTags.tags });
      // Minimal shape, not the full row — same "no observedIp, ever" rule as
      // the public listing applies here too, even though this caller IS the
      // operator (observed_ip stays Core-internal everywhere, by design).
      res.json({ id: updated?.id ?? agent.id, tags: updated?.tags ?? parsedTags.tags });
    } catch (error) {
      console.error("Error updating eval agent tags:", error);
      res.status(500).json({ error: "Failed to update eval agent tags" });
    }
  });

  app.get("/api/eval-agents/dispatchable", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const agents = await storage.getEvalAgentsWithTokenTier();
      // Owner org comes from the seam, not a SQL join — one batch lookup,
      // response shape unchanged. Absent provider ⇒ empty map ⇒ every
      // ownerOrgId null, same downstream effect as no owner having an org.
      const ownerOrgs = (await getOrganizations()?.getMemberships(agents.map((a) => a.tokenCreatedBy)))
        ?? new Map<number, Membership>();
      const rows = agents.map((a) => ({
        tokenId: a.tokenId,
        region: a.siteId,
        dispatchTier: a.tokenDispatchTier,
        ownerId: a.tokenCreatedBy,
        ownerOrgId: ownerOrgs.get(a.tokenCreatedBy)?.organizationId ?? null,
        state: a.state,
      }));
      const free = filterDispatchableAgents({ id: user.id, membership: user.membership }, rows);
      const regionRowByTokenId = new Map(agents.map((a) => [a.tokenId, a.tokenRegion]));

      const marketplace = getMarketplace();
      const listed = marketplace ? await marketplace.listDispatchable(user.id) : [];
      // Never offer a revoked (or deleted) token, including listings left
      // active by a revoke made before revokes unlisted (#93).
      const liveTokens = await storage.getLiveEvalAgentTokenIds(listed.map((l) => l.tokenId));
      const shared = listed.filter((l) => liveTokens.has(l.tokenId));

      return res.json({
        free: free.map((a) => ({ tokenId: a.tokenId, siteId: a.region, region: regionRowByTokenId.get(a.tokenId) ?? null, dispatchTier: a.dispatchTier, state: a.state })),
        // Seam AgentSummary rows carry `region` internally — remap to the
        // public `siteId` wire key.
        shared: shared.map((l) => ({ tokenId: l.tokenId, siteId: l.region, dispatchTier: "shared", pricePerUnit: l.pricePerUnit })),
      });
    } catch (error) {
      console.error("Error fetching dispatchable agents:", error);
      res.status(500).json({ error: "Failed to fetch dispatchable agents" });
    }
  });

  // A daemon that re-registered rotates the agent's lease; an older instance
  // (restart leftover or duplicate on the same token) is thus superseded. Once
  // an agent holds a lease, every state-changing call MUST carry the matching
  // lease — a missing or mismatched lease is fenced. (Requires all daemons to be
  // on the lease-aware build; deploy after `vox-manager.sh`.)
  const isSupersededLease = (agent: { currentLeaseId?: string | null }, leaseId: unknown): boolean =>
    !!agent.currentLeaseId && leaseId !== agent.currentLeaseId;

  // Agent capability allowlist (design 2026-09-21 §8). parseCapabilities returns:
  // undefined = field absent (leave unchanged), string[] = validated value,
  // INVALID_CAPABILITIES sentinel = 400 (unknown capability or wrong shape).
  const ALLOWED_CAPABILITIES = ["phone", "analyze"] as const;
  const INVALID_CAPABILITIES = Symbol("invalid-capabilities");
  const parseCapabilities = (raw: unknown): string[] | undefined | typeof INVALID_CAPABILITIES => {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.some(c => typeof c !== "string" || !(ALLOWED_CAPABILITIES as readonly string[]).includes(c))) {
      return INVALID_CAPABILITIES;
    }
    return Array.from(new Set(raw as string[]));
  };

  // Reported link type (design "Detection" / "Data model"), refreshed each
  // register/heartbeat like capabilities — but unlike capabilities, an
  // invalid value is never a 400: it's ignored silently (old/new agents
  // interoperate; a daemon on a future LINK_VALUES member must not break
  // today's Core). Returns undefined = field absent, leave the stored value
  // unchanged; { linkType: null } = explicit clear; { linkType: <value> } =
  // a recognized value to store. An unrecognized non-null string also
  // returns undefined (ignored, keep old value) — never a sentinel, since
  // there's no error case to report.
  const parseLinkTypeUpdate = (raw: unknown): { linkType: string | null } | undefined => {
    if (raw === undefined) return undefined;
    if (raw === null) return { linkType: null };
    if (typeof raw === "string" && (LINK_VALUES as readonly string[]).includes(raw)) {
      return { linkType: raw };
    }
    return undefined;
  };

  // effectiveDispatchIdentity lives in ./job-wait (shared with the waiting
  // explanation on the job page).

  // Authorize a job-scoped agent endpoint against the job's OWN assigned agent
  // (not the token's latest agent — token_id isn't unique, so duplicate rows
  // could otherwise validate the lease against the wrong agent). This both
  // prevents cross-job access (the job's agent must belong to this token) and
  // fences a superseded lease (must match the assigned agent's current lease).
  const authorizeJobAgent = async (jobId: number, tokenId: number, leaseId: unknown) => {
    const job = await storage.getEvalJob(jobId);
    if (!job) return { status: "notfound" as const };
    if (!job.evalAgentId) return { status: "unauthorized" as const };
    const agent = await storage.getEvalAgent(job.evalAgentId);
    if (!agent || agent.tokenId !== tokenId) return { status: "unauthorized" as const };
    if (isSupersededLease(agent, leaseId)) return { status: "superseded" as const };
    return { status: "ok" as const, job, agent };
  };

  // Map an authorizeJobAgent result to an HTTP response; returns true if it
  // handled (sent) an error, false if authorized (caller proceeds).
  const denyJobAgent = (res: { status: (c: number) => { json: (b: unknown) => void } }, auth: { status: string }): boolean => {
    if (auth.status === "notfound") { res.status(404).json({ error: "Job not found" }); return true; }
    if (auth.status === "unauthorized") { res.status(403).json({ error: "Job not assigned to your agent" }); return true; }
    if (auth.status === "superseded") { res.status(403).json({ error: "superseded", superseded: true }); return true; }
    return false;
  };

  // Eval agent registration endpoint (uses eval agent token for auth)
  app.post("/api/eval-agent/register", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);
      
      if (!evalAgentToken) {
        return res.status(401).json({ error: "Invalid eval agent token" });
      }

      if (evalAgentToken.isRevoked) {
        return res.status(403).json({ error: "Eval agent token has been revoked" });
      }

      const { name, metadata } = req.body;

      // Capability declaration (design 2026-09-21 §8): validated allowlist; the
      // claim SQL requires "phone" for phone-transport jobs. Optional — absent
      // means [] on create / unchanged shape for pre-capability daemons.
      const capabilities = parseCapabilities(req.body.capabilities);
      if (capabilities === INVALID_CAPABILITIES) {
        return res.status(400).json({ error: "Unknown capability" });
      }

      // Reported link type (design "Detection"): absent on a fresh row just
      // means null (not reported); on an upsert into an existing agent, only
      // apply it when the caller actually sent something recognizable.
      const linkTypeUpdate = parseLinkTypeUpdate(req.body.linkType);

      // Agent-reported network signals (design "Where it's computed and
      // stored", Part-2 Task 3): parsed strictly, merged with whatever was
      // already stored (a fresh registration has nothing stored yet, so the
      // merge is just the parsed update itself).
      const netSignalsUpdate = parseNetSignalsUpdate(req.body.netSignals);

      // Use agent-provided name, or fall back to the token's name
      const agentName = name || evalAgentToken.name;

      await storage.updateEvalAgentTokenLastUsed(evalAgentToken.id);

      // Issue a fresh per-process lease. Only this lease may act as the agent;
      // any earlier instance is fenced on its next heartbeat/claim/complete.
      const leaseId = generateSecureToken(16);

      // Upsert: reuse existing agent row for this token instead of creating duplicates on restart
      const existing = await storage.getEvalAgentsByTokenId(evalAgentToken.id);
      let agent;
      if (existing.length > 0) {
        agent = existing[0];
        const agentUpdate = { name: agentName, state: "idle" as const, metadata: metadata || {}, currentLeaseId: leaseId, capabilities: capabilities ?? [], ...(linkTypeUpdate ?? {}) };
        await storage.updateEvalAgent(agent.id, agentUpdate);
        agent = { ...agent, ...agentUpdate };
        // A fresh registration means the prior process died; release any jobs it
        // was still running so they re-queue instead of hanging as "running"
        // forever (the heartbeat reaper misses them — this agent looks alive).
        const released = await storage.releaseAgentRunningJobs(agent.id);
        if (released > 0) {
          console.log(`[eval-agent] Released ${released} orphaned running job(s) from re-registered agent ${agent.id}`);
        }
      } else {
        agent = await storage.createEvalAgent({
          name: agentName,
          tokenId: evalAgentToken.id,
          // Public keeps the configured site; non-public starts null — detection
          // (below) is the only region source for a non-public agent.
          siteId: evalAgentToken.siteId ?? null,
          state: "idle",
          metadata: metadata || {},
          currentLeaseId: leaseId,
          capabilities: capabilities ?? [],
          linkType: linkTypeUpdate?.linkType ?? null,
        });
      }

      await storage.updateEvalAgentHeartbeat(agent.id);
      // Our SIM (phone agents, design "`sim` is system-only"): matched in the
      // background — a lookup must never hold registration up.
      void noteSimReport(agent.id, req.body.sim, capabilities ?? []);

      // Zero-trust location: detection is the ONLY region source for
      // non-public agents; registration applies immediately (fresh process).
      // The location subsystem must never break registration — an unexpected
      // failure here (DB hiccup in resolveCatalogRegion/allocateSiteId/etc.)
      // falls open to Unverified rather than 500ing the whole registration.
      let loc: { region: string | null; siteId: string | null; locationTrust: string };
      try {
        const observation = await storage.prepareEvalAgentLocationCheck(agent.id, {
          ip: clientIp(req), netSignals: netSignalsUpdate, forceCheck: true,
          recheckAfterMs: LOCATION_RECHECK_HOURS * 60 * 60 * 1000,
        });
        agent = observation.agent;
        loc = await runAgentLocationCheck({
          agent: {
            id: agent.id,
            region: agent.region ?? null,
            siteId: agent.siteId ?? null,
            pendingRegion: agent.pendingRegion ?? null,
            pendingRegionCount: agent.pendingRegionCount ?? 0,
            locationTrust: agent.locationTrust,
          },
          token: { id: evalAgentToken.id, dispatchTier: evalAgentToken.dispatchTier },
          ip: clientIp(req),
          immediate: true,
          netSignals: agent.netSignals ?? undefined,
          checkGeneration: agent.locationCheckGen,
        });
      } catch (err) {
        console.error(`[location] register-time location check failed for agent ${agent.id}:`, err instanceof Error ? err.message : err);
        loc = { region: agent.region ?? null, siteId: agent.siteId ?? null, locationTrust: "unknown" as const };
      }

      res.json({
        id: agent.id,
        name: agent.name,
        siteId: loc.siteId,
        region: loc.region,
        locationTrust: loc.locationTrust,
        state: agent.state,
        leaseId,
        eventReportVersion: 2,
      });
    } catch (error) {
      console.error("Error registering eval agent:", error);
      res.status(500).json({ error: "Failed to register eval agent" });
    }
  });

  // Eval agent heartbeat endpoint
  app.post("/api/eval-agent/heartbeat", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);
      
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }

      const { agentId, state, metadata, leaseId } = req.body;

      if (!agentId) {
        return res.status(400).json({ error: "Agent ID required" });
      }

      // Optional capability refresh (design §8): present ⇒ validate + replace
      // ([] clears — a host that lost its DialF self-heals); absent ⇒ unchanged
      // (pre-capability daemons never send the field).
      const hbCapabilities = parseCapabilities(req.body.capabilities);
      if (hbCapabilities === INVALID_CAPABILITIES) {
        return res.status(400).json({ error: "Unknown capability" });
      }

      // Reported link type (design "Detection"): a LINK_VALUES member updates
      // it, an unrecognized string is ignored with no error (interop with
      // older/newer daemons), absent leaves it, explicit null clears it.
      const hbLinkType = parseLinkTypeUpdate(req.body.linkType);

      // Agent-reported network signals (design "Where it's computed and
      // stored", Part-2 Task 3): parsed strictly, merged with whatever is
      // already stored so an unreported field stays sticky.
      const hbNetSignalsUpdate = parseNetSignalsUpdate(req.body.netSignals);

      const agent = await storage.getEvalAgent(agentId);
      if (!agent || agent.tokenId !== evalAgentToken.id) {
        return res.status(403).json({ error: "Agent not found or token mismatch" });
      }
      if (isSupersededLease(agent, leaseId)) {
        return res.status(403).json({ error: "superseded", superseded: true });
      }

      await storage.updateEvalAgentHeartbeat(agentId);
      const callerIp = clientIp(req);
      const observation = await storage.prepareEvalAgentLocationCheck(agentId, {
        ip: callerIp, netSignals: hbNetSignalsUpdate,
        recheckAfterMs: LOCATION_RECHECK_HOURS * 60 * 60 * 1000,
      });

      const updates: Record<string, unknown> = {};
      if (state && ["idle", "offline", "occupied"].includes(state)) {
        updates.state = state;
      }
      if (metadata && typeof metadata === "object") {
        updates.metadata = metadata;
      }
      if (hbCapabilities !== undefined) {
        updates.capabilities = hbCapabilities;
      }
      if (hbLinkType !== undefined) {
        updates.linkType = hbLinkType.linkType;
      }
      if (Object.keys(updates).length > 0) {
        await storage.updateEvalAgent(agentId, updates);
      }
      // Inputs and generation are committed before detection starts. Keep DNS
      // and catalog work asynchronous so they do not delay the heartbeat.
      if (observation.shouldCheck) {
        void runAgentLocationCheck({
          agent: observation.agent,
          token: { id: evalAgentToken.id, dispatchTier: evalAgentToken.dispatchTier },
          ip: callerIp,
          immediate: false,
          netSignals: observation.agent.netSignals ?? undefined,
          checkGeneration: observation.agent.locationCheckGen,
        }).catch((err) => console.error(`[location] heartbeat check failed for agent ${agent.id}:`, err instanceof Error ? err.message : err));
      }
      // Our SIM: recomputed in the background only when the report changed or
      // the lookup expired (server/sim-carrier.ts) — never delays the beat.
      void noteSimReport(agent.id, req.body.sim, hbCapabilities ?? agent.capabilities);

      const networkResponse = await receiveAgentNetworkEvents({
        agentId: agent.id, leaseId: typeof leaseId === "string" ? leaseId : null, ip: callerIp,
        rawReport: req.body.networkReport, lastHeartbeatAt: agent.lastSeenAt,
      });
      let cancelExecution: { jobId: number; startedAt: string } | undefined;
      const execution = req.body.execution;
      if (Number.isSafeInteger(execution?.jobId) && typeof execution?.startedAt === "string") {
        const current = await storage.getEvalJob(execution.jobId);
        if (current?.evalAgentId === agent.id && current.cancelledAt && current.startedAt?.toISOString() === execution.startedAt) {
          cancelExecution = { jobId: current.id, startedAt: execution.startedAt };
        }
      }
      res.json({ message: "Heartbeat received", ...networkResponse, ...(cancelExecution ? { cancelExecution } : {}) });
    } catch (error) {
      if (error instanceof NetworkReportError) return res.status(error.status).json({ error: error.message, ...(error.status === 403 ? { superseded: true } : {}) });
      console.error("Error processing heartbeat:", error);
      res.status(500).json({ error: "Failed to process heartbeat" });
    }
  });

  // ==================== EVAL JOB ROUTES ====================

  // Get pending jobs for an eval agent's region
  app.get("/api/eval-agent/jobs", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);
      
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }

      const ownerMembership = (await getOrganizations()?.getMembership(evalAgentToken.createdBy)) ?? null;
      // Hoisted above the claimable-jobs lookup: the effective identity below
      // needs the token's latest agent to resolve a non-public token's DETECTED
      // region (Unverified → NULL, which structurally excludes pooled jobs).
      const agents = await storage.getEvalAgentsByTokenId(evalAgentToken.id);
      const latestAgent = agents[0]; // sorted by createdAt desc
      const eff = effectiveDispatchIdentity(evalAgentToken, latestAgent);
      let jobs = await storage.getClaimableJobsForToken({
        id: evalAgentToken.id,
        siteId: eff.siteId,
        region: eff.region,
        dispatchTier: evalAgentToken.dispatchTier,
        createdBy: evalAgentToken.createdBy,
        ownerOrgId: ownerMembership?.organizationId ?? null,
        phoneCapable: Array.isArray(latestAgent?.capabilities) && (latestAgent!.capabilities as string[]).includes("phone"),
        analyzeCapable: Array.isArray(latestAgent?.capabilities) && (latestAgent!.capabilities as string[]).includes("analyze"),
      });

      // Version-gate: if the requesting agent has a frameworkVersion, filter out
      // jobs whose config requires a newer version than the agent supports.
      // Also gate session-injected jobs to daemons whose registration
      // metadata declares the sessionInjection capability.
      jobs = jobs.filter((job) => agentListFilter(job.config, latestAgent?.metadata) == null);

      res.json(jobs.map(forAgentJobList));
    } catch (error) {
      console.error("Error fetching jobs:", error);
      res.status(500).json({ error: "Failed to fetch jobs" });
    }
  });

  // Claim a job
  app.post("/api/eval-agent/jobs/:jobId/claim", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);
      
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }

      const { jobId } = req.params;
      const { agentId, leaseId } = req.body;

      if (!agentId) {
        return res.status(400).json({ error: "Agent ID required" });
      }

      const agent = await storage.getEvalAgent(agentId);
      if (!agent || agent.tokenId !== evalAgentToken.id) {
        return res.status(403).json({ error: "Agent not found or token mismatch" });
      }
      if (isSupersededLease(agent, leaseId)) {
        return res.status(403).json({ error: "superseded", superseded: true });
      }

      // Check that job's region matches agent's region
      const existingJob = await storage.getEvalJob(parseInt(jobId));
      if (!existingJob) {
        return res.status(404).json({ error: "Job not found" });
      }
      // Effective identity: public agents carry the token's configured (admin-
      // trusted) site; everything else carries the claiming agent's DETECTED
      // site — NULL for Unverified.
      const claimObservation = await storage.prepareEvalAgentLocationCheck(agent.id, {
        ip: clientIp(req), recheckAfterMs: LOCATION_RECHECK_HOURS * 60 * 60 * 1000,
      });
      const claimLink = parseLinkTypeUpdate(req.body.linkType);
      if (claimLink !== undefined) await storage.updateEvalAgent(agent.id, { linkType: claimLink.linkType });
      if (claimObservation.shouldCheck) {
        void runAgentLocationCheck({ agent: claimObservation.agent,
          token: { id: evalAgentToken.id, dispatchTier: evalAgentToken.dispatchTier },
          ip: clientIp(req), immediate: false, checkGeneration: claimObservation.agent.locationCheckGen,
          netSignals: claimObservation.agent.netSignals ?? undefined,
        }).catch((err) => console.error(`[location] claim check failed for agent ${agent.id}:`, err instanceof Error ? err.message : err));
      }
      const eff = effectiveDispatchIdentity(evalAgentToken, claimObservation.agent);
      // Site fence for site-pinned rows only (targeted + legacy). Pooled jobs
      // are fenced by region+tier inside claimEvalJob's predicate — including a
      // requeued one, which still carries its first claimer's site (#216).
      if (existingJob.targetRegion == null && existingJob.siteId != null && existingJob.siteId !== eff.siteId) {
        // About this job, not this agent: 409, so the agent tries the next one.
        return res.status(409).json({ error: "Job site does not match agent site" });
      }

      // Freeze the claiming agent's token dispatch tier onto the job in the SAME
      // atomic claim update — the one tier input not known at creation. Completes
      // the immutable metric-tier snapshot (no separate write to lose on a crash).
      const ownerMembership = (await getOrganizations()?.getMembership(evalAgentToken.createdBy)) ?? null;
      const job = await storage.claimEvalJob(parseInt(jobId, 10), agentId, {
        id: evalAgentToken.id,
        siteId: eff.siteId,
        region: eff.region,
        dispatchTier: evalAgentToken.dispatchTier,
        createdBy: evalAgentToken.createdBy,
        ownerOrgId: ownerMembership?.organizationId ?? null,
        locationTrust: eff.locationTrust,
        phoneCapable: Array.isArray(agent?.capabilities) && (agent!.capabilities as string[]).includes("phone"),
        analyzeCapable: Array.isArray(agent?.capabilities) && (agent!.capabilities as string[]).includes("analyze"),
      }, { expectedLeaseId: typeof leaseId === "string" ? leaseId : null });
      if (!job) {
        return res.status(409).json({ error: "Job already claimed or not found" });
      }

      await storage.updateEvalAgent(agentId, { state: "occupied", lastJobAt: new Date() });

      res.json(forAgentJobList(job));
    } catch (error) {
      console.error("Error claiming job:", error);
      res.status(500).json({ error: "Failed to claim job" });
    }
  });

  // Complete a job and submit results
  app.post("/api/eval-agent/jobs/:jobId/complete", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);
      
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }

      const { jobId } = req.params;
      const { agentId, error: jobError, results, leaseId } = req.body;

      if (!agentId) {
        return res.status(400).json({ error: "Agent ID required" });
      }

      // Phone-transport call metadata (design §7): plain object, size-capped.
      let callMetadata: Record<string, unknown> | undefined;
      if (req.body.callMetadata !== undefined) {
        const cm = req.body.callMetadata;
        if (typeof cm !== "object" || cm === null || Array.isArray(cm) || JSON.stringify(cm).length > 4096) {
          return res.status(400).json({ error: "invalid callMetadata" });
        }
        callMetadata = cm as Record<string, unknown>;
      }

      const agent = await storage.getEvalAgent(agentId);
      if (!agent || agent.tokenId !== evalAgentToken.id) {
        return res.status(403).json({ error: "Agent not found or token mismatch" });
      }
      // Fence a superseded instance so it can't write stale results for a job
      // that was already re-queued to the current lease holder.
      if (isSupersededLease(agent, leaseId)) {
        return res.status(403).json({ error: "superseded", superseded: true });
      }

      const job = await storage.getEvalJob(parseInt(jobId));
      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }
      // Authorize first: only the agent this job is currently assigned to may
      // complete it (a re-queued job has been re-claimed by its next runner, so
      // its eval_agent_id is set again). Ordered before finalization so a
      // stranger's token can't probe job status/existence.
      if (job.evalAgentId !== agentId) {
        return res.status(403).json({ error: "Job not assigned to this agent" });
      }
      // Execution identity is independent of optional telemetry. Older daemons
      // supplied it only in their report; never accept that run's late result
      // for a newer claim on the same lease.
      const explicitStart = req.body.startedAt !== undefined;
      const claimStart = z.string().datetime().safeParse(explicitStart ? req.body.startedAt
        : req.body.networkReport?.jobId === job.id ? req.body.networkReport?.startedAt : undefined);
      if (explicitStart && !claimStart.success) return res.status(400).json({ error: "Invalid execution start timestamp" });
      if (claimStart.success && Date.parse(claimStart.data) !== job.startedAt?.getTime()) {
        return res.status(409).json({ error: "Execution has been superseded" });
      }
      let networkAck: import("@shared/network-events").NetworkAck | undefined;
      let networkReportStatus: import("@shared/network-events").NetworkReportStatus | undefined;
      // Record a result only on SUCCESS. A failed completion (jobError set) is a
      // measurement failure — no result row, so failed runs never enter metrics.
      // A run that completed but got no agent response is NOT a failure: it comes
      // through here with results (NA latencies + responseRate 0) and is stored.
      // Gate on CLAIMED-ness (evalAgentId set — completion above already required
      // the claiming agent's lease), not on siteId. This predates zero trust: a
      // job's siteId used to be null only when it was never claimed (a pooled
      // job's site is stamped at claim), so "siteId null" and "never ran" were the
      // same condition. Under zero trust they're not — a job claimed by an
      // Unverified agent has evalAgentId set but siteId still null (no trusted
      // detection yet), and that measurement is real and belongs in the
      // "Unverified" metrics bucket. Let siteId flow through as null into
      // eval_results (the column is nullable and the unverified metrics scope
      // already handles it) rather than silently dropping the result.
      let resultRow: InsertEvalResult | null = null;
      if (results && !jobError && job.evalAgentId != null) {
        // Attribute the result to the provider snapshotted on the job at creation —
        // not the live evalFlow, which may have been re-pointed since. Fall back to a
        // default provider only for legacy jobs with no snapshot.
        let providerId = job.snapshot?.provider?.id;
        if (!providerId) {
          const providers = await storage.getAllProviders();
          const defaultProvider = providers.find(p => p.name.includes("LiveKit")) || providers[0];
          providerId = defaultProvider?.id;
        }
        if (providerId) {
          resultRow = {
            evalJobId: parseInt(jobId),
            providerId,
            siteId: job.siteId,
            // Tools → Analyze: where the uploader said the recording was made.
            recordingRegion: job.kind === "analyze" ? (job.snapshot?.analyze?.recordingRegion ?? null) : null,
            // Pass latencies through as-is: null = NA (agent didn't respond).
            // Do NOT coerce to 0 — a 0 ms "response" would rank a dead agent as
            // the fastest and poison latency averages. responseRate carries the
            // real "answered 0%" signal.
            responseLatencyMedian: results.responseLatencyMedian ?? null,
            responseLatencySd: results.responseLatencySd ?? null,
            responseLatencyP95: results.responseLatencyP95 ?? null,
            interruptLatencyMedian: results.interruptLatencyMedian ?? null,
            interruptLatencySd: results.interruptLatencySd ?? null,
            interruptLatencyP95: results.interruptLatencyP95 ?? null,
            responseRate: results.responseRate ?? null,
            interruptRate: results.interruptRate ?? null,
            falseInterruptRate: results.falseInterruptRate ?? null,
            turnSuccessRate: results.turnSuccessRate ?? null,
            callMetadata: callMetadata ?? null,
            // An eval agent older than #217 still sends its placeholder
            // triple (85 / 3.5 / 90), never measured: store N/A instead.
            ...(results.networkResilience === 85 && results.naturalness === 3.5 && results.noiseReduction === 90
              ? { networkResilience: null, naturalness: null, noiseReduction: null }
              : { networkResilience: results.networkResilience ?? null, naturalness: results.naturalness ?? null, noiseReduction: results.noiseReduction ?? null }),
            rawData: results.rawData || {},
          };
        } else {
          console.warn(`No provider found for job ${jobId}, skipping eval result creation`);
        }
      }

      // Finalize (running → completed/failed) and store the result in ONE
      // transaction (#94): exactly one caller wins, so a duplicate completion or
      // an already-terminal job (e.g. one failed by the 90-min timeout) returns
      // idempotently, and nothing ever sees the job completed without its
      // result. If the result can't be stored, nothing commits: the job stays
      // running and the agent retries on the 500.
      let finalized: EvalJob | undefined;
      try {
        finalized = await storage.finalizeRunningJobWithResult(parseInt(jobId), jobError, resultRow, {
          agentId, leaseId, startedAt: job.startedAt, legacyCompletion: !claimStart.success,
          network: { report: req.body.networkReport, ip: clientIp(req), lastHeartbeatAt: agent.lastSeenAt,
            onAck: (ack) => { networkAck = ack; }, onStatus: (status) => { networkReportStatus = status; } },
        });
      } catch (resultError) {
        if (resultError instanceof JobExecutionIdentityError) return res.status(409).json({ error: resultError.message });
        if (resultError instanceof NetworkReportError) return res.status(resultError.status).json({ error: resultError.message });
        console.error(`Failed to save the result of job ${jobId}:`, resultError);
        return res.status(500).json({ error: "Failed to save eval results" });
      }
      if (!finalized) {
        return res.json({ message: "Job already finalized", networkAck, networkReportStatus });
      }

      await storage.updateEvalAgent(agentId, { state: "idle" });

      // Settle any shared-dispatch escrow tied to this job (plugin-owned; no-op
      // when the seam is absent or the job carries no settlementContext). Re-fetch
      // to read the now-terminal status + snapshot, and pass the artifact gate
      // (hasResult) so a bare completion with no result row refunds instead of
      // paying (review H1). Isolated: a settlement error must never fail an
      // otherwise-good completion (spec §5).
      try {
        const marketplace = getMarketplace();
        if (marketplace) {
          const settledJob = await storage.getEvalJob(parseInt(jobId));
          if (settledJob) {
            const hasResult = await storage.hasEvalResult(settledJob.id);
            await marketplace.settle({
              jobId: settledJob.id,
              status: settledJob.status,
              hasResult,
              settlementContext: (settledJob.snapshot as { settlementContext?: unknown } | null)?.settlementContext,
            });
            // Resolved: nothing more to do for this job's settlement — keep it
            // out of the reap-settle sweep (#97). If this write fails, the sweep
            // settles it again (a no-op) and marks it then.
            await storage.markSettlementDone(settledJob).catch((markErr) =>
              console.error(`Settled job ${settledJob.id}, but marking it settled failed:`, markErr));
          }
        }
      } catch (settleErr) {
        console.error(`Settlement failed for job ${jobId}:`, settleErr);
      }

      res.json({ message: "Job completed", networkAck, networkReportStatus });
    } catch (error) {
      if (error instanceof NetworkReportError) return res.status(error.status).json({ error: error.message });
      console.error("Error completing job:", error);
      res.status(500).json({ error: "Failed to complete job" });
    }
  });

  // Store artifact URLs for a completed job (eval agent Bearer auth)
  app.post("/api/eval-agent/jobs/:jobId/artifacts", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);

      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked token" });
      }

      const jobId = parseInt(req.params.jobId);
      const { zipUrl, files, leaseId } = req.body;

      // Only the agent that ran this job (matching lease) may store its artifacts.
      const auth = await authorizeJobAgent(jobId, evalAgentToken.id, leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }
      // An analysis has no artifacts (Tools → Analyze).
      if (auth.job.kind === "analyze") return res.status(404).json({ error: "An analysis has no artifacts to store" });

      if (!zipUrl) {
        return res.status(400).json({ error: "zipUrl is required" });
      }

      // Ensure an eval result row exists (failed jobs may not have one)
      const existing = await storage.getEvalResultsByJob(jobId);
      if (existing.length === 0) {
        const job = await storage.getEvalJob(jobId);
        // A never-claimed pooled job (siteId null) ran nowhere — skip the
        // synthetic row rather than poisoning the site metrics dimension.
        if (job && job.siteId != null) {
          // Attribute to the snapshotted provider (immutable), not the live evalFlow.
          const providers = await storage.getAllProviders();
          const providerId = job.snapshot?.provider?.id || providers[0]?.id;
          if (providerId) {
            await storage.createEvalResult({
              evalJobId: jobId,
              providerId,
              siteId: job.siteId,
              responseLatencyMedian: 0,
              responseLatencySd: 0,
              responseLatencyP95: 0,
              interruptLatencyMedian: 0,
              interruptLatencySd: 0,
              interruptLatencyP95: 0,
              artifactStatus: 'uploaded',
            });
          }
        }
      }

      const result = existing[0];
      const voice = auth.job.status === "completed" && auth.job.createdBy != null && result
        ? { resultId: result.id, inputs: voiceInputs(jobId, result.rawData, files) }
        : undefined;
      await storage.updateEvalResultArtifacts(jobId, zipUrl, files || [], voice);
      res.json({ message: "Artifacts stored" });
    } catch (error) {
      console.error("Error storing artifacts:", error);
      res.status(500).json({ error: "Failed to store artifacts" });
    }
  });

  // Update artifact upload status (eval agent Bearer auth)
  app.patch("/api/eval-agent/jobs/:jobId/artifact-status", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);

      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked token" });
      }

      const jobId = parseInt(req.params.jobId);
      const { status, leaseId } = req.body;

      // Only the agent that ran this job (matching lease) may change its status.
      const auth = await authorizeJobAgent(jobId, evalAgentToken.id, leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }

      if (!status || !['pending', 'uploading', 'uploaded', 'failed'].includes(status)) {
        return res.status(400).json({ error: "Invalid status. Must be: pending, uploading, uploaded, failed" });
      }

      await storage.updateEvalResultArtifactStatus(jobId, status);
      res.json({ message: "Status updated" });
    } catch (error) {
      console.error("Error updating artifact status:", error);
      res.status(500).json({ error: "Failed to update artifact status" });
    }
  });

  // Reset stuck uploading artifacts to failed (eval agent Bearer auth, called on startup)
  app.post("/api/eval-agent/artifacts/reset-stuck", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);

      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked token" });
      }

      // Strict: require a current leased agent for this token and a matching
      // lease — a token with no registered agent can't reset uploads either.
      const currentAgent = (await storage.getEvalAgentsByTokenId(evalAgentToken.id))[0];
      if (!currentAgent || isSupersededLease(currentAgent, req.body?.leaseId)) {
        return res.status(403).json({ error: "superseded", superseded: true });
      }

      const count = await storage.resetStuckArtifactUploads();
      if (count > 0) {
        console.log(`[Artifacts] Reset ${count} stuck uploading artifact(s) to failed`);
      }
      res.json({ message: "OK", reset: count });
    } catch (error) {
      console.error("Error resetting stuck artifacts:", error);
      res.status(500).json({ error: "Failed to reset" });
    }
  });

  // Get S3 storage config for a job (eval agent Bearer auth)
  // Returns per-user config if available, otherwise system defaults
  app.get("/api/eval-agent/jobs/:jobId/storage-config", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);

      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked token" });
      }

      // Authorize against the job's assigned agent + fence a superseded lease
      // before returning any storage credentials.
      const auth = await authorizeJobAgent(parseInt(req.params.jobId), evalAgentToken.id, req.query.leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }
      const { job } = auth;
      // An analysis uploads no artifacts, so its agent — often a public one the
      // uploader doesn't run — never gets the uploader's storage credentials.
      if (job.kind === "analyze") return res.status(404).json({ error: "An analysis has no artifacts to store" });

      // Check if job creator has custom storage config
      if (job.createdBy) {
        const userConfig = await storage.getUserStorageConfig(job.createdBy);
        if (userConfig) {
          return res.json({
            source: "user",
            s3Endpoint: userConfig.s3Endpoint,
            s3Bucket: userConfig.s3Bucket,
            s3Region: userConfig.s3Region,
            s3AccessKeyId: decryptValue(userConfig.s3AccessKeyId),
            s3SecretAccessKey: decryptValue(userConfig.s3SecretAccessKey),
          });
        }
      }

      // Fall back to system defaults (env vars on daemon side)
      res.json({ source: "system" });
    } catch (error) {
      console.error("Error getting storage config:", error);
      res.status(500).json({ error: "Failed to get storage config" });
    }
  });

  // The uploaded recording of an analyze job (Tools → Analyze), streamed from
  // the uploader's bucket to the agent running it. The agent never gets the
  // bucket credentials: an analysis uploads no artifacts, so /storage-config
  // refuses analyze jobs. Lease-fenced like every job endpoint.
  app.get("/api/eval-agent/jobs/:jobId/upload", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }
      const evalAgentToken = await storage.getEvalAgentTokenByHash(hashToken(authHeader.slice(7)));
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked token" });
      }
      const auth = await authorizeJobAgent(parseInt(req.params.jobId), evalAgentToken.id, req.query.leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }
      const a = (auth.job.snapshot as JobSnapshot | null)?.analyze;
      // Only while the job runs: a finished job keeps its agent id, and that
      // agent must not keep fetching the uploader's recording.
      if (auth.job.kind !== "analyze" || !a || !auth.job.createdBy || auth.job.deletedAt || auth.job.status !== "running") {
        return res.status(404).json({ error: "This job has no uploaded recording" });
      }
      const bucket = await ownersBucket(auth.job.createdBy);
      // Nothing about where the uploader's file lives: this goes to the agent.
      if (recordingMoved(bucket, a)) return res.status(409).json({ error: "The uploader's storage settings changed since this recording was uploaded." });
      const { body, contentLength } = await getObjectStream(bucket!, a.s3Key);
      // The uploader can replace the object in their own bucket: serve only a
      // file of the size recorded at upload, and tell the agent its SHA-256
      // to check before running anything.
      // (Some S3-compatible stores omit the length; the agent still checks
      // size and hash itself.)
      if (contentLength != null && contentLength !== a.sizeBytes) {
        body.destroy();
        return res.status(409).json({ error: "The file in storage isn't the recording that was uploaded (it changed afterwards)." });
      }
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Content-Length", String(a.sizeBytes));
      res.setHeader("X-Vox-Upload-Sha256", a.sha256);
      pipeToResponse(body, res, `upload of job ${auth.job.id} to its agent`);
    } catch (error) {
      console.error("Error serving an upload to an agent:", error instanceof Error ? error.message : error);
      if (!res.headersSent) res.status(502).json({ error: "Couldn't read the recording from the uploader's storage" });
    }
  });

  // Get decrypted secrets for a claimed job (eval agent Bearer auth)
  app.get("/api/eval-agent/jobs/:jobId/secrets", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }

      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);
      const evalAgentToken = await storage.getEvalAgentTokenByHash(tokenHash);

      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }

      const { jobId } = req.params;
      // Authorize against the job's assigned agent + fence a superseded lease
      // before returning any decrypted secrets.
      const auth = await authorizeJobAgent(parseInt(jobId), evalAgentToken.id, req.query.leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }

      // Only allow secrets access for actively running jobs
      if (auth.job.status !== "running") {
        return res.status(403).json({ error: "Secrets only available for running jobs" });
      }

      // Secrets follow ownership of the evalFlow: an ORG-owned evalFlow spends the
      // ORG's secrets (so org co-workers can run it without touching anyone's
      // personal key); a PERSONAL evalFlow spends its owner's personal secrets.
      // This is what makes org-member run/extend safe — they never spend an
      // individual's personal credentials.
      const decrypted: Record<string, string> = {};
      const frozenOwner = auth.job.snapshot?.evalFlow;
      if (!frozenOwner) return res.json({});
      if (collectSecretRefs([auth.job.config]).size === 0) return res.json({});
      if (!await jobMayUseCredentials(auth.job)) return res.status(403).json({ error: "This run is not authorized to use the flow's credentials" });

      if (frozenOwner.organizationId != null) {
        // Org evalFlow → org secrets only. orgRuntimeSecretsForJob fences by the
        // job creator's org membership (resolved through the vox.organizations
        // seam), so a non-member running a *public* org evalFlow deliberately
        // gets no secrets (never leak org creds to outsiders) — such a run
        // simply fails at execution if it needs them.
        // Named `orgRuntime`, deliberately NOT `orgSecrets`: that identifier is
        // the drizzle TABLE, and tests/organizations-boundary.test.ts pins it to
        // server/storage.ts's provider-serving methods. A same-named local here
        // is a false positive in that scan and, worse, reads like a table import.
        const orgRuntime = await orgRuntimeSecretsForJob(parseInt(jobId));
        Object.assign(decrypted, orgRuntime);
        console.log(`[Secrets] Job ${jobId}: org evalFlow → ${Object.keys(orgRuntime).length} org secret(s)`);
      } else {
        // Personal evalFlow → the owner's personal secrets.
        const userSecrets = await storage.getSecretsForJob(parseInt(jobId));
        for (const s of userSecrets) {
          try {
            decrypted[s.name] = decryptValue(s.encryptedValue);
          } catch (err) {
            console.error(`[Secrets] Failed to decrypt secret ${s.name} for job ${jobId}:`, err instanceof Error ? err.message : err);
          }
        }
        console.log(`[Secrets] Job ${jobId}: personal evalFlow → ${userSecrets.length} personal secret(s)`);
      }

      // Least privilege (#203): release only what this job will fill — computed
      // from its frozen config by the same function the agent fills with.
      const released = secretsJobFills(auth.job.config, decrypted);
      if (Object.keys(released).length > 0) {
        const membership = await getOrganizations()?.getMembership(evalAgentToken.createdBy);
        const violation = credentialAgentViolation(frozenOwner, {
          createdBy: evalAgentToken.createdBy, dispatchTier: evalAgentToken.dispatchTier,
          organizationId: membership?.organizationId ?? null,
        }, true);
        if (violation) return res.status(403).json({ error: violation });
      }
      console.log(`[Secrets] Job ${jobId}: releasing ${Object.keys(released).length} of ${Object.keys(decrypted).length} secret(s)`);
      const accountSetup = accountSetupForJob(auth.job.config as Record<string, unknown>);
      if (accountSetup && auth.job.startedAt && Object.hasOwn(released, accountSetup.emailSecret) && Object.hasOwn(released, accountSetup.passwordSecret)) {
        try {
          // Keep the ordinary secret response shape. The pair and non-secret
          // revision come from the same locked rows; an agent never sends the
          // credentials back to Core to prepare session persistence.
          const delivery = await runtimeAccountCredentialDelivery({ jobId: auth.job.id, tokenHash,
            leaseId: String(req.query.leaseId ?? ""), startedAt: auth.job.startedAt.toISOString() });
          if (delivery) {
            Object.assign(released, delivery.credentials);
            res.set("X-Vox-Account-Revision", delivery.credentialRevision);
          }
        } catch { /* No revision means no Core account cache, not a failed evaluation. */ }
      }
      res.json(released);
    } catch (error) {
      console.error("Error fetching job secrets:", error);
      if (error instanceof Error && error.message.includes("CREDENTIAL_ENCRYPTION_KEY")) {
        return res.status(500).json({ error: "Server encryption not configured" });
      }
      res.status(500).json({ error: "Failed to fetch secrets" });
    }
  });

  // serve the Core-minted login session (storageState) for a claimed
  // job. The agent gets ONLY this bundle — never the login secrets behind it.
  app.get("/api/eval-agent/jobs/:jobId/session", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }
      const evalAgentToken = await storage.getEvalAgentTokenByHash(hashToken(authHeader.slice(7)));
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }
      const auth = await authorizeJobAgent(parseInt(req.params.jobId), evalAgentToken.id, req.query.leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }
      if (auth.job.status !== "running") {
        return res.status(403).json({ error: "Session only available for running jobs" });
      }

      // HIGH-2 (TOCTOU): the need, the mint scope, and the trust context are ALL
      // derived from the job's IMMUTABLE stamped snapshot — never the live
      // evalFlow. An owner editing the evalFlow (or its login-class secrets)
      // after dispatch cannot change what a claimed job is allowed to receive,
      // nor cause a different account's session to be minted for an agent that
      // was authorized against the original credentials.
      const snap = auth.job.snapshot;
      const injection = snap?.sessionInjection;
      const snapEvalFlow = snap?.evalFlow;
      if (!injection || !snapEvalFlow) {
        // No session was stamped at dispatch → this job never carried a
        // Core-minted login. Never fall back to minting from live data.
        return res.json({ required: false });
      }
      if (!await jobMayUseCredentials(auth.job)) return res.status(403).json({ error: "This run is not authorized to use the flow's credentials" });

      // Serve gate (Mainline + owner + team + consented Shared), against the
      // CLAIMING token from snapshot-frozen owner/org + consent. This is the
      // credential-authoritative check; the claim-SQL gate is the first line.
      const ownerMembership = (await getOrganizations()?.getMembership(evalAgentToken.createdBy)) ?? null;
      const serveJob = {
        targetTokenId: auth.job.targetTokenId ?? null,
        evalFlowOwnerId: snapEvalFlow.ownerId ?? null,
        evalFlowOrgId: snapEvalFlow.organizationId ?? null,
        consent: snap?.credentialConsent === true,
      };
      const serveToken = { id: evalAgentToken.id, createdBy: evalAgentToken.createdBy, dispatchTier: evalAgentToken.dispatchTier };
      const serveTokenOwner = { organizationId: ownerMembership?.organizationId ?? null };
      const servable = isSessionServable(serveJob, serveToken, serveTokenOwner);
      const sessionViolation = credentialAgentViolation(snapEvalFlow, {
        ...serveToken, organizationId: ownerMembership?.organizationId ?? null,
      }, false);
      if (!servable || sessionViolation) {
        console.warn(`[Session] Job ${auth.job.id}: DENIED session bundle to token ${evalAgentToken.id} (credential trust policy)`);
        return res.status(403).json({ error: "This agent is not authorized to receive the login session for this job" });
      }

      const need: SessionNeed = {
        platformId: injection.platformId,
        emailSecret: injection.emailSecret,
        passwordSecret: injection.passwordSecret,
      };
      const scope = sessionScopeForEvalFlow({ ownerId: snapEvalFlow.ownerId, organizationId: snapEvalFlow.organizationId ?? null });
      const loginClasses = await classifyReferencedSecrets(scope, new Set([need.emailSecret, need.passwordSecret]));
      if (loginClasses.some((s) => !s.present || s.brokerType !== "auth-session")) {
        return res.status(403).json({ error: "The login credential classification changed. Start a new run." });
      }

      const session = await storage.getWebSession(scope, need.platformId, credentialKeyFor(need));
      const fresh = session?.status === "ready" && session.expiresAt &&
        session.expiresAt.getTime() > Date.now() + SESSION_FRESH_MARGIN_SECONDS * 1000;
      const managedProvider = !!accountProvider(need.platformId);
      const canonical = managedProvider && fresh && auth.job.startedAt ? await accountSessionStore.read(runtimeAccountAuthority({
        jobId: auth.job.id, tokenHash: hashToken(authHeader.slice(7)), leaseId: String(req.query.leaseId ?? ""),
        startedAt: auth.job.startedAt.toISOString(), sessionId: "serve", deadline: new Date(Date.now() + 10_000).toISOString(),
      }, undefined, "brokered")) : null;
      if (fresh && (managedProvider ? !!canonical : !!session!.encryptedStorageState)) {
        // Audit trail (layer-2 foundation): who received a session bundle, when,
        // from where. Log line only — the bundle itself is never logged
        // (SENSITIVE_PATHS redacts the response body).
        console.log(`[Session] Job ${auth.job.id}: bundle served to agent ${auth.agent.id} (token ${evalAgentToken.id}, ip ${clientIp(req)})`);
        return res.json({
          required: true, status: "ready", authMode: "storage", platformId: need.platformId,
          storageState: canonical ? JSON.parse(canonical.state) : JSON.parse(decryptValue(session!.encryptedStorageState!)),
          expiresAt: session!.expiresAt,
        });
      }
      if (session?.status === "failed") {
        // lastError now carries the broker's own diagnosis, which can quote page
        // state (a Playwright error naming a selector, a DOM fragment) — see the
        // boundary note in auth-session-broker.ts. An agent the owner or their
        // org operates may see it; a consented MARKETPLACE agent — the
        // third arm of isSessionServable — may receive the storageState but not
        // an explanation quoting the login page. Serving the session and
        // explaining why minting it failed are different disclosures. The full
        // text is on the session row and in Core's log either way.
        const ownerOperated = isOwnerOperatedAgent(serveJob, serveToken, serveTokenOwner);
        // A non-owner agent still gets the login HTTP STATUS, just not the
        // prose. A three-digit code cannot carry page state or a credential,
        // and it is the one field that tells an operator whether the login was
        // rejected or the browser was challenged — so withholding it buys no
        // safety and costs the whole diagnostic. Parsed back out of lastError
        // rather than stored separately, which would need a column and a
        // migration for one integer.
        const httpStatus = parseLastFailedHttpStatus(session.lastError ?? "");
        const genericError = httpStatus === null
          ? "session mint failed"
          : `session mint failed${formatLastFailedHttpStatus(httpStatus)}`;
        return res.status(503).json({
          required: true,
          status: "failed",
          // `||` not `??`: an empty-string lastError should fall back too.
          error: (ownerOperated ? session.lastError : null) || genericError,
        });
      }
      // Cold or stale or currently minting: (re)trigger and tell the agent to poll.
      void ensureSession(scope, need);
      return res.status(202).json({ required: true, status: "minting" });
    } catch (error) {
      if (error instanceof AccountSessionError) {
        const denied = error.code === "unauthorized" || error.code === "invalid-binding";
        return res.status(denied ? 403 : 503).json({ required: true, status: "failed",
          error: denied ? "Account session is not authorized for this run" : "Account session unavailable; contact an administrator" });
      }
      console.error("Error serving job session:", error);
      if (error instanceof Error && error.message.includes("CREDENTIAL_ENCRYPTION_KEY")) {
        return res.status(500).json({ error: "Server encryption not configured" });
      }
      res.status(500).json({ error: "Failed to serve session" });
    }
  });

  // Trusted restful.* execution (design 2026-09-21 §5): the daemon asks Core to
  // run the job's REST call-trigger; Core resolves the template from the FROZEN
  // snapshot (never caller data — TOCTOU, same rule as the session endpoint),
  // decrypts the referenced secrets in the eval-flow-ownership scope (brokered
  // classes included: this path is Core→broker only, nothing reaches the agent
  // but the sanitized result), and dispatches to a live `restful` broker.
  // The caller may supply ONLY whitelisted variables (phoneNumber).
  app.post("/api/eval-agent/jobs/:jobId/restful", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Eval agent token required" });
      }
      const evalAgentToken = await storage.getEvalAgentTokenByHash(hashToken(authHeader.slice(7)));
      if (!evalAgentToken || evalAgentToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked eval agent token" });
      }
      const auth = await authorizeJobAgent(parseInt(req.params.jobId), evalAgentToken.id, req.body?.leaseId);
      if (auth.status !== "ok") { denyJobAgent(res, auth); return; }
      if (auth.job.status !== "running") {
        return res.status(403).json({ error: "Trigger execution only available for running jobs" });
      }

      const snap = auth.job.snapshot;
      const snapEvalFlow = snap?.evalFlow;
      if (!snapEvalFlow) {
        return res.status(400).json({ error: "job has no evalFlow snapshot" });
      }
      // The executed template comes from the FROZEN snapshot's Setup script,
      // addressed by step index (unified-steps §3) — the daemon computed the
      // index from the same byte-identical stepsPrefix, and the caller cannot
      // substitute a different template (TOCTOU, same rule as before).
      const stepIndex: unknown = req.body?.stepIndex;
      if (typeof stepIndex !== "number" || !Number.isInteger(stepIndex) || stepIndex < 0) {
        return res.status(400).json({ error: "stepIndex required (index into Setup Steps)" });
      }
      const setup = parseStepsScript((snapEvalFlow.config as Record<string, unknown> | undefined)?.stepsPrefix);
      const step = setup[stepIndex];
      if (!step || step.type !== "restful.request") {
        return res.status(400).json({ error: `Setup step ${stepIndex} is not a restful.request step` });
      }
      // Self-contained ordering check (don't trust save-time validation alone
      // on a frozen snapshot): only steps in the LEADING restful run are
      // executable pre-call — the daemon computes indices the same way.
      for (let i = 0; i < stepIndex; i++) {
        if (setup[i]?.type !== "restful.request") {
          return res.status(400).json({ error: `Setup step ${stepIndex} is not in the leading restful.request run` });
        }
      }
      const { type: _t, description: _d, ...trigger } = step;
      // Defense against malformed legacy snapshots — same shape rule as creation.
      const shape = validateRestfulTrigger(trigger);
      if (!shape.valid) return res.status(400).json({ error: shape.error });
      const needsCredentials = collectSecretRefs([trigger]).size > 0;
      if (needsCredentials) {
        if (!await jobMayUseCredentials(auth.job)) return res.status(403).json({ error: "This run is not authorized to use the flow's credentials" });
        const membership = await getOrganizations()?.getMembership(evalAgentToken.createdBy);
        const violation = credentialAgentViolation(snapEvalFlow, {
          createdBy: evalAgentToken.createdBy, dispatchTier: evalAgentToken.dispatchTier,
          organizationId: membership?.organizationId ?? null,
        }, false);
        if (violation) return res.status(403).json({ error: violation });
        if (evalAgentToken.dispatchTier === "shared" && !isPersonalCredentialAgent(snapEvalFlow, evalAgentToken)) {
          const classes = await classifyReferencedSecrets(sessionScopeForEvalFlow(snapEvalFlow), collectSecretRefs([trigger]));
          if (classes.some((s) => s.present && s.brokerType == null)) {
            return res.status(403).json({ error: "Shared agents require Brokered secrets, including for REST operations" });
          }
        }
      }

      // Secret scope follows evalFlow ownership (org → fenced org rows; personal
      // → owner rows). ALL classes resolve here — Core-only path.
      const secretMap: Record<string, string> = {};
      if (!needsCredentials) {
        // Secret-free broker operations remain runnable without borrowing.
      } else if (snapEvalFlow.organizationId != null) {
        Object.assign(secretMap, await orgAllSecretsForTrustedExec(auth.job.id));
      } else {
        for (const s of await storage.getSecretsByUserId(snapEvalFlow.ownerId)) {
          try { secretMap[s.name] = decryptValue(s.encryptedValue); } catch { /* skip undecryptable row */ }
        }
      }

      // The ONE caller-suppliable variable, and it substitutes into the URL —
      // constrain it to the dialable shape (no URL delimiters / authority
      // syntax can pass), so a compromised agent cannot redirect the request.
      const rawPhone = req.body?.variables?.phoneNumber;
      if (rawPhone !== undefined && (typeof rawPhone !== "string" || !PHONE_NUMBER_RE.test(rawPhone))) {
        return res.status(400).json({ error: "variables.phoneNumber must be a phone number" });
      }
      const phoneNumber = typeof rawPhone === "string" ? rawPhone : undefined;
      const resolved = resolveRestfulTemplate(trigger as import("@shared/schema").RestfulTrigger, secretMap, { phoneNumber });
      if (!resolved.ok) {
        // Name-only errors by construction; still no secret values here.
        return res.status(502).json({ error: resolved.error });
      }

      const target = await routeToBroker("restful");
      if (!target) return res.status(503).json({ error: "No restful broker available" });

      try {
        const out = await executeViaBroker(target, resolved.request, resolved.usedSecretValues);
        console.log(`[Restful] Job ${auth.job.id}: trigger executed via broker ${target.id} → ${out.status} (ok=${out.ok})`);
        return res.json(out);
      } catch (e) {
        // executeViaBroker already redacted + capped its message.
        const msg = e instanceof Error ? e.message : "broker exec failed";
        console.warn(`[Restful] Job ${auth.job.id}: ${msg}`);
        return res.status(502).json({ error: msg });
      }
    } catch (error) {
      console.error("Error executing restful trigger:", error);
      res.status(500).json({ error: "Failed to execute restful trigger" });
    }
  });

  // Create eval jobs from evalFlow (triggered by user)
  app.post("/api/eval-flows/:evalFlowId/run", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const evalFlowId = Number(req.params.evalFlowId);
      if (!/^\d+$/.test(req.params.evalFlowId) || !Number.isSafeInteger(evalFlowId) || evalFlowId <= 0 || evalFlowId > 2147483647) {
        return res.status(400).json({ error: "Invalid eval flow id" });
      }
      const evalSetIdInput = req.body.evalSetId;
      if (evalSetIdInput == null || evalSetIdInput === "") {
        return res.status(400).json({ error: "Eval set required" });
      }
      const evalSetId = typeof evalSetIdInput === "number" ||
        (typeof evalSetIdInput === "string" && /^\d+$/.test(evalSetIdInput.trim()))
        ? Number(evalSetIdInput) : NaN;
      if (!Number.isSafeInteger(evalSetId) || evalSetId <= 0 || evalSetId > 2147483647) {
        return res.status(400).json({ error: "Invalid eval set id" });
      }
      // Pooled targeting: region baseId + tier (spec §5). Exactly one of
      // targetTokenId / (region+targetTier) may be supplied.
      const region = req.body.region != null ? String(req.body.region) : null;
      const targetTier = req.body.targetTier != null ? String(req.body.targetTier) : null;
      const targetTokenId = req.body.targetTokenId != null ? Number(req.body.targetTokenId) : null;
      if (targetTokenId != null && !Number.isFinite(targetTokenId)) {
        return res.status(400).json({ error: "Invalid target agent token id" });
      }
      if (targetTokenId != null && (region != null || targetTier != null)) {
        return res.status(400).json({ error: "Provide either targetTokenId or region+targetTier, not both" });
      }

      const evalFlow = await storage.getEvalFlow(evalFlowId);
      
      if (!evalFlow) {
        return res.status(404).json({ error: "Eval Flow not found" });
      }

      // Public evalFlows can be run by anyone; a private evalFlow only by its
      // owner or, for an org evalFlow, its org managers (no admin / principal-
      // fellow bypass — see canRunEvalFlow). "Anyone on a public flow" is a
      // deliberate console exception for easy test runs; /api/v1 run stays
      // owner-only (#200).
      if (!canRunEvalFlow(user, evalFlow)) {
        return res.status(403).json({ error: "Not authorized to run this evalFlow" });
      }

      const requestId = z.string().uuid().safeParse(req.body.requestId);
      if (requestId.success && req.session?.userId && req.apiKeyId == null && !req.headers.authorization) {
        // A lost response must not spend again after mutable owner/config changes.
        const replay = await findCredentialTrialJob({
          createdBy: user.id, evalFlowId, evalSetId,
          targetRegion: region, targetTier: targetTier as "public" | null, targetTokenId,
        }, requestId.data);
        if (replay) return res.json({ message: "Job created", job: replay });
      }

      // An evalFlow on a framework this build can't run (a removed one, e.g.
      // voice-agent-tester) can only produce a job that fails at the daemon —
      // after a claim and, on shared dispatch, an escrow round-trip. Refuse at
      // the source. Only a pre-existing row can be in this state: the
      // validator rejects the framework at save.
      {
        const frameworkError = unsupportedFrameworkError(evalFlow.config);
        if (frameworkError) return res.status(400).json({ error: frameworkError });
      }

      // A phone-transport evalFlow needs a call-establishment step in Setup
      // (unified-steps §4): refuse at the source rather than create a job the
      // daemon must fail. Trigger-only scripts (restful.request, no call.dial)
      // are authorable but not yet runnable — agent-outbound answering is
      // gated on DialF R7 (machine-readable serve results).
      if (evalFlow.transport === "phone") {
        const setup = parseStepsScript(((evalFlow.config ?? {}) as Record<string, unknown>).stepsPrefix);
        // Recursive: the daemon compiler unrolls for_each, so a nested dial arms the gate.
        const hasDial = stepsContainCallDial(setup);
        if (!hasDial) {
          const hasTrigger = setup.some((s) => s.type === "restful.request");
          return res.status(400).json({
            error: hasTrigger
              ? "agent-outbound trigger mode is pending DialF R7 — add a call.dial step to Setup Steps"
              : "phone evalFlow Setup Steps establish no call — add a call.dial step",
          });
        }
      }

      // An org-owned evalFlow is unrunnable while organizations are unavailable:
      // its secret fence resolves org secrets through the seam and would return
      // {}, so the job would be created only to fail on unresolved placeholders —
      // a persistent write caused by absence. A PUBLIC org evalFlow is runnable
      // by anyone, so this cannot be left to the org-membership checks below.
      // Refuse at the source instead, before any job/escrow/mint write (§7).
      //
      // A TEAM-TIER request is refused here too, whoever owns the evalFlow: the
      // job's creator_org_id would freeze as NULL and the team claim arm
      // (`ej.creator_org_id = $n`) could never match it, even after the provider
      // returns. The `hasOrg(user)` check further down would also refuse it (as
      // a 400), but this arm names the real cause and fires before the daily-cap
      // count, the eval-set reads, and any escrow hold.
      if ((evalFlow.organizationId != null || targetTier === "team") && !getOrganizations()) {
        return res.status(501).json({ error: "Organizations feature not enabled" });
      }

      // Daily job limit for basic users
      if (user.plan === "basic") {
        const todayCount = await storage.countTodayJobsByOwner(user.id);
        if (todayCount >= 80) {
          return res.status(429).json({ error: "Daily limit of 80 eval jobs reached. Upgrade to Premium for unlimited runs." });
        }
      }

      // Validate the eval set BEFORE any dispatch authorization or region
      // resolution. The `shared` tier's marketplace.authorizeDispatch (a
      // credit-hold) must never fire against an eval set the caller
      // cannot access or that does not exist. Hoisted above the targeting branch
      // per the A6 final-review finding (deviates from the plan's original order,
      // human-approved).
      const evalSet = await storage.getEvalSet(evalSetId);
      if (!evalSet) {
        return res.status(404).json({ error: "Eval set not found" });
      }
      // Same access level as the schedule route: you must be able to see the eval
      // set to run against it (blocks running against someone else's private set).
      if (!canAccessResource(user, evalSet)) {
        return res.status(403).json({ error: "Access denied to eval set" });
      }

      // does this evalFlow need a Core-minted login session? True iff
      // its platform.setup references login-class secrets (owner opt-in). A
      // split-class pair (one login, one runtime) is rejected outright — never
      // fall back to a path that would leak the runtime-class credential.
      const scope = sessionScopeForEvalFlow(evalFlow);
      const sessionReq = await detectSessionNeed(evalFlow);
      if (sessionReq.kind === "misconfigured") {
        return res.status(400).json({ error: sessionReq.reason });
      }
      const sessionNeed: SessionNeed | null = sessionReq.kind === "need" ? sessionReq.need : null;

      // Enumerate every ${secrets.NAME} the evalFlow + eval set reference, with
      // class + presence. Drives the Brokered-misuse gate here and the
      // Brokered-only Shared gate in the targeted branch below.
      const classified = await classifyReferencedSecrets(
        scope,
        collectSecretRefs([evalFlow.config, evalSet.config]),
      );
      // A Brokered secret is only meaningful as a platform.setup login credential.
      // Any other reference is a misconfiguration — reject with a clear message
      // instead of a silently broken run.
      const misused = findBrokeredMisuse(
        classified,
        sessionNeed ? { emailSecret: sessionNeed.emailSecret, passwordSecret: sessionNeed.passwordSecret } : null,
      );
      if (misused.length > 0) {
        return res.status(400).json({
          error: `Brokered secret(s) ${misused.join(", ")} are referenced as runtime values — Brokered secrets can only be login credentials in platform.setup. Mark them Runtime or remove the reference.`,
        });
      }

      // The secret gate every job-creating path shares (auth-session.ts): an
      // eval set may not use this eval flow's secrets unless trusted, and a
      // referenced-but-unconfigured secret is a guaranteed-failure dispatch —
      // reject with the exact names instead. Narrowed to the fields the daemon
      // actually fills, so the gate and the daemon agree by construction.
      const gate = await secretGate(evalFlow, evalSet);
      if (gate.error) return res.status(400).json({ error: gate.error });
      const runtimeRequired = await runtimeSecretsForRun(evalFlow, evalSet, gate.evalSetSecrets);
      const hasCredentials = collectSecretRefs([evalFlow.config, evalSet.config]).size > 0;
      const borrowing = hasCredentials && !ownsCredentialScope(evalFlow, { id: user.id, organizationId: user.membership?.organizationId ?? null });
      if (borrowing) {
        if (!req.session?.userId || req.apiKeyId != null || req.headers.authorization) {
          return res.status(403).json({ error: "Borrowed credentials are only available through manual web trials, not API keys." });
        }
        if (targetTokenId != null || targetTier !== "public" || evalFlow.visibility !== "public") {
          return res.status(403).json({ error: "Borrowed credentials can only be used on Mainline. Copy this flow to bring your own credentials." });
        }
        if (!gate.evalSetSecrets) {
          return res.status(403).json({ error: "Borrowed-credential trials require an eval set controlled by the credential owner. Copy the flow to use your own eval set and credentials." });
        }
        if (!requestId.success) return res.status(400).json({ error: "A valid submission requestId is required for a borrowed-credential trial" });
      }

      let jobRegion: string | null;
      let targeting: number | null = null;
      let settlementContext: unknown = undefined;
      let consentRecorded = false;

      if (targetTokenId != null) {
        const token = await storage.getEvalAgentToken(targetTokenId);
        if (!token || token.isRevoked) return res.status(404).json({ error: "Target agent token not found" });

        if (token.dispatchTier === "shared") {
          const personalAgent = isPersonalCredentialAgent(evalFlow, token) && token.createdBy === user.id;
          const marketplace = getMarketplace();
          if (!personalAgent && !marketplace) return res.status(400).json({ error: "Shared dispatch is not available" });
          if (!ownsCredentialScope(evalFlow, { id: user.id, organizationId: user.membership?.organizationId ?? null }) && classified.some((s) => s.present)) {
            return res.status(403).json({ error: "Borrowed credentials can only be used on Mainline. Copy this flow and configure your own credentials." });
          }
          if (runtimeRequired.length > 0 && !personalAgent) {
            return res.status(400).json({ error: `Shared agents require Brokered secrets. Runtime secrets cannot be delivered: ${runtimeRequired.join(", ")}` });
          }
          if (sessionNeed && !personalAgent) {
            if (evalFlow.organizationId != null && !["owner", "admin"].includes(user.membership?.role ?? "")) {
              return res.status(403).json({ error: "Only organization secret managers can authorize sharing authenticated sessions with a Shared agent" });
            }
            if (req.body.credentialConsent !== true) {
              return res.status(400).json({ error: "credentialConsent is required to dispatch credential-injected jobs to a shared agent" });
            }
            consentRecorded = true;
          }
          // All credential checks precede the marketplace credit hold.
          const authz = personalAgent ? { ok: true, settlementContext: undefined } : await marketplace!.authorizeDispatch(user.id, token.id, {
            evalFlowId,
            evalSetId: evalSetId ?? null,
            region: token.siteId,
            createdBy: user.id,
          });
          if (!authz.ok) return res.status(402).json({ error: authz.reason ?? "Dispatch not authorized" });
          settlementContext = authz.settlementContext; // stashed into the snapshot below
        } else {
          const ownerMembership = (await getOrganizations()?.getMembership(token.createdBy)) ?? null;
          const decision = resolveTargetedDispatch(
            { id: user.id, organizationId: user.membership?.organizationId ?? null },
            { id: token.id, dispatchTier: token.dispatchTier, createdBy: token.createdBy, region: token.siteId },
            { organizationId: ownerMembership?.organizationId ?? null },
          );
          if (!decision.ok) return res.status(403).json({ error: "Not allowed to dispatch to this agent" });
          // Mirror credential delivery: Mainline is trusted; Private/Team
          // require matching personal/organization ownership.
          if (hasCredentials) {
            const violation = credentialAgentViolation(evalFlow, {
              createdBy: token.createdBy, dispatchTier: token.dispatchTier,
              organizationId: ownerMembership?.organizationId ?? null,
            }, runtimeRequired.length > 0);
            if (violation) return res.status(403).json({ error: violation });
          }
        }
        jobRegion = token.siteId; // targeted: region derived from token (body region ignored)
        targeting = token.id;
      } else {
        // Region-pool dispatch. Borrowing was restricted to Mainline above.
        if (!region || !targetTier) {
          return res.status(400).json({ error: "region and targetTier are required for pooled dispatch" });
        }
        if (targetTier === "shared") {
          return res.status(400).json({ error: "Pooled shared dispatch is not available" });
        }
        if (!["private", "team", "public"].includes(targetTier)) {
          return res.status(400).json({ error: "Invalid targetTier" });
        }
        if (targetTier === "team" && !hasOrg(user)) {
          return res.status(400).json({ error: "Join an organization to use team agents" });
        }
        const regionLoc = await storage.getRegionLocationByBaseId(region);
        if (!regionLoc || !regionLoc.isActive) {
          return res.status(400).json({ error: "region must be an active region" });
        }
        // Apply the same ownership composition to Runtime and Brokered jobs.
        if (hasCredentials) {
          const violation = credentialPoolViolation(targetTier, evalFlow, { id: user.id, organizationId: user.membership?.organizationId ?? null });
          if (violation) {
            return res.status(403).json({ error: `Credential-injected evalFlows: ${violation}` });
          }
        }
        jobRegion = null; // pooled: site stamped at claim
      }

      const provider = await storage.getProvider(evalFlow.providerId);
      const baseSnapshot = buildJobSnapshot(evalFlow, evalSet, provider, user.plan);
      const snapshot = {
        ...baseSnapshot,
        ...(settlementContext !== undefined ? { settlementContext } : {}),
        ...(consentRecorded ? { credentialConsent: true } : {}),
        // Immutable session-injection stamp: the /session endpoint reads the need
        // (which login secrets to mint from) and the trust context from HERE, not
        // the live evalFlow — an owner editing the evalFlow post-dispatch can't
        // change what a claimed job is allowed to receive (HIGH-2 TOCTOU).
        ...(sessionNeed
          ? { sessionInjection: { platformId: sessionNeed.platformId, emailSecret: sessionNeed.emailSecret, passwordSecret: sessionNeed.passwordSecret } }
          : {}),
      };
      let job;
      try {
        // jobConfig assembly lives inside this try (not before it): mergeEvalConfig
        // throws synchronously on conflicting shared evalFlow/eval-set keys, and if a
        // shared-tier authorizeDispatch above already placed an escrow hold, that throw
        // must still hit the catch below so voidDispatch runs — otherwise the hold leaks
        // until the leak reaper (LEAK_TTL_MS, 30h).
        const jobConfig = mergeEvalConfig(evalFlow.config, evalSet.config, { evalSetSecrets: gate.evalSetSecrets });
        delete (jobConfig as Record<string, unknown>).sessionInjection; // server-stamped only
        if (sessionNeed) {
          (jobConfig as Record<string, unknown>).sessionInjection = { platformId: sessionNeed.platformId };
          // Pre-warm the session cache so claim-time is a cache hit. Fire-and-forget:
          // ensureSession never throws and records failures on the web_sessions row.
          if (!borrowing) void ensureSession(scope, sessionNeed);
        }
        const jobValues = {
          evalFlowId,
          triggerType: 2, // manual (Run EvalFlow)
          evalSetId,
          createdBy: user.id,
          // R2 (§11): freeze the creator's org here, from the seam-resolved membership.
          creatorOrgId: user.membership?.organizationId ?? null,
          siteId: jobRegion,
          targetRegion: targeting == null ? region : null,
          targetTier: targeting == null ? (targetTier as "private" | "team" | "public") : null,
          targetTokenId: targeting,
          config: jobConfig,
          snapshot,
          status: "pending" as const,
          priority: 0,
          retryCount: 0,
          maxRetries: 3,
        };
        // Aimed at one agent: create it only while that token is live, locked
        // against a concurrent revoke (#214).
        job = borrowing ? await createCredentialTrialJob(jobValues, requestId.success ? requestId.data : undefined)
          : targeting == null ? await storage.createEvalJob(jobValues) : await storage.createEvalJobForLiveToken(jobValues, targeting);
        if (!job) {
          if (settlementContext !== undefined) await getMarketplace()?.voidDispatch(settlementContext).catch(() => {});
          return res.status(409).json({ error: "That agent was revoked. Choose another." });
        }
      } catch (createErr) {
        // A shared dispatch was authorized (escrow hold placed) but no job now exists
        // to settle it. Compensate by releasing the hold immediately rather than
        // stranding it for the leak reaper (30h) (review M4). Best-effort; the reaper
        // remains the backstop if this also fails.
        if (settlementContext !== undefined) {
          try {
            await getMarketplace()?.voidDispatch(settlementContext);
          } catch (voidErr) {
            console.error("Failed to void shared dispatch after job-create error:", voidErr);
          }
        }
        throw createErr;
      }

      if (borrowing && (job.status === "pending" || job.status === "running")) {
        const frozenFlow = job.snapshot?.evalFlow;
        const frozenNeed = job.snapshot?.sessionInjection;
        if (frozenFlow && frozenNeed) void ensureSession(sessionScopeForEvalFlow(frozenFlow), frozenNeed);
      }

      res.json({
        message: "Job created",
        job,
      });
    } catch (error) {
      if (error instanceof CredentialTrialError) return res.status(error.status).json({ error: error.message });
      console.error("Error running evalFlow:", error);
      res.status(500).json({ error: "Failed to run evalFlow" });
    }
  });

  // Targetable agents + the evalFlow's referenced-secret classes, for the run
  // dialog's agent picker and the runtime-exposure banner (one round-trip).
  app.get("/api/eval-flows/:id/run-targets", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const evalFlow = await storage.getEvalFlow(parseInt(req.params.id, 10));
      if (!evalFlow) return res.status(404).json({ error: "Eval Flow not found" });
      if (!canRunEvalFlow(user, evalFlow)) {
        return res.status(403).json({ error: "Not authorized to run this evalFlow" });
      }

      const region = req.query.region ? String(req.query.region) : null;
      const evalSetIdRaw = req.query.evalSetId ? Number(req.query.evalSetId) : null;
      const configs: unknown[] = [evalFlow.config];
      let evalSetForRun: Awaited<ReturnType<typeof storage.getEvalSet>> = undefined;
      if (evalSetIdRaw != null && Number.isFinite(evalSetIdRaw)) {
        const es = await storage.getEvalSet(evalSetIdRaw);
        if (es && canAccessResource(user, es)) { configs.push(es.config); evalSetForRun = es; }
      }
      const hasCredentials = collectSecretRefs(configs).size > 0;
      const caller = { id: user.id, organizationId: user.membership?.organizationId ?? null };
      const borrowing = hasCredentials && !ownsCredentialScope(evalFlow, caller);
      const trial = borrowing ? { required: true, ...await getCredentialTrialAllowance(evalFlow, user.id) } : null;
      const trusted = await evalSetMayUseSecrets(evalFlow, evalSetForRun).catch(() => null);
      const runtimeSecretNames = await runtimeSecretsForRun(evalFlow, evalSetForRun, trusted === true);

      type Agent = {
        tokenId: number; name: string;
        siteId: string | null; region: string | null; dispatchTier: string; locationTrust: string | null;
        price: number | null;
        ownCredentialAgent: boolean;
      };
      // Public-tier sites are never individually targetable (the run route
      // only accepts {region, targetTier:"public"} for this tier — never a
      // tokenId), so this row carries no tokenId, just the informational
      // location + online state.
      type PublicFleetRow = { siteId: string; region: string | null; state: string };

      // My agents: own tokens, any tier EXCEPT public, not revoked,
      // region-filtered when given. Public-tier tokens are represented once,
      // uniformly, in `agents.public` below (not here) — public sites are
      // never individually owned/targeted, so surfacing an admin's own
      // public token under "mine" too would just duplicate that row.
      const ownTokens = await storage.getEvalAgentTokensByUser(user.id);
      // Detected location per token, sourced from the same agent rows the
      // tier counts below already load — no extra DB round-trip. A token
      // whose agent hasn't (re-)registered has no row here; siteId/region/
      // locationTrust fall back to null, same as a freshly-minted Unverified
      // agent (never location_source/observed_ip — those columns aren't
      // selected by getEvalAgentsWithTokenTier at all).
      const agentRows = await storage.getEvalAgentsWithTokenTier();
      // agentRows is ordered createdAt DESC (newest first); a token can have
      // more than one agent row (re-registrations), so only set on first sight
      // per tokenId — otherwise a later (older) row for the same token would
      // clobber the newest one already in the map.
      const agentByTokenId = new Map<number, (typeof agentRows)[number]>();
      for (const a of agentRows) {
        if (!agentByTokenId.has(a.tokenId)) agentByTokenId.set(a.tokenId, a);
      }
      // Token-owner org for the team-tier count below, resolved through the
      // seam once for every row (not per-row) — absent provider ⇒ empty map
      // ⇒ every owner org null ⇒ the team pool never counts anyone in (same
      // fail-closed behavior as elsewhere in this file).
      const agentOwnerOrgs = (await getOrganizations()?.getMemberships(agentRows.map((a) => a.tokenCreatedBy)))
        ?? new Map<number, Membership>();
      // Use the same detector and trust policy as admission and delivery.
      const sessionReqForTargets = await detectSessionNeed(evalFlow);
      const canConsent = evalFlow.organizationId == null || ["owner", "admin"].includes(user.membership?.role ?? "");
      const mine: Agent[] = borrowing ? [] : ownTokens
        .filter((t) => !t.isRevoked && t.dispatchTier !== "public")
        .filter((t) => !hasCredentials || !credentialAgentViolation(evalFlow, {
          createdBy: t.createdBy, dispatchTier: t.dispatchTier,
          organizationId: user.membership?.organizationId ?? null,
        }, runtimeSecretNames.length > 0))
        .filter((t) => t.dispatchTier !== "shared" || sessionReqForTargets.kind !== "need" || canConsent)
        .map((t) => {
          const eff = effectiveDispatchIdentity(t, agentByTokenId.get(t.id));
          return {
            tokenId: t.id, name: t.name,
            siteId: eff.siteId, region: eff.region,
            dispatchTier: t.dispatchTier, locationTrust: eff.locationTrust,
            price: null,
            ownCredentialAgent: isPersonalCredentialAgent(evalFlow, t),
          };
        })
        // Filter on the EFFECTIVE region (the same value the row carries in
        // its `region` field above), not the raw token — `token.region` is
        // stamped only for public-tier tokens, so filtering on it emptied
        // `mine` for every non-public token whenever a region was passed. An
        // Unverified row (effective region null) matches no region filter,
        // same as everywhere else in this tree.
        .filter((a) => !region || a.region === region)
        // A shared-tier agent with no detected site is Unverified and not
        // dispatchable at all (the marketplace delists it too) — never offer
        // it, even under "my agents".
        .filter((a) => !(a.dispatchTier === "shared" && a.siteId == null));

      // Shared marketplace: dispatchable listings from the plugin, if present.
      // AgentSummary has no name, so join the token row for a display name.
      // NOTE: the seam's AgentSummary `region` field actually carries a SITE id
      // (from `setListing`), not a region base id — filter by prefix.
      const marketplace = getMarketplace();
      const shared: Agent[] = [];
      if (marketplace && !borrowing && runtimeSecretNames.length === 0 && (sessionReqForTargets.kind !== "need" || canConsent)) {
        const listings = await marketplace.listDispatchable(user.id);
        const listedTokens = await storage.getEvalAgentTokensByIds(listings.map((l) => l.tokenId)); // one query, not one per listing
        for (const l of listings) {
          if (region && !l.region.startsWith(region + "-")) continue;
          const tok = listedTokens.get(l.tokenId);
          if (!tok || tok.isRevoked) continue;
          const eff = effectiveDispatchIdentity(tok, agentByTokenId.get(l.tokenId));
          // Unverified shared agent: not dispatchable at all (a re-detection
          // can drop this even after listing, ahead of the listing's own
          // region catching up) — filter it out here rather than trust the
          // listing's (possibly stale) region.
          if (eff.siteId == null) continue;
          shared.push({
            tokenId: l.tokenId, name: tok.name,
            siteId: eff.siteId, region: eff.region, dispatchTier: "shared", locationTrust: eff.locationTrust,
            price: l.pricePerUnit, ownCredentialAgent: false,
          });
        }
      }

      // Public fleet: informational only — never individually targetable, so
      // no tokenId. Sourced from the SAME agentRows already loaded for the
      // tier online-counts below (no extra round-trip). Region/siteId come
      // from the TOKEN side (effectiveDispatchIdentity's public branch)
      // because a public agent's own detected region/siteId is permanently
      // null; the admin-configured identity lives on the token instead.
      const publicFleet: PublicFleetRow[] = agentRows
        .filter((a) => a.tokenDispatchTier === "public" && !a.tokenIsRevoked)
        .map((a): PublicFleetRow | null => a.tokenSiteId == null
          ? null
          : { siteId: a.tokenSiteId, region: a.tokenRegion ?? null, state: a.state })
        .filter((r): r is PublicFleetRow => r != null)
        .filter((r) => !region || r.region === region);

      // Referenced secrets + class (evalFlow config + the chosen eval set, when
      // supplied and visible to the caller).
      const scope = sessionScopeForEvalFlow(evalFlow);
      const classifiedRefs = await classifyReferencedSecrets(scope, collectSecretRefs(configs));
      // `resolvable` = the daemon would actually fill this one: the eval flow's
      // Setup/Teardown, and the eval set's scenario only when it may use the
      // secrets. The run gate narrows to exactly these, so the UI must too —
      // otherwise it disables Run for a placeholder the server would accept.
      // Read-only: a failing organizations provider means "not trusted" here
      // (the run itself re-checks and reports the outage), never a 500.
      // null = unknown (the provider threw): neither trusted nor refused here.
      const resolvableHere = collectSecretRefs(resolvableSecretSources(evalFlow.config, evalSetForRun?.config, trusted === true));
      // The run route would refuse this eval set (secretGate): say so up front
      // so the dialog can disable Run instead of the click returning a 400.
      // Only on a definite "not trusted" — an outage is not a trust problem.
      const evalSetProblem = runDialogEvalSetProblem(evalFlow.config, evalSetForRun?.config, trusted) ??
        (borrowing && trusted === false ? "Borrowed-credential trials require an eval set controlled by the credential owner. Copy the flow to use your own eval set and credentials." : null);
      const referencedSecrets = classifiedRefs.map((c) => ({ ...c, resolvable: resolvableHere.has(c.name) }));

      // Same detector the run route enforces with — not "any brokered secret
      // anywhere" (the two only coincide because findBrokeredMisuse rejects
      // strays, and a second brokerType would silently split them). A
      // misconfigured pair does NOT mark tiers unavailable: dispatch fails
      // with the real misuse error, which is the actionable message.
      const online = agentRows.filter((a) =>
        a.state !== "offline" && (!region || a.tokenRegion === region));
      const countFor = (tier: "private" | "team" | "public"): number =>
        online.filter((a) => {
          if (tier === "private") return a.tokenCreatedBy === user.id;
          if (tier === "team")
            return (a.tokenDispatchTier === "team" || a.tokenDispatchTier === "public")
              && sameOrg({ organizationId: user.membership?.organizationId ?? null }, { organizationId: agentOwnerOrgs.get(a.tokenCreatedBy)?.organizationId ?? null });
          return a.tokenDispatchTier === "public";
        }).length;
      const tiers = (["private", "team", "public"] as const).map((tier) => {
        const reason = tier === "team" && !hasOrg(user) ? "no-org"
          : borrowing && tier !== "public" ? "Borrowed credentials require Mainline"
          : borrowing && trial && !trial.available ? trial.reason
          : hasCredentials ? credentialPoolViolation(tier, evalFlow, caller) : null;
        return { tier, available: reason == null, ...(reason ? { reason } : { onlineAgents: countFor(tier) }) };
      });

      const preferredTokenId = mine.find((a) => {
        const live = agentByTokenId.get(a.tokenId);
        return a.ownCredentialAgent && ["private", "shared"].includes(a.dispatchTier) && live?.state === "idle" &&
          live.lastSeenAt != null && Date.now() - new Date(live.lastSeenAt).getTime() < STALE_THRESHOLD_MINUTES * 60_000 &&
          (evalFlow.transport !== "phone" || (Array.isArray(live.capabilities) && live.capabilities.includes("phone"))) &&
          agentListFilter({ ...(evalFlow.config as Record<string, unknown>), ...(sessionReqForTargets.kind === "need" ? { sessionInjection: true } : {}) }, live.metadata) == null;
      })?.tokenId ?? null;
      res.json({ agents: { mine, shared, public: publicFleet }, referencedSecrets, evalSetProblem, preferredTokenId,
        runtimeSecretNames, requiresSessionConsent: sessionReqForTargets.kind === "need", trial,
        tiers: [...tiers, { tier: "shared", available: false, reason: "not-pooled-yet" }] });
    } catch (error) {
      console.error("Error listing run targets:", error);
      res.status(500).json({ error: "Failed to list run targets" });
    }
  });

  // ==================== EVAL JOB MANAGEMENT ROUTES ====================


  // List eval jobs with filters
  app.get("/api/eval-jobs", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { status, region, evalFlowId, limit, offset, hours } = req.query;
      if (req.query.siteId !== undefined) {
        return res.status(400).json({ error: "The siteId filter was replaced by region (a region base ID, e.g. na-us-seattle)" });
      }
      const scope = parseJobScope(req.query.scope);
      if (!scope) return res.status(400).json({ error: "scope must be mine or visible" });

      const pageLimit = Math.min(Math.max(parseInt(limit as string) || 50, 1), 200);
      const pageOffset = Math.max(parseInt(offset as string) || 0, 0);

      const filters: {
        status?: "pending" | "running" | "completed" | "failed";
        region?: string;
        evalFlowId?: number;
        hoursBack?: number;
      } = {};

      if (status && ["pending", "running", "completed", "failed"].includes(status as string)) {
        filters.status = status as "pending" | "running" | "completed" | "failed";
      }
      if (region) {
        const normalizedRegion = String(region);
        const loc = await storage.getRegionLocationByBaseId(normalizedRegion);
        if (!loc) {
          return res.status(400).json({ error: "Invalid region" });
        }
        filters.region = normalizedRegion;
      }
      if (evalFlowId) {
        const parsed = parseInt(evalFlowId as string, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          filters.evalFlowId = parsed;
        }
      }
      if (hours) {
        const parsed = parseInt(hours as string, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return res.status(400).json({ error: "hours must be a positive integer" });
        }
        filters.hoursBack = parsed;
      }

      // mine (default) = jobs this user started; visible = every job they may
      // view (canViewJob). Filtered and paged in the database.
      const scoped = { ...filters, ...jobListFilter(user, scope) };
      const [paged, total] = await Promise.all([
        storage.getEvalJobs({ ...scoped, limit: pageLimit, offset: pageOffset }),
        storage.countEvalJobs(scoped),
      ]);

      // Enrich with creator username
      const creatorIds = Array.from(new Set(paged.map(j => j.createdBy).filter((id): id is number => id != null)));
      const creatorMap = new Map<number, string>();
      for (const id of creatorIds) {
        const u = await storage.getUser(id);
        if (u) creatorMap.set(id, u.username);
      }

      // Batch response rates for the page so the list can flag "Partial response"
      // (responseRate < 1) without an N+1 result join.
      const rateMap = await storage.getResponseRatesByJobIds(paged.map(j => j.id));

      const enriched = paged.map(job => ({
        ...publicEvalJob(job),
        creatorName: job.createdBy ? creatorMap.get(job.createdBy) || null : null,
        responseRate: rateMap.has(job.id) ? rateMap.get(job.id)! : null,
        // trigger_type: 1 = scheduled, 2 = manual (recorded at creation). Fall back
        // to scheduleId for rows created before the column existed.
        type: job.triggerType === 1 ? "scheduled"
          : job.triggerType === 2 ? "manual"
          : job.scheduleId ? "scheduled" : "manual",
      }));

      res.json({ data: enriched, total });
    } catch (error) {
      console.error("Error fetching eval jobs:", error);
      res.status(500).json({ error: "Failed to fetch eval jobs" });
    }
  });

  // Get single eval job
  app.get("/api/eval-jobs/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const job = await storage.getEvalJob(parseInt(id));

      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }

      const evalFlow = job.evalFlowId != null ? await storage.getEvalFlow(job.evalFlowId) : undefined;
      if (!canViewJob(user, job, evalFlow)) {
        return res.status(403).json({ error: "Not authorized to view this job" });
      }

      res.json(publicEvalJob(job));
    } catch (error) {
      console.error("Error fetching eval job:", error);
      res.status(500).json({ error: "Failed to fetch eval job" });
    }
  });

  // Get job detail with eval results and artifacts
  // Why a pending job is still pending (job page): the claim rule run over the
  // agents online now — see ./job-wait. Best-effort: an error here leaves the
  // page without the explanation, never fails it.
  const waitingFor = async (job: EvalJob, viewerId: number) => {
    try {
      const rows = await storage.getLatestAgentPerLiveToken();
      const orgs = (await getOrganizations()?.getMemberships(Array.from(new Set(rows.map((a) => a.tokenCreatedBy))))) ?? new Map();
      const agents: WaitAgent[] = rows.map((a) => ({ ...a, tokenOwnerOrgId: orgs.get(a.tokenCreatedBy)?.organizationId ?? null }));
      return explainWaiting({
        targetTokenId: job.targetTokenId ?? null,
        targetRegion: job.targetRegion ?? null,
        targetTier: job.targetTier ?? null,
        siteId: job.siteId ?? null,
        createdBy: job.createdBy ?? null,
        creatorOrgId: job.creatorOrgId ?? null,
        transport: job.transport ?? "web",
        kind: job.kind ?? "eval",
        // As the claim SQL reads it: the key present at all, even as JSON null.
        sessionInjected: job.config != null && typeof job.config === "object" && "sessionInjection" in (job.config as object),
        config: job.config,
        snapshot: job.snapshot,
      }, agents, viewerId, { onlineWithinMinutes: STALE_THRESHOLD_MINUTES });
    } catch (err) {
      console.error(`Explaining why job ${job.id} waits failed:`, err instanceof Error ? err.message : err);
      return null;
    }
  };

  const jobEventHistory = async (req: Request, res: Response, includeHost: boolean) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const job = await storage.getEvalJob(Number(req.params.id));
      if (!job) return res.status(404).json({ error: "Job not found" });
      const flow = job.evalFlowId != null ? await storage.getEvalFlow(job.evalFlowId) : undefined;
      if (!canViewJob(user, job, flow)) return res.status(403).json({ error: "Not authorized to view this job" });
      const cursor = Number(req.query.cursor ?? 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > 2_147_483_647) return res.status(400).json({ error: "Invalid cursor" });
      res.json(await getJobNetworkHistory(job, cursor, includeHost));
    } catch (error) {
      console.error("Error fetching job events:", error);
      res.status(500).json({ error: "Failed to fetch job events" });
    }
  };
  app.get("/api/eval-jobs/:id/network-events", requireAuth, async (req, res) => {
    await jobEventHistory(req, res, false);
  });
  app.get("/api/eval-jobs/:id/events", requireAuth, async (req, res) => {
    await jobEventHistory(req, res, true);
  });

  app.get("/api/eval-jobs/:id/detail", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const jobId = parseInt(req.params.id);
      const job = await storage.getEvalJob(jobId);

      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }

      const evalFlow = job.evalFlowId != null ? await storage.getEvalFlow(job.evalFlowId) : undefined;
      if (!canViewJob(user, job, evalFlow)) {
        return res.status(403).json({ error: "Not authorized to view this job" });
      }

      // Get eval results for this job
      const results = await storage.getEvalResultsByJob(jobId);
      const result = results[0] ?? null;

      // Get creator name
      const creator = job.createdBy ? await storage.getUser(job.createdBy) : null;
      const browserEligible = job.kind === "eval" && job.transport === "web" && ["pending", "running"].includes(job.status);
      const runningAgent = browserEligible && job.evalAgentId ? await storage.getEvalAgent(job.evalAgentId) : undefined;
      let canAccessBrowser = false;
      if (browserEligible && canAccessJobBrowser(user, job)) {
        try { canAccessBrowser = !!await resolveBrowserTarget(job); }
        catch (error) { if (!(error instanceof BrowserAccessError)) throw error; }
      }

      // Sign artifact URLs if available
      let signedArtifactUrl: string | null = null;
      let signedFiles: Array<{ name: string; url: string; size: number; contentType: string }> = [];

      if (result?.artifactUrl || (result?.artifactFiles as unknown[])?.length) {
        const ownerId = job.createdBy ?? user.id;

        if (result.artifactUrl) {
          signedArtifactUrl = await generateSignedUrlForUser(ownerId, result.artifactUrl as string);
        }

        const files = (result.artifactFiles ?? []) as Array<{ name: string; url: string; size: number; contentType: string }>;
        signedFiles = await Promise.all(
          files.map(async (f) => ({
            ...f,
            previewUrl: artifactPreviewUrl(jobId, f),
            url: (await generateSignedUrlForUser(ownerId, f.url)) ?? f.url,
          }))
        );
      }

      res.json({
        job: publicEvalJob(job),
        result: result ? {
          ...result,
          voiceNaturalness: await getVoiceNaturalness(result.id),
          artifactUrl: signedArtifactUrl,
          artifactFiles: signedFiles.length > 0 ? signedFiles : result.artifactFiles,
        } : null,
        evalFlowName: job.snapshot?.evalFlow?.name ?? `EvalFlow #${job.evalFlowId ?? "?"}`,
        creatorName: creator?.username ?? null,
        // Only for whoever can act on the job — its runner, or whoever controls
        // its eval flow (and admins): the explanation counts agents that may
        // take it, including the creator's private ones, and quotes their aeval
        // version. Anyone else who can view a public flow's job doesn't get it.
        waiting: job.status === "pending" && canCancelJob(user, job, evalFlow) ? await waitingFor(job, user.id) : null,
        // Server-decided, so the page never offers a Cancel that would 403 (or
        // 400 on a job that isn't pending).
        canCancel: job.status === "pending" && canCancelJob(user, job, evalFlow),
        canAccessBrowser,
        canCancelRunning: job.status === "running" && browserEligible && job.snapshot?.settlementContext === undefined && hasBrowserAssistance(runningAgent?.metadata) && canCancelJob(user, job, evalFlow),
        cancelledByName: job.cancelledBy != null ? (await storage.getUser(job.cancelledBy))?.username ?? null : null,
      });
    } catch (error) {
      console.error("Error fetching job detail:", error);
      res.status(500).json({ error: "Failed to fetch job detail" });
    }
  });

  // Request re-upload of artifacts for a failed job (creator or admin only)
  app.post("/api/eval-jobs/:id/reupload", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const jobId = parseInt(req.params.id);
      const job = await storage.getEvalJob(jobId);
      // An analysis uploads no artifacts (Tools → Analyze).
      if (!job || job.kind === "analyze") return res.status(404).json({ error: "Job not found" });

      // Authorization: job creator, schedule creator, or admin
      let authorized = user.isAdmin || job.createdBy === user.id;
      if (!authorized && job.scheduleId) {
        const schedule = await storage.getEvalSchedule(job.scheduleId);
        if (schedule && schedule.createdBy === user.id) authorized = true;
      }
      if (!authorized) return res.status(403).json({ error: "Not authorized" });

      // Only allow re-upload of failed artifacts
      const results = await storage.getEvalResultsByJob(jobId);
      const result = results[0];
      if (!result) return res.status(404).json({ error: "No result found for this job" });
      if (result.artifactStatus === 'uploaded') return res.status(400).json({ error: "Artifacts already uploaded" });
      if (result.artifactStatus === 'uploading') return res.status(409).json({ error: "Upload already in progress" });
      if (result.artifactStatus === 'pending') return res.status(409).json({ error: "Upload already pending" });

      await storage.updateEvalResultArtifactStatus(jobId, 'pending');
      res.json({ message: "Re-upload queued. The eval agent will retry on its next idle cycle." });
    } catch (error) {
      console.error("Error requesting re-upload:", error);
      res.status(500).json({ error: "Failed to request re-upload" });
    }
  });

  // Cancel a pending job
  app.delete("/api/eval-jobs/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const job = await storage.getEvalJob(parseInt(id));

      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }

      const evalFlow = job.evalFlowId != null ? await storage.getEvalFlow(job.evalFlowId) : undefined;
      if (!canCancelJob(user, job, evalFlow)) {
        return res.status(403).json({ error: "Not authorized to cancel this job" });
      }

      if (job.status !== "pending") {
        return res.status(400).json({ error: "Can only cancel pending jobs" });
      }

      const cancelledJob = await storage.cancelEvalJob(parseInt(id), user.id);
      if (!cancelledJob) {
        // Claimed (or finished) between the check above and now.
        return res.status(400).json({ error: "Can only cancel pending jobs" });
      }
      // A paid job's hold goes back to its renter now, not at the next sweep.
      await settleEndedJobsNow([cancelledJob], "cancelled");

      res.json({ message: "Job cancelled", job: cancelledJob ? publicEvalJob(cancelledJob) : cancelledJob });
    } catch (error) {
      console.error("Error cancelling eval job:", error);
      res.status(500).json({ error: "Failed to cancel eval job" });
    }
  });

  // Admin: Get stale running jobs
  app.get("/api/admin/eval-jobs/stale", requireAuth, requireAdmin, async (req, res) => {
    try {
      const staleJobs = await storage.getStaleRunningJobs(5);
      res.json(staleJobs.map(publicEvalJob));
    } catch (error) {
      console.error("Error fetching stale jobs:", error);
      res.status(500).json({ error: "Failed to fetch stale jobs" });
    }
  });

  // Admin: Force release stale jobs
  app.post("/api/admin/eval-jobs/release-stale", requireAuth, requireAdmin, async (req, res) => {
    try {
      const released = await storage.releaseStaleJobs(5);
      res.json({ message: `Released ${released} stale job(s)`, released });
    } catch (error) {
      console.error("Error releasing stale jobs:", error);
      res.status(500).json({ error: "Failed to release stale jobs" });
    }
  });

  // ==================== METRICS ROUTES ====================

  // Helper to transform DB eval results into the format the dashboard expects.
  // Accepts both raw rows and hourly/daily bucket aggregates (both are MetricSourceRow).
  //
  // Network tags (design 2026-10-22 "Analysis"): every row carries `tags` — its
  // job's EFFECTIVE tags on `board`, as {key, value} — or null on an hourly/
  // daily bucket (it averages many jobs). With `groupBy`, every row also
  // carries `tagValue`: that key's effective value, or "untagged" — or with
  // groupBy=region, the result's region, or "unattributed".
  async function formatMetricsResults(results: MetricSourceRow[], board: TagBoard, groupBy?: string) {
    const providerCache = new Map<string, string>();
    const [allProviders, locations] = await Promise.all([
      storage.getAllProviders(),
      storage.getAllRegionLocations(),
    ]);
    for (const p of allProviders) {
      providerCache.set(p.id, p.name);
    }
    return results.map(r => ({
      id: r.id,
      providerId: r.providerId,
      provider: providerCache.get(r.providerId) || r.providerId,
      transport: r.transport ?? "web",
      siteId: r.siteId,
      ...regionMetadata(r.siteId, locations),
      responseLatency: r.responseLatencyMedian,
      responseLatencySd: r.responseLatencySd,
      responseLatencyP95: r.responseLatencyP95,
      interruptLatency: r.interruptLatencyMedian,
      interruptLatencySd: r.interruptLatencySd,
      interruptLatencyP95: r.interruptLatencyP95,
      // Turn Success Rate (0..1), or null. The quality/resilience axis — kept as
      // null (not 0) so "no data" doesn't read as "0% success".
      turnSuccessRate: r.turnSuccessRate ?? null,
      // null = not measured (N/A), never 0 (#217).
      networkResilience: r.networkResilience ?? null,
      naturalness: r.naturalness ?? null,
      noiseReduction: r.noiseReduction ?? null,
      timestamp: r.createdAt,
      segmentStart: r.segmentStart,
      // EvalFlow identity for the hover tooltip (raw rows only; null on buckets).
      evalFlowId: r.evalFlowId ?? null,
      evalFlowName: r.evalFlowName ?? null,
      tags: r.jobTags !== undefined ? effectiveTags(r.jobTags, board) : null,
      ...(groupBy ? {
        tagValue: r.jobTags !== undefined ? groupValue(r, board, groupBy) : (r.tagValue ?? emptyGroupValue(groupBy)),
      } : {}),
    }));
  }

  // Simple TTL cache for metrics queries (30s) — prevents identical 7-table joins from hammering the DB
  const metricsCache = new MetricsCache(128);
  // Public detail requests cannot evict the overview used by normal page loads.
  const detailCache = new MetricsCache(32);

  function getCached<T>(key: string): T | null {
    return (key.startsWith("detail:") ? detailCache : metricsCache).get<T>(key);
  }

  function setCache(key: string, data: unknown): void {
    (key.startsWith("detail:") ? detailCache : metricsCache).set(key, data);
  }

  // parseMetricsWindow / parseMetricsTransport live in ./metrics-params,
  // shared with the public v1 API.

  app.get("/api/metrics/realtime", async (req, res) => {
    try {
      const invalid = validateMetricsQuery(req.originalUrl, "overview");
      if (invalid) return res.status(400).json(invalid);
      const win = parseMetricsWindow(req.query.hours);
      if ("error" in win) return res.status(400).json({ error: win.error });
      const regionScope = await parseRegionQueryScope(req.query);
      if ("error" in regionScope) return res.status(400).json({ error: regionScope.error });
      const tp = parseMetricsTransport(req.query.transport);
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      const tags = parseMetricsTags(req.query);
      if ("error" in tags) return res.status(400).json({ error: tags.error });
      const cacheKey = `realtime:${win.hoursBack ?? 'all'}:${regionScope.cacheKey}:${tp.transport}:${tagsCacheKey(tags)}`;
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);

      const results = await storage.getMainlineMetrics(win.hoursBack, regionScope.scope, tp.transport, tags);
      const data = await formatMetricsResults(results, "mainline", tags.groupBy);
      setCache(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Error fetching realtime metrics:", error);
      res.status(500).json({ error: "Failed to fetch metrics" });
    }
  });

  app.get("/api/metrics/community", async (req, res) => {
    try {
      const invalid = validateMetricsQuery(req.originalUrl, "overview");
      if (invalid) return res.status(400).json(invalid);
      const win = parseMetricsWindow(req.query.hours);
      if ("error" in win) return res.status(400).json({ error: win.error });
      const regionScope = await parseRegionQueryScope(req.query);
      if ("error" in regionScope) return res.status(400).json({ error: regionScope.error });
      const tp = parseMetricsTransport(req.query.transport);
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      const tags = parseMetricsTags(req.query);
      if ("error" in tags) return res.status(400).json({ error: tags.error });
      const cacheKey = `community:${win.hoursBack ?? 'all'}:${regionScope.cacheKey}:${tp.transport}:${tagsCacheKey(tags)}`;
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);

      const results = await storage.getCommunityMetrics(win.hoursBack, regionScope.scope, tp.transport, tags);
      const data = await formatMetricsResults(results, "community", tags.groupBy);
      setCache(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Error fetching community metrics:", error);
      res.status(500).json({ error: "Failed to fetch community metrics" });
    }
  });

  app.get("/api/metrics/my-evals", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const invalid = validateMetricsQuery(req.originalUrl, "overview");
      if (invalid) return res.status(400).json(invalid);
      const win = parseMetricsWindow(req.query.hours);
      if ("error" in win) return res.status(400).json({ error: win.error });
      const regionScope = await parseRegionQueryScope(req.query);
      if ("error" in regionScope) return res.status(400).json({ error: regionScope.error });
      const tp = parseMetricsTransport(req.query.transport);
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      const tags = parseMetricsTags(req.query);
      if ("error" in tags) return res.status(400).json({ error: tags.error });
      const cacheKey = `my-evals:${user.id}:${win.hoursBack ?? 'all'}:${regionScope.cacheKey}:${tp.transport}:${tagsCacheKey(tags)}`;
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);

      const results = await storage.getMyEvalMetrics(user.id, win.hoursBack, regionScope.scope, tp.transport, tags);
      const data = await formatMetricsResults(results, "myEvals", tags.groupBy);
      setCache(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Error fetching my eval metrics:", error);
      res.status(500).json({ error: "Failed to fetch my eval metrics" });
    }
  });

  const detailLimiter = rateLimit({
    windowMs: 60000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many chart detail requests. Please wait a moment." },
    skip: () => process.env.NODE_ENV !== "production" || process.env.RATE_LIMIT_DISABLED === "true",
  });
  app.get("/api/metrics/:tier/detail", detailLimiter, async (req, res) => {
    try {
      const tierMap: Record<string, MetricTier> = { realtime: "mainline", community: "community", "my-evals": "myEvals" };
      const tier = Object.hasOwn(tierMap, req.params.tier) ? tierMap[req.params.tier] : undefined;
      if (!tier) return res.status(400).json({ error: "tier must be realtime, community, or my-evals" });
      let userId: number | undefined;
      if (tier === "myEvals") {
        const user = await getCurrentUser(req);
        if (!user || !user.isEnabled) return res.status(401).json({ error: "Not authenticated or account disabled" });
        userId = user.id;
      }
      const invalid = validateMetricsQuery(req.originalUrl, "detail");
      if (invalid) return res.status(400).json(invalid);
      const window = parseMetricsDetailWindow(req.query.from, req.query.to);
      if ("error" in window) return res.status(400).json({ error: window.error });
      const regionScope = await parseRegionQueryScope(req.query);
      if ("error" in regionScope) return res.status(400).json({ error: regionScope.error });
      const tp = parseMetricsTransport(req.query.transport);
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      // Tag filters only (no groupBy): a filtered chart's zoom must stay filtered.
      const tf = parseMetricsTags(req.query);
      if ("error" in tf) return res.status(400).json({ error: tf.error });
      const key = `detail:${tier}:${userId ?? ""}:${window.from}:${window.to}:${regionScope.cacheKey}:${tp.transport}:${tagsCacheKey(tf)}`;
      const cached = getCached(key);
      if (cached) return res.json(cached);
      const result = await storage.getMetricsDetail(tier, window, userId, regionScope.scope, tp.transport, tf.tagFilters, tf.health);
      const data = { ...result, metrics: await formatMetricsResults(result.metrics, tier) };
      setCache(key, data);
      res.json(data);
    } catch (error) {
      console.error("Error fetching metrics detail:", error);
      res.status(500).json({ error: "Failed to fetch metrics detail" });
    }
  });

  // Sibling to /api/metrics/{realtime,community,my-evals}: same tier data, but
  // returns just the set of regions (+ whether any unverified/self-hosted
  // agents contributed) that tier's picker should offer. Ships as a separate
  // endpoint rather than growing the metrics response shapes (spec deviation,
  // recorded in the plan ledger) so existing clients/tests are unaffected.
  app.get("/api/metrics/available-regions", async (req, res) => {
    try {
      const invalid = validateMetricsQuery(req.originalUrl, "availability");
      if (invalid) return res.status(400).json(invalid);
      const tierParam = String(req.query.tier ?? "");
      const tierMap: Record<string, MetricTier> = { realtime: "mainline", community: "community", "my-evals": "myEvals" };
      const tier = tierMap[tierParam];
      if (!tier) return res.status(400).json({ error: "tier must be realtime, community, or my-evals" });
      const win = parseMetricsWindow(req.query.hours);
      if ("error" in win) return res.status(400).json({ error: win.error });
      let userId: number | undefined;
      if (tier === "myEvals") {
        const user = await getCurrentUser(req);
        if (!user) return res.status(401).json({ error: "Not authenticated" });
        userId = user.id;
      }
      const tags = parseMetricsTags(req.query);
      if ("error" in tags) return res.status(400).json({ error: tags.error });
      const tp = parseMetricsTransport(req.query.transport);
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      const cacheKey = `avail:${tierParam}:${win.hoursBack ?? "all"}:${userId ?? ""}:${tp.transport}:${tagsCacheKey(tags)}`;
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);
      const { baseIds, hasUnverified } = await storage.getAvailableRegions(tier, win.hoursBack, userId, tp.transport, tags);
      const data = { availableRegions: baseIds, hasUnverified: tier === "myEvals" ? hasUnverified : false };
      setCache(cacheKey, data);
      res.json(data);
    } catch (error) {
      console.error("Error fetching available regions:", error);
      res.status(500).json({ error: "Failed to fetch available regions" });
    }
  });

  app.get("/api/metrics/network-coverage", async (req, res) => {
    try {
      const invalid = validateMetricsQuery(req.originalUrl, "coverage");
      if (invalid) return res.status(400).json(invalid);
      const tierMap: Record<string, MetricTier> = { realtime: "mainline", community: "community", "my-evals": "myEvals" };
      const tier = Object.hasOwn(tierMap, String(req.query.tier)) ? tierMap[String(req.query.tier)] : undefined;
      if (!tier) return res.status(400).json({ error: "Invalid tier" });
      let userId: number | undefined;
      if (tier === "myEvals") {
        const user = await getCurrentUser(req);
        if (!user?.isEnabled) return res.status(401).json({ error: "Not authenticated" });
        userId = user.id;
      }
      const win = parseMetricsWindow(req.query.hours);
      const scope = await parseRegionQueryScope(req.query);
      const tp = parseMetricsTransport(req.query.transport);
      const tags = parseMetricsTags(req.query);
      if ("error" in win) return res.status(400).json({ error: win.error });
      if ("error" in scope) return res.status(400).json({ error: scope.error });
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      if ("error" in tags) return res.status(400).json({ error: tags.error });
      const key = `coverage:${tier}:${userId ?? ""}:${win.hoursBack ?? "all"}:${scope.cacheKey}:${tp.transport}:${tagsCacheKey(tags)}`;
      const cached = getCached(key);
      if (cached) return res.json(cached);
      const data = await storage.getNetworkCoverage(tier, win.hoursBack, userId, scope.scope, tp.transport, tags);
      setCache(key, data);
      res.json(data);
    } catch (error) {
      console.error("Error fetching network coverage:", error);
      res.status(500).json({ error: "Failed to fetch network coverage" });
    }
  });

  app.get("/api/metrics/leaderboard", async (req, res) => {
    try {
      const invalid = validateMetricsQuery(req.originalUrl, "overview");
      if (invalid) return res.status(400).json(invalid);
      const win = parseMetricsWindow(req.query.hours);
      if ("error" in win) return res.status(400).json({ error: win.error });
      const regionScope = await parseRegionQueryScope(req.query);
      if ("error" in regionScope) return res.status(400).json({ error: regionScope.error });
      // One transport per view (web by default), like every other metrics view.
      const tp = parseMetricsTransport(req.query.transport);
      if ("error" in tp) return res.status(400).json({ error: tp.error });
      const tags = parseMetricsTags(req.query);
      if ("error" in tags) return res.status(400).json({ error: tags.error });
      const cacheKey = `leaderboard:${win.hoursBack ?? 'all'}:${regionScope.cacheKey}:${tp.transport}:${tagsCacheKey(tags)}`;
      const cached = getCached(cacheKey);
      if (cached) return res.json(cached);

      const results = await storage.getTierEvalResults("mainline", 1000, {
        hoursBack: win.hoursBack, scope: regionScope.scope, transport: tp.transport, tagFilters: tags.tagFilters, health: tags.health,
      });
      const locations = await storage.getAllRegionLocations();

      // Group results by (provider, site) — and, with groupBy, by that tag's
      // effective mainline value too ("untagged" when a result has none), or
      // with groupBy=region by the result's region.
      //
      // Access columns (design "Last mile vs datacenter" → Analysis): unless
      // the view is already filtered to one access class, every row also
      // averages its last-mile and its datacenter results separately, from
      // each job's frozen `access` tag (unknown / untagged feed neither).
      const withAccess = wantsAccessColumns(tags.tagFilters);
      type Acc = {
        count: number;
        responseLatencies: number[];
        responseLatenciesP95: number[];
        interruptLatencies: number[];
        interruptLatenciesP95: number[];
        turnSuccessRates: number[];
        networkResiliences: number[];
        naturalnesses: number[];
        noiseReductions: number[];
      };
      const emptyAcc = (): Acc => ({
        count: 0, responseLatencies: [], responseLatenciesP95: [], interruptLatencies: [], interruptLatenciesP95: [],
        turnSuccessRates: [], networkResiliences: [], naturalnesses: [], noiseReductions: [],
      });
      const addTo = (acc: Acc, result: (typeof results)[number]) => {
        acc.count++;
        // Only real (non-NA) latencies enter the averages. A non-responsive run
        // stores null latency — excluding it keeps a dead agent out of the
        // ranking instead of averaging it in as a fake-fast 0 ms.
        if (result.responseLatencyMedian != null) acc.responseLatencies.push(result.responseLatencyMedian);
        if (result.responseLatencyP95 != null) acc.responseLatenciesP95.push(result.responseLatencyP95);
        if (result.interruptLatencyMedian != null) acc.interruptLatencies.push(result.interruptLatencyMedian);
        if (result.interruptLatencyP95 != null) acc.interruptLatenciesP95.push(result.interruptLatencyP95);
        // TSR INCLUDES no-response runs (a failed turn lowers it) — that's the
        // point: it's the resilience signal, unlike latency which excludes them.
        if (result.turnSuccessRate != null) acc.turnSuccessRates.push(result.turnSuccessRate);
        if (result.networkResilience != null) acc.networkResiliences.push(result.networkResilience);
        if (result.naturalness != null) acc.naturalnesses.push(result.naturalness);
        if (result.noiseReduction != null) acc.noiseReductions.push(result.noiseReduction);
      };
      const providerRegionMap = new Map<string, {
        providerId: string;
        siteId: string | null;
        tagValue?: string;
        all: Acc;
        lastMile: Acc;
        datacenter: Acc;
      }>();

      for (const result of results) {
        const tagValue = tags.groupBy ? groupValue(result, "mainline", tags.groupBy) : undefined;
        const key = leaderboardGroupKey(result.providerId, result.siteId, tagValue);
        if (!providerRegionMap.has(key)) {
          providerRegionMap.set(key, {
            providerId: result.providerId,
            siteId: result.siteId,
            ...(tagValue === undefined ? {} : { tagValue }),
            all: emptyAcc(),
            lastMile: emptyAcc(),
            datacenter: emptyAcc(),
          });
        }
        const group = providerRegionMap.get(key)!;
        addTo(group.all, result);
        const column = withAccess ? accessColumn(result.jobTags, "mainline") : undefined;
        if (column) addTo(group[column], result);
      }

      // Returns null (NA) for an empty set — never 0, which would read as a
      // real, best-possible latency.
      const avg = (arr: number[]): number | null => arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
      const avgRound = (arr: number[], decimals = 0): number | null => {
        const a = avg(arr);
        if (a == null) return null;
        const f = 10 ** decimals;
        return Math.round(a * f) / f;
      };
      const summarize = (acc: Acc) => ({
        responseLatency: avgRound(acc.responseLatencies),
        responseLatencyP95: avgRound(acc.responseLatenciesP95),
        interruptLatency: avgRound(acc.interruptLatencies),
        interruptLatencyP95: avgRound(acc.interruptLatenciesP95),
        turnSuccessRate: avgRound(acc.turnSuccessRates, 4),
        networkResilience: avgRound(acc.networkResiliences),
        naturalness: avgRound(acc.naturalnesses, 1),
        noiseReduction: avgRound(acc.noiseReductions),
      });

      // Aggregate metrics per group
      const entries = await Promise.all(
        Array.from(providerRegionMap.values()).map(async (group) => {
          const provider = await storage.getProvider(group.providerId);
          return {
            providerId: group.providerId,
            provider: provider?.name || "Unknown",
            siteId: group.siteId,
            ...regionMetadata(group.siteId, locations),
            // With groupBy only: the group's value (or "untagged" / "unattributed").
            ...(group.tagValue === undefined ? {} : { tagValue: group.tagValue }),
            ...summarize(group.all),
            // Without an access filter only: the same averages over the row's
            // last-mile and datacenter results, each with its result count.
            ...(withAccess ? {
              lastMile: { ...summarize(group.lastMile), count: group.lastMile.count },
              datacenter: { ...summarize(group.datacenter), count: group.datacenter.count },
            } : {}),
          };
        })
      );

      if (entries.length === 0) {
        return res.json([]);
      }

      // Min-max normalization + weighted composite score. Weighted by end-user
      // experience: reliability (TSR) and first-response speed co-lead; noise
      // handling outranks naturalness because real-world background noise is
      // constant and directly degrades the conversation.
      // TSR 25 · responseLatency 25 · interruptLatency 15 · noise 15 · network 10 · naturalness 10
      const weights = {
        responseLatency:  { w: 0.25, lowerIsBetter: true },
        turnSuccessRate:  { w: 0.25, lowerIsBetter: false },
        interruptLatency: { w: 0.15, lowerIsBetter: true },
        noiseReduction:   { w: 0.15, lowerIsBetter: false },
        networkResilience:{ w: 0.10, lowerIsBetter: false },
        naturalness:      { w: 0.10, lowerIsBetter: false },
      } as const;

      type MetricKey = keyof typeof weights;
      const metricKeys = Object.keys(weights) as MetricKey[];

      // Compute min/max for each metric over non-NA values only (a null would
      // coerce to 0 in Math.min/max and corrupt the range). A metric no entry
      // has is left null and skipped entirely below.
      const ranges: Record<string, { min: number; max: number } | null> = {};
      for (const key of metricKeys) {
        const values = entries.map(e => e[key]).filter((v): v is number => v != null);
        ranges[key] = values.length > 0 ? { min: Math.min(...values), max: Math.max(...values) } : null;
      }

      // Normalize and compute composite score
      const scored = entries.map(entry => {
        let composite = 0;
        let totalWeight = 0;

        for (const key of metricKeys) {
          const range = ranges[key];
          const { w, lowerIsBetter } = weights[key];
          const val = entry[key];

          if (range == null) {
            // No entry has this metric — skip the axis (don't spend its weight).
            continue;
          }
          if (val == null) {
            // This entry is NA on a metric others do have (e.g. a fully
            // non-responsive agent has no latency): score it worst on this axis
            // — 0 contribution — but still count the weight so it ranks below
            // agents that produced a value.
            totalWeight += w;
          } else if (range.min === range.max) {
            // All entries have the same value — full score
            composite += w;
            totalWeight += w;
          } else {
            const normalized = lowerIsBetter
              ? (range.max - val) / (range.max - range.min)
              : (val - range.min) / (range.max - range.min);
            composite += w * normalized;
            totalWeight += w;
          }
        }

        // Redistribute if some weights were skipped (shouldn't happen but safety)
        const score = totalWeight > 0 ? composite / totalWeight : 0;
        return { ...entry, compositeScore: Math.round(score * 1000) / 1000 };
      });

      // Rank by composite score descending (highest = best)
      const sorted = scored
        .sort((a, b) => b.compositeScore - a.compositeScore)
        .map((entry, index) => ({ rank: index + 1, ...entry }));

      setCache(cacheKey, sorted);
      res.json(sorted);
    } catch (error) {
      console.error("Error fetching leaderboard:", error);
      res.status(500).json({ error: "Failed to fetch leaderboard" });
    }
  });

  // ==================== CONFIG ROUTES ====================

  // The footer can revalidate its license credit without querying config rows.
  app.get("/api/geoip/attribution", async (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.json({ geoipAttribution: getGeoipAttribution() });
  });

  app.get("/api/config", async (req, res) => {
    try {
      const PUBLIC_CONFIG_KEYS = new Set(["system_initialized"]);
      const configs = await storage.getAllConfig();
      const configObject: Record<string, string> = {};
      for (const config of configs) {
        if (PUBLIC_CONFIG_KEYS.has(config.key)) {
          configObject[config.key] = config.value;
        }
      }
      // Required credit for the loaded GeoIP source, rendered in the footer.
      const geoipAttribution = getGeoipAttribution();
      if (geoipAttribution) configObject.geoipAttribution = geoipAttribution;
      // Read live provider state, not a constant — reflects reality even if a
      // future release runs without a provider installed.
      configObject.organizationsEnabled = getOrganizations() !== null ? "true" : "false";
      // Public contact links, set per deployment. Runtime env rather than a
      // build-time constant, so a fork (or a rebrand) changes them with an env
      // var and a restart instead of a rebuild. Anything unset is OMITTED and
      // the footer hides that icon — better than shipping a link that goes
      // nowhere, which is what the bare "https://twitter.com" placeholder did.
      // (That link was also stale branding: Twitter is X now.)
      const contactEmail = process.env.VOX_CONTACT_EMAIL ?? "vox@agora.build";
      const githubUrl = process.env.VOX_GITHUB_URL ?? "https://github.com/Agora-Build/Vox";
      const xUrl = process.env.VOX_X_URL;
      if (contactEmail) configObject.contactEmail = contactEmail;
      if (githubUrl) configObject.githubUrl = githubUrl;
      if (xUrl) configObject.xUrl = xUrl;
      res.json(configObject);
    } catch (error) {
      console.error("Error fetching config:", error);
      res.status(500).json({ error: "Failed to fetch config" });
    }
  });

  // ==================== HEALTH ROUTES ====================

  app.get("/api/health", async (_req, res) => {
    try {
      const allAgents = await storage.getAllEvalAgents();
      const now = new Date();
      // Exclude stale-offline agents (offline + unseen >24h) from counts — kept
      // in the DB but not counted here or in the console list. Never deleted.
      const agents = allAgents.filter(a => !isStaleOfflineAgent(a, now));
      const online = agents.filter(a => a.state !== "offline");
      const total = agents.length;
      const onlineCount = online.length;

      // Operational: at least one agent is online
      // Degraded: agents exist but all offline
      // Down: no agents registered at all
      let status: "operational" | "degraded" | "down";
      if (onlineCount > 0) {
        status = "operational";
      } else if (total > 0) {
        status = "degraded";
      } else {
        status = "degraded";
      }

      res.json({
        status,
        agents: { total, online: onlineCount, offline: total - onlineCount },
      });
    } catch (error) {
      console.error("Error checking health:", error);
      res.status(500).json({ status: "down", agents: { total: 0, online: 0, offline: 0 } });
    }
  });

  // ==================== ORGANIZATION ROUTES ====================

  // Create organization (user becomes admin and gets linked)
  app.post("/api/organizations", requireAuth, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      if (user.membership) {
        return res.status(400).json({ error: "Already a member of an organization" });
      }

      const { name, address } = req.body;

      if (!name) {
        return res.status(400).json({ error: "Organization name required" });
      }

      // Org + owner membership commit together inside the provider (design §5);
      // the Core-side seat row follows. A crash between the two leaves a missing
      // seat row, which every reader already tolerates (`seats?.totalSeats || 0`)
      // — the reverse order would leave a seat for an org that does not exist.
      let org;
      try {
        org = await orgs.createOrganization({ name, address }, { userId: user.id });
      } catch (error) {
        // Name-based, not `instanceof`: the provider is a plugin and throws its
        // own copy of the class (see isAlreadyMemberError).
        if (isAlreadyMemberError(error)) {
          return res.status(400).json({ error: "Already a member of an organization" });
        }
        throw error;
      }

      // Create organization seat record
      await storage.createOrganizationSeat({
        organizationId: org.id,
        totalSeats: 1, // Creator's seat is included by default
        usedSeats: 1, // Creator takes a seat
        pricePerSeat: 600,
        discountPercent: 0,
      });

      res.json(org);
    } catch (error) {
      console.error("Error creating organization:", error);
      res.status(500).json({ error: "Failed to create organization" });
    }
  });

  // Get organization details
  app.get("/api/organizations/:id", requireAuth, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      // The seam's Organization IS the full row, so the response is unchanged.
      const org = await orgs.getOrganization(parseInt(id));

      if (!org) {
        return res.status(404).json({ error: "Organization not found" });
      }

      // Must be member or system admin
      if ((user.membership?.organizationId ?? null) !== org.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized to view this organization" });
      }

      res.json(org);
    } catch (error) {
      console.error("Error fetching organization:", error);
      res.status(500).json({ error: "Failed to fetch organization" });
    }
  });

  // Update organization (org admin only)
  app.patch("/api/organizations/:id", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const { name, address } = req.body;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized to modify this organization" });
      }

      const updates: { name?: string; address?: string } = {};
      if (name) updates.name = name;
      if (address !== undefined) updates.address = address;

      // Unreachable in practice: the membership check above proves the org
      // exists (there is no org-delete route). The provider reports a missing
      // org by throwing, so it maps to this file's existing 404 shape rather
      // than falling through to the generic 500.
      let updated;
      try {
        updated = await orgs.updateOrganization(parseInt(id), updates);
      } catch (error) {
        if (error instanceof Error && error.message === "organization not found") {
          return res.status(404).json({ error: "Organization not found" });
        }
        throw error;
      }
      res.json(updated);
    } catch (error) {
      console.error("Error updating organization:", error);
      res.status(500).json({ error: "Failed to update organization" });
    }
  });

  // Invite user to organization
  app.post("/api/organizations/:id/invite", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      // Nothing here asks the provider anything — membership is already resolved
      // on `user`, the seat gate is a Core seat row, and the invite row is Core's
      // own table — but an invite into an org is meaningless with the feature
      // absent, so the same 501 gate applies.
      if (!requireOrganizations(res)) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const { email } = req.body;

      if (!email) {
        return res.status(400).json({ error: "Email required" });
      }

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized to invite to this organization" });
      }

      // Check if organization has available seats
      const seats = await storage.getOrganizationSeat(parseInt(id));
      if (seats && seats.usedSeats >= seats.totalSeats) {
        return res.status(400).json({ error: "No available seats. Please purchase more seats." });
      }

      const existing = await storage.getUserByEmail(email);
      if (existing) {
        return res.status(400).json({ error: "Email already registered" });
      }

      const token = generateToken();
      const tokenHash = hashToken(token);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      await storage.createInviteToken(
        email,
        "premium", // Org members get premium
        false, // Not org admin by default
        tokenHash,
        user.id,
        expiresAt,
        parseInt(id)
      );

      res.json({
        message: "Invite created",
        token,
        expiresAt,
      });
    } catch (error) {
      console.error("Error creating invite:", error);
      res.status(500).json({ error: "Failed to create invite" });
    }
  });

  // List organization members
  app.get("/api/organizations/:id/members", requireAuth, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;

      // Must be member of the organization
      if ((user.membership?.organizationId ?? null) !== parseInt(id) && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized to view members" });
      }

      // The roster (ids + roles) is the provider's; the profile fields are
      // Core's. One batch join, iterated in ROSTER order so the response
      // ordering is exactly what the single query returned before.
      const roster = await orgs.listMembers(parseInt(id));
      const profiles = new Map(
        (await storage.getUsersByIds(roster.map(r => r.userId))).map(u => [u.id, u]),
      );
      res.json(roster.flatMap(r => {
        const m = profiles.get(r.userId);
        return m ? [{
          id: m.id,
          username: m.username,
          email: m.email,
          plan: m.plan,
          orgRole: r.role,
          createdAt: m.createdAt,
        }] : [];
      }));
    } catch (error) {
      console.error("Error fetching members:", error);
      res.status(500).json({ error: "Failed to fetch members" });
    }
  });

  // Update member role (org admin only)
  app.patch("/api/organizations/:id/members/:userId", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id, userId } = req.params;
      const { orgRole } = req.body;

      if (!orgRole || !['admin', 'member'].includes(orgRole)) {
        return res.status(400).json({ error: "orgRole must be 'admin' or 'member'" });
      }

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized to modify this organization" });
      }

      // The target is another user — their affiliation comes from the seam, not
      // from a raw row (which carries no resolved membership). A user who does
      // not exist has no membership, so the same 404 applies.
      const memberMembership = await orgs.getMembership(parseInt(userId));
      if (!memberMembership || memberMembership.organizationId !== parseInt(id)) {
        return res.status(404).json({ error: "Member not found in organization" });
      }

      // Cannot change owner role
      if (memberMembership.role === 'owner') {
        return res.status(400).json({ error: "Cannot change owner role" });
      }

      // Cannot demote yourself
      if (parseInt(userId) === user.id) {
        return res.status(400).json({ error: "Cannot change your own role" });
      }

      // Only owner can promote to admin
      if (orgRole === 'admin' && user.membership?.role !== 'owner') {
        return res.status(403).json({ error: "Only owner can promote to admin" });
      }

      // Check max org admins (4)
      if (orgRole === 'admin') {
        const adminCount = await orgs.countOrgAdmins(parseInt(id));
        if (adminCount >= 4) {
          return res.status(400).json({ error: "Maximum 4 organization admins allowed" });
        }
      }

      // Every guard above (existence, owner-protection, self-change, max-admins)
      // ran BEFORE the write: the provider executes, it does not validate.
      await orgs.setMemberRole(parseInt(id), parseInt(userId), orgRole);
      // Same keys as before. `username` is a Core profile field, so it is read
      // from Core; the role echoes the value just written rather than re-reading
      // through the seam.
      const updated = await storage.getUser(parseInt(userId));
      res.json({
        id: updated?.id,
        username: updated?.username,
        orgRole,
      });
    } catch (error) {
      console.error("Error updating member:", error);
      res.status(500).json({ error: "Failed to update member" });
    }
  });

  // Remove member from organization (org admin only)
  app.delete("/api/organizations/:id/members/:userId", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id, userId } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized to modify this organization" });
      }

      // Another user's affiliation resolves through the seam (a raw row has no
      // resolved membership); a nonexistent user has none, so the 404 holds.
      const memberMembership = await orgs.getMembership(parseInt(userId));
      if (!memberMembership || memberMembership.organizationId !== parseInt(id)) {
        return res.status(404).json({ error: "Member not found in organization" });
      }

      // Cannot remove yourself
      if (parseInt(userId) === user.id) {
        return res.status(400).json({ error: "Cannot remove yourself. Use leave organization instead." });
      }

      // Cannot remove the owner
      if (memberMembership.role === 'owner') {
        return res.status(400).json({ error: "Cannot remove the organization owner" });
      }

      // Membership first, seat row after (design §5): a crash between them frees
      // the seat late, never the reverse (a seat freed for someone still in the org).
      await orgs.removeMember(parseInt(id), parseInt(userId));

      // Update seat count
      const seats = await storage.getOrganizationSeat(parseInt(id));
      if (seats) {
        await storage.updateOrganizationSeat(parseInt(id), {
          usedSeats: Math.max(0, seats.usedSeats - 1),
        });
      }

      res.json({ message: "Member removed from organization" });
    } catch (error) {
      console.error("Error removing member:", error);
      res.status(500).json({ error: "Failed to remove member" });
    }
  });

  // Leave organization
  app.post("/api/organizations/:id/leave", requireAuth, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not a member of this organization" });
      }

      // Owner cannot leave — must transfer ownership first
      if (user.membership?.role === 'owner') {
        return res.status(400).json({ error: "Owner cannot leave. Transfer ownership first." });
      }

      // Same order as member-removal: provider first, seat decrement after (§5).
      await orgs.removeMember(parseInt(id), user.id);

      // Update seat count
      const seats = await storage.getOrganizationSeat(parseInt(id));
      if (seats) {
        await storage.updateOrganizationSeat(parseInt(id), {
          usedSeats: Math.max(0, seats.usedSeats - 1),
        });
      }

      res.json({ message: "Left organization successfully" });
    } catch (error) {
      console.error("Error leaving organization:", error);
      res.status(500).json({ error: "Failed to leave organization" });
    }
  });

  // Admin: Verify/unverify organization
  app.patch("/api/admin/organizations/:id/verify", requireAuth, requireAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const { id } = req.params;
      const { verified } = req.body;

      const org = await orgs.getOrganization(parseInt(id));
      if (!org) {
        return res.status(404).json({ error: "Organization not found" });
      }

      // `setVerified` returns void, so the response row is re-read — same full
      // row (including the bumped updatedAt) the update used to return. If the
      // org vanished between the write and the re-read (no delete route exists
      // today, so this is a theoretical race), answer 404 like the pre-read
      // does rather than a 200 with a null body.
      await orgs.setVerified(parseInt(id), verified);
      const updated = await orgs.getOrganization(parseInt(id));
      if (!updated) {
        return res.status(404).json({ error: "Organization not found" });
      }
      res.json(updated);
    } catch (error) {
      console.error("Error verifying organization:", error);
      res.status(500).json({ error: "Failed to verify organization" });
    }
  });

  // Admin: List all organizations
  app.get("/api/admin/organizations", requireAuth, requireAdmin, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const allOrgs = await orgs.listOrganizations();

      // Get member counts for each org
      const orgsWithCounts = await Promise.all(
        allOrgs.map(async (org) => {
          const memberCount = await orgs.countMembers(org.id);
          const seats = await storage.getOrganizationSeat(org.id);
          return {
            ...org,
            memberCount,
            totalSeats: seats?.totalSeats || 0,
            usedSeats: seats?.usedSeats || 0,
          };
        })
      );

      res.json(orgsWithCounts);
    } catch (error) {
      console.error("Error fetching organizations:", error);
      res.status(500).json({ error: "Failed to fetch organizations" });
    }
  });

  // Get current user's organization
  app.get("/api/user/organization", requireAuth, async (req, res) => {
    try {
      const orgs = requireOrganizations(res);
      if (!orgs) return;

      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      if (!user.membership) {
        return res.json(null);
      }

      const orgId = user.membership.organizationId;
      const org = await orgs.getOrganization(orgId);
      const seats = await storage.getOrganizationSeat(orgId);
      const memberCount = await orgs.countMembers(orgId);

      res.json({
        ...org,
        memberCount,
        totalSeats: seats?.totalSeats || 0,
        usedSeats: seats?.usedSeats || 0,
        orgRole: user.membership.role,
      });
    } catch (error) {
      console.error("Error fetching user organization:", error);
      res.status(500).json({ error: "Failed to fetch organization" });
    }
  });

  // ==================== SEAT MANAGEMENT ROUTES ====================

  // Get pricing tiers
  app.get("/api/pricing", async (req, res) => {
    try {
      const pricing = await storage.getAllPricingConfig();
      res.json(pricing.filter(p => p.name !== "Solo Premium"));
    } catch (error) {
      console.error("Error fetching pricing:", error);
      res.status(500).json({ error: "Failed to fetch pricing" });
    }
  });

  // Get organization seat info
  app.get("/api/organizations/:id/seats", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized to view seats" });
      }

      const seats = await storage.getOrganizationSeat(parseInt(id));
      if (!seats) {
        return res.json({
          totalSeats: 0,
          usedSeats: 0,
          availableSeats: 0,
        });
      }

      res.json({
        totalSeats: seats.totalSeats,
        usedSeats: seats.usedSeats,
        availableSeats: Math.max(0, seats.totalSeats - seats.usedSeats),
        pricePerSeat: seats.pricePerSeat,
        discountPercent: seats.discountPercent,
      });
    } catch (error) {
      console.error("Error fetching seats:", error);
      res.status(500).json({ error: "Failed to fetch seats" });
    }
  });

  // Calculate price for additional seats
  app.post("/api/organizations/:id/seats/calculate", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const { additionalSeats } = req.body;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      if (!additionalSeats || additionalSeats <= 0) {
        return res.status(400).json({ error: "Invalid number of seats" });
      }

      const seats = await storage.getOrganizationSeat(parseInt(id));
      const currentSeats = seats?.totalSeats || 0;

      const calculation = await calculateSeatPrice(currentSeats, additionalSeats);
      if (!calculation) {
        return res.status(500).json({ error: "Failed to calculate price" });
      }

      res.json(calculation);
    } catch (error) {
      console.error("Error calculating price:", error);
      res.status(500).json({ error: "Failed to calculate price" });
    }
  });

  // Purchase seats
  app.post("/api/organizations/:id/seats/purchase", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const { additionalSeats, paymentMethodId } = req.body;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      if (!additionalSeats || additionalSeats <= 0) {
        return res.status(400).json({ error: "Invalid number of seats" });
      }

      const seats = await storage.getOrganizationSeat(parseInt(id));
      const currentSeats = seats?.totalSeats || 0;

      const calculation = await calculateSeatPrice(currentSeats, additionalSeats);
      if (!calculation) {
        return res.status(500).json({ error: "Failed to calculate price" });
      }

      // Process payment if Stripe is configured and payment method provided
      let paymentResult = null;
      if (isStripeConfigured() && paymentMethodId) {
        const paymentMethod = await storage.getPaymentMethod(paymentMethodId);
        if (!paymentMethod || paymentMethod.organizationId !== parseInt(id)) {
          return res.status(400).json({ error: "Invalid payment method" });
        }

        if (!paymentMethod.stripeCustomerId || !paymentMethod.stripePaymentMethodId) {
          return res.status(400).json({ error: "Payment method not properly configured" });
        }

        paymentResult = await createPaymentIntent(
          paymentMethod.stripeCustomerId,
          calculation.total,
          paymentMethod.stripePaymentMethodId,
          `Purchase ${additionalSeats} seats for organization`
        );

        if (!paymentResult || paymentResult.status !== "succeeded") {
          return res.status(400).json({ error: "Payment failed" });
        }

        // Record payment history
        await storage.createPaymentHistory({
          organizationId: parseInt(id),
          userId: user.id,
          amount: calculation.total,
          status: "completed",
          description: `Purchased ${additionalSeats} seats`,
          stripePaymentIntentId: paymentResult.id,
        });
      } else if (!isStripeConfigured() || isStripeTestMode()) {
        // For testing without Stripe or with test keys - just record the purchase
        await storage.createPaymentHistory({
          organizationId: parseInt(id),
          userId: user.id,
          amount: calculation.total,
          status: "completed",
          description: `Purchased ${additionalSeats} seats (test mode)`,
        });
      } else {
        return res.status(400).json({ error: "Payment method required" });
      }

      // Update seat count
      await storage.updateOrganizationSeat(parseInt(id), {
        totalSeats: calculation.totalSeats,
        pricePerSeat: calculation.pricePerSeat,
        discountPercent: calculation.discountPercent,
      });

      res.json({
        message: "Seats purchased successfully",
        newTotalSeats: calculation.totalSeats,
        amountPaid: calculation.total,
      });
    } catch (error) {
      console.error("Error purchasing seats:", error);
      res.status(500).json({ error: "Failed to purchase seats" });
    }
  });

  // ==================== PAYMENT ROUTES ====================

  // Get Stripe configuration for frontend
  app.get("/api/payments/stripe-config", (req, res) => {
    const publishableKey = getStripePublishableKey();
    res.json({
      enabled: isStripeConfigured(),
      publishableKey,
    });
  });

  // Create setup intent for adding card
  app.post("/api/organizations/:id/payments/setup-intent", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      if (!isStripeConfigured()) {
        return res.status(503).json({ error: "Stripe not configured" });
      }

      // Payments stay Core (design §3); this is the one org-IDENTITY read in
      // them — the Stripe customer name — so it goes through the seam. The org
      // cannot exist without the feature, hence the guard.
      const orgsProvider = requireOrganizations(res);
      if (!orgsProvider) return;
      const org = await orgsProvider.getOrganization(parseInt(id));
      if (!org) {
        return res.status(404).json({ error: "Organization not found" });
      }

      // Check if org has a Stripe customer, if not create one
      const existingMethod = await storage.getDefaultPaymentMethod(parseInt(id));
      let customerId = existingMethod?.stripeCustomerId;

      if (!customerId) {
        const customer = await createStripeCustomer(
          user.email,
          org.name,
          { organizationId: id }
        );
        if (!customer) {
          return res.status(500).json({ error: "Failed to create Stripe customer" });
        }
        customerId = customer.id;
      }

      const setupIntent = await createSetupIntent(customerId);
      if (!setupIntent) {
        return res.status(500).json({ error: "Failed to create setup intent" });
      }

      res.json({
        clientSecret: setupIntent.clientSecret,
        customerId,
      });
    } catch (error) {
      console.error("Error creating setup intent:", error);
      res.status(500).json({ error: "Failed to create setup intent" });
    }
  });

  // Save payment method
  app.post("/api/organizations/:id/payments/methods", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const { stripePaymentMethodId, stripeCustomerId, setDefault } = req.body;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      if (!stripePaymentMethodId || !stripeCustomerId) {
        return res.status(400).json({ error: "Payment method ID and customer ID required" });
      }

      // Attach payment method to customer
      const attached = await attachPaymentMethod(stripePaymentMethodId, stripeCustomerId);
      if (!attached) {
        return res.status(500).json({ error: "Failed to attach payment method" });
      }

      // Get card details
      const details = await getPaymentMethodDetails(stripePaymentMethodId);

      const paymentMethod = await storage.createPaymentMethod({
        organizationId: parseInt(id),
        stripeCustomerId,
        stripePaymentMethodId,
        isDefault: setDefault || false,
        lastFour: details?.lastFour,
        expiryMonth: details?.expiryMonth,
        expiryYear: details?.expiryYear,
      });

      if (setDefault) {
        await storage.setDefaultPaymentMethod(parseInt(id), paymentMethod.id);
      }

      res.json({
        id: paymentMethod.id,
        lastFour: paymentMethod.lastFour,
        expiryMonth: paymentMethod.expiryMonth,
        expiryYear: paymentMethod.expiryYear,
        isDefault: paymentMethod.isDefault,
      });
    } catch (error) {
      console.error("Error saving payment method:", error);
      res.status(500).json({ error: "Failed to save payment method" });
    }
  });

  // List payment methods
  app.get("/api/organizations/:id/payments/methods", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      const methods = await storage.getPaymentMethodsByOrganization(parseInt(id));
      res.json(methods.map(m => ({
        id: m.id,
        lastFour: m.lastFour,
        expiryMonth: m.expiryMonth,
        expiryYear: m.expiryYear,
        isDefault: m.isDefault,
        createdAt: m.createdAt,
      })));
    } catch (error) {
      console.error("Error fetching payment methods:", error);
      res.status(500).json({ error: "Failed to fetch payment methods" });
    }
  });

  // Delete payment method
  app.delete("/api/organizations/:id/payments/methods/:methodId", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id, methodId } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      const method = await storage.getPaymentMethod(parseInt(methodId));
      if (!method || method.organizationId !== parseInt(id)) {
        return res.status(404).json({ error: "Payment method not found" });
      }

      // Detach from Stripe
      if (method.stripePaymentMethodId) {
        await detachPaymentMethod(method.stripePaymentMethodId);
      }

      await storage.deletePaymentMethod(parseInt(methodId));
      res.json({ message: "Payment method deleted" });
    } catch (error) {
      console.error("Error deleting payment method:", error);
      res.status(500).json({ error: "Failed to delete payment method" });
    }
  });

  // Get payment history
  app.get("/api/organizations/:id/payments/history", requireAuth, requireOrgAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;

      if ((user.membership?.organizationId ?? null) !== parseInt(id)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      const history = await storage.getPaymentHistoriesByOrganization(parseInt(id));
      res.json(history);
    } catch (error) {
      console.error("Error fetching payment history:", error);
      res.status(500).json({ error: "Failed to fetch payment history" });
    }
  });

  // ==================== FUND RETURN ROUTES ====================

  // Request fund return (Premium users only)
  app.post("/api/fund-returns", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      // Personal Premium buys feature access, not the legacy cash-return right.
      const [baseUser] = await storage.getUsersByIds([user.id]);
      if (baseUser?.plan !== "premium") {
        return res.status(403).json({ error: "Only Premium users can request fund returns" });
      }

      const { amount, reason } = req.body;

      if (!amount || amount <= 0) {
        return res.status(400).json({ error: "Invalid amount" });
      }

      const request = await storage.createFundReturnRequest({
        userId: user.id,
        amount,
        reason,
        status: "pending",
      });

      res.json(request);
    } catch (error) {
      console.error("Error creating fund return request:", error);
      res.status(500).json({ error: "Failed to create fund return request" });
    }
  });

  // Get user's fund return requests
  app.get("/api/user/fund-returns", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const requests = await storage.getFundReturnRequestsByUser(user.id);
      res.json(requests);
    } catch (error) {
      console.error("Error fetching fund return requests:", error);
      res.status(500).json({ error: "Failed to fetch fund return requests" });
    }
  });

  // Admin: List all fund return requests
  app.get("/api/admin/fund-returns", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { status } = req.query;

      let requests;
      if (status === "pending") {
        requests = await storage.getPendingFundReturnRequests();
      } else {
        requests = await storage.getAllFundReturnRequests();
      }

      // Add user info
      const requestsWithUsers = await Promise.all(
        requests.map(async (request) => {
          const user = await storage.getUser(request.userId);
          return {
            ...request,
            user: user ? {
              id: user.id,
              username: user.username,
              email: user.email,
            } : null,
          };
        })
      );

      res.json(requestsWithUsers);
    } catch (error) {
      console.error("Error fetching fund return requests:", error);
      res.status(500).json({ error: "Failed to fetch fund return requests" });
    }
  });

  // Admin: Approve/reject fund return request
  app.patch("/api/admin/fund-returns/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { id } = req.params;
      const { status } = req.body;

      if (!status || !["approved", "rejected"].includes(status)) {
        return res.status(400).json({ error: "Invalid status. Must be approved or rejected" });
      }

      const request = await storage.getFundReturnRequest(parseInt(id));
      if (!request) {
        return res.status(404).json({ error: "Fund return request not found" });
      }

      if (request.status !== "pending") {
        return res.status(400).json({ error: "Request already processed" });
      }

      const updated = await storage.reviewFundReturnRequest(
        parseInt(id),
        user.id,
        status as "approved" | "rejected"
      );

      res.json(updated);
    } catch (error) {
      console.error("Error reviewing fund return request:", error);
      res.status(500).json({ error: "Failed to review fund return request" });
    }
  });

  // ==================== STRIPE WEBHOOK ROUTES ====================

  // Stripe webhook handler - must use raw body
  app.post("/api/webhooks/stripe", async (req, res) => {
    try {
      const signature = req.headers["stripe-signature"] as string;

      if (!signature) {
        return res.status(400).json({ error: "Missing stripe-signature header" });
      }

      // Get raw body from the verify callback in express.json middleware
      const rawBody = (req as unknown as { rawBody: Buffer }).rawBody;

      const event = await constructWebhookEvent(rawBody, signature);
      if (!event) {
        return res.status(400).json({ error: "Invalid webhook signature" });
      }

      // Handle specific event types
      switch (event.type) {
        case "payment_intent.succeeded": {
          const paymentIntent = event.data.object as Record<string, unknown>;
          console.log(`Payment succeeded: ${paymentIntent.id}`);

          // Update payment history if exists
          const existingPayment = await storage.getPaymentHistoryByStripeId(
            paymentIntent.id as string
          );
          if (existingPayment) {
            await storage.updatePaymentHistoryStatus(existingPayment.id, "completed");
          }
          break;
        }

        case "payment_intent.payment_failed": {
          const paymentIntent = event.data.object as Record<string, unknown>;
          console.log(`Payment failed: ${paymentIntent.id}`);

          const existingPayment = await storage.getPaymentHistoryByStripeId(
            paymentIntent.id as string
          );
          if (existingPayment) {
            await storage.updatePaymentHistoryStatus(existingPayment.id, "failed");
          }
          break;
        }

        case "setup_intent.succeeded": {
          const setupIntent = event.data.object as Record<string, unknown>;
          console.log(`Setup intent succeeded: ${setupIntent.id}`);
          break;
        }

        default:
          console.log(`Unhandled event type: ${event.type}`);
      }

      res.json({ received: true });
    } catch (error) {
      console.error("Webhook error:", error);
      res.status(500).json({ error: "Webhook handler failed" });
    }
  });

  // ==================== DEV-ONLY ROUTES ====================
  if (process.env["NODE_ENV"] !== "production") {
    const { chiselMiddleware } = await import("@agora-build/chisel-dev/middleware");
    chiselMiddleware(app, {
      cssFile: "client/src/index.css",
      srcDirs: ["client/src"],
      extensions: [".tsx", ".ts", ".jsx", ".js"],
    });
  }

  // ==================== CLASH API ROUTES ====================

  // --- Console APIs (requireAuth) ---

  // List user's agent profiles (+ public profiles they can challenge)
  app.get("/api/clash/profiles", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const ownProfiles = await storage.getClashAgentProfilesByOwner(user.id);
      const publicProfiles = await storage.getPublicClashAgentProfiles();
      // Deduplicate: own profiles + public profiles not owned by user
      const publicOthers = publicProfiles.filter(p => p.ownerId !== user.id);
      res.json({ ownProfiles, publicProfiles: publicOthers });
    } catch (error) {
      console.error("Error listing clash profiles:", error);
      res.status(500).json({ error: "Failed to list profiles" });
    }
  });

  // Create agent profile
  app.post("/api/clash/profiles", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { name, agentUrl, providerId, setupSteps, visibility } = req.body;
      if (!name || !agentUrl) {
        return res.status(400).json({ error: "Name and agentUrl are required" });
      }

      // Only premium+ can create public profiles
      const vis = (visibility === "public" && user.plan !== "basic") ? "public" : "private";

      const profile = await storage.createClashAgentProfile({
        name,
        agentUrl,
        ownerId: user.id,
        providerId: providerId || null,
        setupSteps: setupSteps || [],
        visibility: vis,
      });
      res.status(201).json(profile);
    } catch (error) {
      console.error("Error creating clash profile:", error);
      res.status(500).json({ error: "Failed to create profile" });
    }
  });

  // Update agent profile
  app.patch("/api/clash/profiles/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const profileId = parseInt(req.params.id);

      const existing = await storage.getClashAgentProfile(profileId);
      if (!existing) return res.status(404).json({ error: "Profile not found" });
      if (existing.ownerId !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized" });
      }

      const { name, agentUrl, providerId, setupSteps, visibility } = req.body;
      const updates: any = {};
      if (name !== undefined) updates.name = name;
      if (agentUrl !== undefined) updates.agentUrl = agentUrl;
      if (providerId !== undefined) updates.providerId = providerId;
      if (setupSteps !== undefined) updates.setupSteps = setupSteps;
      if (visibility !== undefined) {
        updates.visibility = (visibility === "public" && user.plan !== "basic") ? "public" : "private";
      }

      const updated = await storage.updateClashAgentProfile(profileId, updates);
      res.json(updated);
    } catch (error) {
      console.error("Error updating clash profile:", error);
      res.status(500).json({ error: "Failed to update profile" });
    }
  });

  // Delete agent profile
  app.delete("/api/clash/profiles/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const profileId = parseInt(req.params.id);

      const existing = await storage.getClashAgentProfile(profileId);
      if (!existing) return res.status(404).json({ error: "Profile not found" });
      if (existing.ownerId !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteClashAgentProfile(profileId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting clash profile:", error);
      res.status(500).json({ error: "Failed to delete profile" });
    }
  });

  // ==================== CLASH EVENTS (v2) ====================

  // List user's events
  app.get("/api/clash/events", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const events = await storage.getClashEventsByUser(user.id);
      res.json(events);
    } catch (error) {
      console.error("Error listing clash events:", error);
      res.status(500).json({ error: "Failed to list events" });
    }
  });

  // Create event with matchups array
  app.post("/api/clash/events", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { name, description, visibility, scheduledAt, matchups } = req.body;
      const region = req.body.siteId;
      if (!name || !region || !matchups || !Array.isArray(matchups) || matchups.length === 0) {
        return res.status(400).json({ error: "name, siteId, and matchups array are required" });
      }
      const normalizedRegion = String(region);
      if (!(await storage.isAllocatedSite(normalizedRegion))) {
        return res.status(400).json({ error: "Region must be an active allocated site ID" });
      }

      // Validate all matchups
      for (let i = 0; i < matchups.length; i++) {
        const m = matchups[i];
        if (!m.agentAProfileId || !m.agentBProfileId || !m.topic) {
          return res.status(400).json({ error: `matchup[${i}]: agentAProfileId, agentBProfileId, and topic are required` });
        }
        if (m.agentAProfileId === m.agentBProfileId) {
          return res.status(400).json({ error: `matchup[${i}]: Cannot clash an agent against itself` });
        }
        const profileA = await storage.getClashAgentProfile(m.agentAProfileId);
        const profileB = await storage.getClashAgentProfile(m.agentBProfileId);
        if (!profileA || !profileB) {
          return res.status(404).json({ error: `matchup[${i}]: One or both agent profiles not found` });
        }
        const aAccessible = profileA.ownerId === user.id || profileA.visibility === "public";
        const bAccessible = profileB.ownerId === user.id || profileB.visibility === "public";
        if (!aAccessible || !bAccessible) {
          return res.status(403).json({ error: `matchup[${i}]: Cannot access one or both agent profiles` });
        }
      }

      // Create the event
      const event = await storage.createClashEvent({
        name,
        description: description || null,
        createdBy: user.id,
        siteId: normalizedRegion,
        status: "upcoming",
        visibility: visibility || "public",
        scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
        agoraChannelName: null,
        moderatorAgentId: null,
      });

      // Set Agora channel name for the event
      if (isAgoraConfigured()) {
        const channelName = generateEventChannelName(event.id);
        await storage.updateClashEvent(event.id, { agoraChannelName: channelName });
      }

      // Create match rows for each matchup
      const matches = [];
      for (let i = 0; i < matchups.length; i++) {
        const m = matchups[i];
        const match = await storage.createClashMatch({
          eventId: event.id,
          matchOrder: i + 1,
          agentAProfileId: m.agentAProfileId,
          agentBProfileId: m.agentBProfileId,
          topic: m.topic,
          maxDurationSeconds: m.maxDurationSeconds || 300,
          config: {},
          status: "pending",
          runnerId: null,
          recordingUrl: null,
          durationSeconds: null,
          error: null,
        });
        matches.push(match);
      }

      const updatedEvent = await storage.getClashEvent(event.id);
      res.status(201).json({ ...updatedEvent, matches });
    } catch (error) {
      console.error("Error creating clash event:", error);
      res.status(500).json({ error: "Failed to create event" });
    }
  });

  // Event detail + matches (public)
  app.get("/api/clash/events/:id", async (req, res) => {
    try {
      const eventId = parseInt(req.params.id);
      const event = await storage.getClashEvent(eventId);
      if (!event) return res.status(404).json({ error: "Event not found" });

      const matches = await storage.getClashMatchesByEvent(eventId);
      // Enrich matches with agent profile names
      const enrichedMatches = await Promise.all(matches.map(async (m) => {
        const profileA = await storage.getClashAgentProfile(m.agentAProfileId);
        const profileB = await storage.getClashAgentProfile(m.agentBProfileId);
        return {
          ...m,
          agentAName: profileA?.name || "Unknown",
          agentBName: profileB?.name || "Unknown",
        };
      }));

      res.json({ ...event, matches: enrichedMatches });
    } catch (error) {
      console.error("Error getting clash event:", error);
      res.status(500).json({ error: "Failed to get event" });
    }
  });

  // Start event manually
  app.post("/api/clash/events/:id/start", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const eventId = parseInt(req.params.id);

      const event = await storage.getClashEvent(eventId);
      if (!event) return res.status(404).json({ error: "Event not found" });
      if (event.createdBy !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized" });
      }
      if (event.status !== "upcoming") {
        return res.status(400).json({ error: "Can only start upcoming events" });
      }

      const updated = await storage.updateClashEvent(eventId, {
        status: "live",
        startedAt: new Date(),
      });
      res.json(updated);
    } catch (error) {
      console.error("Error starting clash event:", error);
      res.status(500).json({ error: "Failed to start event" });
    }
  });

  // Cancel event
  app.post("/api/clash/events/:id/cancel", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const eventId = parseInt(req.params.id);

      const event = await storage.getClashEvent(eventId);
      if (!event) return res.status(404).json({ error: "Event not found" });
      if (event.createdBy !== user.id && !user.isAdmin) {
        return res.status(403).json({ error: "Not authorized" });
      }
      if (event.status === "completed" || event.status === "cancelled") {
        return res.status(400).json({ error: "Event is already finished" });
      }

      const updated = await storage.updateClashEvent(eventId, {
        status: "cancelled",
        completedAt: new Date(),
      });
      res.json(updated);
    } catch (error) {
      console.error("Error cancelling clash event:", error);
      res.status(500).json({ error: "Failed to cancel event" });
    }
  });

  // ==================== CLASH RUNNER ISSUED TOKENS (admin) ====================

  // List all clash runner issued tokens
  app.get("/api/admin/clash-runner-tokens", requireAuth, requireAdmin, async (req, res) => {
    try {
      const tokens = await storage.getAllClashRunnerIssuedTokens();
      res.json(tokens.map(t => ({
        id: t.id,
        name: t.name,
        siteId: t.siteId,
        isRevoked: t.isRevoked,
        lastUsedAt: t.lastUsedAt,
        createdAt: t.createdAt,
      })));
    } catch (error) {
      console.error("Error fetching clash runner tokens:", error);
      res.status(500).json({ error: "Failed to fetch clash runner tokens" });
    }
  });

  // Create clash runner token (admin only)
  app.post("/api/admin/clash-runner-tokens", requireAuth, requireAdmin, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { name } = req.body;
      const region = req.body.siteId;
      if (!name || !region) return res.status(400).json({ error: "Name and siteId required" });
      const normalizedRegion = String(region);
      if (!(await storage.isAllocatedSite(normalizedRegion))) {
        return res.status(400).json({ error: "Region must be an active allocated site ID" });
      }

      const token = "cr" + generateSecureToken(15);
      const tokenHash = hashToken(token);

      const issued = await storage.createClashRunnerIssuedToken({
        name,
        tokenHash,
        siteId: normalizedRegion,
        createdBy: user.id,
        isRevoked: false,
      });

      res.json({ id: issued.id, name: issued.name, token, siteId: issued.siteId, createdAt: issued.createdAt });
    } catch (error) {
      console.error("Error creating clash runner token:", error);
      res.status(500).json({ error: "Failed to create clash runner token" });
    }
  });

  // Revoke clash runner token (admin only)
  app.post("/api/admin/clash-runner-tokens/:id/revoke", requireAuth, requireAdmin, async (req, res) => {
    try {
      await storage.revokeClashRunnerIssuedToken(parseInt(req.params.id));
      res.json({ message: "Clash runner token revoked" });
    } catch (error) {
      console.error("Error revoking clash runner token:", error);
      res.status(500).json({ error: "Failed to revoke clash runner token" });
    }
  });

  // List all registered clash runners (admin + principal/fellow). Not under
  // /api/admin: it is deliberately open beyond admins, and everything under
  // /api/admin is admin-only (tests/admin-routes.test.ts).
  app.get("/api/clash/runners", requireAuth, async (req, res) => {
    const user = await getCurrentUser(req);
    if (!user) return res.status(401).json({ error: "Not authenticated" });
    const isScout = user.isAdmin || user.plan === "principal" || user.plan === "fellow";
    if (!isScout) return res.status(403).json({ error: "Not authorized" });
    try {
      const runners = await storage.getAllClashRunners();
      res.json(runners.map(r => ({
        id: r.id,
        runnerId: r.runnerId,
        siteId: r.siteId,
        state: r.state,
        currentMatchId: r.currentMatchId,
        lastHeartbeatAt: r.lastHeartbeatAt,
        createdAt: r.createdAt,
      })));
    } catch (error) {
      console.error("Error listing clash runners:", error);
      res.status(500).json({ error: "Failed to list clash runners" });
    }
  });

  // ==================== CLASH RUNNER POOL (v2) ====================

  // Runner joins pool — validates against admin-issued tokens
  app.post("/api/clash-runner/register", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Bearer token required" });
      }
      const token = authHeader.slice(7);
      const tokenHash = hashToken(token);

      const issuedToken = await storage.getClashRunnerIssuedTokenByHash(tokenHash);
      if (!issuedToken || issuedToken.isRevoked) {
        return res.status(401).json({ error: "Invalid or revoked runner token" });
      }

      const { runnerId } = req.body;
      if (!runnerId) return res.status(400).json({ error: "runnerId is required" });

      const runner = await storage.registerClashRunner({ runnerId, tokenHash, siteId: issuedToken.siteId });
      await storage.updateClashRunnerIssuedTokenLastUsed(issuedToken.id);
      res.json({ id: runner.id, state: runner.state, siteId: runner.siteId });
    } catch (error) {
      console.error("Error registering clash runner:", error);
      res.status(500).json({ error: "Failed to register runner" });
    }
  });

  // Shared auth helper: validate Bearer token, check revocation, return runner
  async function authenticateClashRunner(req: any, res: any): Promise<Awaited<ReturnType<typeof storage.getClashRunnerByTokenHash>> | null> {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({ error: "Bearer token required" });
      return null;
    }
    const token = authHeader.slice(7);
    const tokenHash = hashToken(token);

    // Check issued token is valid and not revoked
    const issuedToken = await storage.getClashRunnerIssuedTokenByHash(tokenHash);
    if (!issuedToken || issuedToken.isRevoked) {
      res.status(401).json({ error: "Invalid or revoked runner token" });
      return null;
    }

    // Look up the registered runner
    const runner = await storage.getClashRunnerByTokenHash(tokenHash);
    if (!runner) {
      res.status(401).json({ error: "Unknown runner — register first" });
      return null;
    }
    return runner;
  }

  // Runner heartbeat
  app.post("/api/clash-runner/heartbeat", async (req, res) => {
    try {
      const runner = await authenticateClashRunner(req, res);
      if (!runner) return;

      await storage.updateClashRunner(runner.id, { lastHeartbeatAt: new Date() });
      res.json({ state: runner.state, currentMatchId: runner.currentMatchId });
    } catch (error) {
      console.error("Error in clash runner heartbeat:", error);
      res.status(500).json({ error: "Failed to process heartbeat" });
    }
  });

  // Get assigned match config
  app.get("/api/clash-runner/assignment", async (req, res) => {
    try {
      const runner = await authenticateClashRunner(req, res);
      if (!runner) return;

      if (runner.state !== "assigned" || !runner.currentMatchId) {
        return res.json({ assigned: false });
      }

      const match = await storage.getClashMatch(runner.currentMatchId);
      if (!match) return res.json({ assigned: false });

      const event = await storage.getClashEvent(match.eventId);
      if (!event) return res.json({ assigned: false });

      const profileA = await storage.getClashAgentProfile(match.agentAProfileId);
      const profileB = await storage.getClashAgentProfile(match.agentBProfileId);
      if (!profileA || !profileB) {
        return res.status(500).json({ error: "Agent profile(s) missing" });
      }

      // Build Agora config if configured
      // UIDs <= 10,000 reserved for internal system use (broadcasters, moderators)
      const BROADCASTER_UID_A = 100;  // Agent A audio
      const BROADCASTER_UID_B = 200;  // Agent B audio
      const RECEIVER_UID = 300;       // RTC audio → PipeWire (moderator voice to agents)
      let agora: {
        appId: string; channelName: string;
        broadcasterTokenA: string; broadcasterTokenB: string;
        broadcasterUidA: number; broadcasterUidB: number;
        receiverToken: string; receiverUid: number;
        moderatorUid: number;
      } | undefined;
      const channelName = event.agoraChannelName;
      if (isAgoraConfigured() && channelName) {
        agora = {
          appId: process.env.AGORA_APP_ID!,
          channelName,
          broadcasterTokenA: generateRtcToken(channelName, BROADCASTER_UID_A, "publisher"),
          broadcasterTokenB: generateRtcToken(channelName, BROADCASTER_UID_B, "publisher"),
          broadcasterUidA: BROADCASTER_UID_A,
          broadcasterUidB: BROADCASTER_UID_B,
          receiverToken: generateRtcToken(channelName, RECEIVER_UID, "audience"),
          receiverUid: RECEIVER_UID,
          // The uid the ConvoAI moderator joins with — the runner's receiver
          // filters to exactly this uid, so agents hear the moderator (and
          // never their own broadcast echoed back).
          moderatorUid: MODERATOR_UID,
        };
      }

      // Transition runner → running (match already set to "starting" by scheduler)
      await storage.updateClashRunner(runner.id, { state: "running" });

      res.json({
        assigned: true,
        match: {
          id: match.id,
          topic: match.topic,
          siteId: event.siteId,
          maxDurationSeconds: match.maxDurationSeconds,
          config: match.config,
        },
        event: {
          id: event.id,
          name: event.name,
          siteId: event.siteId,
        },
        agentA: {
          id: profileA.id,
          name: profileA.name,
          agentUrl: profileA.agentUrl,
          setupSteps: profileA.setupSteps,
        },
        agentB: {
          id: profileB.id,
          name: profileB.name,
          agentUrl: profileB.agentUrl,
          setupSteps: profileB.setupSteps,
        },
        agora,
      });
    } catch (error) {
      console.error("Error getting clash runner assignment:", error);
      res.status(500).json({ error: "Failed to get assignment" });
    }
  });

  // Fetch decrypted secrets for an active match (runner Bearer auth)
  app.get("/api/clash-runner/secrets", async (req, res) => {
    try {
      const runner = await authenticateClashRunner(req, res);
      if (!runner) return;

      const matchId = parseInt(req.query.matchId as string);
      if (!matchId) return res.status(400).json({ error: "matchId query parameter required" });

      // Verify the runner is actively running this match
      if (runner.state !== "running" || runner.currentMatchId !== matchId) {
        return res.status(403).json({ error: "Secrets only available for your active match" });
      }

      const match = await storage.getClashMatch(matchId);
      if (!match) return res.status(404).json({ error: "Match not found" });

      const event = await storage.getClashEvent(match.eventId);
      if (!event) return res.status(404).json({ error: "Event not found" });

      // Fetch and decrypt event owner's secrets. BROKERED-class secrets are
      // structurally withheld: Core-only credentials used to mint web sessions,
      // never handed to a runner (MEDIUM-2). Only runtime-class secrets are
      // decrypted for direct injection.
      const userSecrets = await storage.getSecretsByUserId(event.createdBy);
      const decrypted: Record<string, string> = {};
      let decryptErrors = 0;
      let brokeredWithheld = 0;
      for (const s of userSecrets) {
        if (s.brokerType != null) { brokeredWithheld++; continue; }
        try {
          decrypted[s.name] = decryptValue(s.encryptedValue);
        } catch {
          decryptErrors++;
        }
      }

      console.log(`[ClashSecrets] Runner ${runner.runnerId} fetched secrets for match #${matchId} (event #${event.id}, owner #${event.createdBy}): ${Object.keys(decrypted).length} decrypted, ${decryptErrors} failed, ${brokeredWithheld} brokered-class withheld`);

      res.json(decrypted);
    } catch (error) {
      console.error("Error fetching clash runner secrets:", error);
      res.status(500).json({ error: "Failed to fetch secrets" });
    }
  });

  // Runner reports results and returns to idle
  app.post("/api/clash-runner/complete", async (req, res) => {
    try {
      const runner = await authenticateClashRunner(req, res);
      if (!runner) return;

      const { matchId, metricsA, metricsB, recordingUrl, durationSeconds, error: matchError } = req.body;
      if (!matchId) return res.status(400).json({ error: "matchId required" });

      const match = await storage.getClashMatch(matchId);
      if (!match) return res.status(404).json({ error: "Match not found" });

      const profileA = await storage.getClashAgentProfile(match.agentAProfileId);
      const profileB = await storage.getClashAgentProfile(match.agentBProfileId);

      // Store results for each agent
      if (metricsA) {
        await storage.createClashResult({
          clashMatchId: matchId,
          agentProfileId: match.agentAProfileId,
          providerId: profileA?.providerId || null,
          ...metricsA,
        });
      }
      if (metricsB) {
        await storage.createClashResult({
          clashMatchId: matchId,
          agentProfileId: match.agentBProfileId,
          providerId: profileB?.providerId || null,
          ...metricsB,
        });
      }

      // Determine winner
      let winnerId: number | null = null;
      if (!matchError && metricsA && metricsB) {
        const latA = metricsA.responseLatencyMedian;
        const latB = metricsB.responseLatencyMedian;
        if (latA != null && latB != null && latA > 0 && latB > 0) {
          const ratio = latA / latB;
          if (ratio < 0.9) {
            winnerId = match.agentAProfileId;
          } else if (ratio > 1.1) {
            winnerId = match.agentBProfileId;
          }
          // else draw: winnerId stays null
        }
      }

      // Update match as completed
      await storage.updateClashMatch(matchId, {
        status: matchError ? "failed" : "completed",
        completedAt: new Date(),
        recordingUrl: recordingUrl || null,
        durationSeconds: durationSeconds || null,
        error: matchError || null,
        winnerId,
      });

      // Calculate Elo ratings if completed successfully with metrics
      if (!matchError && metricsA && metricsB) {
        await updateClashEloRatings(match.agentAProfileId, match.agentBProfileId, metricsA, metricsB);
      }

      // Return runner to idle
      await storage.updateClashRunner(runner.id, { state: "idle", currentMatchId: null });

      // Check if event has more pending matches; if all done, complete event
      const eventMatches = await storage.getClashMatchesByEvent(match.eventId);
      const allDone = eventMatches.every(m => m.status === "completed" || m.status === "failed");
      if (allDone) {
        await storage.updateClashEvent(match.eventId, {
          status: "completed",
          completedAt: new Date(),
        });
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error in clash runner complete:", error);
      res.status(500).json({ error: "Failed to complete match" });
    }
  });

  // ==================== CLASH PUBLIC FEED & MATCH DETAIL ====================

  // Public feed: live + upcoming + recent events
  app.get("/api/clash/feed", async (req, res) => {
    try {
      const events = await storage.getClashEventFeed();
      res.json(events);
    } catch (error) {
      console.error("Error getting clash feed:", error);
      res.status(500).json({ error: "Failed to get feed" });
    }
  });

  // Match detail + results
  app.get("/api/clash/matches/:id", async (req, res) => {
    try {
      const matchId = parseInt(req.params.id);
      const match = await storage.getClashMatch(matchId);
      if (!match) return res.status(404).json({ error: "Match not found" });

      const profileA = await storage.getClashAgentProfile(match.agentAProfileId);
      const profileB = await storage.getClashAgentProfile(match.agentBProfileId);
      const results = await storage.getClashResultsByMatch(matchId);

      res.json({
        ...match,
        agentA: profileA ? { id: profileA.id, name: profileA.name, providerId: profileA.providerId } : null,
        agentB: profileB ? { id: profileB.id, name: profileB.name, providerId: profileB.providerId } : null,
        results,
      });
    } catch (error) {
      console.error("Error getting clash match detail:", error);
      res.status(500).json({ error: "Failed to get match" });
    }
  });

  // Agora RTC token for spectator (uses event's agoraChannelName)
  app.get("/api/clash/matches/:id/stream-info", async (req, res) => {
    try {
      const matchId = parseInt(req.params.id);
      const match = await storage.getClashMatch(matchId);
      if (!match) return res.status(404).json({ error: "Match not found" });
      if (match.status !== "live" && match.status !== "starting") {
        return res.status(400).json({ error: "Match is not live" });
      }

      // Look up event's agoraChannelName
      const event = await storage.getClashEvent(match.eventId);
      const channelName = event?.agoraChannelName || null;

      if (isAgoraConfigured() && channelName) {
        // Stable spectator UID: derived from user ID (logged in) or IP (anonymous)
        const user = await getCurrentUser(req);
        const identity = user ? `user:${user.id}` : `ip:${clientIp(req) || "anon"}`;
        const uidHash = hashToken(`spectator:${identity}:${matchId}`);
        const spectatorUid = (parseInt(uidHash.slice(0, 8), 16) % 100000) + 10001;
        const spectatorToken = generateRtcToken(channelName, spectatorUid, "audience");
        return res.json({
          appId: process.env.AGORA_APP_ID,
          channelId: channelName,
          token: spectatorToken,
          uid: spectatorUid,
        });
      }

      // Fallback: no Agora configured
      res.json({
        channelId: channelName,
        matchId: match.id,
        topic: match.topic,
      });
    } catch (error) {
      console.error("Error getting stream info:", error);
      res.status(500).json({ error: "Failed to get stream info" });
    }
  });

  // Transcript for match
  app.get("/api/clash/matches/:id/transcript", async (req, res) => {
    try {
      const matchId = parseInt(req.params.id);
      const transcript = await storage.getClashTranscriptsByMatch(matchId);
      res.json(transcript);
    } catch (error) {
      console.error("Error getting clash transcript:", error);
      res.status(500).json({ error: "Failed to get transcript" });
    }
  });

  // Clash leaderboard (Elo rankings)
  app.get("/api/clash/leaderboard", async (req, res) => {
    try {
      const leaderboard = await storage.getClashLeaderboard();
      res.json(leaderboard);
    } catch (error) {
      console.error("Error getting clash leaderboard:", error);
      res.status(500).json({ error: "Failed to get leaderboard" });
    }
  });

  // --- Moderator Lifecycle (runner-to-server callbacks) ---

  app.post("/api/clash/moderator/start", async (req, res) => {
    try {
      // Real token validation, not just "the header starts with Bearer": these
      // three routes accepted any such header, so the token was never hashed,
      // looked up, or checked for revocation. Scoping the ConvoAI session name
      // per channel removed the constant name that had been acting as an
      // accidental account-wide mutex, so an unauthenticated caller could go
      // from starting one session to starting one per event — burning LLM/TTS
      // spend and publishing synthesized audio into live spectator channels —
      // while /stop let anyone kill any event's moderator.
      if (!(await authenticateClashRunner(req, res))) return;
      const { matchId } = req.body;
      if (!matchId) return res.status(400).json({ error: "matchId required" });

      if (!isModeratorConfigured()) {
        return res.json({ success: true, moderatorAvailable: false });
      }

      const match = await storage.getClashMatch(matchId);
      if (!match) return res.status(404).json({ error: "Match not found" });

      const event = await storage.getClashEvent(match.eventId);
      if (!event) return res.status(404).json({ error: "Event not found" });

      const profileA = await storage.getClashAgentProfile(match.agentAProfileId);
      const profileB = await storage.getClashAgentProfile(match.agentBProfileId);
      if (!profileA || !profileB) return res.status(500).json({ error: "Agent profile(s) missing" });

      const channelName = event.agoraChannelName || generateEventChannelName(event.id);
      const modUid = MODERATOR_UID; // single source of truth — must match the runner's receiver filter
      const modToken = generateRtcToken(channelName, modUid, "publisher");

      const prompt = buildAnnouncementPrompt(
        profileA.name,
        profileB.name,
        match.topic,
        match.maxDurationSeconds,
      );

      const agentId = await startModerator({
        channelName,
        token: modToken,
        uid: String(modUid),
        systemPrompt: prompt.systemPrompt,
        greetingMessage: prompt.greetingMessage,
      });

      await storage.updateClashEvent(event.id, {
        moderatorAgentId: agentId,
        agoraChannelName: channelName,
      });

      res.json({ success: true, agentId, moderatorAvailable: true });
    } catch (error) {
      console.error("Error starting moderator:", error);
      res.status(500).json({ error: "Failed to start moderator" });
    }
  });

  app.post("/api/clash/moderator/announce", async (req, res) => {
    try {
      // Real token validation, not just "the header starts with Bearer": these
      // three routes accepted any such header, so the token was never hashed,
      // looked up, or checked for revocation. Scoping the ConvoAI session name
      // per channel removed the constant name that had been acting as an
      // accidental account-wide mutex, so an unauthenticated caller could go
      // from starting one session to starting one per event — burning LLM/TTS
      // spend and publishing synthesized audio into live spectator channels —
      // while /stop let anyone kill any event's moderator.
      if (!(await authenticateClashRunner(req, res))) return;
      const { matchId, phase } = req.body;
      if (!matchId || !phase) return res.status(400).json({ error: "matchId and phase required" });

      const match = await storage.getClashMatch(matchId);
      if (!match) return res.json({ success: true, skipped: true });

      const event = await storage.getClashEvent(match.eventId);
      if (!event || !event.moderatorAgentId) {
        return res.json({ success: true, skipped: true });
      }

      const profileA = await storage.getClashAgentProfile(match.agentAProfileId);
      const profileB = await storage.getClashAgentProfile(match.agentBProfileId);
      if (!profileA || !profileB) return res.status(500).json({ error: "Agent profile(s) missing" });

      let prompt: { systemPrompt: string; greetingMessage: string };
      switch (phase) {
        case "brief_a":
          prompt = buildBriefingPrompt(profileA.name, profileB.name, match.topic);
          break;
        case "brief_b":
          prompt = buildBriefingPrompt(profileB.name, profileA.name, match.topic);
          break;
        case "start":
          prompt = buildStartPrompt();
          break;
        case "end":
          prompt = buildEndPrompt("The debate has concluded.");
          break;
        default:
          return res.status(400).json({ error: `Unknown phase: ${phase}` });
      }

      await speakModerator(event.moderatorAgentId, prompt.greetingMessage, "INTERRUPT", false);
      res.json({ success: true });
    } catch (error) {
      console.error("Error in moderator speak:", error);
      res.status(500).json({ error: "Failed to speak" });
    }
  });

  app.post("/api/clash/moderator/stop", async (req, res) => {
    try {
      // Real token validation, not just "the header starts with Bearer": these
      // three routes accepted any such header, so the token was never hashed,
      // looked up, or checked for revocation. Scoping the ConvoAI session name
      // per channel removed the constant name that had been acting as an
      // accidental account-wide mutex, so an unauthenticated caller could go
      // from starting one session to starting one per event — burning LLM/TTS
      // spend and publishing synthesized audio into live spectator channels —
      // while /stop let anyone kill any event's moderator.
      if (!(await authenticateClashRunner(req, res))) return;
      const { matchId } = req.body;
      if (!matchId) return res.status(400).json({ error: "matchId required" });

      const match = await storage.getClashMatch(matchId);
      if (!match) return res.json({ success: true });

      const event = await storage.getClashEvent(match.eventId);
      if (!event || !event.moderatorAgentId) {
        return res.json({ success: true });
      }

      await stopModerator(event.moderatorAgentId);
      await storage.updateClashEvent(event.id, { moderatorAgentId: null });
      res.json({ success: true });
    } catch (error) {
      console.error("Error stopping moderator:", error);
      res.status(500).json({ error: "Failed to stop moderator" });
    }
  });

  // --- Clash Schedules (Scout/Principal users) ---

  app.get("/api/clash/schedules", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const schedules = await storage.getClashSchedulesByUser(user.id);
      res.json(schedules);
    } catch (error) {
      console.error("Error listing clash schedules:", error);
      res.status(500).json({ error: "Failed to list schedules" });
    }
  });

  app.post("/api/clash/schedules", requirePrincipal, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });

      const { eventName, matchups, maxDurationSeconds, scheduledAt, cronExpression } = req.body;
      const region = req.body.siteId;
      if (!eventName || !region || !matchups || !Array.isArray(matchups) || matchups.length === 0) {
        return res.status(400).json({ error: "eventName, siteId, and matchups array are required" });
      }
      const normalizedRegion = String(region);
      if (!(await storage.isAllocatedSite(normalizedRegion))) {
        return res.status(400).json({ error: "Region must be an active allocated site ID" });
      }

      // Validate cron if provided
      if (cronExpression) {
        const nextRun = parseNextCronRun(cronExpression);
        if (!nextRun) {
          return res.status(400).json({ error: "Invalid cron expression" });
        }
      }

      const schedule = await storage.createClashSchedule({
        eventName,
        createdBy: user.id,
        matchups,
        siteId: normalizedRegion,
        maxDurationSeconds: maxDurationSeconds || 300,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
        cronExpression: cronExpression || null,
        isEnabled: true,
      });

      res.status(201).json(schedule);
    } catch (error) {
      console.error("Error creating clash schedule:", error);
      res.status(500).json({ error: "Failed to create schedule" });
    }
  });

  app.patch("/api/clash/schedules/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const scheduleId = parseInt(req.params.id);

      const schedule = await storage.getClashSchedule(scheduleId);
      if (!schedule) return res.status(404).json({ error: "Schedule not found" });
      if (!canEditResource(user, schedule)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      const { eventName, isEnabled, scheduledAt, cronExpression, matchups, maxDurationSeconds } = req.body;
      const updates: Record<string, unknown> = {};
      if (eventName !== undefined) updates.eventName = eventName;
      if (isEnabled !== undefined) updates.isEnabled = isEnabled;
      if (scheduledAt !== undefined) updates.scheduledAt = scheduledAt ? new Date(scheduledAt) : null;
      if (cronExpression !== undefined) {
        if (cronExpression) {
          const nextRun = parseNextCronRun(cronExpression);
          if (!nextRun) return res.status(400).json({ error: "Invalid cron expression" });
        }
        updates.cronExpression = cronExpression || null;
      }
      if (matchups !== undefined) updates.matchups = matchups;
      if (maxDurationSeconds !== undefined) updates.maxDurationSeconds = maxDurationSeconds;

      const updated = await storage.updateClashSchedule(scheduleId, updates as any);
      res.json(updated);
    } catch (error) {
      console.error("Error updating clash schedule:", error);
      res.status(500).json({ error: "Failed to update schedule" });
    }
  });

  app.delete("/api/clash/schedules/:id", requireAuth, async (req, res) => {
    try {
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: "Not authenticated" });
      const scheduleId = parseInt(req.params.id);

      const schedule = await storage.getClashSchedule(scheduleId);
      if (!schedule) return res.status(404).json({ error: "Schedule not found" });
      if (!canEditResource(user, schedule)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      await storage.deleteClashSchedule(scheduleId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting clash schedule:", error);
      res.status(500).json({ error: "Failed to delete schedule" });
    }
  });

  // --- Match Scheduler: assign pending matches to idle runners (every 10s) ---
  setInterval(async () => {
    try {
      // Mark stale runners as draining (no heartbeat for >45s)
      await storage.markStaleRunnersDraining();

      // Clean up runners that have been draining for >1 hour
      await storage.removeStaleRunners(3600_000);

      // Fail matches whose runner never completed. Cutoff is per-match:
      // maxDurationSeconds + 180s buffer (briefings/setup/teardown) — a flat
      // cutoff would reap healthy matches mid-run and double-assign runners.
      await storage.failStuckMatches(180_000);

      // Check live events for pending matches to assign
      const liveEvents = await storage.getClashEventsByStatus("live");
      for (const event of liveEvents) {
        try {
          const matches = await storage.getClashMatchesByEvent(event.id);

          // Skip if there's already a live or starting match
          const hasActive = matches.some(m => m.status === "live" || m.status === "starting");
          if (hasActive) continue;

          // Find the next pending match
          const pending = matches.find(m => m.status === "pending");
          if (!pending) continue;

          // Find an idle runner in the event's region
          const runner = await storage.getIdleClashRunner(event.siteId);
          if (!runner) continue;

          // Assign match to runner atomically — mark both in one scheduler tick
          // so the next tick sees the match as "starting" and won't double-assign
          await storage.updateClashMatch(pending.id, {
            status: "starting",
            runnerId: runner.runnerId,
            startedAt: new Date(),
          });
          await storage.updateClashRunner(runner.id, {
            state: "assigned",
            currentMatchId: pending.id,
          });

          console.log(`[ClashMatchScheduler] Assigned match #${pending.id} to runner ${runner.runnerId}`);
        } catch (err) {
          console.error(`[ClashMatchScheduler] Error processing event ${event.id}:`, err);
        }
      }
    } catch (err) {
      console.error("[ClashMatchScheduler] Error:", err);
    }
  }, 10_000);

  // --- Schedule Cron: create events from due schedules (every 60s) ---
  setInterval(async () => {
    try {
      const dueSchedules = await storage.getDueClashSchedules();
      for (const schedule of dueSchedules) {
        try {
          const matchupsData = schedule.matchups as Array<{
            agentAProfileId: number;
            agentBProfileId: number;
            topic: string;
            maxDurationSeconds?: number;
          }>;

          // Create event
          const event = await storage.createClashEvent({
            name: schedule.eventName,
            description: null,
            createdBy: schedule.createdBy,
            siteId: schedule.siteId,
            status: "live",
            visibility: "public",
            scheduledAt: null,
            agoraChannelName: null,
            moderatorAgentId: null,
          });

          // Set Agora channel name for event
          if (isAgoraConfigured()) {
            const channelName = generateEventChannelName(event.id);
            await storage.updateClashEvent(event.id, { agoraChannelName: channelName, startedAt: new Date() });
          } else {
            await storage.updateClashEvent(event.id, { startedAt: new Date() });
          }

          // Create match rows from matchups
          for (let i = 0; i < matchupsData.length; i++) {
            const m = matchupsData[i];
            await storage.createClashMatch({
              eventId: event.id,
              matchOrder: i + 1,
              agentAProfileId: m.agentAProfileId,
              agentBProfileId: m.agentBProfileId,
              topic: m.topic || "Freestyle debate",
              maxDurationSeconds: m.maxDurationSeconds || schedule.maxDurationSeconds,
              config: {},
              status: "pending",
              runnerId: null,
              recordingUrl: null,
              durationSeconds: null,
              error: null,
            });
          }

          // Update schedule: set lastRunAt, handle one-time vs recurring
          if (schedule.cronExpression) {
            const nextRun = parseNextCronRun(schedule.cronExpression);
            await storage.updateClashSchedule(schedule.id, {
              lastRunAt: new Date(),
              scheduledAt: nextRun || null,
            } as any);
          } else {
            // One-time schedule: disable after running
            await storage.updateClashSchedule(schedule.id, {
              lastRunAt: new Date(),
              isEnabled: false,
            } as any);
          }

          console.log(`[ClashScheduler] Created event #${event.id} from schedule "${schedule.eventName}"`);
        } catch (err) {
          console.error(`[ClashScheduler] Error processing schedule ${schedule.id}:`, err);
        }
      }
    } catch (err) {
      console.error("[ClashScheduler] Error checking schedules:", err);
    }
  }, 60_000);

  // ==================== API V1 ROUTES ====================
  registerApiV1Routes(app);

  // ==================== API DOCUMENTATION ====================
  // Serve OpenAPI spec as JSON
  app.get("/api/v1/openapi.json", async (req, res) => {
    try {
      const fs = await import("fs");
      const yaml = await import("js-yaml");
      const path = await import("path");

      const specPath = path.join(process.cwd(), "docs", "openapi.yaml");
      const specContent = fs.readFileSync(specPath, "utf-8");
      const spec = yaml.load(specContent);

      res.json(spec);
    } catch (error) {
      console.error("Error loading OpenAPI spec:", error);
      res.status(500).json({ error: "Failed to load API documentation" });
    }
  });

  // Serve Swagger UI
  app.get("/api/docs", async (req, res) => {
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vox API Documentation</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.9.0/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5.9.0/swagger-ui-bundle.js" crossorigin></script>
  <script>
    window.onload = () => {
      window.ui = SwaggerUIBundle({
        url: '/api/v1/openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIBundle.SwaggerUIStandalonePreset
        ],
        layout: "BaseLayout"
      });
    };
  </script>
</body>
</html>
    `;
    res.type("html").send(html);
  });

  return httpServer;
}
