import { useId, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";

const pageSize = 24;
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });

type CandidateToken = { token: string; logprob: number; bytes?: number[] | null };
type GeneratedToken = CandidateToken & { alternatives: CandidateToken[] };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readToken(value: unknown): CandidateToken | undefined {
  if (!record(value) || typeof value.token !== "string" || value.token.length > 1024
      || typeof value.logprob !== "number" || !Number.isFinite(value.logprob) || value.logprob > 0) return undefined;
  const bytes = value.bytes;
  if (bytes != null && (!Array.isArray(bytes) || bytes.length > 1024
      || !bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))) return undefined;
  return { token: value.token, logprob: value.logprob, bytes: bytes as CandidateToken["bytes"] };
}

function readEvidence(value: unknown): GeneratedToken[] | undefined {
  if (!record(value) || !Array.isArray(value.content) || !value.content.length || value.content.length > 4096) return undefined;
  const tokens: GeneratedToken[] = [];
  for (const entry of value.content) {
    if (!record(entry)) return undefined;
    const token = readToken(entry);
    const top = entry.top_logprobs ?? [];
    if (!token || !Array.isArray(top) || top.length > 20) return undefined;
    const alternatives: CandidateToken[] = [];
    for (const item of top) {
      const alternative = readToken(item);
      if (!alternative) return undefined;
      alternatives.push(alternative);
    }
    tokens.push({ ...token, alternatives });
  }
  return tokens;
}

function probability(logprob: number) {
  const value = Math.exp(logprob);
  return value < 0.0001 ? "<0.01%" : percent.format(value);
}

function tokenLabel(value: string) {
  return JSON.stringify(value);
}

function scoreTone(logprob: number) {
  if (logprob >= Math.log(0.9)) return "border-brand/35 bg-brand/15";
  if (logprob >= Math.log(0.5)) return "border-border bg-surface2";
  return "border-amber-700/40 bg-amber-300/15 dark:bg-amber-500/15";
}

export function TokenProbabilityInspector({ evidence }: { evidence: unknown }) {
  const tokens = useMemo(() => readEvidence(evidence), [evidence]);
  if (!tokens) return evidence == null ? null : <p role="status" className="text-xs text-muted">Token probability evidence is unavailable.</p>;
  return <details className="group rounded-lg border border-border bg-surface2/35">
    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2.5 text-sm font-medium focus-visible:outline-brand">
      <span className="flex items-center gap-2">
        <ChevronRight className="size-4 text-muted group-open:rotate-90" aria-hidden />
        Token probabilities
      </span>
      <span className="text-xs text-muted">{tokens.length.toLocaleString()} {tokens.length === 1 ? "token" : "tokens"}</span>
    </summary>
    <TokenEvidence tokens={tokens} />
  </details>;
}

function TokenEvidence({ tokens }: { tokens: readonly GeneratedToken[] }) {
  const title = useId();
  const [position, choose] = useState(0);
  const index = Math.min(position, tokens.length - 1);
  const first = Math.floor(index / pageSize) * pageSize;
  const window = tokens.slice(first, first + pageSize);
  const selected = tokens[index];
  const lowest = useMemo(() => tokens.reduce(
    (lowest, token, offset) => token.logprob < tokens[lowest].logprob ? offset : lowest, 0,
  ), [tokens]);
  const alternatives = selected.alternatives;

  return <section aria-label="Token probability evidence" aria-describedby={title} className="space-y-4 border-t border-border p-3 sm:p-4">
    <p className="text-xs text-muted" id={title}>Scores describe how likely the provider was to select each token at that step.</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" aria-label="Previous token" disabled={index === 0} onClick={() => choose(index - 1)}>
        <ChevronLeft className="size-4" aria-hidden />
      </Button>
      <Button type="button" variant="outline" size="sm" aria-label="Next token" disabled={index === tokens.length - 1} onClick={() => choose(index + 1)}>
        <ChevronRight className="size-4" aria-hidden />
      </Button>
      <span className="text-xs tabular-nums text-muted">Token {index + 1} of {tokens.length}</span>
      {tokens.length > 1 && <Button type="button" variant="ghost" size="sm" onClick={() => choose(lowest)}>Lowest probability</Button>}
    </div>
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>Showing tokens {first + 1}–{first + window.length}</span>
        {tokens.length > pageSize && <div className="flex gap-2">
          <button type="button" className="text-brand underline disabled:cursor-default disabled:opacity-45"
            disabled={first === 0} onClick={() => choose(first - pageSize)}>Previous group</button>
          <button type="button" className="text-brand underline disabled:cursor-default disabled:opacity-45"
            disabled={first + pageSize >= tokens.length} onClick={() => choose(first + pageSize)}>Next group</button>
        </div>}
      </div>
      <div className="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label="Generated tokens">
        {window.map((row, offset) => {
          const absolute = first + offset;
          const preview = row.token.length > 24 ? `${row.token.slice(0, 24)}…` : row.token;
          return <button key={absolute} type="button" aria-pressed={absolute === index}
            aria-label={`Inspect token ${absolute + 1}, ${tokenLabel(preview)}`}
            className={cn("max-w-full truncate rounded-md border px-2 py-1.5 text-left font-mono text-xs",
              "hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
              scoreTone(row.logprob), absolute === index && "ring-2 ring-brand ring-offset-1 ring-offset-surface")}
            onClick={() => choose(absolute)}>{tokenLabel(preview)}</button>;
        })}
      </div>
    </div>
    <div className="min-w-0 rounded-lg border border-border bg-surface p-3" aria-live="polite">
      <header className="mb-3 flex flex-wrap items-baseline justify-between gap-1">
        <h4 className="text-sm font-semibold">Token {index + 1}</h4>
        <span className="text-xs font-medium tabular-nums">{probability(selected.logprob)} probability</span>
      </header>
      <bdi className="block wrap-anywhere font-mono text-sm">{tokenLabel(selected.token)}</bdi>
      <p className="mt-2 text-xs text-muted">Log probability <code className="text-fg">{selected.logprob}</code></p>
      {selected.bytes?.length ? <details className="mt-2 text-xs text-muted">
        <summary className="cursor-pointer">Token bytes</summary>
        <p className="mt-1 wrap-anywhere font-mono">{selected.bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(" ")}</p>
      </details> : null}
    </div>
    <div className="space-y-2">
      <h4 className="text-sm font-semibold">Provider alternatives</h4>
      {alternatives.length ? <ul aria-label="Provider alternatives" className="divide-y divide-border rounded-lg border border-border">
        {alternatives.map((row, offset) => <li key={offset} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 px-3 py-2 text-xs">
          <bdi className="wrap-anywhere font-mono">{tokenLabel(row.token)}</bdi>
          <div className="min-w-0 text-right tabular-nums">
            <p className="font-medium">{probability(row.logprob)}</p>
            <p className="text-muted">log {row.logprob}</p>
          </div>
        </li>)}
      </ul> : <p className="text-xs text-muted">No alternatives returned for this token.</p>}
    </div>
  </section>;
}
