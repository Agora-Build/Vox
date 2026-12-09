import { z } from "zod";

const turn = z.object({
  id: z.string().min(1).max(150),
  startS: z.number().finite().nonnegative(),
  endS: z.number().finite().nonnegative(),
});

export const VOICE_AUDIO_LIMIT = 256 * 1024 * 1024;

export const voiceInputsSchema = z.array(z.object({
  name: z.string().max(512),
  key: z.string().max(550),
  size: z.number().int().positive().max(VOICE_AUDIO_LIMIT),
  recordingId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  agentChannel: z.number().int().min(0).max(1),
  turns: z.array(turn).min(1),
})).min(1);

export type VoiceInputs = z.infer<typeof voiceInputsSchema>;

export const voiceCompletionSchema = z.object({
  profileVersion: z.string().min(1).max(100),
  scores: z.array(z.array(z.number().finite().min(0).max(10).nullable())),
});

export interface VoiceNaturalness {
  status: "queued" | "running" | "completed" | "failed";
  result: {
    score: number | null;
    ratedTurns: number;
    eligibleTurns: number;
    profileVersion: string;
    recordings: Array<{
      file: string;
      turns: Array<z.infer<typeof turn> & { score: number | null }>;
    }>;
  } | null;
}
