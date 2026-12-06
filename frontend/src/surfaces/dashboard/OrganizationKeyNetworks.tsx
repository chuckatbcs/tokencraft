import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, Card, Textarea } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, gatewayRequest } from "@/lib/gateway";

type Policy = {
  account_id: string;
  revision: number;
  networks: string[];
  source_ip: string | null;
  source_allowed: boolean;
};

function checked(value: Policy, account: string) {
  if (value?.account_id !== account || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !Array.isArray(value.networks) || value.networks.length > 32
    || value.networks.some((item) => typeof item !== "string" || !/^[0-9a-f:.]+\/\d{1,3}$/i.test(item))
    || (value.source_ip !== null && (typeof value.source_ip !== "string" || !/^[0-9a-f:.]+$/i.test(value.source_ip)))
    || typeof value.source_allowed !== "boolean") {
    throw new Error("The gateway returned an invalid network policy for this organization.");
  }
  return value;
}

export function OrganizationKeyNetworks({ account }: { account: string }) {
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<Policy>();
  const [draft, setDraft] = useState("");
  const [review, setReview] = useState<string[]>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const write = useRef<AbortController | undefined>(undefined);
  const path = `/v1/organizations/${encodeURIComponent(account)}/key-networks`;
  useEffect(() => () => write.current?.abort(), []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    setLoading(true);
    setIssue("");
    setReview(undefined);
    gatewayRequest<Policy>(path, { signal, cache: "no-store", redirect: "error" }).then(value => {
      signal.throwIfAborted();
      const current = checked(value, account);
      setPolicy(current);
      setDraft(current.networks.join("\n"));
    }).catch(error => {
      if (!controller.signal.aborted) {
        setPolicy(undefined);
        setIssue(error instanceof ApiError && [404, 405].includes(error.status)
          ? "Network policy is unavailable in this scope." : errorMessage(error));
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [account, open, path, refresh]);

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const networks = draft.split("\n").map(line => line.trim()).filter(Boolean);
    setIssue("");
    setNotice("");
    if (networks.length > 32 || networks.some(item => item.length > 54 || !/^[0-9a-f:.]+(?:\/\d{1,3})?$/i.test(item))) {
      setIssue("Enter up to 32 IPv4 or IPv6 addresses or networks, one per line.");
      return;
    }
    setReview(networks);
  }

  async function save() {
    if (!policy || !review || write.current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    write.current = controller;
    setBusy(true);
    setIssue("");
    try {
      const result = checked(await gatewayRequest<Policy>(path, {
        method: "PUT", headers: { "Content-Type": "application/json" }, signal, cache: "no-store", redirect: "error",
        body: JSON.stringify({ expected_revision: policy.revision, networks: review }),
      }), account);
      signal.throwIfAborted();
      setPolicy(result);
      setDraft(result.networks.join("\n"));
      setReview(undefined);
      setNotice(result.networks.length ? "Network allowlist saved." : "Network allowlist disabled.");
    } catch (error) {
      if (!controller.signal.aborted) {
        setReview(undefined);
        setIssue(error instanceof ApiError && error.status === 409
          ? "Another administrator changed this policy. Reload before applying changes." : errorMessage(error));
      }
    } finally {
      write.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <section aria-labelledby="key-network-title"><Card className="space-y-3 p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="key-network-title" className="font-display font-semibold">API key network allowlist</h2>
        <p className="mt-1 text-sm text-muted">Restrict this organization’s API credentials to approved IP addresses and networks.</p>
      </div>
      <Button type="button" size="sm" variant="outline" aria-expanded={open} aria-controls="key-network-settings" disabled={busy}
        onClick={() => { setOpen(!open); setNotice(""); setIssue(""); setReview(undefined); }}>
        {open ? "Close network policy" : "Edit network policy"}
      </Button>
    </div>
    {open && <div id="key-network-settings" className="space-y-3 border-t border-border pt-3">
      {loading && <p role="status" className="text-sm text-muted">Loading network policy…</p>}
      {policy && !loading && <>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge tone={policy.networks.length ? "green" : "muted"}>{policy.networks.length ? "Enforced" : "Disabled"}</Badge>
          {policy.source_ip ? <p className="text-muted">Verified source <code>{policy.source_ip}</code>
            {policy.networks.length > 0 && (policy.source_allowed ? " · Keys allowed" : " · Keys blocked")}</p>
            : <p className="text-muted">The gateway could not verify the source for this connection.</p>}
        </div>
        <form onSubmit={prepare} className="max-w-lg space-y-2">
          <label className="block space-y-1.5 text-sm font-medium">Approved networks
            <Textarea value={draft} rows={4} maxLength={2048} disabled={busy} onChange={event => {
              setDraft(event.target.value); setReview(undefined); setIssue(""); setNotice("");
            }} placeholder={"192.0.2.0/24\n2001:db8::/32"} className="font-mono" />
          </label>
          <p className="text-xs text-muted">Enter one address or CIDR per line. Clear the list to disable the policy.</p>
          <Button type="submit" size="sm" disabled={busy || draft === policy.networks.join("\n")}>Review network change</Button>
        </form>
        {review && <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
          <p>{review.length ? "Save the allowlist? API credentials outside the approved networks will be blocked immediately."
            : "Disable the allowlist? API credentials will work from any network."}</p>
          <p className="text-muted">Direct browser administrators can change this policy from any address.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={() => void save()}>Confirm network change</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setReview(undefined)}>Cancel</Button>
          </div>
        </div>}
      </>}
      {issue && <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{issue}</p>
        <Button type="button" size="sm" variant="outline" disabled={busy || loading} onClick={() => setRefresh(value => value + 1)}>
          Reload policy
        </Button>
      </div>}
      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
    </div>}
  </Card></section>;
}
