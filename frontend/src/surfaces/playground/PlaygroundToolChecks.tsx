import { useEffect, useRef, useState, type FormEvent } from "react";
import { ListChecks } from "lucide-react";
import { Button, Card, Textarea } from "@/components/ui";
import { errorMessage, gatewayRequest, type ProjectScope } from "@/lib/gateway";

const issueLabels = {
  required_tool_missing: "The contract requires a tool call.",
  parallel_calls_disabled: "The contract permits one call per turn.",
  unexpected_tool_sequence: "The calls differ from the expected function sequence.",
  duplicate_call_id: "This call ID already appears in the turn.",
  unknown_tool: "The function is missing from the tool declarations.",
  disallowed_tool: "The tool choice excludes this function.",
  malformed_arguments: "The arguments are malformed JSON.",
  duplicate_argument_key: "An argument object repeats a JSON key.",
  arguments_must_be_object: "The arguments must decode to a JSON object.",
  schema_mismatch: "The argument object violates the declared schema.",
  arguments_unrepresentable: "The gateway could not represent an argument value.",
  schema_unverified: "The gateway could not verify the argument schema.",
  assertion_call_missing: "The call targeted by the argument check is missing.",
  argument_path_missing: "The path specified by the argument check is missing.",
  argument_value_mismatch: "The argument differs from the expected value.",
};

const statusLabels = { passed: "Passed", failed: "Failed", inconclusive: "Inconclusive" };
type ToolCaseReport = {
  status: keyof typeof statusLabels;
  issues: { code: keyof typeof issueLabels; call_index?: number; assertion_index?: number }[];
};

const bookingCall = { type: "function", id: "call_fixture", function: { name: "find_booking", arguments: '{"booking_id":"demo-42"}' } };
const example = JSON.stringify({
  tools: [{
    type: "function",
    function: {
      name: "find_booking",
      parameters: { type: "object", properties: { booking_id: { type: "string" } },
        required: ["booking_id"], additionalProperties: false },
    },
  }],
  parallel_tool_calls: false,
  cases: [
    { tool_calls: [bookingCall], expected_tools: ["find_booking"],
      argument_checks: [{ call_index: 0, pointer: "/booking_id", equals: "demo-42" }] },
    { tool_calls: [], expected_tools: [] },
    { tool_calls: [{ ...bookingCall, function: { ...bookingCall.function, arguments: '{"booking_id":42}' } }],
      expected_tools: ["find_booking"] },
  ],
}, null, 2);

export function PlaygroundToolChecks({ scope, clientRef }: { scope: ProjectScope; clientRef: string | null }) {
  const [raw, setRaw] = useState("");
  const [report, setReport] = useState<ToolCaseReport[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function edit(value: string) {
    setRaw(value);
    setReport(undefined);
    setError("");
  }

  async function check(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    setError("");
    setReport(undefined);
    let input: { cases: unknown[] };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !("cases" in parsed) || !Array.isArray(parsed.cases)
          || parsed.cases.length < 1 || parsed.cases.length > 16) throw new Error();
      input = parsed as typeof input;
    } catch {
      setError("Enter a JSON object with one through sixteen cases.");
      return;
    }
    if (new TextEncoder().encode(raw).length > 128 * 1024) {
      setError("The suite exceeds 128 KiB. Reduce the test cases or argument sizes.");
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    pending.current = controller;
    setBusy(true);
    try {
      const result = await gatewayRequest<{ cases: ToolCaseReport[] }>(
        `/v1/chat/tool-checks?${new URLSearchParams(scope)}`, {
          method: "POST", body: raw, cache: "no-store", redirect: "error", signal,
          headers: { "Content-Type": "application/json", ...(clientRef && { "X-TokenCraft-Client-Ref": clientRef }) },
        });
      signal.throwIfAborted();
      if (!Array.isArray(result?.cases) || result.cases.length !== input.cases.length
          || !result.cases.every((row) => row && Object.hasOwn(statusLabels, row.status) && Array.isArray(row.issues))) {
        throw new Error("The gateway returned an incomplete tool check report.");
      }
      setReport(result.cases);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(signal.aborted ? "The tool check timed out. Run the suite again." : errorMessage(cause));
      }
    } finally {
      if (pending.current === controller) pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
    <Card className="min-w-0 space-y-4 p-4 sm:p-6">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><ListChecks className="size-4 text-brand" aria-hidden /> Tool contract checks</h2>
      <p className="text-sm text-muted">Test completed assistant turns against the same tool rules the gateway uses to evaluate provider replies. Checks run without tool execution or model spend.</p>
      <form className="space-y-3" onSubmit={(event) => void check(event)}>
        <label className="block space-y-1.5 text-sm font-medium">
          Tool suite JSON
          <Textarea className="min-h-72 resize-y font-mono text-xs" value={raw} spellCheck={false} autoComplete="off" readOnly={busy}
            onChange={(event) => edit(event.target.value)} aria-describedby="tool-suite-help" placeholder='{"tools": [], "cases": [{"tool_calls": []}]}' />
        </label>
        <p id="tool-suite-help" className="text-xs text-muted">Use Chat Completions tool definitions and tool_calls. Set expected_tools to check the call order and argument_checks to compare specific JSON values.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !raw.trim()}>{busy ? "Checking…" : "Run checks"}</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => edit(example)}>Load sample suite</Button>
        </div>
        {error && <p role="alert" className="text-sm text-muted">{error}</p>}
      </form>
    </Card>
    <Card className="min-w-0 space-y-3 p-4 sm:p-6" aria-label="Tool check results">
      <h2 className="text-lg font-semibold">Results</h2>
      {report ? <>
        <p role="status" className="text-sm text-muted">{report.filter((row) => row.status === "passed").length} of {report.length} cases passed</p>
        <ol className="divide-y divide-border">
          {report.map(({ status, issues }, index) => <li key={index} className="space-y-2 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm">
              <h3 className="font-medium">Case {index + 1}</h3>
              <span className={status === "passed" ? "font-medium text-brand" : "font-medium"}>{statusLabels[status]}</span>
            </div>
            {issues.length > 0 && <ul className="space-y-1 text-sm text-muted">
              {issues.map(({ code, call_index, assertion_index }, number) => <li key={number}>
                {Number.isInteger(call_index) && call_index !== undefined ? `Call ${call_index + 1} · ` : ""}
                {Number.isInteger(assertion_index) && assertion_index !== undefined ? `Argument check ${assertion_index + 1} · ` : ""}
                {Object.hasOwn(issueLabels, code) ? issueLabels[code] : "The gateway reported an unrecognized issue."}
              </li>)}
            </ul>}
          </li>)}
        </ol>
      </> : <p role="status" className="text-sm text-muted">{busy ? "Evaluating the submitted turns…" : "Run a suite to review each turn."}</p>}
    </Card>
  </div>;
}
