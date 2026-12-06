import { useState } from "react";
import { Button } from "@/components/ui";
import type { ProviderTranscript } from "@/surfaces/comparison/api";

const PAGE_SIZE = 50;

export function TranscriptOutput({ inference }: { inference: ProviderTranscript | { type: "embeddings" | "rerank" } }) {
  if (inference.type !== "transcription") {
    return <p className="text-sm text-muted">Read the structured output through the request result API.</p>;
  }
  const { text, language, duration, segments, words } = inference;
  return <div className="min-w-0 space-y-3">
    {(typeof language === "string" || validTime(duration)) && <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {typeof language === "string" && <div className="flex gap-2"><dt className="text-muted">Provider language</dt><dd>{language}</dd></div>}
      {validTime(duration) && <div className="flex gap-2"><dt className="text-muted">Provider duration</dt><dd>{formatTime(duration)}</dd></div>}
    </dl>}
    <pre aria-label="Transcript text" className="max-h-96 overflow-auto whitespace-pre-wrap wrap-break-word rounded-lg border border-border bg-surface2/60 p-4 font-mono text-sm leading-6">{text || "No speech transcribed."}</pre>
    {Array.isArray(segments) && <TimeRanges label="Segment timestamps" rows={segments} contentKey="text" />}
    {Array.isArray(words) && <TimeRanges label="Word timestamps" rows={words} contentKey="word" />}
  </div>;
}

function TimeRanges({ label, rows, contentKey }: {
  label: string; rows: { start: number; end: number; text?: string; word?: string }[]; contentKey: "text" | "word";
}) {
  const [page, setPage] = useState(0);
  const total = rows.length;
  const offset = page * PAGE_SIZE;
  return <details className="rounded-lg border border-border">
    <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{label} <span className="ml-1 text-muted">({total})</span></summary>
    {total > 0 ? <>
      <ol start={offset + 1} className="max-h-72 divide-y divide-border overflow-auto border-t border-border">
        {rows.slice(offset, offset + PAGE_SIZE).map((row, index) => {
          if (!row || !validTime(row.start) || !validTime(row.end) || row.end < row.start || typeof row[contentKey] !== "string") return null;
          return <li key={offset + index} className="grid gap-1 px-3 py-2 text-sm sm:grid-cols-[11rem_1fr]">
            <span className="font-mono text-xs tabular-nums text-muted">{formatTime(row.start)} – {formatTime(row.end)}</span>
            <span className="min-w-0 whitespace-pre-wrap wrap-break-word">{row[contentKey]}</span>
          </li>;
        })}
      </ol>
      {total > PAGE_SIZE && <div className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2">
        <Button type="button" variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
        <span className="text-xs tabular-nums text-muted">{offset + 1}–{Math.min(total, offset + PAGE_SIZE)} of {total}</span>
        <Button type="button" variant="outline" size="sm" disabled={offset + PAGE_SIZE >= total} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </> : <p className="border-t border-border px-3 py-2 text-sm text-muted">The provider reported no time ranges.</p>}
  </details>;
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86_400;
}

function formatTime(seconds: number): string {
  const millis = Math.round(seconds * 1000);
  const minutes = Math.floor(millis / 60_000);
  const wholeSeconds = String(Math.floor(millis / 1000) % 60).padStart(2, "0");
  return `${minutes}:${wholeSeconds}.${String(millis % 1000).padStart(3, "0")}`;
}
