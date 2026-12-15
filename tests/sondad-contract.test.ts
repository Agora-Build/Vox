import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { previewArtifact } from "../server/artifact-preview";
import { POST_EVAL_ONLINE_SECONDS, POST_EVAL_SCORER_REASON_MAX, postEvalWorkerStatusSchema } from "../shared/post-eval";
import {
  VOICE_FAILURE_REASONS, VOICE_RELEASE_REASONS, VOICE_SCORER_ID, VOICE_SONDA_VERSION_PATTERN,
  voiceFailureSchema, voiceReleaseSchema, voiceScorerSchema,
} from "../shared/voice-naturalness";
import {
  FFMPEG_DEMUXERS, SCORER_ID, SONDA_VERSION_PATTERN, STATUS_INTERVAL_MS, STATUS_PATH, STATUS_REASON_MAX,
} from "../vox_eval_sondad/sondad.mjs";

/**
 * vox-eval-sondad (plain JavaScript, its own image) repeats constants Core
 * validates in shared/voice-naturalness.ts. A drift between them only shows
 * up in production, as completions or reports Core refuses, so they are
 * compared here.
 */

const worker = readFileSync("vox_eval_sondad/sondad.mjs", "utf8");

describe("vox-eval-sondad and Core agree", () => {
  it("on the scorer id", () => {
    expect(SCORER_ID).toBe(VOICE_SCORER_ID);
  });

  it("on what a SONDA_VERSION may be, in the worker, Core and vox-manager.sh", () => {
    expect(SONDA_VERSION_PATTERN.source).toBe(VOICE_SONDA_VERSION_PATTERN.source);
    expect(SONDA_VERSION_PATTERN.flags).toBe(VOICE_SONDA_VERSION_PATTERN.flags);
    const samples = [
      "v3.1.0-cuda", "latest-cuda", "sha-960c0c3-cuda", `ghcr.io/agora-build/sonda@sha256:${"c".repeat(64)}`,
      "ghcr.io/agora-build/sonda:v3.1.0+build.7", "a", "a".repeat(200),
      "", "a".repeat(201), "-v3", ".hidden", "latest cuda", "v3\n", "sonda;rm", "sonda$(id)", "v3,cuda", "ünïcode",
    ];
    for (const sample of samples) {
      const core = voiceScorerSchema.safeParse({ id: VOICE_SCORER_ID, schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda", sondaVersion: sample }).success;
      expect(SONDA_VERSION_PATTERN.test(sample), JSON.stringify(sample)).toBe(core);
      expect(VOICE_SONDA_VERSION_PATTERN.test(sample), JSON.stringify(sample)).toBe(core);
    }
    expect(samples.filter((sample) => SONDA_VERSION_PATTERN.test(sample))).toHaveLength(7);
    expect(readFileSync("scripts/vox-manager.sh", "utf8")).toContain(`\${config[SONDA_VERSION]} =~ ${SONDA_VERSION_PATTERN.source} ]]`);
  });

  it("on every failure and release reason the worker can report", () => {
    const constructions = [...worker.matchAll(/new (JobFailure|InfraFailure)\(\s*([^,)]*)/g)].map(([, kind, reason]) => ({ kind, reason: reason.trim() }));
    // Every construction is found, and each names its reason literally (or, for a job failure, none).
    expect(constructions).toHaveLength((worker.match(/new (JobFailure|InfraFailure)\(/g) ?? []).length);
    expect(constructions.length).toBeGreaterThan(15);
    const literal = (reason: string) => /^"[a-z-]+"$/.test(reason) ? JSON.parse(reason) as string : undefined;
    for (const { kind, reason } of constructions) {
      if (kind === "JobFailure" && reason === "undefined") continue;
      const value = literal(reason);
      expect(value, `${kind}(${reason})`).toBeDefined();
      if (kind === "JobFailure") {
        expect(VOICE_FAILURE_REASONS, reason).toContain(value);
        expect(voiceFailureSchema.safeParse({ failed: true, reason: value }).success).toBe(true);
      } else {
        expect(VOICE_RELEASE_REASONS, reason).toContain(value);
        expect(voiceReleaseSchema.safeParse({ released: true, reason: value }).success).toBe(true);
      }
    }
    // A job failure without a reason is reported as { failed: true }, which Core accepts.
    expect(voiceFailureSchema.safeParse(JSON.parse(JSON.stringify({ failed: true, reason: undefined }))).success).toBe(true);
    const used = new Set(constructions.map(({ reason }) => literal(reason)).filter(Boolean));
    expect([...VOICE_RELEASE_REASONS].filter((reason) => !used.has(reason))).toEqual([]);
    // Core's own failure reason (too many releases) is never the worker's to report, and refused from it.
    expect(VOICE_FAILURE_REASONS).toContain("released-too-often");
    expect(used.has("released-too-often")).toBe(false);
    expect(voiceFailureSchema.safeParse({ failed: true, reason: "released-too-often" }).success).toBe(false);
  });

  it("on the scorer status report: its route, a report Core accepts, and an interval within Core's contact window", () => {
    expect(readFileSync("server/voice-naturalness.ts", "utf8")).toContain(`app.post("${STATUS_PATH}"`);
    expect(postEvalWorkerStatusSchema.safeParse({
      scorer: "unavailable", reason: "x".repeat(STATUS_REASON_MAX), since: new Date().toISOString(),
    }).success).toBe(true);
    expect(STATUS_REASON_MAX).toBeLessThanOrEqual(POST_EVAL_SCORER_REASON_MAX);
    // One lost report must not make a worker whose scorer is down look offline.
    expect(2 * STATUS_INTERVAL_MS).toBeLessThan(POST_EVAL_ONLINE_SECONDS * 1000);
  });

  it("on the recording containers: every audio extension Core queues has a demuxer on the worker's FFmpeg list", () => {
    // FFmpeg demuxer names behind each extension; the mov and matroska demuxers each carry several names.
    const demuxers: Record<string, string[]> = {
      wav: ["wav"], flac: ["flac"], mp3: ["mp3"], ogg: ["ogg"], aac: ["aac"],
      mp4: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"], m4a: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"], webm: ["matroska", "webm"],
    };
    const candidates = [...Object.keys(demuxers), "opus", "oga", "weba", "mka", "mkv", "avi", "caf", "aiff", "aif", "amr", "3gp", "wma", "w64", "au", "m3u8", "txt"];
    const audio = candidates.filter((extension) => previewArtifact(1, { name: `recordings/a.${extension}`, url: `jobs/1/recordings/a.${extension}` })
      ?.contentType?.startsWith("audio/"));
    expect(audio.sort()).toEqual(Object.keys(demuxers).sort());
    const allowed = FFMPEG_DEMUXERS.split(",");
    for (const extension of audio) expect(demuxers[extension].some((name) => allowed.includes(name)), extension).toBe(true);
  });
});
