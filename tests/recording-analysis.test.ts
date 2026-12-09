import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordingAnalyses } from "../shared/recording-analysis";
import { mergeChunkMetrics } from "../vox_eval_agentd/chunking";
import { attachRecordingAnalysis } from "../vox_eval_agentd/recording-analysis";

describe("aeval recording evidence", () => {
  it("keeps capture findings and distinguishes silence from unavailable text across chunks", () => {
    const session = mkdtempSync(join(tmpdir(), "vox-evidence-"));
    try {
      const recordingId = `sha256:${"a".repeat(64)}`;
      const turn0 = `${recordingId}:turn:0`;
      const turn1 = `${recordingId}:turn:1`;
      mkdirSync(join(session, "analysis"));
      writeFileSync(join(session, "analysis", "reply_evidence.json"), JSON.stringify({
        schema: "aeval.reply_evidence.v1",
        recording: {
          recording_id: recordingId, duration_s: 8, path: "recordings/conversation.wav", capture_valid: true,
          channels: [{ speaker: "user", channel: 0 }, { speaker: "agent", channel: 1 }],
        },
        stt: { status: "disabled" },
        turns: [
          { turn_id: turn0, turn_index: 0, segments: [],
            reply: { expected: true, speech_status: "absent", transcript_status: "not_applicable" } },
          { turn_id: turn1, turn_index: 1, segments: [
            { channel: 0, start_s: 3, end_s: 4, text: "Caller text" },
            { channel: 1, start_s: 4.1, end_s: 5, text: "" },
          ], reply: { expected: true, speech_status: "present", transcript_status: "unavailable" } },
        ],
      }));
      const silent = { turn_index: 0 };
      const spoke = { turn_index: 1 };
      const metrics = {
        analysis_execution: { recording_id: recordingId, preset: "web_native.yaml" },
        signal_integrity: {
          schema: "aeval.signal_integrity.v1", detector_version: "1.0.0", recording_id: recordingId,
          checks: { clipping: { status: "checked", findings: [{ channel: 1, speaker: "agent", start_s: 4.8, end_s: 4.8018, peak_full_scale: 0.99997 }] } },
        },
        response_metrics: { latency: { turn_level: [silent, spoke] } },
      };
      attachRecordingAnalysis(metrics, session);
      expect(silent).toMatchObject({ evidence_turn_id: turn0, speech_status: "absent", transcript_status: "not_applicable" });
      expect(spoke).toMatchObject({ evidence_turn_id: turn1, speech_status: "present", transcript_status: "unavailable" });
      const merged = mergeChunkMetrics(["chunk1", "chunk2"].map((artifactPrefix) => ({
        caseId: "RSP_BASIC", chunkId: artifactPrefix, sampleCount: 2, hasInterruptPhase: false,
        artifactPrefix, metrics,
      })));
      expect(recordingAnalyses(merged)).toEqual(["chunk1", "chunk2"].map((chunk) => expect.objectContaining({
        file: `${chunk}/recordings/conversation.wav`, recordingId, agentChannel: 1, sttStatus: "disabled",
        signal: metrics.signal_integrity,
        turns: [expect.objectContaining({ agentSpans: [] }), expect.objectContaining({ agentSpans: [{ start_s: 4.1, end_s: 5 }] })],
      })));
    } finally { rmSync(session, { recursive: true, force: true }); }
  });
});
