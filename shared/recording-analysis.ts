import { z } from "zod";

const time = z.number().finite().nonnegative();
const span = z.object({ start_s: time, end_s: time }).refine((v) => v.end_s > v.start_s);
const speechStatus = z.enum(["present", "absent", "unknown"]);
const transcriptStatus = z.enum(["available", "unavailable", "not_applicable"]);
const recordingId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const turnId = z.string().max(150);

export const signalIntegritySchema = z.object({
  schema: z.literal("aeval.signal_integrity.v1"),
  recording_id: recordingId,
  detector_version: z.string(),
  checks: z.record(z.object({
    status: z.enum(["checked", "partial", "unavailable"]),
    findings: z.array(z.object({
      start_s: time,
      end_s: time,
      channel: z.number().int().nonnegative(),
      speaker: z.string().optional(),
    }).passthrough()),
  }).passthrough()),
}).passthrough();

export const recordingAnalysisSchema = z.object({
  recordingId,
  file: z.string().max(512),
  agentChannel: z.number().int().min(0).max(1).optional(),
  captureValid: z.boolean().nullish(),
  preset: z.string().optional(),
  sttStatus: z.string().optional(),
  signal: signalIntegritySchema.optional(),
  unmatchedPlaybacks: z.number().int().nonnegative().optional(),
  turns: z.array(z.object({
    id: turnId,
    index: z.number().int().nonnegative(),
    speech: speechStatus.optional(),
    transcript: transcriptStatus.optional(),
    agentSpans: z.array(span),
  })),
});

export type RecordingAnalysis = z.infer<typeof recordingAnalysisSchema>;

export function recordingAnalyses(raw: unknown): RecordingAnalysis[] {
  const recordings = (raw as { recording_analysis?: unknown } | null)?.recording_analysis;
  if (!Array.isArray(recordings)) return [];
  return recordings.flatMap((entry) => {
    const parsed = recordingAnalysisSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}
