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
  missed: boolean;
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
  const slots = new Map<string | null, Map<number, boolean>>();
  const skipped: Array<{ region: string | null; from: number; through: number; cron: string }> = [];
  for (const attempt of attempts) {
    const dueAt = attempt.run ? Date.parse(attempt.run.dueAt) : Math.floor(attempt.time / 60000) * 60000;
    if (!slots.has(attempt.region)) slots.set(attempt.region, new Map());
    const regionSlots = slots.get(attempt.region)!;
    // A duplicate dispatch cannot turn a filled slot into an extra miss.
    regionSlots.set(dueAt, attempt.missed && regionSlots.get(dueAt) !== false);
    if (attempt.run?.skipped) {
      const { cron, through } = attempt.run.skipped;
      skipped.push({ region: attempt.region, from: dueAt, through: Date.parse(through), cron });
    }
  }

  const misses = Array.from(slots).flatMap(([region, regionSlots]) =>
    Array.from(regionSlots).filter(([, missed]) => missed).map(([time]) => ({ region, time })),
  ).sort((a, b) => a.time - b.time);
  skipped.sort((a, b) => a.from - b.from);

  const buckets = new Map<number, number>();
  let segment = times[0];
  let missIndex = 0;
  let skipIndex = 0;
  let activeSkips: typeof skipped = [];
  for (let index = 0; index < times.length; index++) {
    const time = times[index];
    const previous = times[index - 1] ?? time;
    const gapMisses = new Map<string | null, Set<number>>();
    const countMiss = (region: string | null, at: number) => {
      if (!gapMisses.has(region)) gapMisses.set(region, new Set());
      return gapMisses.get(region)!.add(at).size;
    };
    let broken = time - previous >= METRICS_DAY_MS;
    while (missIndex < misses.length && misses[missIndex].time < time) {
      const miss = misses[missIndex++];
      if (miss.time > previous && countMiss(miss.region, miss.time) >= 2) broken = true;
    }
    while (skipIndex < skipped.length && skipped[skipIndex].from < time) activeSkips.push(skipped[skipIndex++]);
    activeSkips = activeSkips.filter(range => range.through > previous);
    for (const range of activeSkips) {
      if (broken) break;
      let at = Math.max(previous, range.from);
      while (true) {
        at = parseNextCronRun(range.cron, new Date(at)).getTime();
        if (at >= time || at > range.through) break;
        if (slots.get(range.region)?.has(at)) continue;
        if (countMiss(range.region, at) >= 2) {
          broken = true;
          break;
        }
      }
    }
    if (broken) segment = time;
    // Averages keep one point per bucket. A break inside a bucket is drawn at
    // that bucket's boundary, and the detailed view locates the actual gap.
    buckets.set(Math.floor(time / bucketMs) * bucketMs, segment);
  }
  return buckets;
}
