import { METRICS_DAY_MS } from "@shared/metrics-window";
import type { JobSnapshot } from "@shared/schema";
import { parseNextCronRun } from "./cron";

export interface ContinuityResult {
  providerId: string;
  group: string | null;
  time: number;
}

export interface ScheduledAttempt extends ContinuityResult {
  region: string | null;
  missed: boolean | null;
  run: JobSnapshot["scheduledRun"];
}

export function metricsSeriesKey(providerId: string, group: string | null): string {
  return JSON.stringify([providerId, group]);
}

export function chartSegments(
  results: readonly ContinuityResult[],
  attempts: readonly ScheduledAttempt[],
  bucketMs: number,
): Map<string, Map<number, number>> {
  const timesBySeries = new Map<string, Set<number>>();
  for (const { providerId, group, time } of results) {
    const key = metricsSeriesKey(providerId, group);
    if (!timesBySeries.has(key)) timesBySeries.set(key, new Set());
    timesBySeries.get(key)!.add(time);
  }

  const attemptsBySeries = new Map<string, ScheduledAttempt[]>();
  for (const attempt of attempts) {
    const key = metricsSeriesKey(attempt.providerId, attempt.group);
    if (!timesBySeries.has(key)) continue;
    if (!attemptsBySeries.has(key)) attemptsBySeries.set(key, []);
    attemptsBySeries.get(key)!.push(attempt);
  }

  const series = new Map<string, Map<number, number>>();
  for (const [key, timestamps] of Array.from(timesBySeries)) {
    series.set(key, seriesSegments(Array.from(timestamps).sort((a, b) => a - b), attemptsBySeries.get(key) ?? [], bucketMs));
  }
  return series;
}

function seriesSegments(times: number[], attempts: readonly ScheduledAttempt[], bucketMs: number) {
  const slots = new Map<string | null, Map<number, ScheduledAttempt["missed"]>>();
  const skipped: Array<{ region: string | null; from: number; through: number; cron: string }> = [];
  for (const attempt of attempts) {
    const dueAt = attempt.run ? Date.parse(attempt.run.dueAt) : Math.floor(attempt.time / 60000) * 60000;
    if (!slots.has(attempt.region)) slots.set(attempt.region, new Map());
    const regionSlots = slots.get(attempt.region)!;
    // A duplicate that succeeded or is still running can cover a failed slot.
    const recorded = regionSlots.get(dueAt);
    if (recorded === undefined || recorded === true || attempt.missed === false) {
      regionSlots.set(dueAt, attempt.missed);
    }
    if (attempt.run?.skipped) {
      const { cron, through } = attempt.run.skipped;
      skipped.push({ region: attempt.region, from: dueAt, through: Date.parse(through), cron });
    }
  }

  const outcomes = Array.from(slots).flatMap(([region, regionSlots]) =>
    Array.from(regionSlots, ([time, missed]) => ({ region, time, missed })),
  ).sort((a, b) => a.time - b.time);
  skipped.sort((a, b) => a.from - b.from);

  const buckets = new Map<number, number>();
  let segment = times[0];
  let outcomeIndex = 0;
  let skipIndex = 0;
  let activeSkips: typeof skipped = [];
  for (let index = 0; index < times.length; index++) {
    const time = times[index];
    const previous = times[index - 1] ?? time;
    const gapSlots = new Map<string | null, Map<number, boolean>>();
    const addSlot = (region: string | null, at: number, missed: boolean) => {
      if (!gapSlots.has(region)) gapSlots.set(region, new Map());
      gapSlots.get(region)!.set(at, missed);
    };
    const dayGap = time - previous >= METRICS_DAY_MS;
    while (outcomeIndex < outcomes.length && outcomes[outcomeIndex].time < time) {
      const outcome = outcomes[outcomeIndex++];
      if (!dayGap && outcome.time > previous && outcome.missed != null) {
        addSlot(outcome.region, outcome.time, outcome.missed);
      }
    }
    while (skipIndex < skipped.length && skipped[skipIndex].from < time) activeSkips.push(skipped[skipIndex++]);
    activeSkips = activeSkips.filter(range => range.through > previous);
    for (const range of activeSkips) {
      if (dayGap) break;
      const through = new Date(Math.min(time - 1, range.through));
      const hasSuccess = Array.from(gapSlots.get(range.region)?.values() ?? []).includes(false);
      let next = parseNextCronRun(range.cron, new Date(Math.max(previous, range.from)), through);
      while (next) {
        const at = next.getTime();
        if (!slots.get(range.region)?.has(at)) addSlot(range.region, at, true);
        if (!hasSuccess && (gapSlots.get(range.region)?.size ?? 0) >= 2) break;
        next = parseNextCronRun(range.cron, next, through);
      }
    }
    const consecutiveMisses = Array.from(gapSlots.values()).some(regionSlots => {
      const ordered = Array.from(regionSlots).sort(([a], [b]) => a - b);
      return ordered.some(([, missed], i) => missed && ordered[i - 1]?.[1]);
    });
    if (dayGap || consecutiveMisses) segment = time;
    // Averages keep one point per bucket. A break inside a bucket is drawn at
    // that bucket's boundary, and the detailed view locates the actual gap.
    buckets.set(Math.floor(time / bucketMs) * bucketMs, segment);
  }
  return buckets;
}
