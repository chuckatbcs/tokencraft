import { useEffect, useRef, useState, type FormEvent } from "react";
import { ShieldCheck } from "lucide-react";
import { Button, Card, Input } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { gatewayRequest, isGatewayEndpointUnavailable } from "@/lib/gateway";

type Policy = {
  account_id: string;
  revision: number;
  maximum_days: number | null;
  preview?: { maximum_days: number; as_of: string; account_keys: number; project_keys: number; management_keys: number };
};

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function validDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 365;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checked(value: Policy, account: string, requestedPreview?: number) {
  if (!value || value.account_id !== account || !count(value.revision)
    || (value.maximum_days !== null && !validDays(value.maximum_days))) {
    throw new Error("The gateway returned a lifetime policy for a different organization.");
  }
  if (requestedPreview !== undefined) {
    const preview = value.preview;
    if (!preview || preview.maximum_days !== requestedPreview || !Number.isFinite(Date.parse(preview.as_of))
      || !count(preview.account_keys) || !count(preview.project_keys) || !count(preview.management_keys)) {
      throw new Error("The gateway returned incomplete lifetime impact evidence.");
    }
  }
  return value;
}

export function OrganizationKeyLifetime({ account, onSaved }: { account: string; onSaved: () => void }) {
  const [policy, setPolicy] = useState<Policy>();
  const [draft, setDraft] = useState("");
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<"preview" | "save">();
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const inFlight = useRef<AbortController | null>(null);
  const path = `/v1/organizations/${encodeURIComponent(account)}/key-lifetime`;
  const days = Number(draft);
  const preview = policy?.preview?.maximum_days === days ? policy.preview : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    gatewayRequest<Policy>(path, { signal, cache: "no-store", redirect: "error" }).then(value => {
      if (controller.signal.aborted) return;
      const current = checked(value, account);
      setPolicy(current);
      setDraft(current.maximum_days?.toString() ?? "");
      setLoaded(true);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setIssue(isGatewayEndpointUnavailable(cause) || (cause instanceof ApiError && cause.status === 404)
        ? "Lifetime policy is unavailable on this gateway." : "Couldn’t read the organization’s key lifetime policy.");
      setLoaded(true);
    });
    return () => controller.abort();
  }, [account, path, revision]);

  useEffect(() => () => inFlight.current?.abort(), []);

  function reload() {
    setPolicy(undefined);
    setLoaded(false);
    setRevision(current => current + 1);
  }

  async function perform(operation: "preview" | "save", maximumDays: number | null) {
    if (!policy || inFlight.current) return;
    if (operation === "preview" && !validDays(maximumDays)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    inFlight.current = controller;
    setBusy(operation);
    setIssue("");
    setNotice("");
    try {
      const received = await gatewayRequest<Policy>(
        operation === "preview" ? `${path}?preview_days=${maximumDays}` : path,
        operation === "preview" ? { signal, cache: "no-store", redirect: "error" } : {
          method: "PUT", headers: { "Content-Type": "application/json" }, signal, cache: "no-store", redirect: "error",
          body: JSON.stringify({ expected_revision: policy.revision, maximum_days: maximumDays }),
        },
      );
      if (controller.signal.aborted) return;
      const result = checked(received, account, operation === "preview" ? maximumDays ?? undefined : undefined);
      if (operation === "save" && (result.maximum_days !== maximumDays || result.revision < policy.revision)) {
        throw new Error("The saved policy could not be verified.");
      }
      setPolicy(result);
      if (operation === "save") {
        setDraft(result.maximum_days?.toString() ?? "");
        setNotice(result.maximum_days === null ? "Organization lifetime limit removed." : `Maximum key lifetime set to ${result.maximum_days} days.`);
        onSaved();
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (operation === "save") {
        setIssue(cause instanceof ApiError && cause.status === 409
          ? "The lifetime policy changed. Review the current revision before applying changes."
          : "Couldn’t confirm the lifetime change. Check the current policy before retrying.");
        reload();
      } else {
        setIssue("Couldn’t calculate impact for this lifetime.");
      }
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
      if (!controller.signal.aborted) setBusy(undefined);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (validDays(days)) void perform("preview", days);
  }

  return <section aria-label="Organization key lifetime"><Card className="space-y-3 p-4">
    <h2 className="flex items-center gap-2 font-display font-semibold"><ShieldCheck className="size-4 text-brand" aria-hidden /> Maximum key lifetime</h2>
    <p className="text-sm text-muted">
      Set a maximum for organization, project inference, and management keys. An indefinite key or a key whose stored lifetime exceeds the limit is blocked as soon as the policy applies.
    </p>
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {issue && <p role="alert" className="text-sm text-muted">{issue}</p>}
    {!loaded && <p role="status" className="text-sm text-muted">Loading lifetime policy…</p>}
    {loaded && !policy && <Button type="button" size="sm" variant="ghost" onClick={() => { setIssue(""); reload(); }}>Retry lifetime settings</Button>}
    {policy && <>
      <p className="text-sm font-medium">{policy.maximum_days === null ? "No organization maximum configured." : `Current maximum ${policy.maximum_days} days.`}</p>
      <form aria-label="Review maximum key lifetime" className="flex flex-wrap items-end gap-2" onSubmit={submit}>
        <label className="w-44 space-y-1 text-xs font-medium">Maximum lifetime (days)
          <Input type="number" min={1} max={365} value={draft} disabled={Boolean(busy)}
            placeholder="1–365" onChange={(event) => { setDraft(event.target.value); setNotice(""); }} />
        </label>
        <Button type="submit" variant="outline" size="sm" disabled={!validDays(days) || Boolean(busy)}>
          {busy === "preview" ? "Checking impact…" : "Preview impact"}
        </Button>
        {policy.maximum_days !== null && <Button type="button" variant="ghost" size="sm" disabled={Boolean(busy)}
          onClick={() => void perform("save", null)}>Remove lifetime limit</Button>}
      </form>
      {preview && <section aria-label="Lifetime impact preview" className="space-y-2 rounded-lg border border-border bg-surface2/40 p-3">
        <h3 className="text-sm font-semibold">Credentials that would fail the {days}-day limit</h3>
        <dl className="grid gap-2 text-sm sm:grid-cols-3">
          {[
            ["Organization keys", preview.account_keys], ["Project inference keys", preview.project_keys], ["Management keys", preview.management_keys],
          ].map(([label, value]) => <div key={label} className="flex justify-between gap-2 sm:block">
            <dt className="text-xs text-muted">{label}</dt><dd className="font-semibold tabular-nums">{value.toLocaleString()}</dd>
          </div>)}
        </dl>
        <p className="text-xs text-muted">Active stored credentials as of <time dateTime={preview.as_of}>{date.format(new Date(preview.as_of))} UTC</time>.</p>
        <Button type="button" size="sm" disabled={days === policy.maximum_days || Boolean(busy)} onClick={() => void perform("save", days)}>
          {busy === "save" ? "Saving policy…" : `Apply ${days}-day maximum`}
        </Button>
      </section>}
    </>}
  </Card></section>;
}
