/**
 * Version-based schema migration runner.
 *
 * How it works:
 * - DB stores current schema version in `_schema_version` table (single row)
 * - Code defines MIGRATIONS list — one entry per version step, pointing to SQL file
 * - On startup: compare DB version vs TARGET_VERSION; run any missing steps in order
 * - Steps are transactional except explicitly registered, restart-safe concurrent indexes
 * - PostgreSQL advisory lock prevents concurrent migrations (safe for multi-instance deploys)
 *
 * Adding a new migration:
 * 1. Run `npm run db:generate` → creates SQL file in migrations/
 * 2. Append a new entry to MIGRATIONS below
 * 3. TARGET_VERSION updates automatically (last entry's version)
 * 4. Commit both files together
 */

import { readFile } from "fs/promises";
import { pool } from "./storage";
import type { PoolClient } from "pg";
import { acquireMigrationLock, applyMigrationStep, type ConcurrentIndex } from "./migration-step";

// Migration history — append only, never modify existing entries
// version: monotonically increasing integer
// file: SQL filename in migrations/ folder, or null for baseline (no SQL to run)
const MIGRATIONS: Array<{ version: number; description: string; file: string | null; concurrentIndex?: ConcurrentIndex }> = [
  { version: 1, description: "baseline — original schema", file: "0000_opposite_hobgoblin.sql" },
  { version: 2, description: "clash tables",               file: "0001_clash_tables.sql" },
  { version: 3, description: "p95 latency columns",        file: "0002_spotty_longshot.sql" },
  { version: 4, description: "ElevenLabs Agents provider", file: "0003_add_elevenlabs_provider.sql" },
  { version: 5, description: "artifact storage + user storage config", file: "0004_artifact_storage.sql" },
  { version: 6, description: "artifact upload status", file: "0005_artifact_status.sql" },
  { version: 7, description: "org roles + resource scoping + org secrets", file: "0006_org_roles_resources.sql" },
  { version: 8, description: "remove auto-seeded aeval data", file: "0007_remove_aeval_seeds.sql" },
  { version: 9, description: "fix: remove aeval seeds (correct pattern)", file: "0008_fix_remove_aeval_seeds.sql" },
  { version: 10, description: "add provider brand color", file: "0009_add_provider_brand_color.sql" },
  { version: 11, description: "strip scenario from workflow configs", file: "0010_strip_workflow_scenario.sql" },
  { version: 12, description: "eval result rate columns", file: "0011_add_rate_columns.sql" },
  { version: 13, description: "eval job trigger type", file: "0012_add_job_trigger_type.sql" },
  { version: 14, description: "eval agent lease id", file: "0013_add_agent_lease.sql" },
  { version: 15, description: "add Custom provider", file: "0014_add_custom_provider.sql" },
  { version: 16, description: "add provider platform_id slug", file: "0015_add_provider_platform_id.sql" },
  { version: 17, description: "per-job workflow/eval-set snapshot + survive-delete FKs", file: "0016_job_snapshot.sql" },
  { version: 18, description: "expression indexes for snapshot tier predicates", file: "0017_snapshot_tier_indexes.sql" },
  { version: 19, description: "eval_schedules workflow/eval-set FKs survive delete", file: "0018_schedule_survive_delete.sql" },
  { version: 20, description: "eval_schedules 90-day expiry (expires_at)", file: "0019_schedule_expiry.sql" },
  { version: 21, description: "eval_result latency columns nullable (NA for no-response)", file: "0020_eval_result_latency_nullable.sql" },
  { version: 22, description: "eval_result turn_success_rate column", file: "0021_add_turn_success_rate.sql" },
  { version: 23, description: "clash_results audio-health columns (audio_rms, talk_time_seconds)", file: "0022_clash_audio_health.sql" },
  { version: 24, description: "admin-managed region locations and exact site IDs", file: "0023_region_locations.sql" },
  { version: 25, description: "shared agents: dispatch_tier + target_token_id", file: "0024_shared_agents_dispatch.sql" },
  { version: 26, description: "partial index for shared-dispatch reap-settle sweep", file: "0025_eval_jobs_reapable_shared_idx.sql" },
  { version: 27, description: "phase C: secret class/attestation + web_sessions", file: "0026_web_sessions_secret_class.sql" },
  { version: 28, description: "eval_jobs frozen token_dispatch_tier (replaces token_visibility)", file: "0027_eval_job_frozen_tier.sql" },
  { version: 29, description: "drop eval_agent_tokens.visibility (dispatch_tier is sole classifier)", file: "0028_drop_token_visibility.sql" },
  { version: 30, description: "rename secret_class value login → protected", file: "0029_secret_class_protected.sql" },
  { version: 31, description: "broker registry + brokerType secrets", file: "0030_broker_registry.sql" },
  { version: 32, description: "drop broker_registration_tokens.broker_type (type is broker-reported)", file: "0031_drop_broker_token_type.sql" },
  { version: 33, description: "api_keys soft-delete + operation-tracking columns", file: "0032_api_key_soft_delete.sql" },
  { version: 34, description: "rename region → site_id (9 tables + 2 indexes)", file: "0033_region_to_site_id.sql" },
  { version: 35, description: "tier-targeting: token region, job target_region/target_tier (site_id nullable), schedule region+target_tier", file: "0034_tier_targeting.sql" },
  { version: 36, description: "zero-trust agent region: agent-side detected location, nullable token/agent/result site_id, job location_trust, catalog coords/source/is_mainline", file: "0035_zero_trust_agent_region.sql" },
  { version: 37, description: "R2: stamp creator_org_id on eval_jobs; claim SQL stops joining users", file: "0036_eval_jobs_creator_org_id.sql" },
  { version: 38, description: "Release A: drop 10 org FK constraints — org ids are opaque integers on Core tables", file: "0037_release_a_drop_org_fks.sql" },
  { version: 39, description: "Phone vs Agent Phase A: transport axis, agent capabilities, call metadata", file: "0038_phone_transport.sql" },
  { version: 40, description: "workflow → evalflow rename: table, FK columns, snapshot key spelling", file: "0039_evalflow_rename.sql" },
  { version: 41, description: "unified steps model: phoneDial/restfulTrigger dissolve into Setup/Teardown step scripts", file: "0040_steps_model.sql" },
  { version: 42, description: "voice-agent-tester removed: delete VAT evalflows, fail their queued jobs, drop stray app keys", file: "0041_remove_vat.sql" },
  { version: 43, description: "evalflow → eval_flow: table, FK columns, snapshot key, tier indexes (aligns the eval-* family)", file: "0042_eval_flow_rename.sql" },
  { version: 44, description: "index eval_agents (site_id, last_seen_at) for the no-agent reaper", file: "0043_eval_agents_site_index.sql" },
  { version: 45, description: "eval_jobs.settlement_done_at — settled jobs leave the reap-settle sweep", file: "0044_eval_job_settlement_done.sql" },
  { version: 46, description: "eval_jobs.unclaimed_count — no-agent requeues don't spend the crash-recovery retries", file: "0045_eval_job_unclaimed_count.sql" },
  { version: 47, description: "Tools → Analyze: eval_jobs.kind + eval_results.recording_region", file: "0046_tools_analyze.sql" },
  { version: 48, description: "#217: clear the placeholder Network/Naturalness/Noise triple from eval_results", file: "0047_clear_placeholder_metrics.sql" },
  { version: 49, description: "#219: partial index for a user's analyses (kind = 'analyze')", file: "0048_analyze_jobs_index.sql" },
  { version: 50, description: "#221: drop eval_agent_tokens.expires_at (unread since #220)", file: "0049_drop_eval_agent_token_expiry.sql" },
  { version: 51, description: "#129: brokers record whether Core can reach them", file: "0050_broker_reachability.sql" },
  { version: 52, description: "#232: index historical metric windows by creation time", file: "0051_metrics_time_index.sql", concurrentIndex: { name: "eval_results_created_at_idx", table: "eval_results", column: "created_at" } },
  { version: 53, description: "personal verification factors, approvals and entitlements", file: "0052_personal_security.sql" },
  { version: 54, description: "timezone-aware personal security expiry", file: "0053_personal_security_timezones.sql" },
  { version: 55, description: "bounded personal notification data queries", file: "0054_notification_data_indexes.sql" },
  { version: 56, description: "each token's latest agent row (pending job page)", file: "0055_eval_agents_token_index.sql" },
  { version: 57, description: "who cancelled a pending job, and when", file: "0056_eval_job_cancelled_by.sql" },
  { version: 58, description: "network tags: eval_flows/eval_agents tags, line lookup, frozen job tags", file: "0057_network_tags.sql" },
  { version: 59, description: "network tags part 2: system-only access/sim on eval_agents, number_lookups MCC/MNC", file: "0058_access_sim.sql" },
  { version: 60, description: "network tags part 2: eval_agents.net_signals (agent cloudMetadata/publicIpOnInterface)", file: "0059_agent_net_signals.sql" },
  { version: 61, description: "eval_agents.sim_number_hash (keyed hash of our SIM's number)", file: "0060_sim_number_hash.sql" },
  { version: 62, description: "paid_lookup_usage (durable paid-lookup caps); number_lookups keyed by number hash", file: "0061_paid_lookup_usage.sql" },
  { version: 63, description: "eval_agents.sim_report_gen (latest SIM report wins)", file: "0062_sim_report_gen.sql" },
  { version: 64, description: "cache invalid-number answers and bind access classification to its IP", file: "0063_lookup_validity_access_ip.sql" },
  { version: 65, description: "fence asynchronous location checks with a persisted generation", file: "0064_location_check_gen.sql" },
  { version: 66, description: "per-run network event history and strict benchmark eligibility", file: "0065_job_network_events.sql" },
  { version: 67, description: "owner-controlled credential trials and durable admission quotas", file: "0066_credential_trials.sql" },
  { version: 68, description: "host CPU and memory condition events", file: "0067_agent_resource_events.sql" },
  { version: 69, description: "fenced browser assistance routing for session mints", file: "0068_browser_assistance_mints.sql" },
  { version: 70, description: "Core connection ownership and shared browser viewers", file: "0069_core_connection_routing.sql" },
  { version: 71, description: "Concurrent read-only browser viewer grants", file: "0070_concurrent_browser_viewers.sql" },
  { version: 72, description: "scoped account-session persistence and atomic checkpoint receipts", file: "0071_account_session_persistence.sql" },
  { version: 73, description: "index scheduled job history for realtime chart gaps", file: "0072_eval_jobs_created_at_index.sql", concurrentIndex: { name: "eval_jobs_created_at_idx", table: "eval_jobs", column: "created_at" } },
  { version: 74, description: "queue agent voice naturalness scoring", file: "0073_eval_voice_jobs.sql" },
  { version: 75, description: "manage Post-Eval workers and their credentials", file: "0074_post_eval_workers.sql" },
  { version: 76, description: "count Post-Eval job releases and fail jobs released too often", file: "0075_eval_voice_job_releases.sql" },
  { version: 77, description: "record whether each Post-Eval worker's scorer is available", file: "0076_post_eval_worker_scorer_status.sql" },
];

const TARGET_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// Arbitrary fixed lock ID for pg_advisory_lock — prevents concurrent migration runs
const PG_LOCK_ID = 987654321;

async function ensureVersionTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS _schema_version (
      version integer NOT NULL
    )
  `);
}

async function getDbVersion(client: PoolClient): Promise<number> {
  const { rows } = await client.query(`SELECT version FROM _schema_version LIMIT 1`);
  return rows.length > 0 ? (rows[0].version as number) : 0;
}

async function runMigrations(): Promise<void> {
  // Session advisory locks must be acquired and released on the same pinned connection.
  const client = await pool.connect();
  try {
    await acquireMigrationLock(client, PG_LOCK_ID);
    await ensureVersionTable(client);

    let currentVersion = await getDbVersion(client);

    // Bootstrap: if DB has existing tables but no version record,
    // it's at baseline (version 1) — no need to re-run the original schema.
    if (currentVersion === 0) {
      const { rows } = await client.query(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'users' LIMIT 1`
      );
      if (rows.length > 0) {
        currentVersion = 1;
        await client.query(`INSERT INTO _schema_version (version) VALUES ($1)`, [1]);
        console.log("[db] Existing database detected — initialized at schema version 1");
      }
    }

    if (currentVersion >= TARGET_VERSION) {
      console.log(`[db] Schema is up to date (version ${currentVersion})`);
      return;
    }

    console.log(`[db] Migrating schema: version ${currentVersion} → ${TARGET_VERSION}`);

    for (const migration of MIGRATIONS) {
      if (migration.version <= currentVersion) continue;
      if (!migration.file) continue;

      console.log(`[db] Applying v${migration.version}: ${migration.description}`);

      const sql = await readFile(`./migrations/${migration.file}`, "utf-8");

      // Split on drizzle's statement-breakpoint markers and run each statement
      const statements = sql
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      await applyMigrationStep(client, { ...migration, statements });
      console.log(`[db] v${migration.version} applied (${migration.description})`);
    }

    console.log(`[db] Schema migration complete — now at version ${TARGET_VERSION}`);
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock($1)`, [PG_LOCK_ID]);
    } finally {
      client.release();
    }
  }
}

runMigrations()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[db] Migration failed:", err);
    process.exit(1);
  });
