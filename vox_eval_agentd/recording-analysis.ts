import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { recordingAnalysisSchema, type RecordingAnalysis } from "../shared/recording-analysis";

const evidenceSchema = z.object({
  schema: z.literal("aeval.reply_evidence.v1"),
  recording: z.object({
    recording_id: z.string(),
    path: z.string().regex(/^recordings\/[^/\\]+$/),
    duration_s: z.number().finite().nonnegative(),
    capture_valid: z.boolean().nullish(),
    channels: z.array(z.object({ channel: z.number().int(), speaker: z.string() })),
  }),
  stt: z.object({ status: z.string() }).optional(),
  unmatched_playbacks: z.array(z.unknown()).optional(),
  turns: z.array(z.object({
    turn_id: z.string(),
    turn_index: z.number().int().nonnegative(),
    segments: z.array(z.object({
      channel: z.number().int(),
      start_s: z.number().finite(),
      end_s: z.number().finite(),
    })),
    reply: z.object({
      expected: z.boolean().optional(),
      speech_status: z.enum(["present", "absent", "unknown"]),
      transcript_status: z.enum(["available", "unavailable", "not_applicable"]),
    }).nullish(),
  })),
});

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return undefined; }
}

export function attachRecordingAnalysis(metrics: Record<string, unknown>, sessionDir: string): void {
  const analysisDir = path.join(sessionDir, "analysis");
  const earlier = path.join(analysisDir, "by_recording");
  const dirs = fs.existsSync(earlier)
    ? fs.readdirSync(earlier, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(earlier, d.name))
    : [];
  const recordings: RecordingAnalysis[] = [];
  for (const dir of [...dirs, analysisDir]) {
    const source = dir === analysisDir ? metrics : readJson(path.join(dir, "metrics.json")) as typeof metrics | undefined;
    const execution = source?.analysis_execution as { recording_id?: unknown; recording_file?: unknown; preset?: string; stt?: { status?: string } } | undefined;
    const signal = recordingAnalysisSchema.shape.signal.safeParse(source?.signal_integrity);
    const evidence = evidenceSchema.safeParse(readJson(path.join(dir, "reply_evidence.json")));
    if (!evidence.success) {
      if (signal.success && signal.data && execution?.recording_id === signal.data.recording_id
        && typeof execution.recording_file === "string") {
        const fallback = recordingAnalysisSchema.safeParse({
          recordingId: signal.data.recording_id,
          file: `recordings/${path.basename(execution.recording_file)}`,
          signal: signal.data, preset: execution.preset, sttStatus: execution.stt?.status, turns: [],
        });
        if (fallback.success) recordings.push(fallback.data);
      }
      continue;
    }
    const { recording, turns, stt } = evidence.data;
    const agentChannel = recording.channels.find((channel) => channel.speaker === "agent")?.channel;
    const parsed = recordingAnalysisSchema.safeParse({
      recordingId: recording.recording_id,
      file: recording.path,
      agentChannel,
      captureValid: recording.capture_valid,
      preset: execution?.recording_id === recording.recording_id ? execution?.preset : undefined,
      sttStatus: stt?.status,
      unmatchedPlaybacks: evidence.data.unmatched_playbacks?.length,
      turns: turns.map((turn) => ({
        id: turn.turn_id,
        index: turn.turn_index,
        speech: turn.reply?.expected === false ? undefined : turn.reply?.speech_status,
        transcript: turn.reply?.expected === false ? undefined : turn.reply?.transcript_status,
        agentSpans: turn.segments
          .filter((span) => span.channel === agentChannel && span.start_s >= 0
            && span.end_s > span.start_s && span.start_s < recording.duration_s)
          .map((span) => ({ ...span, end_s: Math.min(span.end_s, recording.duration_s) })),
      })),
    });
    if (!parsed.success) continue;
    if (signal.success && signal.data?.recording_id === parsed.data.recordingId) parsed.data.signal = signal.data;
    recordings.push(parsed.data);
    if (dir === analysisDir) {
      const byIndex = new Map(parsed.data.turns.map((turn) => [turn.index, turn]));
      for (const family of ["response_metrics", "interruption_metrics"]) {
        const rows = (metrics[family] as { latency?: { turn_level?: unknown } } | undefined)?.latency?.turn_level;
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          const turn = byIndex.get(row?.turn_index);
          if (turn) Object.assign(row, { evidence_turn_id: turn.id, speech_status: turn.speech, transcript_status: turn.transcript });
        }
      }
    }
  }
  if (recordings.length) metrics.recording_analysis = recordings;
}
