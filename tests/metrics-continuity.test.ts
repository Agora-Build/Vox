import { describe, expect, it } from "vitest";
import { chartSegments, metricsSeriesKey, type ScheduledAttempt } from "../server/metrics-continuity";
import { METRICS_DAY_MS } from "../shared/metrics-window";

const start = Date.UTC(2026, 0, 1);
const hourMs = 3600000;
const at = (hour: number) => start + hour * hourMs;
const saoPaulo = "sa-br-sao-paulo";
const mumbai = "apac-in-mumbai";
const result = (hour: number, providerId = "elevenlabs", group: string | null = null) =>
  ({ providerId, group, time: at(hour) });
const attempt = (hour: number, region = saoPaulo, providerId = "elevenlabs", group: string | null = null): ScheduledAttempt =>
  ({ ...result(hour, providerId, group), region, run: undefined, missed: true });
const segmentStarts = (results: ReturnType<typeof result>[], attempts: ScheduledAttempt[], bucketMs = 1, providerId = "elevenlabs", group: string | null = null) =>
  Array.from(chartSegments(results, attempts, bucketMs).get(metricsSeriesKey(providerId, group))?.values() ?? []);

describe("realtime metrics continuity", () => {
  it("connects ElevenLabs across one missed 8-hour slot", () => {
    expect(segmentStarts([result(0), result(16)], [attempt(8)])).toEqual([at(0), at(0)]);
  });

  it("breaks a faster provider's line after two misses inside a short gap", () => {
    expect(segmentStarts(
      [result(0, "agora"), result(3, "agora")],
      [attempt(1, saoPaulo, "agora"), attempt(2, saoPaulo, "agora")],
      1,
      "agora",
    )).toEqual([at(0), at(3)]);
  });

  it("uses any selected region's success to bridge a pair of misses", () => {
    const misses = [attempt(4), attempt(12)];
    // The middle point is from Mumbai. In Sao Paulo alone, it is absent.
    expect(segmentStarts([result(0), result(8), result(16)], misses)).toEqual([at(0), at(0), at(0)]);
    expect(segmentStarts([result(0), result(16)], misses)).toEqual([at(0), at(16)]);
    expect(segmentStarts([result(0), result(16)], [attempt(4), attempt(12, mumbai)])).toEqual([at(0), at(0)]);
  });

  it("does not let another provider or separately grouped region bridge a gap", () => {
    expect(segmentStarts([result(0), result(8, "agora"), result(16)], [attempt(4), attempt(12)]))
      .toEqual([at(0), at(16)]);
    expect(segmentStarts(
      [result(0, "elevenlabs", saoPaulo), result(8, "elevenlabs", mumbai), result(16, "elevenlabs", saoPaulo)],
      [attempt(4, saoPaulo, "elevenlabs", saoPaulo), attempt(12, saoPaulo, "elevenlabs", saoPaulo)],
      1,
      "elevenlabs",
      saoPaulo,
    )).toEqual([at(0), at(16)]);
  });

  it("counts a terminal attempt once and lets a pending or successful duplicate cover the slot", () => {
    expect(segmentStarts([result(0), result(4)], [attempt(1), attempt(1), attempt(3), { ...attempt(3), missed: null }]))
      .toEqual([at(0), at(0)]);
  });

  it("lets a completed result separate two failed slots even when it is filtered out", () => {
    expect(segmentStarts([result(0), result(4)], [attempt(1), { ...attempt(2), missed: false }, attempt(3)]))
      .toEqual([at(0), at(0)]);
  });

  it("does not count a pending job as a miss or allow it to bridge two failures", () => {
    const pending = { ...attempt(2), missed: null };
    expect(segmentStarts([result(0), result(4)], [attempt(1), pending])).toEqual([at(0), at(0)]);
    expect(segmentStarts([result(0), result(4)], [attempt(1), pending, attempt(3)])).toEqual([at(0), at(4)]);
  });

  it("reads skipped slots from the cron recorded at dispatch", () => {
    const id = "agora";
    const catchup: ScheduledAttempt = {
      ...attempt(3.25, saoPaulo, id),
      missed: false,
      run: { dueAt: new Date(at(1)).toISOString(), skipped: { cron: "0 * * * *", through: new Date(at(3.25)).toISOString() } },
    };
    expect(segmentStarts([result(0, id), result(4, id)], [catchup], 1, id)).toEqual([at(0), at(4)]);
    expect(segmentStarts([result(0, id), result(2.5, id), result(4, id)], [catchup], 1, id))
      .toEqual([at(0), at(0), at(0)]);
    const monthly = { ...catchup, run: { dueAt: new Date(at(1)).toISOString(), skipped: { cron: "0 1 1 * *", through: new Date(at(23)).toISOString() } } };
    expect(segmentStarts([result(0, id), result(20, id)], [monthly], 1, id)).toEqual([at(0), at(0)]);
  });

  it("uses the actual 24-hour gap even for daily and hourly averages", () => {
    expect(segmentStarts([result(0), { ...result(24), time: at(24) - 1 }], [])).toEqual([at(0), at(0)]);
    expect(segmentStarts([result(0), result(24)], [])).toEqual([at(0), at(24)]);
    expect(segmentStarts([result(23), result(24)], [], METRICS_DAY_MS)).toEqual([at(23), at(23)]);
    expect(segmentStarts([result(1), result(25)], [], METRICS_DAY_MS)).toEqual([at(1), at(25)]);
    expect(segmentStarts([result(0.25), result(2.25)], [attempt(1), attempt(2)], hourMs)).toEqual([at(0.25), at(2.25)]);
  });
});
