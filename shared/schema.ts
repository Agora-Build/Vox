import { pgTable, text, uuid, varchar, integer, real, timestamp, serial, boolean, pgEnum, jsonb, index, uniqueIndex, check, doublePrecision, bigint, primaryKey, date } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import crypto from "crypto";
import type { Tag, JobTag, LineLookup } from "./tags";
import type { NetworkMonitoring, NetworkEventTags } from "./network-events";
import type { HostResourceSummary, HostResourceEventData } from "./host-resources";

// Enums
export const userPlanEnum = pgEnum("user_plan", ["basic", "premium", "principal", "fellow"]);
export const visibilityEnum = pgEnum("visibility", ["public", "private"]);
export const providerSkuEnum = pgEnum("provider_sku", ["convoai", "rtc"]);
// Conversation transport of a convo eval (designs/2026-09-21-phone-vs-agent-design.md §3):
// how the simulated user reaches the agent. Orthogonal to providers.sku (the eval KIND axis).
export const transportEnum = pgEnum("transport", ["web", "phone"]);
export const evalAgentStateEnum = pgEnum("eval_agent_state", ["idle", "offline", "occupied"]);
export const evalJobStatusEnum = pgEnum("eval_job_status", ["pending", "running", "completed", "failed"]);
export const dispatchTierEnum = pgEnum("dispatch_tier", ["private", "team", "public", "shared"]);
export const clashStatusEnum = pgEnum("clash_status", ["pending", "starting", "live", "completed", "failed"]);
export const scheduleTypeEnum = pgEnum("schedule_type", ["once", "recurring"]);
export const clashEventStatusEnum = pgEnum("clash_event_status", ["upcoming", "live", "completed", "cancelled"]);
export const clashRunnerStateEnum = pgEnum("clash_runner_state", ["idle", "assigned", "running", "draining"]);
export const orgRoleEnum = pgEnum("org_role", ["owner", "admin", "member"]);
export const brokerStateEnum = pgEnum("broker_state", ["idle", "offline", "busy"]);

export const coreConnectionOwners = pgTable("core_connection_owners", {
  kind: text("kind").notNull(), resourceId: integer("resource_id").notNull(),
  coreId: uuid("core_id").notNull(), origin: text("origin"), generation: uuid("generation").notNull(),
  leaseId: text("lease_id").notNull(), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.kind, table.resourceId] }), index("core_connection_owners_expiry_idx").on(table.expiresAt)]);

export const coreRoutingNonces = pgTable("core_routing_nonces", {
  nonce: uuid("nonce").primaryKey(), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("core_routing_nonces_expiry_idx").on(table.expiresAt)]);
export const webSessionStatusEnum = pgEnum("web_session_status", ["minting", "ready", "failed"]);

// Location trust — varchar column, values enforced in code (spec: trust model).
export const locationTrustValues = ["trusted", "datacenter", "anonymized", "low_confidence", "unknown"] as const;
export type LocationTrust = (typeof locationTrustValues)[number];
// Only these may hold a region/siteId and contribute region-attributed data.
export const REGION_ELIGIBLE_TRUST: readonly LocationTrust[] = ["trusted", "datacenter"];

// Helper function to generate 12-char random ID for providers
export function generateProviderId(): string {
  return crypto.randomBytes(9).toString("base64url").slice(0, 12);
}

// ==================== ORGANIZATIONS ====================

export const organizations = pgTable("organizations", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  address: text("address"),
  verified: boolean("verified").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertOrganizationSchema = createInsertSchema(organizations).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertOrganization = z.infer<typeof insertOrganizationSchema>;
export type Organization = typeof organizations.$inferSelect;

// ==================== USERS ====================

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash"),
  plan: userPlanEnum("plan").default("basic").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  isEnabled: boolean("is_enabled").default(true).notNull(),
  emailVerifiedAt: timestamp("email_verified_at"),
  organizationId: integer("organization_id"),
  orgRole: orgRoleEnum("org_role"),
  // Frozen: account links moved to the oauth plugin (plugin_oauth.identities).
  // No code reads or writes these; dropped in a later release.
  googleId: text("google_id").unique(),
  githubId: text("github_id").unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

export const userVerificationFactors = pgTable("user_verification_factors", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  encryptedSecret: text("encrypted_secret").notNull(),
  enabled: boolean("enabled").default(false).notNull(),
  lastStep: bigint("last_step", { mode: "number" }).default(-1).notNull(),
  recoveryHashes: jsonb("recovery_hashes").default([]).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const verificationChallenges = pgTable("verification_challenges", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionHash: text("session_hash").notNull(),
  action: text("action").notNull(),
  payloadHash: text("payload_hash").notNull(),
  method: text("method").notNull(),
  codeHash: text("code_hash"),
  attempts: integer("attempts").default(0).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [index("verification_challenges_user_created_idx").on(table.userId, table.createdAt)]);

export const securityAudit = pgTable("security_audit", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull(),
  action: text("action").notNull(),
  payloadHash: text("payload_hash").notNull(),
  method: text("method").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const personalEntitlements = pgTable("personal_entitlements", {
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sourceRef: text("source_ref").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, (table) => [primaryKey({ columns: [table.userId, table.sourceRef] })]);

// ==================== PROVIDERS ====================

export const providers = pgTable("providers", {
  id: varchar("id", { length: 12 }).primaryKey(),
  name: text("name").notNull(),
  sku: providerSkuEnum("sku").notNull(),
  description: text("description"),
  brandColor: text("brand_color"),
  // Stable platform slug matching the aeval evalFlow YAML `platform.setup → platform_id`
  // (e.g. "agora", "livekit", "elevenlabs"). Null for generic providers like "Custom".
  // Used to warn when an evalFlow's provider disagrees with its setup YAML.
  platformId: text("platform_id"),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertProviderSchema = createInsertSchema(providers).omit({
  createdAt: true,
  updatedAt: true,
});

export type InsertProvider = z.infer<typeof insertProviderSchema>;
export type Provider = typeof providers.$inferSelect;

// ==================== REGION LOCATIONS ====================

// Admin-managed city definitions. Runtime site IDs append an allocated
// sequence to baseId, for example apac-in-mumbai-01.
export const regionLocations = pgTable("region_locations", {
  id: serial("id").primaryKey(),
  baseId: varchar("base_id", { length: 64 }).notNull().unique(),
  displayName: text("display_name").notNull(),
  city: text("city").notNull(),
  countryCode: varchar("country_code", { length: 2 }).notNull(),
  countryName: text("country_name").notNull(),
  macroRegionCode: varchar("macro_region_code", { length: 16 }).notNull(),
  macroRegionName: text("macro_region_name").notNull(),
  nextSequence: integer("next_sequence").default(1).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  // 'configured' = admin-created; 'detected' = auto-created from agent observation.
  source: varchar("source", { length: 16 }).default("configured").notNull(),
  isMainline: boolean("is_mainline").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  macroRegionIdx: index("region_locations_macro_idx").on(table.macroRegionCode),
  activeIdx: index("region_locations_active_idx").on(table.isActive),
}));

export const insertRegionLocationSchema = createInsertSchema(regionLocations).omit({
  id: true,
  nextSequence: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertRegionLocation = z.infer<typeof insertRegionLocationSchema>;
export type RegionLocation = typeof regionLocations.$inferSelect;

// ==================== PROJECTS ====================

export const projects = pgTable("projects", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  organizationId: integer("organization_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertProjectSchema = createInsertSchema(projects).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertProject = z.infer<typeof insertProjectSchema>;
export type Project = typeof projects.$inferSelect;

// ==================== EVAL_FLOWS ====================

export const evalFlows = pgTable("eval_flows", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  projectId: integer("project_id").references(() => projects.id, { onDelete: "cascade" }),
  providerId: varchar("provider_id", { length: 12 }).notNull().references(() => providers.id),
  organizationId: integer("organization_id"),
  visibility: visibilityEnum("visibility").default("public").notNull(),
  isMainline: boolean("is_mainline").default(false).notNull(),
  trialLimit24Hours: integer("trial_limit_24_hours").default(5).notNull(),
  trialLimit30Days: integer("trial_limit_30_days").default(80).notNull(),
  // Conversation transport (design §3): how the simulated user reaches this
  // evalFlow's agent. Editable on the live row; each job freezes its own copy.
  transport: transportEnum("transport").default("web").notNull(),
  config: jsonb("config").default({}).notNull(),
  // Hand-set by whoever can edit the flow (design "Data model"). Describes the
  // TARGET under test (e.g. line:twilio) — a flow runs on many agents, so
  // vantage-point tags (isp/link) can't live here.
  tags: jsonb("tags").$type<Tag[]>().default([]).notNull(),
  // The number lookup's answer for this flow's dialled number (null = never
  // looked up, or the number is manual-only — a secret, toll-free, or no
  // credentials configured). The owner's hand-set `tags.line` stays theirs;
  // this is kept separate so editing tags never clobbers the lookup's record.
  lineLookup: jsonb("line_lookup").$type<LineLookup>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// tags/lineLookup omitted: drizzle-zod's generic jsonb schema (any[]/Record<string,
// any>) doesn't carry the $type<Tag[]>()/$type<LineLookup>() cast, so including
// them here produces an insert-overload mismatch against the typed column. Both
// start at their DB default (tags '[]', lineLookup null) and are set afterwards
// through their own edit path, same as evalAgents.tags/linkType below.
export const insertEvalFlowSchema = createInsertSchema(evalFlows).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  tags: true,
  lineLookup: true,
});

export type InsertEvalFlow = z.infer<typeof insertEvalFlowSchema>;
export type EvalFlow = typeof evalFlows.$inferSelect;

// ==================== EVAL SETS ====================

export const evalSets = pgTable("eval_sets", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  organizationId: integer("organization_id"),
  visibility: visibilityEnum("visibility").default("public").notNull(),
  isMainline: boolean("is_mainline").default(false).notNull(),
  config: jsonb("config").default({}).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertEvalSetSchema = createInsertSchema(evalSets).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertEvalSet = z.infer<typeof insertEvalSetSchema>;
export type EvalSet = typeof evalSets.$inferSelect;

// ==================== EVAL AGENT TOKENS ====================

export const evalAgentTokens = pgTable("eval_agent_tokens", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  // Nullable: region/siteId are now stamped at mint for public-tier tokens only.
  siteId: varchar("site_id", { length: 64 }),
  // Region baseId (e.g. "na-us-seattle") — the pool an agent serves. Stamped at
  // mint (siteId = region + allocated sequence), backfilled in migration 0034.
  region: varchar("region", { length: 64 }),
  dispatchTier: dispatchTierEnum("dispatch_tier").default("public").notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  // Tokens end by revocation (checked on every agent path); they don't expire.
  isRevoked: boolean("is_revoked").default(false).notNull(),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertEvalAgentTokenSchema = createInsertSchema(evalAgentTokens).omit({
  id: true,
  createdAt: true,
  lastUsedAt: true,
  region: true,
});

export type InsertEvalAgentToken = z.infer<typeof insertEvalAgentTokenSchema>;
export type EvalAgentToken = typeof evalAgentTokens.$inferSelect;

// ==================== EVAL AGENTS ====================

export const evalAgents = pgTable("eval_agents", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  tokenId: integer("token_id").notNull().references(() => evalAgentTokens.id),
  siteId: varchar("site_id", { length: 64 }),
  state: evalAgentStateEnum("state").default("offline").notNull(),
  // Per-process lease issued at registration. Only the current lease holder may
  // heartbeat/claim/complete; a superseded (restarted or duplicate) instance is
  // fenced. Nullable for rows created before this column / by pre-lease daemons.
  currentLeaseId: text("current_lease_id"),
  lastSeenAt: timestamp("last_seen_at"),
  lastJobAt: timestamp("last_job_at"),
  metadata: jsonb("metadata").default({}),
  // Capability declaration from register/heartbeat (e.g. ["phone"]). Claim SQL
  // requires "phone" for phone-transport jobs (design §8). Refreshed each
  // heartbeat — a host that loses its DialF drops the capability, self-healing.
  capabilities: jsonb("capabilities").default([]).notNull(),
  // Core-observed egress IP (register/heartbeat). Layer-2/3 foundation: risk
  // tracking + network-instinct labels derive from this. Core-internal — never
  // expose raw in any public listing; only derived labels get exposed (future).
  observedIp: text("observed_ip"),
  observedIpAt: timestamp("observed_ip_at"),
  // Zero-trust location (non-public agents): Vox-detected region baseId; NULL =
  // Unverified. siteId above is allocated from this region at assignment time.
  region: varchar("region", { length: 64 }),
  locationTrust: varchar("location_trust", { length: 16 }).default("unknown").notNull(),
  locationCheckedAt: timestamp("location_checked_at"),
  // Core-only fence for asynchronous location/access checks, including
  // signal changes that keep the same egress IP. Migration 0064.
  locationCheckGen: bigint("location_check_gen", { mode: "number" }).notNull().default(0),
  // Full detection evidence (city/coords/asn/signals). Core-internal — never
  // exposed on any API, same rule as observedIp.
  locationSource: jsonb("location_source"),
  // Hysteresis: a region CHANGE applies only after the same new observation on
  // 3 consecutive re-detections. Trust drops apply immediately (no pending).
  pendingRegion: varchar("pending_region", { length: 64 }),
  pendingRegionCount: integer("pending_region_count").default(0).notNull(),
  // Hand-set by the agent's operator (the token's owner) — a correction or an
  // extra VANTAGE-POINT tag (e.g. isp:att), on top of whatever is detected.
  tags: jsonb("tags").$type<Tag[]>().default([]).notNull(),
  // Reported by the agent on register/heartbeat, refreshed each beat like
  // `capabilities`. Null = not reported (an older agent, or the host's answer
  // couldn't be detected).
  linkType: varchar("link_type", { length: 16 }),
  // Agent-reported network signals (register/heartbeat `netSignals`,
  // migration 0059): may only push the access classifier AWAY from lastmile
  // (cloudMetadata → datacenter, publicIpOnInterface → unknown — see
  // server/access-class.ts). Persisted (not just passed through on the beat
  // that reported it) because the full location recheck runs only every
  // LOCATION_RECHECK_HOURS — storing the latest value here on every beat
  // means that recheck sees the freshest signal, not a stale one. Each field
  // independently sticky (server/net-signals-update.ts merges); system-
  // written only, never trusted raw from a request body beyond its own
  // boolean fields.
  netSignals: jsonb("net_signals").$type<{ cloudMetadata?: boolean; publicIpOnInterface?: boolean }>(),
  // System-only (migration 0058): written only by Core's location check
  // (server/location.ts → server/access-class.ts), never from a request body.
  // lastmile | datacenter | unknown; null = never checked.
  accessClass: varchar("access_class", { length: 16 }),
  // Classifier version + deciding signals, e.g. "v1: dc-range".
  accessReason: text("access_reason"),
  accessCheckedAt: timestamp("access_checked_at"),
  // IP this classification checked. Core-internal, never returned to clients.
  accessIp: text("access_ip"),
  // System-only: our SIM's carrier slug (phone agents), the reason, and our
  // own number redacted to its last 4 digits — never the full number.
  simCarrier: varchar("sim_carrier", { length: 48 }),
  simReason: text("sim_reason"),
  simNumberRedacted: varchar("sim_number_redacted", { length: 8 }),
  // Keyed hash (HMAC-SHA256, server key) of that full number — "is this the
  // same SIM number?" without storing it. Core-internal. Migration 0060.
  simNumberHash: varchar("sim_number_hash", { length: 64 }),
  // Generation of the latest SIM report (server/sim-carrier.ts): negative =
  // a recompute in flight, positive = settled. Core-internal. Migration 0062.
  simReportGen: integer("sim_report_gen").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  // The no-agent reaper's "an agent for this site was seen recently" lookup
  // (storage.failPendingJobsWithNoAgent). Migration 0043.
  siteLastSeenIdx: index("eval_agents_site_last_seen_idx").on(table.siteId, table.lastSeenAt),
  // Each token's latest agent row (storage.getLatestAgentPerLiveToken — the
  // pending job page's "why it's waiting"). Migration 0055.
  tokenCreatedIdx: index("eval_agents_token_created_idx").on(table.tokenId, table.createdAt.desc()),
}));

// tags omitted for the same reason as evalFlows.tags above (drizzle-zod's
// generic jsonb schema doesn't carry the $type<Tag[]>() cast); it starts at
// its DB default ('[]') and is set afterwards through its own edit path.
// netSignals is the same jsonb-$type situation (no DB default — starts NULL,
// same as "not reported yet"); register/heartbeat set it via
// storage.prepareEvalAgentLocationCheck instead of
// through this insert.
export const insertEvalAgentSchema = createInsertSchema(evalAgents).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastSeenAt: true,
  lastJobAt: true,
  tags: true,
  netSignals: true,
  locationCheckGen: true,
  // System-only — never set through an insert built from input.
  accessClass: true,
  accessReason: true,
  accessCheckedAt: true,
  accessIp: true,
  simCarrier: true,
  simReason: true,
  simNumberRedacted: true,
  simNumberHash: true,
  simReportGen: true,
});

export type InsertEvalAgent = z.infer<typeof insertEvalAgentSchema>;
export type EvalAgent = typeof evalAgents.$inferSelect;

// ==================== NUMBER LOOKUPS ====================

// Per-number cache for the `line` number lookup (design "Number lookup"):
// Core looks up a phone flow's dialled number against Twilio Lookup v2 when
// the flow is saved and whenever the number changes, then reuses the answer
// for 30 days (one paid lookup per number per month) — shared across every
// flow/owner that dials the same number. Keyed by a keyed hash of the E.164
// number (HMAC-SHA256 with a server key — server/number-lookup.ts
// `numberHash`), never the number itself (migration 0061).
export const numberLookups = pgTable("number_lookups", {
  numberHash: varchar("number_hash", { length: 64 }).primaryKey(),
  // The lookup service that answered (e.g. "twilio") — a seam, so a second
  // provider (Telnyx) can be added later without migrating existing rows.
  provider: varchar("provider", { length: 16 }).notNull(),
  // A definitive invalid-number answer, distinct from a valid number with no carrier.
  invalidNumber: boolean("invalid_number").default(false).notNull(),
  carrierName: text("carrier_name"),
  lineType: varchar("line_type", { length: 32 }),
  // The mapped `line` tag value (shared/tags.ts `lineFromCarrier`); null when
  // the provider returned no carrier (e.g. toll-free) — stays manual-only.
  value: varchar("value", { length: 48 }),
  // Mobile country / network code of the number (Twilio
  // line_type_intelligence), matched against a SIM operator's codes.
  mcc: varchar("mcc", { length: 3 }),
  mnc: varchar("mnc", { length: 3 }),
  lookedUpAt: timestamp("looked_up_at").defaultNow().notNull(),
});

export const insertNumberLookupSchema = createInsertSchema(numberLookups);

export type InsertNumberLookup = z.infer<typeof insertNumberLookupSchema>;
export type NumberLookup = typeof numberLookups.$inferSelect;

// Durable spending caps on paid number lookups (server/paid-lookup-budget.ts):
// one counter per (scope, subject, UTC calendar day). scope: global |
// flow-user | sim-agent | sim-user; subject: 'all' / a user id / an agent id.
export const paidLookupUsage = pgTable("paid_lookup_usage", {
  scope: varchar("scope", { length: 16 }).notNull(),
  subject: varchar("subject", { length: 64 }).notNull(),
  day: date("day", { mode: "string" }).notNull(),
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.scope, t.subject, t.day] })]);

// ==================== EVAL SCHEDULES ====================

export const evalSchedules = pgTable("eval_schedules", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  // Nullable + SET NULL: a schedule survives deletion of its evalFlow/eval-set
  // (it's then skipped by the scheduler). Avoids a FK error when either is deleted.
  evalFlowId: integer("eval_flow_id").references(() => evalFlows.id, { onDelete: "set null" }),
  evalSetId: integer("eval_set_id").references(() => evalSets.id, { onDelete: "set null" }),
  // Pool the schedule dispatches into: region baseId + tier (spec §4/§5).
  region: varchar("region", { length: 64 }).notNull(),
  targetTier: dispatchTierEnum("target_tier").default("public").notNull(),
  scheduleType: scheduleTypeEnum("schedule_type").default("once").notNull(),
  cronExpression: varchar("cron_expression", { length: 100 }), // e.g., "0 * * * *" for hourly
  timezone: varchar("timezone", { length: 50 }).default("UTC").notNull(),
  isEnabled: boolean("is_enabled").default(true).notNull(),
  nextRunAt: timestamp("next_run_at"),
  lastRunAt: timestamp("last_run_at"),
  // Lifecycle expiry (90-day default). Past this, the scheduler stops firing and
  // the UI shows the schedule as inactive/expired until the owner Extends it.
  // Kept separate from is_enabled (the user's pause toggle) so Extend resumes
  // without re-enabling. Nullable = never expires (legacy rows before backfill).
  expiresAt: timestamp("expires_at"),
  runCount: integer("run_count").default(0).notNull(),
  maxRuns: integer("max_runs"), // null = unlimited for recurring
  createdBy: integer("created_by").notNull().references(() => users.id),
  organizationId: integer("organization_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  enabledNextRunIdx: index("eval_schedules_enabled_next_run_idx").on(table.isEnabled, table.nextRunAt),
}));

export const insertEvalScheduleSchema = createInsertSchema(evalSchedules).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastRunAt: true,
  runCount: true,
});

export type InsertEvalSchedule = z.infer<typeof insertEvalScheduleSchema>;
export type EvalSchedule = typeof evalSchedules.$inferSelect;

// ==================== EVAL JOBS ====================

// The fields of a `restful.request` Setup step (design 2026-09-21 §5,
// unified-steps 2026-09-25 §1: it lives in the evalFlow's stepsPrefix, minus
// the `type`/`description` keys). Template placeholders (${secrets.NAME},
// ${phoneNumber}) are resolved by Core at execution time from the FROZEN job
// snapshot, addressed by step index — never validated/resolved here (shape only).
export type RestfulTrigger = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  expectStatus?: number[];
  timeoutMs?: number;
};

// Immutable snapshot of the evalFlow + eval-set (+ provider + creator plan) captured
// on each job at run time. Everything downstream — provenance display, provider
// attribution, and metric tiering — reads this instead of the live rows, so editing
// or deleting an evalFlow/eval-set never rewrites a past job's history.
export type JobSnapshot = {
  provider: { id: string; name: string; platformId: string | null } | null;
  evalFlow: {
    name: string; config: unknown; visibility: string; isMainline: boolean; ownerId: number; organizationId: number | null;
    // The flow's hand-set tags and number-lookup answer, frozen at job
    // creation (design "Freezing at claim" / "Data model") — editing the
    // flow's tags afterwards never changes a past job's snapshot. Optional so
    // snapshots built before this field stay valid; treat missing as [] / null.
    tags?: Tag[];
    lineLookup?: LineLookup | null;
  } | null;
  evalSet: {
    name: string; config: unknown; visibility: string; isMainline: boolean; ownerId: number;
    // Optional for snapshots created before credential-trial admission checks.
    organizationId?: number | null;
  } | null;
  creatorPlan: string | null;
  // Conversation transport frozen at creation (design 2026-09-21 §3). Absent on
  // pre-existing snapshots ⇒ treat as "web".
  transport?: "web" | "phone";
  // The due time consumed by the scheduler and any cron slots it skipped
  // while catching up. Null marks a manual run launched from a schedule.
  scheduledRun?: { dueAt: string; skipped?: { cron: string; through: string } } | null;
  // Dispatch/claim backstop for jobs whose frozen configs reference credentials.
  requiresCredentials?: boolean;
  // Opaque marketplace settlement handle stashed by Core after a paid `shared`
  // dispatch (see the shared-agents plugin). Core never inspects it; the plugin
  // reads it back in settle(). TS-only — `snapshot` is a jsonb column.
  settlementContext?: unknown;
  // the IMMUTABLE session-injection stamp. Present iff the evalFlow
  // needed a Core-minted login session at dispatch time. The /session endpoint
  // derives BOTH the session need and the credential-trust gate from this (and
  // from evalFlow.ownerId/organizationId) — never from the live evalFlow, which
  // the owner can edit after dispatch (TOCTOU).
  sessionInjection?: { platformId: string; emailSecret: string; passwordSecret: string };
  // True iff the credential owner recorded informed session-exposure consent. The
  // session serve gate requires this before handing a bundle to a targeted
  // shared (stranger's) agent.
  credentialConsent?: boolean;
  // Legacy audit metadata only. It never authorizes Runtime delivery to Shared.
  runtimeSecretConsent?: boolean;
  // Core-only admission stamp. Backed by durable usage; never accepted from a client.
  credentialTrial?: { scopeKey: string; callerId: number };
  // Tools → Analyze (design 2026-09-30): present iff kind = 'analyze'. The
  // uploaded recording, in the uploader's own bucket, and where they said it
  // was made.
  analyze?: AnalyzeSnapshot;
  // True iff the uploader acknowledged that the marketplace agent they paid
  // for — a stranger's — receives the recording (paid analyses only).
  recordingConsent?: boolean;
};

export type AnalyzeSnapshot = {
  fileName: string;
  s3Key: string;
  sha256: string;
  sizeBytes: number;
  durationSec: number;
  recordingRegion: string;
  // Where the file was stored (never credentials). The user can change their
  // storage later; reads and deletes must know the file isn't there.
  storage?: { endpoint: string; bucket: string };
};

export const evalJobs = pgTable("eval_jobs", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").references(() => evalSchedules.id, { onDelete: "set null" }),
  // How the job was created: 1 = scheduled, 2 = manual. Recorded at creation so
  // the origin survives schedule deletion (which nulls schedule_id). Nullable for
  // rows created before this column — the API falls back to schedule_id then.
  triggerType: integer("trigger_type"),
  // Nullable + SET NULL: a job (and its results) survives deletion of its evalFlow
  // or eval-set — provenance/tiering come from `snapshot`, not these live FKs.
  evalFlowId: integer("eval_flow_id").references(() => evalFlows.id, { onDelete: "set null" }),
  evalSetId: integer("eval_set_id").references(() => evalSets.id, { onDelete: "set null" }),
  targetTokenId: integer("target_token_id").references(() => evalAgentTokens.id, { onDelete: "set null" }),
  // Pooled targeting: (targetRegion, targetTier) — "any agent of this tier in
  // this region". Exactly one of targetTokenId / (targetRegion+targetTier) is
  // set on new rows; legacy rows have siteId set and all three null.
  targetRegion: varchar("target_region", { length: 64 }),
  targetTier: dispatchTierEnum("target_tier"),
  evalAgentId: integer("eval_agent_id").references(() => evalAgents.id),
  createdBy: integer("created_by").references(() => users.id),
  // frozen at creation from the seam (design §11 R2) — the claim SQL reads THIS, never users.organization_id.
  // No FK: org ids are opaque integers in Core (a plugin provider may own the org table).
  creatorOrgId: integer("creator_org_id"),
  // Frozen at creation from the evalFlow (same pattern as creator_org_id): the
  // claim SQL gates phone jobs on THIS, never the live evalFlow row.
  transport: transportEnum("transport").default("web").notNull(),
  // Concrete site that ran (or will run) the job. Pooled jobs are born null;
  // the claiming agent stamps it atomically inside claimEvalJob.
  siteId: varchar("site_id", { length: 64 }),
  status: evalJobStatusEnum("status").default("pending").notNull(),
  priority: integer("priority").default(0).notNull(),
  retryCount: integer("retry_count").default(0).notNull(),
  maxRetries: integer("max_retries").default(3).notNull(),
  // No-agent requeues (#82), limited by maxRetries but counted apart from
  // retryCount: waiting for an agent must not use up crash recovery.
  unclaimedCount: integer("unclaimed_count").default(0).notNull(),
  // 'eval' = a run of an eval flow; 'analyze' = an uploaded recording analyzed
  // by Tools → Analyze. Analyze jobs are kept out of the Eval Jobs lists and
  // the public boards, and have their own claim rule.
  kind: varchar("kind", { length: 16 }).$type<"eval" | "analyze">().default("eval").notNull(),
  // Tools → Analyze: when the uploader deleted it. The row stays so the daily
  // upload cap still counts it; its result and recording are gone.
  deletedAt: timestamp("deleted_at"),
  config: jsonb("config").default({}).notNull(),
  // Immutable run-time snapshot (see JobSnapshot). Nullable for rows created before
  // this column; backfilled from live tables by migration 0016.
  snapshot: jsonb("snapshot").$type<JobSnapshot>(),
  // Agent-token dispatch tier captured when the job is claimed (the one tier input
  // not known at creation). Feeds the frozen mainline/community classification.
  tokenDispatchTier: text("token_dispatch_tier"),
  // Frozen at claim alongside token_dispatch_tier: the claiming agent's
  // location trust ('trusted' for public/configured agents). NULL = pre-feature
  // row (grandfathered by the community gate).
  locationTrust: varchar("location_trust", { length: 16 }),
  // Frozen at claim (design "Freezing at claim"): flow tags, agent tags, and
  // detected isp/link/line — each tag source kept, so a board's effective-
  // value rule can change later without rewriting history (shared/tags.ts
  // `effectiveTags`). Null for jobs claimed before this release (untagged).
  tags: jsonb("tags").$type<JobTag[]>(),
  networkChanged: boolean("network_changed").notNull().default(false),
  networkMonitoring: varchar("network_monitoring", { length: 16 }).$type<NetworkMonitoring>().notNull().default("unknown"),
  networkChangeCount: integer("network_change_count").notNull().default(0),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  // Set once marketplace.settle() has resolved for this (terminal) job: its
  // settlement needs nothing more, so the reap-settle sweep skips it (#97).
  // Opaque to Core — the plugin decides settlement; this only records that
  // Core's call returned. Migration 0044.
  settlementDoneAt: timestamp("settlement_done_at"),
  error: text("error"),
  // Set when someone cancelled the job while it was pending (status stays
  // 'failed', so reapers, metrics and settlement treat it as before); the
  // console shows it as Cancelled. A Core user id, compared as an opaque
  // integer — no FK, like the other user-id columns since Release A. Migration 0056.
  cancelledBy: integer("cancelled_by"),
  cancelledAt: timestamp("cancelled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  statusSiteIdx: index("eval_jobs_status_site_idx").on(table.status, table.siteId),
  evalAgentIdx: index("eval_jobs_eval_agent_idx").on(table.evalAgentId),
  scheduleIdx: index("eval_jobs_schedule_idx").on(table.scheduleId),
  createdAtIdx: index("eval_jobs_created_at_idx").on(table.createdAt),
  strictNetworkIdx: index("eval_jobs_strict_network_idx").on(table.id)
    .where(sql`network_monitoring = 'complete' AND network_changed = false`),
  // Serves the shared-dispatch reap-settle sweep (storage.getReapableSharedJobs):
  // targeted terminal jobs, ordered oldest-first so a backlog drains toward the
  // 26h leak-reaper before aging out (GitHub #90 / #7). A plain btree serves both
  // scan directions, so the ordering change needs no index change. Partial so it
  // stays tiny — only paid targeted dispatches qualify (review M4). Migration 0025.
  reapableSharedIdx: index("eval_jobs_reapable_shared_idx")
    .on(table.completedAt)
    .where(sql`target_token_id IS NOT NULL AND status IN ('completed','failed')`),
}));

export const insertEvalJobSchema = createInsertSchema(evalJobs).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  startedAt: true,
  completedAt: true,
  networkChanged: true,
  networkMonitoring: true,
  networkChangeCount: true,
});

export type InsertEvalJob = z.infer<typeof insertEvalJobSchema>;
export type EvalJob = typeof evalJobs.$inferSelect;

export const evalJobNetworkState = pgTable("eval_job_network_state", {
  jobId: integer("job_id").primaryKey().references(() => evalJobs.id, { onDelete: "cascade" }),
  agentId: integer("agent_id").notNull(),
  leaseId: text("lease_id"),
  startedAt: timestamp("started_at").notNull(),
  observedIp: text("observed_ip"),
  linkType: varchar("link_type", { length: 16 }),
  firstSeq: bigint("first_seq", { mode: "number" }),
  lastSeq: bigint("last_seq", { mode: "number" }),
  monitoringGap: boolean("monitoring_gap").notNull().default(false),
  finalized: boolean("finalized").notNull().default(false),
  resources: jsonb("resources").$type<HostResourceSummary>(),
});

export const evalJobNetworkEvents = pgTable("eval_job_network_events", {
  id: serial("id").primaryKey(),
  jobId: integer("job_id").notNull().references(() => evalJobs.id, { onDelete: "cascade" }),
  agentId: integer("agent_id").notNull(),
  leaseId: text("lease_id"),
  startedAt: timestamp("started_at").notNull(),
  seq: bigint("seq", { mode: "number" }),
  event: varchar("event", { length: 32 }).notNull(),
  source: varchar("source", { length: 8 }).notNull(),
  occurredAt: timestamp("occurred_at").notNull(),
  offsetMs: integer("offset_ms").notNull(),
  tags: jsonb("tags").$type<NetworkEventTags>().notNull(),
  changed: jsonb("changed").$type<string[]>().notNull().default([]),
  data: jsonb("data").$type<HostResourceEventData>(),
}, (table) => ({
  eventIdentityIdx: uniqueIndex("eval_job_network_events_identity_idx").on(table.jobId, table.agentId, table.leaseId, table.startedAt, table.source, table.seq),
  historyIdx: index("eval_job_network_events_history_idx").on(table.jobId, table.startedAt, table.id),
}));

// ==================== EVAL RESULTS ====================

export const evalResults = pgTable("eval_results", {
  id: serial("id").primaryKey(),
  evalJobId: integer("eval_job_id").notNull().references(() => evalJobs.id, { onDelete: "cascade" }),
  providerId: varchar("provider_id", { length: 12 }).notNull().references(() => providers.id),
  // Nullable: NULL = ran without a verified region → the My Evals "Unverified" bucket.
  siteId: varchar("site_id", { length: 64 }),
  // Latency columns are nullable: null = NA (not measurable). When the target
  // agent doesn't respond, aeval produces no turn-level latency, so these are
  // NULL rather than 0 — a 0 ms "response" would rank a dead agent as fastest
  // and poison latency averages. Response rate carries the real signal (0%).
  responseLatencyMedian: integer("response_latency_median"),
  responseLatencySd: real("response_latency_sd"),
  interruptLatencyMedian: integer("interrupt_latency_median"),
  interruptLatencySd: real("interrupt_latency_sd"),
  responseLatencyP95: integer("response_latency_p95"),
  interruptLatencyP95: integer("interrupt_latency_p95"),
  // Cross-chunk rates (0..1); null when sample counts were unknown or no case
  // of that kind ran. false_interrupt_rate: lower is better.
  responseRate: real("response_rate"),
  interruptRate: real("interrupt_rate"),
  falseInterruptRate: real("false_interrupt_rate"),
  // Turn Success Rate (0..1): opportunity-weighted composite of the three rates
  // above (responded / stopped-on-interrupt / no-false-barge). Includes
  // no-response turns as failures, so it stays meaningful under network
  // impairment where latency is NA. null when no evaluable turns.
  turnSuccessRate: real("turn_success_rate"),
  // Phone-transport call metadata (design §7): {callId, disposition, answeredAfterMs,
  // durationMs, fromRedacted, sim}. NULL for web results.
  callMetadata: jsonb("call_metadata"),
  // Tools → Analyze only: the region the uploader said the recording was made
  // in (a region location base id). site_id stays NULL for these results.
  recordingRegion: varchar("recording_region", { length: 64 }),
  networkResilience: integer("network_resilience"),
  naturalness: real("naturalness"),
  noiseReduction: integer("noise_reduction"),
  rawData: jsonb("raw_data").default({}),
  artifactStatus: varchar("artifact_status", { length: 20 }).default("pending"),
  artifactUrl: text("artifact_url"),
  artifactFiles: jsonb("artifact_files"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  providerSiteIdx: index("eval_results_provider_site_idx").on(table.providerId, table.siteId),
  createdAtIdx: index("eval_results_created_at_idx").on(table.createdAt),
}));

export const insertEvalResultSchema = createInsertSchema(evalResults).omit({
  id: true,
  createdAt: true,
});

export type InsertEvalResult = z.infer<typeof insertEvalResultSchema>;
export type EvalResult = typeof evalResults.$inferSelect;

export const postEvalWorkers = pgTable("post_eval_workers", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 80 }).notNull(),
  tokenHash: text("token_hash").unique(),
  enabled: boolean("enabled").notNull().default(true),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  // What the worker last told Core about its scorer (Sonda): "ok" or
  // "unavailable" with a bounded reason and since when; null until it reports.
  // Read only while last_seen_at is recent (migration 0076).
  scorerStatus: varchar("scorer_status", { length: 16 }),
  scorerReason: text("scorer_reason"),
  scorerSince: timestamp("scorer_since", { withTimezone: true }),
});

export const evalVoiceJobs = pgTable("eval_voice_jobs", {
  evalResultId: integer("eval_result_id").primaryKey().references(() => evalResults.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("queued"),
  inputs: jsonb("inputs").notNull(),
  workerId: integer("worker_id").references(() => postEvalWorkers.id),
  leaseId: uuid("lease_id"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
  result: jsonb("result"),
  // Worker releases (infrastructure failures, no attempt spent) since the job
  // was queued or last retried; VOICE_MAX_RELEASES of them fail it (#306).
  releases: integer("releases").notNull().default(0),
  lastReleaseReason: varchar("last_release_reason", { length: 40 }),
  lastReleasedAt: timestamp("last_released_at", { withTimezone: true }),
}, (table) => ({
  queueIdx: index("eval_voice_jobs_queue_idx").on(table.availableAt, table.evalResultId)
    .where(sql`${table.status} IN ('queued', 'running')`),
  workerIdx: index("eval_voice_jobs_worker_idx").on(table.workerId).where(sql`${table.workerId} IS NOT NULL`),
  statusCheck: check("eval_voice_jobs_status_check", sql`${table.status} IN ('queued', 'running', 'completed', 'failed')`),
}));

// ==================== USER STORAGE CONFIG ====================

export const userStorageConfig = pgTable("user_storage_config", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id).unique(),
  s3Endpoint: text("s3_endpoint").notNull(),
  s3Bucket: text("s3_bucket").notNull(),
  s3Region: varchar("s3_region", { length: 50 }).default("auto").notNull(),
  s3AccessKeyId: text("s3_access_key_id").notNull(),
  s3SecretAccessKey: text("s3_secret_access_key").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertUserStorageConfigSchema = createInsertSchema(userStorageConfig).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertUserStorageConfig = z.infer<typeof insertUserStorageConfigSchema>;
export type UserStorageConfig = typeof userStorageConfig.$inferSelect;

// ==================== ORG SECRETS ====================

export const orgSecrets = pgTable("org_secrets", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull().references(() => organizations.id),
  name: text("name").notNull(),
  encryptedValue: text("encrypted_value").notNull(),
  // brokered rows (broker_type != null) are Core-only: structurally excluded from
  // the job-secrets path (getSecretsForJob) so username/password never reach an
  // eval agent, any tier.
  brokerType: text("broker_type"),
  // Legacy metadata retained for compatibility; not a dispatch authorization.
  isTestAccount: boolean("is_test_account").default(false).notNull(),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  orgNameIdx: index("org_secrets_org_name_idx").on(table.organizationId, table.name),
}));

export type OrgSecret = typeof orgSecrets.$inferSelect;

// ==================== API KEYS ====================

export const apiKeys = pgTable("api_keys", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  keyPrefix: varchar("key_prefix", { length: 16 }).notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  usageCount: integer("usage_count").default(0).notNull(),
  lastUsedAt: timestamp("last_used_at"),
  expiresAt: timestamp("expires_at"),
  isRevoked: boolean("is_revoked").default(false).notNull(),
  revokedAt: timestamp("revoked_at"),
  // Soft-delete: rows are never hard-deleted (critical for future auditing).
  isDeleted: boolean("is_deleted").default(false).notNull(),
  deletedAt: timestamp("deleted_at"),
  // Lightweight operation tracking (full audit log is a future system).
  lastOperation: text("last_operation"),
  lastOperationAt: timestamp("last_operation_at"),
  lastOperationBy: integer("last_operation_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertApiKeySchema = createInsertSchema(apiKeys).omit({
  id: true,
  createdAt: true,
  usageCount: true,
  lastUsedAt: true,
  revokedAt: true,
  isDeleted: true,
  deletedAt: true,
  lastOperation: true,
  lastOperationAt: true,
  lastOperationBy: true,
});

export type InsertApiKey = z.infer<typeof insertApiKeySchema>;
export type ApiKey = typeof apiKeys.$inferSelect;

// ==================== PRICING CONFIG ====================

export const pricingConfig = pgTable("pricing_config", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  pricePerSeat: integer("price_per_seat").notNull(),
  minSeats: integer("min_seats").default(1).notNull(),
  maxSeats: integer("max_seats").default(9999).notNull(),
  discountPercent: integer("discount_percent").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertPricingConfigSchema = createInsertSchema(pricingConfig).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertPricingConfig = z.infer<typeof insertPricingConfigSchema>;
export type PricingConfig = typeof pricingConfig.$inferSelect;

// ==================== PAYMENT METHODS ====================

export const paymentMethods = pgTable("payment_methods", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  organizationId: integer("organization_id"),
  provider: text("provider").default("stripe").notNull(),
  stripeCustomerId: text("stripe_customer_id"),
  stripePaymentMethodId: text("stripe_payment_method_id"),
  isDefault: boolean("is_default").default(false).notNull(),
  lastFour: varchar("last_four", { length: 4 }),
  expiryMonth: integer("expiry_month"),
  expiryYear: integer("expiry_year"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertPaymentMethodSchema = createInsertSchema(paymentMethods).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertPaymentMethod = z.infer<typeof insertPaymentMethodSchema>;
export type PaymentMethod = typeof paymentMethods.$inferSelect;

// ==================== PAYMENT HISTORIES ====================

export const paymentHistories = pgTable("payment_histories", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  organizationId: integer("organization_id"),
  amount: integer("amount").notNull(),
  currency: varchar("currency", { length: 3 }).default("USD").notNull(),
  status: text("status").notNull(),
  description: text("description"),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  stripeInvoiceId: text("stripe_invoice_id"),
  metadata: jsonb("metadata").default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertPaymentHistorySchema = createInsertSchema(paymentHistories).omit({
  id: true,
  createdAt: true,
});

export type InsertPaymentHistory = z.infer<typeof insertPaymentHistorySchema>;
export type PaymentHistory = typeof paymentHistories.$inferSelect;

// ==================== ORGANIZATION SEATS ====================

export const organizationSeats = pgTable("organization_seats", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  totalSeats: integer("total_seats").default(0).notNull(),
  usedSeats: integer("used_seats").default(0).notNull(),
  pricePerSeat: integer("price_per_seat").default(600).notNull(),
  discountPercent: integer("discount_percent").default(0).notNull(),
  billingCycleStart: timestamp("billing_cycle_start"),
  billingCycleEnd: timestamp("billing_cycle_end"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertOrganizationSeatSchema = createInsertSchema(organizationSeats).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertOrganizationSeat = z.infer<typeof insertOrganizationSeatSchema>;
export type OrganizationSeat = typeof organizationSeats.$inferSelect;

// ==================== ACTIVATION TOKENS ====================

export const activationTokens = pgTable("activation_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ActivationToken = typeof activationTokens.$inferSelect;

// ==================== INVITE TOKENS ====================

export const inviteTokens = pgTable("invite_tokens", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
  plan: userPlanEnum("plan").default("basic").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  organizationId: integer("organization_id"),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: integer("created_by").references(() => users.id),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type InviteToken = typeof inviteTokens.$inferSelect;

// ==================== SYSTEM CONFIG ====================

export const systemConfig = pgTable("system_config", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
});

export const insertSystemConfigSchema = createInsertSchema(systemConfig).omit({
  id: true,
});

export type InsertSystemConfig = z.infer<typeof insertSystemConfigSchema>;
export type SystemConfig = typeof systemConfig.$inferSelect;

export const credentialTrialPolicies = pgTable("credential_trial_policies", {
  scopeKey: text("scope_key").primaryKey(),
  enabled: boolean("enabled").default(false).notNull(),
  maxRuns30Days: integer("max_runs_30_days").default(0).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [check("credential_trial_policies_max_runs_30_days_check", sql`${t.maxRuns30Days} BETWEEN 0 AND 10000`)]);

export const credentialTrialUsage = pgTable("credential_trial_usage", {
  id: serial("id").primaryKey(),
  scopeKey: text("scope_key").notNull(),
  callerId: integer("caller_id").notNull(),
  requestKey: text("request_key").notNull(),
  evalFlowId: integer("eval_flow_id").references(() => evalFlows.id, { onDelete: "set null" }),
  jobId: integer("job_id").unique().references(() => evalJobs.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("credential_trial_usage_scope_time_idx").on(t.scopeKey, t.createdAt),
  index("credential_trial_usage_caller_time_idx").on(t.evalFlowId, t.callerId, t.createdAt),
  uniqueIndex("credential_trial_usage_request_idx").on(t.callerId, t.requestKey),
]);

// ==================== FUND RETURN REQUESTS ====================

export const fundReturnRequests = pgTable("fund_return_requests", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  amount: integer("amount").notNull(),
  reason: text("reason"),
  status: text("status").default("pending").notNull(),
  reviewedBy: integer("reviewed_by").references(() => users.id),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertFundReturnRequestSchema = createInsertSchema(fundReturnRequests).omit({
  id: true,
  createdAt: true,
  reviewedAt: true,
});

export type InsertFundReturnRequest = z.infer<typeof insertFundReturnRequestSchema>;
export type FundReturnRequest = typeof fundReturnRequests.$inferSelect;

// ==================== SECRETS ====================

export const secrets = pgTable("secrets", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  name: text("name").notNull(),
  encryptedValue: text("encrypted_value").notNull(),
  // brokered rows (broker_type != null) are Core-only: structurally excluded from
  // the job-secrets path (getSecretsForJob) so username/password never reach an
  // eval agent, any tier.
  brokerType: text("broker_type"),
  // Legacy metadata retained for compatibility; not a dispatch authorization.
  isTestAccount: boolean("is_test_account").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  userNameIdx: uniqueIndex("secrets_user_name_idx").on(table.userId, table.name),
}));

export const insertSecretSchema = createInsertSchema(secrets).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertSecret = z.infer<typeof insertSecretSchema>;
export type Secret = typeof secrets.$inferSelect;

// ==================== BROKER REGISTRY ====================
// Dynamic broker registry (mirrors evalAgentTokens/evalAgents). Brokers
// register with a token, then Core dispatches mint requests to a live broker by
// (broker_type, state).

export const brokerRegistrationTokens = pgTable("broker_registration_tokens", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  // A registration token is type-agnostic — it only authorizes a broker to
  // register. The broker declares its own brokerType at register time, which is
  // what lands on the `brokers` row (the routing key).
  createdBy: integer("created_by").notNull().references(() => users.id),
  isRevoked: boolean("is_revoked").notNull().default(false),
  expiresAt: timestamp("expires_at"),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const brokers = pgTable("brokers", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  tokenId: integer("token_id").notNull().references(() => brokerRegistrationTokens.id),
  brokerType: text("broker_type").notNull(),
  url: text("url").notNull(),
  state: brokerStateEnum("state").notNull().default("offline"),
  currentLeaseId: text("current_lease_id"),
  lastSeenAt: timestamp("last_seen_at"),
  observedIp: text("observed_ip"),
  observedIpAt: timestamp("observed_ip_at"),
  // #129: Core's last probe of `url` (GET /health). Heartbeats only prove
  // broker→Core; mints need Core→broker. Error null + checkedAt set = reachable.
  reachabilityCheckedAt: timestamp("reachability_checked_at"),
  reachabilityError: text("reachability_error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  typeStateIdx: index("brokers_type_state_idx").on(table.brokerType, table.state),
}));

export const insertBrokerRegistrationTokenSchema = createInsertSchema(brokerRegistrationTokens).omit({
  id: true, createdAt: true, lastUsedAt: true,
});
export type InsertBrokerRegistrationToken = z.infer<typeof insertBrokerRegistrationTokenSchema>;
export type BrokerRegistrationToken = typeof brokerRegistrationTokens.$inferSelect;

export const browserViewerGrants = pgTable("browser_viewer_grants", {
  id: uuid("id").primaryKey(), userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  jobId: integer("job_id").notNull().references(() => evalJobs.id, { onDelete: "cascade" }),
  targetKey: text("target_key").notNull(), target: jsonb("target").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("browser_viewer_grants_expiry_idx").on(table.expiresAt), index("browser_viewer_grants_target_idx").on(table.targetKey)]);

export const insertBrokerSchema = createInsertSchema(brokers).omit({
  id: true, createdAt: true, updatedAt: true,
});
export type InsertBroker = z.infer<typeof insertBrokerSchema>;
export type Broker = typeof brokers.$inferSelect;

// ==================== WEB SESSIONS ====================
// Core-minted login sessions (Playwright storageState), cached per owner scope
// (user XOR org) + platform. The broker sidecar mints; agents only ever see the
// decrypted storageState via GET /api/eval-agent/jobs/:id/session.

export const webSessions = pgTable("web_sessions", {
  id: serial("id").primaryKey(),
  // Exactly one of userId/organizationId is set — mirrors secrets ownership.
  // Enforced at the DB level by CHECK web_sessions_scope_xor_ck
  // (num_nonnulls(user_id, organization_id) = 1), added in migration 0026 —
  // a row violating this falls outside both partial unique indexes below,
  // which would silently disable the single-flight mint claim.
  userId: integer("user_id").references(() => users.id),
  organizationId: integer("organization_id"),
  platformId: text("platform_id").notNull(),
  // Identity of the login credential PAIR that minted this session, so two
  // accounts on the same platform under the same owner scope never share a
  // cached bundle — a sha256 of the two login-secret NAMES (see
  // credentialKeyFor in auth-session.ts). Without it, an attested
  // test-account evalFlow could be served a non-attested prod-account session
  // minted from a different secret pair, defeating the shared-tier attestation
  // gate.
  credentialKey: text("credential_key").notNull(),
  status: webSessionStatusEnum("status").notNull(),
  encryptedStorageState: text("encrypted_storage_state"),
  mintedAt: timestamp("minted_at"),
  expiresAt: timestamp("expires_at"),
  lastError: text("last_error"),
  // Stale-mint recovery: a 'minting' row older than the mint timeout is reclaimable.
  mintStartedAt: timestamp("mint_started_at"),
  mintBrokerId: integer("mint_broker_id"),
  mintOperationId: text("mint_operation_id"),
  mintDeadlineAt: timestamp("mint_deadline_at"),
  accountSessionKey: text("account_session_key"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  userPlatformIdx: uniqueIndex("web_sessions_user_platform_idx")
    .on(table.userId, table.platformId, table.credentialKey).where(sql`organization_id IS NULL`),
  orgPlatformIdx: uniqueIndex("web_sessions_org_platform_idx")
    .on(table.organizationId, table.platformId, table.credentialKey).where(sql`user_id IS NULL`),
  // Mirror migration 0026's CHECK in the schema so db:push (local dev) emits it
  // too — a both/neither-scope row falls outside both partial unique indexes
  // above, silently disabling the single-flight mint claim.
  scopeXorCk: check("web_sessions_scope_xor_ck", sql`num_nonnulls(user_id, organization_id) = 1`),
}));

export type WebSession = typeof webSessions.$inferSelect;

// Canonical encrypted account states. web_sessions retains broker mint status,
// but cannot independently overwrite a checkpoint-managed state.
export const accountSessions = pgTable("account_sessions", {
  sessionKey: text("session_key").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
  organizationId: integer("organization_id"),
  source: text("source").notNull(),
  platformId: text("platform_id").notNull(),
  tenantKey: text("tenant_key").notNull(),
  credentialRevision: text("credential_revision").notNull(),
  generation: integer("generation").notNull().default(0),
  refreshOwner: text("refresh_owner"),
  refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }),
  lastSequence: bigint("last_sequence", { mode: "number" }).notNull().default(0),
  encryptedStorageState: text("encrypted_storage_state"),
  storageFormat: text("storage_format"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("account_sessions_updated_at_idx").on(t.updatedAt),
  check("account_sessions_scope_ck", sql`num_nonnulls(${t.userId}, ${t.organizationId}) = 1`),
  check("account_sessions_source_ck", sql`${t.source} IN ('runtime', 'brokered')`),
  check("account_sessions_generation_ck", sql`${t.generation} >= 0 AND ${t.lastSequence} BETWEEN 0 AND 9999999999`),
  check("account_sessions_refresh_ck", sql`(${t.refreshOwner} IS NULL) = (${t.refreshExpiresAt} IS NULL)`),
  check("account_sessions_state_ck", sql`(${t.encryptedStorageState} IS NULL) = (${t.storageFormat} IS NULL)`),
]);

export const accountSessionCheckpoints = pgTable("account_session_checkpoints", {
  sessionKey: text("session_key").notNull().references(() => accountSessions.sessionKey, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  checkpointId: text("checkpoint_id").notNull(),
  executionKey: text("execution_key").notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  contentHash: text("content_hash").notNull(),
  committedAt: timestamp("committed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("account_session_checkpoints_committed_at_idx").on(t.committedAt),
  primaryKey({ columns: [t.sessionKey, t.generation, t.checkpointId] }),
  uniqueIndex("account_session_checkpoints_sequence_idx").on(t.sessionKey, t.generation, t.sequence),
  check("account_session_checkpoints_sequence_ck", sql`${t.generation} > 0 AND ${t.sequence} BETWEEN 1 AND 9999999999`),
]);

// ==================== CLASH AGENT PROFILES ====================

export const clashAgentProfiles = pgTable("clash_agent_profiles", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  providerId: varchar("provider_id", { length: 12 }).references(() => providers.id),
  agentUrl: text("agent_url").notNull(),
  setupSteps: jsonb("setup_steps").default([]).notNull(),
  visibility: visibilityEnum("visibility").default("private").notNull(),
  adapterType: text("adapter_type").default("browser").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertClashAgentProfileSchema = createInsertSchema(clashAgentProfiles).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertClashAgentProfile = z.infer<typeof insertClashAgentProfileSchema>;
export type ClashAgentProfile = typeof clashAgentProfiles.$inferSelect;

// ==================== CLASH EVENTS ====================

export const clashEvents = pgTable("clash_events", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  createdBy: integer("created_by").notNull().references(() => users.id),
  siteId: varchar("site_id", { length: 64 }).notNull(),
  status: clashEventStatusEnum("status").default("upcoming").notNull(),
  visibility: visibilityEnum("visibility").default("public").notNull(),
  scheduledAt: timestamp("scheduled_at"),
  agoraChannelName: text("agora_channel_name"),
  moderatorAgentId: text("moderator_agent_id"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  statusIdx: index("clash_events_status_idx").on(table.status),
}));

export const insertClashEventSchema = createInsertSchema(clashEvents).omit({
  id: true, createdAt: true, startedAt: true, completedAt: true,
});
export type InsertClashEvent = z.infer<typeof insertClashEventSchema>;
export type ClashEvent = typeof clashEvents.$inferSelect;

// ==================== CLASH MATCHES ====================

export const clashMatches = pgTable("clash_matches", {
  id: serial("id").primaryKey(),
  eventId: integer("event_id").notNull().references(() => clashEvents.id, { onDelete: "cascade" }),
  matchOrder: integer("match_order").default(1).notNull(),
  agentAProfileId: integer("agent_a_profile_id").notNull().references(() => clashAgentProfiles.id),
  agentBProfileId: integer("agent_b_profile_id").notNull().references(() => clashAgentProfiles.id),
  status: clashStatusEnum("status").default("pending").notNull(),
  topic: text("topic").notNull(),
  maxDurationSeconds: integer("max_duration_seconds").default(300).notNull(),
  winnerId: integer("winner_id").references(() => clashAgentProfiles.id),
  runnerId: text("runner_id"),
  recordingUrl: text("recording_url"),
  durationSeconds: integer("duration_seconds"),
  config: jsonb("config").default({}).notNull(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  error: text("error"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  statusIdx: index("clash_matches_status_idx").on(table.status),
  eventIdx: index("clash_matches_event_idx").on(table.eventId),
}));

export const insertClashMatchSchema = createInsertSchema(clashMatches).omit({
  id: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  winnerId: true,
});

export type InsertClashMatch = z.infer<typeof insertClashMatchSchema>;
export type ClashMatch = typeof clashMatches.$inferSelect;

// ==================== CLASH RESULTS ====================

export const clashResults = pgTable("clash_results", {
  id: serial("id").primaryKey(),
  clashMatchId: integer("clash_match_id").notNull().references(() => clashMatches.id, { onDelete: "cascade" }),
  agentProfileId: integer("agent_profile_id").notNull().references(() => clashAgentProfiles.id),
  providerId: varchar("provider_id", { length: 12 }).references(() => providers.id),
  responseLatencyMedian: integer("response_latency_median"),
  responseLatencySd: real("response_latency_sd"),
  interruptLatencyMedian: integer("interrupt_latency_median"),
  interruptLatencySd: real("interrupt_latency_sd"),
  responseLatencyP95: integer("response_latency_p95"),
  interruptLatencyP95: integer("interrupt_latency_p95"),
  ttftMedian: integer("ttft_median"),
  turnCount: integer("turn_count"),
  overlapPercent: real("overlap_percent"),
  // Audio health (from the runner's raw captures): did this agent actually
  // produce sound? A silent agent / dead pipeline is detectable on the record.
  audioRms: real("audio_rms"),
  talkTimeSeconds: real("talk_time_seconds"),
  rawData: jsonb("raw_data").default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertClashResultSchema = createInsertSchema(clashResults).omit({
  id: true,
  createdAt: true,
});

export type InsertClashResult = z.infer<typeof insertClashResultSchema>;
export type ClashResult = typeof clashResults.$inferSelect;

// ==================== CLASH ELO RATINGS ====================

export const clashEloRatings = pgTable("clash_elo_ratings", {
  id: serial("id").primaryKey(),
  agentProfileId: integer("agent_profile_id").notNull().references(() => clashAgentProfiles.id).unique(),
  rating: integer("rating").default(1500).notNull(),
  matchCount: integer("match_count").default(0).notNull(),
  winCount: integer("win_count").default(0).notNull(),
  lossCount: integer("loss_count").default(0).notNull(),
  drawCount: integer("draw_count").default(0).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ClashEloRating = typeof clashEloRatings.$inferSelect;

// ==================== CLASH RUNNER TOKENS ====================

export const clashRunnerTokens = pgTable("clash_runner_tokens", {
  id: serial("id").primaryKey(),
  clashMatchId: integer("clash_match_id").notNull().references(() => clashMatches.id),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ClashRunnerToken = typeof clashRunnerTokens.$inferSelect;

// ==================== CLASH RUNNER ISSUED TOKENS ====================
// Long-lived tokens issued by admin for runner authentication.
// Runners present these tokens to /api/clash-runner/register.

export const clashRunnerIssuedTokens = pgTable("clash_runner_issued_tokens", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  siteId: varchar("site_id", { length: 64 }).notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  isRevoked: boolean("is_revoked").default(false).notNull(),
  lastUsedAt: timestamp("last_used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertClashRunnerIssuedTokenSchema = createInsertSchema(clashRunnerIssuedTokens).omit({
  id: true,
  createdAt: true,
  lastUsedAt: true,
});

export type InsertClashRunnerIssuedToken = z.infer<typeof insertClashRunnerIssuedTokenSchema>;
export type ClashRunnerIssuedToken = typeof clashRunnerIssuedTokens.$inferSelect;

// ==================== CLASH RUNNER POOL ====================

export const clashRunnerPool = pgTable("clash_runner_pool", {
  id: serial("id").primaryKey(),
  runnerId: text("runner_id").notNull().unique(),
  tokenHash: text("token_hash").notNull().unique(),
  siteId: varchar("site_id", { length: 64 }).notNull(),
  state: clashRunnerStateEnum("state").default("idle").notNull(),
  currentMatchId: integer("current_match_id").references(() => clashMatches.id),
  lastHeartbeatAt: timestamp("last_heartbeat_at"),
  metadata: jsonb("metadata").default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  stateIdx: index("clash_runner_pool_state_idx").on(table.state),
}));
export type ClashRunner = typeof clashRunnerPool.$inferSelect;

// ==================== CLASH TRANSCRIPTS ====================

export const clashTranscripts = pgTable("clash_transcripts", {
  id: serial("id").primaryKey(),
  clashMatchId: integer("clash_match_id").notNull().references(() => clashMatches.id, { onDelete: "cascade" }),
  speakerLabel: text("speaker_label").notNull(),
  text: text("text").notNull(),
  startMs: integer("start_ms").notNull(),
  endMs: integer("end_ms"),
  confidence: real("confidence"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  matchIdx: index("clash_transcripts_match_idx").on(table.clashMatchId),
}));
export type ClashTranscript = typeof clashTranscripts.$inferSelect;

// ==================== CLASH SCHEDULES ====================

export const clashSchedules = pgTable("clash_schedules", {
  id: serial("id").primaryKey(),
  eventName: text("event_name").notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  matchups: jsonb("matchups").notNull(),
  siteId: varchar("site_id", { length: 64 }).notNull(),
  maxDurationSeconds: integer("max_duration_seconds").default(300).notNull(),
  scheduledAt: timestamp("scheduled_at"),
  cronExpression: varchar("cron_expression", { length: 100 }),
  isEnabled: boolean("is_enabled").default(true).notNull(),
  lastRunAt: timestamp("last_run_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  enabledIdx: index("clash_schedules_enabled_idx").on(table.isEnabled),
}));

export const insertClashScheduleSchema = createInsertSchema(clashSchedules).omit({
  id: true,
  createdAt: true,
  lastRunAt: true,
});

export type InsertClashSchedule = z.infer<typeof insertClashScheduleSchema>;
export type ClashSchedule = typeof clashSchedules.$inferSelect;

// ==================== SESSION STORE ====================
// Used by connect-pg-simple for Express sessions

export const userSessions = pgTable("user_sessions", {
  sid: varchar("sid").primaryKey(),
  sess: jsonb("sess").notNull(),
  expire: timestamp("expire", { precision: 6 }).notNull(),
}, (table) => [
  index("IDX_user_sessions_expire").on(table.expire),
]);
