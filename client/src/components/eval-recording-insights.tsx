import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { RecordingAnalysis } from "@shared/recording-analysis";
import type { VoiceNaturalness } from "@shared/voice-naturalness";
import { scorerText, voiceStatusText } from "@/lib/post-eval-status";

function TimeLink({ file, seconds, playAt }: {
  file: string;
  seconds: number;
  playAt?: (file: string, seconds: number) => void;
}) {
  const time = `${seconds.toFixed(3)}s`;
  return playAt
    ? <button type="button" className="font-mono text-primary underline underline-offset-2" onClick={() => playAt(file, seconds)} aria-label={`Seek ${file} to ${time}`}>{time}</button>
    : <span className="font-mono">{time}</span>;
}

export function EvalRecordingInsights({ recordings, voice, playAt }: {
  recordings: RecordingAnalysis[];
  voice?: VoiceNaturalness;
  playAt?: (file: string, seconds: number) => void;
}) {
  return <>
    {/* No card at all for results without capture evidence (legacy and phone results). */}
    {recordings.length > 0 && <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Audio Capture</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {recordings.map((recording) => {
          const checks = Object.entries(recording.signal?.checks ?? {});
          const issueTurns = recording.turns.filter((turn) =>
            turn.speech === "absent" || turn.speech === "unknown"
            || (turn.speech === "present" && turn.transcript === "unavailable"));
          return <div key={recording.file} className="space-y-1.5">
            <p className="break-all font-medium">{recording.file}</p>
            {!checks.length && <p className="text-muted-foreground">Capture checks unavailable.</p>}
            {checks.map(([type, check]) => {
              const label = type === "clipping" ? "Clipping" : type === "dropout" ? "Dropout candidates" : type;
              return <div key={type}>
                <span className="text-muted-foreground">{label} · {check.status === "checked"
                  ? (check.findings.length ? `${check.findings.length} found` : "None detected")
                  : check.status === "partial" ? "Partially checked" : "Unavailable"}</span>
                <ul className="mt-1 space-y-1">
                  {check.findings.map((finding, index) =>
                    <li key={index} className="flex flex-wrap gap-x-2 text-xs">
                      <span className="capitalize">{finding.speaker || `Channel ${finding.channel + 1}`}</span>
                      <TimeLink file={recording.file} seconds={finding.start_s} playAt={playAt} />
                      <span>– {finding.end_s.toFixed(3)}s</span>
                      {typeof finding.peak_full_scale === "number" && <span>{(finding.peak_full_scale * 100).toFixed(2)}% of full scale</span>}
                      {typeof finding.depth_db === "number" && <span>{finding.depth_db.toFixed(1)} dB drop</span>}
                    </li>,
                  )}
                </ul>
              </div>;
            })}
            {issueTurns.map((turn) => <p key={turn.id} className="text-xs">
              Turn {turn.index + 1} · {turn.speech === "absent" ? "No reply" : turn.speech === "unknown" ? "Reply unknown" : "Transcript unavailable"}
            </p>)}
            {!!recording.unmatchedPlaybacks && <p className="text-xs">{recording.unmatchedPlaybacks} prompts with unknown reply status</p>}
          </div>;
        })}
      </CardContent>
    </Card>}
    {voice && <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Agent Voice Naturalness</CardTitle>
        <CardDescription>{voiceStatusText(voice)}</CardDescription>
      </CardHeader>
      {voice.result && <CardContent className="space-y-3">
        <div>
          <p className="text-2xl font-semibold tabular-nums">{voice.result.score === null ? "Unavailable" : `${voice.result.score.toFixed(1)} / 10`}</p>
          {scorerText(voice.result.scorer) && <p className="text-xs text-muted-foreground" data-testid="voice-scorer"
            title={voice.result.scorer?.sondaVersion ? `Sonda ${voice.result.scorer.sondaVersion}` : undefined}>
            {scorerText(voice.result.scorer)}
          </p>}
        </div>
        {voice.result.recordings.map((recording) => <div key={recording.file} className="space-y-1">
          <p className="break-all text-xs font-medium">{recording.file}</p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {recording.turns.map((turn) => <li key={turn.id} className="text-xs">
              <TimeLink file={recording.file} seconds={turn.startS} playAt={playAt} />
              <span className="ml-1">{turn.score === null ? "Unavailable" : `${turn.score.toFixed(1)} / 10`}</span>
            </li>)}
          </ul>
        </div>)}
      </CardContent>}
    </Card>}
  </>;
}
