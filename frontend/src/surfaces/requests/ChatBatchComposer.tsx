import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { FileUp } from "lucide-react";
import { Button, Card, Input, Select, Textarea } from "@/components/ui";
import { isDefiniteClientRejection } from "@/lib/api";
import type { ProjectScope } from "@/lib/gateway";
import { batchIdPattern, chatBatchesApi, type BatchInput, type ChatBatch } from "./chatBatchesApi";

const maxRows = 32;
const maxBytes = 256 * 1024;
const keyPattern = /^[A-Za-z0-9._:-]{8,128}$/;
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const customIdPattern = /^[A-Za-z0-9_.:-]{1,64}$/;

function isObject(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function parseRows(source: string, mode: "text" | "jsonl", model: string): BatchInput {
  const lines = source.split(/\r?\n/).flatMap((line, index) => line.trim() ? [{ line, number: index + 1 }] : []);
  if (lines.length < 1 || lines.length > maxRows) throw new Error(`Supply between 1 and ${maxRows} rows.`);
  if (mode === "text" && !modelPattern.test(model)) throw new Error("Enter a TokenCraft model alias.");
  const seen = new Set<string>();
  const requests = lines.map(({ line, number }) => {
    if (mode === "text") return { custom_id: `row-${number}`, body: { model, messages: [{ role: "user", content: line }] } };
    let row: unknown;
    try { row = JSON.parse(line); } catch { throw new Error(`Line ${number} must contain one JSON object.`); }
    if (!isObject(row) || !isObject(row.body) || typeof row.custom_id !== "string" || !customIdPattern.test(row.custom_id)
        || Object.keys(row).some((key) => key !== "body" && key !== "custom_id")) {
      throw new Error(`Line ${number} needs a valid custom_id and a chat request body.`);
    }
    if (seen.has(row.custom_id)) throw new Error(`Line ${number} repeats a custom_id.`);
    seen.add(row.custom_id);
    return { custom_id: row.custom_id, body: row.body };
  });
  const input = { requests };
  if (new TextEncoder().encode(JSON.stringify(input)).length > maxBytes) throw new Error("Batch requests must fit within 256 KiB.");
  return input;
}

type Attempt = { key: string; input: BatchInput };

export function ChatBatchComposer({ scope, clientRef, onCreated }: {
  scope: ProjectScope; clientRef: string; onCreated: (batch: ChatBatch) => void;
}) {
  const heading = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | undefined>(undefined);
  const [mode, setMode] = useState<"text" | "jsonl">("text");
  const [model, setModel] = useState("");
  const [text, setText] = useState("");
  const [jsonl, setJsonl] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState<Attempt>();
  useEffect(() => () => active.current?.abort(), []);

  async function send(next: Attempt) {
    if (active.current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    active.current = controller;
    setAttempt(next);
    setBusy(true);
    setError("");
    try {
      const batch = await chatBatchesApi.create(scope, clientRef, next.input, next.key, signal);
      signal.throwIfAborted();
      const suffix = new URLSearchParams({ account_id: scope.account_id, project_id: scope.project_id });
      if (!batch || !batchIdPattern.test(batch.id) || batch.status_url !== `/v1/chat/batches/${batch.id}?${suffix}`) {
        throw new Error("Incomplete batch receipt");
      }
      setAttempt(undefined);
      setText("");
      setJsonl("");
      setKeyDraft("");
      onCreated(batch);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (isDefiniteClientRejection(failure, signal) && failure.status !== 429
        && !["quote_stale", "managed_credits_paused"].includes(failure.code)) {
        setAttempt(undefined);
        setError(failure.message);
      } else {
        setError("The batch receipt could not be confirmed. Retry with this key to recover the same batch.");
      }
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (attempt || active.current) return;
    try {
      const key = keyDraft.trim() || crypto.randomUUID();
      if (!keyPattern.test(key)) throw new Error("Use 8–128 ASCII letters, numbers, or . _ : - for the idempotency key.");
      void send({ key, input: parseRows(mode === "text" ? text : jsonl, mode, model.trim()) });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t prepare the batch.");
    }
  }

  return <section aria-labelledby={heading}>
    <Card className="space-y-4 p-4 sm:p-5">
      <h3 id={heading} className="font-display text-lg font-semibold">New chat batch</h3>
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {attempt ? <div className="space-y-2">
        <label className="block max-w-sm text-sm font-medium">Batch idempotency key
          <Input value={attempt.key} readOnly spellCheck={false} className="mt-1 font-mono" />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => void send(attempt)}>{busy ? "Submitting…" : "Retry batch submission"}</Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => {
            setKeyDraft(attempt.key);
            setAttempt(undefined);
            setError("");
          }}>Return to draft</Button>
        </div>
      </div> : <form onSubmit={submit} className="space-y-3" aria-label="Submit chat batch">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block w-full max-w-48 text-sm font-medium">Input format
            <Select value={mode} className="mt-1" onValueChange={(value) => { setMode(value === "jsonl" ? "jsonl" : "text"); setError(""); }}>
              <option value="text">One prompt per line</option>
              <option value="jsonl">JSON Lines</option>
            </Select>
          </label>
          {mode === "text" && <label className="block w-full max-w-xs text-sm font-medium">Model alias
            <Input value={model} className="mt-1" required maxLength={64} spellCheck={false} onChange={(event) => setModel(event.target.value)} />
          </label>}
          {mode === "jsonl" && <div>
            <Button type="button" variant="outline" onClick={() => fileInput.current?.click()}>
              <FileUp className="h-4 w-4" aria-hidden /> Load JSONL
            </Button>
            <input ref={fileInput} type="file" accept=".jsonl,.ndjson,application/x-ndjson" className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                if (file.size > maxBytes) { setError("Choose a JSONL file under 256 KiB."); return; }
                void file.text().then((value) => { setJsonl(value); setError(""); })
                  .catch(() => setError("Couldn’t read the JSONL file."));
              }} />
          </div>}
        </div>
        <label className="block text-sm font-medium">{mode === "text" ? "Prompts, one per line" : "JSONL rows"}
          <Textarea className={`mt-1 w-full ${mode === "jsonl" ? "font-mono" : ""}`} rows={6} required spellCheck={mode === "text"}
            value={mode === "text" ? text : jsonl} onChange={(event) => (mode === "text" ? setText : setJsonl)(event.target.value)} />
        </label>
        <p className="text-xs text-muted">Up to {maxRows} requests. {mode === "jsonl" && "Each line contains a custom_id and a body."}</p>
        <details className="text-sm text-muted">
          <summary className="cursor-pointer">Use an existing idempotency key</summary>
          <label className="mt-2 block max-w-sm text-sm font-medium">Idempotency key
            <Input value={keyDraft} onChange={(event) => setKeyDraft(event.target.value)} spellCheck={false} maxLength={128} />
          </label>
        </details>
        <Button type="submit">Submit batch</Button>
      </form>}
    </Card>
  </section>;
}
