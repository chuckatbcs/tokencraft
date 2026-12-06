import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Button, Card, Input, Select } from "@/components/ui";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import type { Project } from "@/surfaces/projects/api";

type Authorization = {
  id: string;
  request_id: string;
  project_id: string;
  client_ref: string | null;
  provider: string;
  offer_id: string;
  model: string;
  authorized_at: string;
};
type Page = { coverage_started_at: string; authorizations: Authorization[]; next_before: string | null };
type Search = { params: URLSearchParams; page: Page };

const timestamp = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", dateStyle: "medium", timeStyle: "medium" });
const providerId = "[a-z][a-z0-9_\\-]{0,63}";

function initialRange() {
  const now = new Date(Math.ceil(Date.now() / 60_000) * 60_000);
  const start = new Date(now.getTime() - 86_400_000);
  return { from: start.toISOString().slice(0, 16), to: now.toISOString().slice(0, 16) };
}

export function ProviderImpact({ accountId, projects }: { accountId: string; projects: Project[] }) {
  const { withScope } = useOrg();
  const [initial] = useState(initialRange);
  const [result, setResult] = useState<Search>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function load(params: URLSearchParams, previous?: Search) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailure("");
    if (!previous) setResult(undefined);
    const query = new URLSearchParams(params);
    if (previous?.page.next_before) query.set("before", previous.page.next_before);
    try {
      const page = await gatewayRequest<Page>(`/v1/operations/provider-impact?${query}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), cache: "no-store", redirect: "error",
      });
      controller.signal.throwIfAborted();
      setResult({ params, page: previous
        ? { ...page, authorizations: [...previous.page.authorizations, ...page.authorizations] }
        : page });
    } catch (error) {
      if (!controller.signal.aborted) setFailure(errorMessage(error));
    } finally {
      if (request.current === controller) setPending(false);
    }
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const params = new URLSearchParams({ account_id: accountId });
    for (const field of ["provider", "project_id", "offer_id", "model", "client_ref"]) {
      const value = String(data.get(field) ?? "").trim();
      if (value) params.set(field, value);
    }
    const from = new Date(`${data.get("from")}Z`);
    const to = new Date(`${data.get("to")}Z`);
    const window = to.getTime() - from.getTime();
    if (!(window > 0 && window <= 31 * 86_400_000)) {
      setFailure("Choose a time window from one minute to 31 days.");
      setResult(undefined);
      return;
    }
    params.set("from", from.toISOString());
    params.set("to", to.toISOString());
    void load(params);
  }

  const page = result?.page;
  const partiallyCovered = result && Date.parse(result.params.get("from") ?? "") < Date.parse(result.page.coverage_started_at);
  return <Card className="min-w-0 max-w-full space-y-4 overflow-hidden p-4" aria-labelledby="provider-impact-title">
    <div>
      <h2 id="provider-impact-title" className="font-display text-2xl font-semibold">Provider impact</h2>
      <p className="text-sm text-muted">Find gateway authorizations by provider and UTC time. Open a receipt to check supplier acceptance and outcome.</p>
    </div>
    <form className="space-y-3" onSubmit={search}>
      <fieldset className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" disabled={pending}>
        <label className="space-y-1 text-sm font-medium">Provider ID
          <Input name="provider" required pattern={providerId} maxLength={64} />
        </label>
        <label className="space-y-1 text-sm font-medium">From UTC
          <Input name="from" type="datetime-local" defaultValue={initial.from} required />
        </label>
        <label className="space-y-1 text-sm font-medium">To UTC
          <Input name="to" type="datetime-local" defaultValue={initial.to} required />
        </label>
        <label className="space-y-1 text-sm font-medium">Project
          <Select name="project_id" defaultValue="">
            <option value="">All projects</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </Select>
        </label>
        <label className="space-y-1 text-sm font-medium">Offer ID
          <Input name="offer_id" maxLength={64} />
        </label>
        <label className="space-y-1 text-sm font-medium">Model ID
          <Input name="model" maxLength={64} />
        </label>
        <label className="space-y-1 text-sm font-medium">Client reference
          <Input name="client_ref" maxLength={64} />
        </label>
      </fieldset>
      <Button type="submit" size="sm" disabled={pending}>Find authorizations</Button>
    </form>
    {pending && <p role="status" className="text-sm text-muted">Loading dispatch evidence…</p>}
    {failure && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{failure}</p>}
    {page && partiallyCovered && <p role="status" className="text-sm text-muted">Dispatch evidence begins{" "}
      <time dateTime={page.coverage_started_at}>{timestamp.format(Date.parse(page.coverage_started_at))} UTC</time>.
    </p>}
    {page?.authorizations.length === 0 && <p className="text-sm text-muted">No recorded authorizations match these filters.</p>}
    {!!page?.authorizations.length && <div className="w-full min-w-0 max-w-full overflow-x-auto focus-visible:outline-brand"
      role="region" aria-label="Dispatch evidence table" tabIndex={0}>
      <table aria-label="Provider dispatch authorizations" className="w-full text-left text-sm">
        <thead className="text-xs text-muted"><tr>
          <th scope="col" className="px-2 py-2">Authorized UTC</th>
          <th scope="col" className="px-2 py-2">Project</th>
          <th scope="col" className="px-2 py-2">Offer</th>
          <th scope="col" className="px-2 py-2">Model</th>
          <th scope="col" className="px-2 py-2">Client</th>
          <th scope="col" className="px-2 py-2">Receipt</th>
        </tr></thead>
        <tbody className="divide-y divide-border">
          {page.authorizations.map((row) => {
            const scope = new URLSearchParams({ project_id: row.project_id, request_id: row.request_id });
            if (row.client_ref) scope.set("client_ref", row.client_ref);
            return <tr key={row.id}>
              <td className="whitespace-nowrap px-2 py-2"><time dateTime={row.authorized_at}>{timestamp.format(Date.parse(row.authorized_at))}</time></td>
              <td className="px-2 py-2">{projects.find((project) => project.id === row.project_id)?.name ?? row.project_id}</td>
              <td className="px-2 py-2 font-mono text-xs">{row.offer_id}</td>
              <td className="px-2 py-2">{row.model}</td>
              <td className="px-2 py-2">{row.client_ref ?? "—"}</td>
              <td className="px-2 py-2"><Link className="text-brand underline" aria-label={`View receipt ${row.request_id}`}
                to={`${withScope("/requests")}?${scope}`}>View receipt</Link></td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>}
    {result?.page.next_before && <Button type="button" size="sm" variant="outline" disabled={pending}
      onClick={() => void load(result.params, result)}>Load more</Button>}
  </Card>;
}
