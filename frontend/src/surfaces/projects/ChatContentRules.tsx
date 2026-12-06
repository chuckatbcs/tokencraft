import { useEffect, useRef, useState } from "react";
import { Button, Input, Textarea, ToggleChips } from "@/components/ui";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import { policyRequestTimeoutMs, type ChatContentRule, type ChatSensitiveAction, type ChatSensitiveDetector, type ChatSensitiveInfo } from "@/lib/routing-policy";

const limit = 8;
const ruleId = /^[a-z][a-z0-9_-]{0,39}$/;
const controlCharacter = /\p{Cc}/u;
const encoder = new TextEncoder();
const detectors: [ChatSensitiveDetector, string][] = [
  ["email", "Email addresses"],
  ["ipv4", "IPv4 addresses"],
  ["payment_card", "Payment card numbers"],
  ["us_phone", "US phone numbers"],
  ["us_ssn", "US Social Security numbers"],
];
const ruleActions = [
  { value: "redact", label: "Redact" },
  { value: "block", label: "Block" },
] as const;
const actions = [{ value: "off", label: "Off" }, ...ruleActions] as const;

function encodeFilters(filters: ChatSensitiveInfo) {
  return JSON.stringify(Object.fromEntries(detectors.flatMap(([detector]) => {
    const action = filters[detector];
    return action ? [[detector, action]] : [];
  })));
}

type ContentPolicyTarget = { accountId: string; projectId?: string };

export function ChatContentRules({ scope, initial, sensitive, onEdit }: {
  scope: ContentPolicyTarget;
  initial?: ChatContentRule[];
  sensitive?: ChatSensitiveInfo;
  onEdit: () => void;
}) {
  const [draft, setDraft] = useState(() => (initial ?? []).map((rule, key) => ({ ...rule, key })));
  const [applied, setApplied] = useState(() => JSON.stringify(initial ?? []));
  const [filters, setFilters] = useState(() => sensitive ?? {});
  const [appliedFilters, setAppliedFilters] = useState(() => encodeFilters(sensitive ?? {}));
  const [error, setError] = useState("");
  const nextKey = useRef(draft.length);
  const candidate = draft.map(({ id, pattern, action }) => ({ id, pattern, ...(action === "redact" && { action }) }));
  const encodedFilters = encodeFilters(filters);
  const dirty = JSON.stringify(candidate) !== applied || encodedFilters !== appliedFilters;

  function edit(key: number, field: "id" | "pattern", value: string) {
    setError("");
    setDraft((rows) => rows.map((row) => row.key === key ? { ...row, [field]: value } : row));
  }

  function changeAction(key: number, action: ChatSensitiveAction) {
    setError("");
    setDraft((rows) => rows.map((row) => row.key === key ? { ...row, action } : row));
  }

  function apply() {
    if (!candidate.every(({ id }) => ruleId.test(id)) || new Set(candidate.map(({ id }) => id)).size !== candidate.length) {
      setError("Use a unique ID for each rule. Start with a lowercase letter and use at most 40 letters, digits, underscores, or hyphens.");
      return;
    }
    if (!candidate.every(({ pattern }) => pattern && encoder.encode(pattern).length <= 256 && !controlCharacter.test(pattern))) {
      setError("Enter a regular expression of at most 256 UTF-8 bytes. Escape control characters.");
      return;
    }
    setError("");
    setApplied(JSON.stringify(candidate));
    setAppliedFilters(encodedFilters);
    onEdit();
  }

  return <div className="space-y-3">
    <input type="hidden" name="chat-content-rules" value={applied} />
    <input type="hidden" name="chat-sensitive-info" value={appliedFilters} />
    <p className="text-sm text-muted">{scope.projectId
      ? "Project rules apply alongside organization rules before dispatch. A block at either level rejects the request."
      : "Every project inherits these rules. Redact masks detected text and Block rejects matching requests."}</p>
    <fieldset className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
      <legend className="px-1 text-xs font-medium text-muted">Sensitive data</legend>
      {detectors.map(([detector, title]) => <div key={detector} className="space-y-1 text-sm">
        <p>{title}</p>
        <ToggleChips label={title} items={actions} value={filters[detector] ?? "off"} look="segmented"
          onValueChange={(value) => setFilters((current) => ({ ...current, [detector]: value === "off" ? undefined : value }))} />
      </div>)}
    </fieldset>
    {!draft.length && <p className="text-sm text-muted">No chat content rules configured.</p>}
    {draft.map(({ key, id, pattern, action }, index) => <fieldset key={key}
      className="grid items-end gap-2 rounded-lg border border-border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
      <legend className="px-1 text-xs font-medium text-muted">Rule {index + 1}</legend>
      <label className="min-w-0 space-y-1 text-sm">Rule ID
        <Input value={id} maxLength={40} spellCheck={false}
          onChange={(event) => { event.stopPropagation(); edit(key, "id", event.target.value); }} />
      </label>
      <label className="min-w-0 space-y-1 text-sm">Regular expression
        <Input value={pattern} maxLength={256} spellCheck={false} className="font-mono"
          onChange={(event) => { event.stopPropagation(); edit(key, "pattern", event.target.value); }} />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <ToggleChips label={`Rule ${index + 1} action`} items={ruleActions} value={action ?? "block"}
          look="segmented" onValueChange={(value) => changeAction(key, value)} />
        <Button type="button" size="sm" variant="ghost" aria-label={`Remove rule ${index + 1}`}
          onClick={() => { setError(""); setDraft((rows) => rows.filter((row) => row.key !== key)); }}>
          Remove
        </Button>
      </div>
    </fieldset>)}
    {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant="outline" disabled={draft.length >= limit}
        onClick={() => {
          const key = nextKey.current++;
          setDraft((rows) => [...rows, { key, id: "", pattern: "" }]);
        }}>Add rule</Button>
      <Button type="button" size="sm" disabled={!dirty} onClick={apply}>Apply rules</Button>
    </div>
    <ChatContentPreview scope={scope} rules={candidate} filters={filters} />
  </div>;
}

type Preview = { outcome: "clear" } | { outcome: "blocked"; rule_id: string } | { outcome: "redacted"; text: string };

function ChatContentPreview({ scope, rules, filters }: { scope: ContentPolicyTarget; rules: ChatContentRule[]; filters: ChatSensitiveInfo }) {
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const [feedback, setFeedback] = useState<{ body: string; result?: Preview; error?: string }>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const body = JSON.stringify({ text, chat_content_rules: rules, chat_sensitive_info: filters });
  const current = feedback?.body === body ? feedback : undefined;
  const tooLarge = encoder.encode(text).length > 6000;

  async function preview() {
    const controller = new AbortController();
    active.current = controller;
    const deadline = AbortSignal.timeout(policyRequestTimeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const params = new URLSearchParams({ account_id: scope.accountId });
    if (scope.projectId) params.set("project_id", scope.projectId);
    setRunning(true);
    setFeedback(undefined);
    try {
      const result = await gatewayRequest<Preview>(`/v1/routing-policy/chat-content/preview?${params}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal, body,
      });
      if (!controller.signal.aborted) setFeedback({ body, result });
    } catch (error) {
      if (!controller.signal.aborted) setFeedback({ body, error: deadline.aborted ? "The preview timed out." : errorMessage(error) });
    } finally {
      if (!controller.signal.aborted) setRunning(false);
    }
  }

  return <fieldset className="space-y-2 rounded-lg border border-border p-3">
    <legend className="px-1 text-xs font-medium text-muted">Test draft rules</legend>
    <label className="block space-y-1 text-sm">Sample user text
      <Textarea rows={3} maxLength={6000} value={text} placeholder="Contact test@example.com."
        onChange={(event) => { event.stopPropagation(); setText(event.target.value); }} />
    </label>
    {tooLarge && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">Use up to 6,000 UTF-8 bytes.</p>}
    <Button type="button" size="sm" variant="outline" disabled={running || tooLarge || !text.trim()} onClick={() => void preview()}>
      {running ? "Testing…" : "Test sample"}
    </Button>
    {current?.error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{current.error}</p>}
    {current?.result && <div role="status" className="space-y-1 text-sm">
      {current.result.outcome === "clear" && <p>No rules matched the sample.</p>}
      {current.result.outcome === "blocked" && <p>Blocked by <code>{current.result.rule_id}</code>.</p>}
      {current.result.outcome === "redacted" && <>
        <p>Redacted user text</p>
        <pre className="whitespace-pre-wrap break-all rounded-md bg-surface p-2 text-xs">{current.result.text}</pre>
      </>}
    </div>}
  </fieldset>;
}
