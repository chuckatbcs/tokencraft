import { useMemo, useState } from "react";
import { Input } from "@/components/ui";
import type { EvidenceStep, EvidenceTone } from "@/surfaces/comparison/api";
import { durationLabel } from "./traceTiming";

const levels = { ok: "Info", active: "Info", neutral: "Info", warning: "Warning", error: "Error" } satisfies Record<EvidenceTone, string>;

function recordedEvents(steps: EvidenceStep[]) {
  const events = new Map<string, { key: string; log: EvidenceStep["logs"][number]; steps: EvidenceStep[] }>();
  for (const step of steps) {
    for (const log of step.logs) {
      const key = JSON.stringify([log.at, log.code, log.severity, log.message]);
      const prior = events.get(key);
      if (!prior) events.set(key, { key, log, steps: [step] });
      else if (!prior.steps.includes(step)) prior.steps.push(step);
    }
  }
  return Array.from(events.values()).sort((a, b) => Date.parse(a.log.at) - Date.parse(b.log.at));
}

export function TraceEvents({ steps, start, onSelect }: { steps: EvidenceStep[]; start: number; onSelect: (id: string) => void }) {
  const events = useMemo(() => recordedEvents(steps), [steps]);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState("All levels");
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matching = events.filter(({ log, steps }) => {
    if (level !== "All levels" && levels[log.severity] !== level) return false;
    const text = [log.code, log.message, ...steps.flatMap(({ component, name }) => [component, name])].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });

  return (
    <details className="tc-trace-events border-b border-border px-4 py-3">
      <summary className="cursor-pointer text-sm font-semibold">
        Event log <span className="ml-1 font-mono text-xs font-normal text-muted">{events.length}</span>
      </summary>
      {events.length === 0 ? <p className="mt-3 text-xs text-muted">No standalone events were recorded for this request.</p> : <>
        <div className="mt-3 flex flex-wrap gap-2">
          <Input type="search" aria-label="Search trace events" value={query} placeholder="Search code, step, or message"
            className="max-w-xs flex-1 basis-48" onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="Event severity" value={level} onChange={(event) => setLevel(event.target.value)}
            className="min-h-control border border-line-strong bg-surface px-2 text-sm text-fg">
            {["All levels", "Info", "Warning", "Error"].map((value) => <option key={value}>{value}</option>)}
          </select>
        </div>
        <p role="status" className="mt-2 text-xs text-muted">{matching.length === 0 ? "No matching events" : `${matching.length} of ${events.length} events`}</p>
        <ol className="tc-trace-event-list mt-2 max-h-80 divide-y divide-border overflow-auto">
          {matching.map(({ key, log, steps }) => <li key={key} className="py-2">
            <div className="flex flex-wrap gap-x-3 font-mono text-xs">
              <time className="text-muted" dateTime={log.at} title={log.at}>+{durationLabel(Math.max(0, Date.parse(log.at) - start))}</time>
              <span className="tc-debug-tone font-semibold" data-tone={log.severity}>{levels[log.severity]}</span>
              <code className="wrap-break-word">{log.code}</code>
            </div>
            <p className="mt-1 text-xs">{log.message}</p>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
              {steps.map((step) => <button key={step.id} type="button"
                onClick={() => onSelect(step.id)} className="text-left text-xs text-brand underline underline-offset-2">{step.name}</button>)}
            </div>
          </li>)}
        </ol>
      </>}
    </details>
  );
}
