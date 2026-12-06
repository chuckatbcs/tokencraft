import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card, Select } from "@/components/ui";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import { providerLabel } from "@/surfaces/comparison/api";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import type { Project } from "@/surfaces/projects/api";
import { providerOnboarding, type Offer } from "@/surfaces/projects/providers/provider-onboarding";

type Hold = { project_id?: string; offer_id: string; resume_at: string };
type HoldSnapshot = { revision: number; holds: Hold[] };

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const durations = [[15, "15 minutes"], [60, "1 hour"], [360, "6 hours"], [1440, "24 hours"], [4320, "3 days"]] as const;

function holdKey(hold: Pick<Hold, "project_id" | "offer_id">) {
  return `${hold.project_id ?? ""}/${hold.offer_id}`;
}

export function OfferDispatchHolds({ accountId, projects }: { accountId: string; projects: Project[] }) {
  const path = `/v1/operations/offer-holds?${new URLSearchParams({ account_id: accountId })}`;
  const [snapshot, setSnapshot] = useState<HoldSnapshot>();
  const [offers, setOffers] = useState<Offer[]>([]);
  const [inventoryError, setInventoryError] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [reload, setReload] = useState(0);
  const [offer, setOffer] = useState("");
  const [project, setProject] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [pending, setPending] = useState(false);
  const write = useRef<AbortController | null>(null);
  const now = useDeadlineClock(snapshot?.holds.map((hold) => hold.resume_at) ?? []);
  const holds = snapshot?.holds.filter((hold) => Date.parse(hold.resume_at) > now) ?? [];

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    gatewayRequest<HoldSnapshot>(path, { cache: "no-store", redirect: "error", signal }).then((current) => {
      if (!Number.isInteger(current.revision) || !Array.isArray(current.holds)) throw new Error("Invalid offer hold response.");
      signal.throwIfAborted();
      setSnapshot(current);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    });
    providerOnboarding.inventory({ account_id: accountId }, signal).then((value) => {
      signal.throwIfAborted();
      setOffers(value.offers);
      setInventoryError("");
    }).catch((failure) => {
      if (!controller.signal.aborted) setInventoryError(errorMessage(failure));
    });
    return () => controller.abort();
  }, [accountId, path, reload]);
  useEffect(() => () => write.current?.abort(), []);

  async function save(next: Hold[], message: string) {
    if (write.current || !snapshot) return;
    const controller = new AbortController();
    write.current = controller;
    setPending(true);
    setError("");
    setSaved("");
    try {
      const current = await gatewayRequest<HoldSnapshot>(path, {
        method: "PUT", headers: { "Content-Type": "application/json" }, redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        body: JSON.stringify({ expected_revision: snapshot.revision, holds: next }),
      });
      controller.signal.throwIfAborted();
      setSnapshot(current);
      setSaved(message);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  const selected = offers.find((row) => row.id === offer);
  const scopeAvailable = !project || selected?.selected_projects == null || selected.selected_projects.includes(project);

  return <Card className="space-y-4 p-4 sm:p-6" aria-labelledby="offer-hold-heading">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="offer-hold-heading" className="font-display text-2xl font-semibold">Offer holds</h2>
      {snapshot && <Badge tone={holds.length ? "amber" : "green"}>{holds.length ? `${holds.length} active` : "No active holds"}</Badge>}
    </div>
    <p className="text-sm text-muted">Pause new sends for one offer by project or across the organization. Accepted provider jobs continue. Queued work remains subject to its original deadline.</p>
    {snapshot && <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault();
      if (!selected || !scopeAvailable) return;
      const hold = { offer_id: selected.id, project_id: project || undefined, resume_at: new Date(Date.now() + minutes * 60_000).toISOString() };
      void save([...holds.filter((current) => holdKey(current) !== holdKey(hold)), hold], "Offer hold saved.");
    }}>
      <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-3">
        <label className="min-w-0 space-y-1 text-sm font-medium">Offer
          <Select aria-label="Offer" value={offer} onValueChange={setOffer}>
            <option value="">Choose an offer</option>
            {offers.map((row) => <option key={row.id} value={row.id}>{row.model} · {providerLabel(row.provider)} · {row.id}</option>)}
          </Select>
        </label>
        <label className="space-y-1 text-sm font-medium">Scope
          <Select aria-label="Scope" value={project} onValueChange={setProject}>
            <option value="">All projects</option>
            {projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </Select>
        </label>
        <label className="space-y-1 text-sm font-medium">Resume after
          <Select aria-label="Resume after" value={String(minutes)} onValueChange={(value) => setMinutes(Number(value))}>
            {durations.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </label>
      </fieldset>
      {!scopeAvailable && <p className="text-sm text-muted">This offer is shared with other projects. Choose a different scope.</p>}
      <Button type="submit" size="sm" disabled={pending || !selected || !scopeAvailable}>Save offer hold</Button>
    </form>}
    {holds.length > 0 && <ul aria-label="Active offer holds" className="divide-y divide-border">
      {holds.map((hold) => <li key={holdKey(hold)} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0 text-sm">
          <p className="wrap-anywhere font-semibold">{hold.offer_id}</p>
          <p className="text-muted">{hold.project_id ? projects.find((row) => row.id === hold.project_id)?.name ?? hold.project_id : "All projects"}
            {" · Resumes "}<time dateTime={hold.resume_at}>{dateTime.format(Date.parse(hold.resume_at))} UTC</time>
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" aria-label={`End hold for ${hold.offer_id}`} disabled={pending}
          onClick={() => void save(holds.filter((current) => holdKey(current) !== holdKey(hold)), "Offer hold ended.")}>End hold</Button>
      </li>)}
    </ul>}
    {!snapshot && !error && <p role="status" className="text-sm text-muted">Loading offer holds…</p>}
    {saved && <p role="status" className="text-sm text-muted">{saved}</p>}
    {(error || inventoryError) && <div className="space-y-2">
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {inventoryError && <p role="alert" className="text-sm text-muted">{inventoryError}</p>}
      <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => {
        setError(""); setSaved(""); setSnapshot(undefined); setReload((value) => value + 1);
      }}>Reload offer holds</Button>
    </div>}
  </Card>;
}
