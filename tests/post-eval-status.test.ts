import { describe, expect, it } from "vitest";
import { jobDetailRefetchInterval, POST_COMPLETION_POLL_MS, releasedOftenText, scorerText, voiceStatusText } from "../client/src/lib/post-eval-status";
import type { VoiceNaturalness, VoiceScorer } from "../shared/voice-naturalness";

const scorer: VoiceScorer = { id: "sonda-utmos-batch-v1", schemaVersion: "1.0", model: "UTMOS22 Strong", device: "cuda" };

const now = Date.parse("2026-12-12T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const finished = (result: Record<string, unknown> | null, completedMinutesAgo = 1) =>
  ({ job: { status: "completed", completedAt: minutesAgo(completedMinutesAgo) }, result });

describe("job page polling", () => {
  it("polls pending and running jobs as before", () => {
    for (const status of ["pending", "running"]) {
      expect(jobDetailRefetchInterval({ job: { status }, result: null }, now, now - 10 * POST_COMPLETION_POLL_MS)).toBe(20000);
    }
  });

  it("polls pending artifacts only within an hour of completion", () => {
    expect(jobDetailRefetchInterval(finished({ artifactStatus: "pending" }, 5), now, now)).toBe(10000);
    // "pending" is also the column default for jobs that never upload: a finished job from yesterday is not polled.
    expect(jobDetailRefetchInterval(finished({ artifactStatus: "pending" }, 24 * 60), now, now)).toBe(false);
    expect(jobDetailRefetchInterval(finished({ artifactStatus: "uploading" }, 24 * 60), now, now)).toBe(10000);
    expect(jobDetailRefetchInterval(finished({ artifactStatus: "uploaded" }), now, now)).toBe(false);
  });

  it("polls voice scoring while it can progress, and stops when no worker is enabled", () => {
    const voice = (value: Partial<VoiceNaturalness>) => finished({ artifactStatus: "uploaded", voiceNaturalness: { result: null, ...value } });
    expect(jobDetailRefetchInterval(voice({ status: "running" }), now, now)).toBe(10000);
    expect(jobDetailRefetchInterval(voice({ status: "queued", fleet: "online" }), now, now)).toBe(10000);
    expect(jobDetailRefetchInterval(voice({ status: "queued", fleet: "offline" }), now, now)).toBe(10000);
    expect(jobDetailRefetchInterval(voice({ status: "queued", fleet: "none" }), now, now)).toBe(false);
    expect(jobDetailRefetchInterval(voice({ status: "completed" }), now, now)).toBe(false);
    expect(jobDetailRefetchInterval(voice({ status: "failed" }), now, now)).toBe(false);
  });

  it("stops polling a finished job after a bounded time", () => {
    const data = finished({ artifactStatus: "uploading", voiceNaturalness: { status: "queued", fleet: "online", result: null } });
    expect(jobDetailRefetchInterval(data, now, now - POST_COMPLETION_POLL_MS + 1000)).toBe(10000);
    expect(jobDetailRefetchInterval(data, now, now - POST_COMPLETION_POLL_MS - 1000)).toBe(false);
    expect(jobDetailRefetchInterval(undefined, now, now)).toBe(false);
  });
});

describe("voice scoring status text", () => {
  it("never says a stalled claim is in progress, and says plainly when no worker can score", () => {
    expect(voiceStatusText({ status: "running", result: null })).toBe("Scoring in progress");
    expect(voiceStatusText({ status: "queued", stalled: true, fleet: "online", result: null }))
      .toBe("Queued again: the previous scoring attempt stopped responding");
    expect(voiceStatusText({ status: "queued", stalled: true, fleet: "none", result: null }))
      .toBe("Queued, but no Post-Eval worker is enabled to score it");
    expect(voiceStatusText({ status: "queued", fleet: "offline", result: null })).toBe("Queued; no Post-Eval worker is online right now");
    expect(voiceStatusText({ status: "queued", fleet: "online", result: null })).toBe("Queued for scoring");
    expect(voiceStatusText({ status: "failed", result: null })).toBe("Scoring failed after repeated attempts");
    expect(voiceStatusText({ status: "failed", failureReason: "released-too-often", result: null }))
      .toBe("Scoring kept failing for reasons outside this recording; an admin can retry it.");
    expect(voiceStatusText({ status: "completed", result: { score: 7.5, ratedTurns: 2, eligibleTurns: 3, scorer, recordings: [] } }))
      .toBe("2 of 3 agent turns rated by UTMOS");
  });

  it("tells admins in plain words how many jobs keep being released and why", () => {
    expect(releasedOftenText({ jobs: 4, reason: "storage-unavailable" })).toBe("4 jobs keep being released: storage unavailable");
    expect(releasedOftenText({ jobs: 1, reason: "scorer-unavailable" })).toBe("1 job keeps being released: Sonda unavailable");
    expect(releasedOftenText({ jobs: 2, reason: "core-unavailable" })).toBe("2 jobs keep being released: Core not taking scores");
    expect(releasedOftenText({ jobs: 2, reason: "worker-stopping" })).toBe("2 jobs keep being released: worker shutting down");
    expect(releasedOftenText(null)).toBeNull();
  });

  it("names the scorer beneath a score, quietly, and nothing for results stored before it was recorded", () => {
    expect(scorerText(scorer)).toBe("UTMOS22 Strong · sonda-utmos-batch-v1 · CUDA");
    expect(scorerText({ ...scorer, device: "cpu" })).toBe("UTMOS22 Strong · sonda-utmos-batch-v1 · CPU");
    expect(scorerText({ ...scorer, device: "mixed" })).toBe("UTMOS22 Strong · sonda-utmos-batch-v1 · CUDA and CPU");
    expect(scorerText({ ...scorer, device: null })).toBe("UTMOS22 Strong · sonda-utmos-batch-v1");
    expect(scorerText(undefined)).toBeNull();
  });
});
