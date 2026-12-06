import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Bell, RefreshCw } from "lucide-react";
import { Badge, Button, Card, Checkbox } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { isGatewayEndpointUnavailable, type ProjectScope } from "@/lib/gateway";
import {
  readCatalogWatch, writeCatalogWatch,
  type CatalogWatchPage, type CatalogWatchPreferences, type CatalogWatchRelease, type WatchUpdate,
} from "./catalogWatchApi";

const utc = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function catalogLink(scope: ProjectScope, fields: Record<string, string>) {
  return `/compare?${new URLSearchParams({ ...scope, view: "project", ...fields })}`;
}

function ReleaseEntry({ scope, release, mark, disabled }: {
  scope: ProjectScope; release: CatalogWatchRelease; mark: () => void; disabled: boolean;
}) {
  function modelLink(model: string) {
    return <Link className="wrap-anywhere font-mono text-brand hover:underline"
      to={catalogLink(scope, { project_models: model, watch_model: model })}>
      {model} <ArrowUpRight className="inline size-3.5 shrink-0" aria-hidden />
    </Link>;
  }
  return <Card className="min-w-0 space-y-3 p-3 sm:p-4">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">Release {release.sequence}</h3>
          <Badge tone={release.unread ? "brand" : "muted"}>{release.unread ? "Unread" : "Read"}</Badge>
        </div>
        <p className="text-xs text-muted">Observed <time dateTime={release.observed_at}>{utc.format(new Date(release.observed_at))} UTC</time></p>
      </div>
      {release.unread && <Button type="button" size="sm" variant="ghost" onClick={mark} disabled={disabled}>
        Mark read through {release.sequence}
      </Button>}
    </div>
    {release.added_models.length > 0 && <section aria-label={`New models in release ${release.sequence}`}>
      <h4 className="mb-1 text-sm font-medium">New models</h4>
      <ul className="space-y-1 text-sm">{release.added_models.map(model => <li className="min-w-0" key={model}>{modelLink(model)}</li>)}</ul>
    </section>}
    {release.alias_promotions.length > 0 && <section aria-label={`Alias moves in release ${release.sequence}`}>
      <h4 className="mb-1 text-sm font-medium">Alias moves</h4>
      <ul className="space-y-1 text-sm">{release.alias_promotions.map(({ alias, model }) => <li className="min-w-0" key={alias}>
        <code className="wrap-anywhere">{alias}</code><span className="mx-1 text-muted">→</span>{modelLink(model)}
      </li>)}</ul>
    </section>}
  </Card>;
}

export default function ProjectCatalogWatch({ scope }: { scope: ProjectScope }) {
  const [cursors, setCursors] = useState<(number | undefined)[]>([undefined]);
  const [refresh, setRefresh] = useState(0);
  const [read, setRead] = useState<{ key: string; page?: CatalogWatchPage; error?: string }>();
  const [draft, setDraft] = useState<CatalogWatchPreferences>();
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [write, setWrite] = useState<{ intent: WatchUpdate; busy: boolean }>();
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const activeWrite = useRef<AbortController | null>(null);
  const { account_id, project_id } = scope;
  const before = cursors.at(-1);
  const key = JSON.stringify([account_id, project_id, before, refresh]);
  const current = read?.key === key ? read : undefined;
  const page = current?.page;
  const latest = page?.latest;
  const preferences = draft ?? page?.settings.preferences;
  const visible = page?.releases.filter(release => !onlyUnread || release.unread) ?? [];

  useEffect(() => {
    const controller = new AbortController();
    readCatalogWatch({ account_id, project_id }, controller.signal, before).then(result => {
      if (!controller.signal.aborted) setRead({ key, page: result });
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setRead({ key, error: isGatewayEndpointUnavailable(cause) ? "Project catalog watch is unavailable on this gateway."
        : cause instanceof ApiError && [401, 403, 404].includes(cause.status)
          ? "The current session cannot open this project’s catalog watch."
          : "Couldn’t read the project catalog watch." });
    });
    return () => controller.abort();
  }, [account_id, before, key, project_id]);

  useEffect(() => () => activeWrite.current?.abort(), []);

  function refreshPage() {
    setRefresh(value => value + 1);
  }

  function makeUpdate(next: CatalogWatchPreferences, mark?: number) {
    if (page?.status !== "ready" || !page.channel || write || activeWrite.current) return;
    void send({ channel: page.channel, expected_revision: page.settings.revision,
      preferences: next, ...(mark !== undefined ? { mark_read_through: mark } : {}) });
  }

  async function send(intent: WatchUpdate) {
    if (activeWrite.current) return;
    const controller = new AbortController();
    activeWrite.current = controller;
    setWrite({ intent, busy: true });
    setIssue("");
    setNotice("");
    try {
      await writeCatalogWatch(scope, intent, controller.signal);
      if (controller.signal.aborted) return;
      setWrite(undefined);
      if (intent.mark_read_through === undefined) setDraft(undefined);
      setNotice(intent.mark_read_through === undefined ? "Watch preferences saved." : `Marked read through release ${intent.mark_read_through}.`);
      refreshPage();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 409) {
        setWrite(undefined);
        setIssue("The catalog watch changed. Review its current settings before saving again.");
        refreshPage();
      } else if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 429) {
        setWrite(undefined);
        setIssue("The current project or release no longer accepts this update.");
        refreshPage();
      } else {
        setWrite({ intent, busy: false });
        setIssue("The update could not be confirmed. Retry the same change or reload the watch.");
      }
    } finally {
      if (activeWrite.current === controller) activeWrite.current = null;
    }
  }

  const statusMessage = page?.status === "unconfigured" ? "This gateway has no configured catalog release channel."
    : page?.status === "awaiting_publication" ? "Waiting for the active reviewed catalog release to be observed."
      : page?.status === "publication_mismatch" ? "The current catalog and observed release disagree. Changes are unavailable for this publication."
        : undefined;
  const prefsChanged = preferences && page && (preferences.added_models !== page.settings.preferences.added_models
    || preferences.alias_promotions !== page.settings.preferences.alias_promotions);

  return <section aria-label="Project catalog watch" className="min-w-0 space-y-4">
    <Card className="min-w-0 space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-lg font-semibold"><Bell className="size-4 shrink-0 text-brand" aria-hidden /> Catalog watch</h2>
          <p className="text-sm text-muted">Follow reviewed model additions and alias moves visible in this project’s current catalog.</p>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={Boolean(write)} onClick={refreshPage}>
          <RefreshCw className="size-4" aria-hidden /> Refresh watch
        </Button>
      </div>
      <div className="flex flex-wrap gap-4 text-sm font-medium text-brand">
        <Link to={catalogLink(scope, { catalog: "retirements" })} className="hover:underline">Project model retirements</Link>
        <Link to="/models/releases" className="hover:underline">Public model releases</Link>
      </div>
      {page?.status === "ready" && preferences && <fieldset className="flex flex-wrap items-end gap-3 border-t border-border pt-3" disabled={Boolean(write)}>
        <legend className="pr-2 text-sm font-medium">Watch categories</legend>
        <label className="flex min-h-8 items-center gap-2 text-sm">
          <Checkbox checked={preferences.added_models} onCheckedChange={added_models => setDraft({ ...preferences, added_models })} />
          New models
        </label>
        <label className="flex min-h-8 items-center gap-2 text-sm">
          <Checkbox checked={preferences.alias_promotions} onCheckedChange={alias_promotions => setDraft({ ...preferences, alias_promotions })} />
          Alias moves
        </label>
        <Button type="button" size="sm" variant="outline" disabled={!prefsChanged} onClick={() => makeUpdate(preferences)}>Save watch preferences</Button>
      </fieldset>}
      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
      {issue && <p role="alert" className="text-sm text-muted">{issue}</p>}
      {write && !write.busy && <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void send(write.intent)}>Retry original update</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => { setWrite(undefined); setIssue(""); refreshPage(); }}>
          Reload current settings
        </Button>
      </div>}
    </Card>
    {!current ? <p role="status" className="text-sm text-muted">Loading catalog watch…</p>
      : current.error ? <p role="alert" className="text-sm text-muted">{current.error}</p>
        : statusMessage ? <p role="status" className="text-sm text-muted">{statusMessage}</p> : null}
    {page?.status === "ready" && latest && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">
          Active observed release <strong className="text-fg">{latest.sequence}</strong>
          {page.settings.read_through !== null && <> · Read through <strong className="text-fg">{page.settings.read_through}</strong></>}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-8 items-center gap-2 text-sm"><Checkbox checked={onlyUnread} onCheckedChange={setOnlyUnread} /> Unread only</label>
          {before === undefined && (page.settings.read_through ?? 0) < latest.sequence &&
            <Button type="button" size="sm" variant="outline" disabled={Boolean(write)}
              onClick={() => makeUpdate(page.settings.preferences, latest.sequence)}>Mark read through latest</Button>}
        </div>
      </div>
      {visible.length > 0 ? <ul className="space-y-3" aria-label="Watched catalog releases">
        {visible.map(item => <li key={item.sequence}>
          <ReleaseEntry scope={scope} release={item} disabled={Boolean(write)}
            mark={() => makeUpdate(page.settings.preferences, item.sequence)} />
        </li>)}
      </ul> : <p role="status" className="text-sm text-muted">{latest.baseline ? "The first observed release establishes the catalog baseline."
        : !page.settings.preferences.added_models && !page.settings.preferences.alias_promotions ? "No change categories selected."
          : onlyUnread ? "No unread project-visible changes on this page." : "No project-visible changes on this page."}</p>}
      {(cursors.length > 1 || page.next_before !== null) && <nav aria-label="Catalog watch pages" className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={cursors.length <= 1 || Boolean(write)}
          onClick={() => setCursors(current => current.slice(0, -1))}>Newer releases</Button>
        <Button type="button" variant="outline" size="sm" disabled={page.next_before === null || Boolean(write)}
          onClick={() => {
            const next = page.next_before;
            if (next !== null) setCursors(current => [...current, next]);
          }}>Older releases</Button>
      </nav>}
    </>}
  </section>;
}
