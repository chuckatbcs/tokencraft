import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { Bookmark } from "lucide-react";
import { Button, Card, Input, Select, buttonClass } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import {
  analyticsReports, newReportId, type ReportSpec, type ReportVisibility,
  type ReportWindow, type SavedReport, type SaveReport,
} from "./analyticsReports";

type Mutation =
  | { type: "save"; id: string; body: SaveReport }
  | { type: "remove"; id: string; revision: number };

export function SavedUsageReports({ scope, bound, draft, onApply }: {
  scope: ProjectScope; bound: boolean; draft: ReportSpec; onApply: (spec: ReportSpec) => void;
}) {
  const reportScope = useMemo(() => ({ account_id: scope.account_id, project_id: scope.project_id }), [scope.account_id, scope.project_id]);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const selectedId = params.get("saved_report");
  const [expanded, setExpanded] = useState(false);
  const [list, setList] = useState<SavedReport[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [after, setAfter] = useState<string | undefined>();
  const [active, setActive] = useState<SavedReport | null>(null);
  const [label, setLabel] = useState("");
  const [visibility, setVisibility] = useState<ReportVisibility>("private");
  const [windowType, setWindowType] = useState<ReportWindow["type"]>("fixed");
  const [issue, setIssue] = useState("");
  const [listIssue, setListIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reopen, setReopen] = useState(0);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<Mutation | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const panelId = useId();
  const visible = expanded || selectedId !== null;
  const loaded = selectedId === active?.id ? active : null;

  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    analyticsReports.list(reportScope, controller.signal, after).then((page) => {
      if (controller.signal.aborted) return;
      setList(page.reports);
      setNext(page.next_after);
      setListIssue("");
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setListIssue(errorMessage(error));
    });
    return () => controller.abort();
  }, [visible, reportScope, revision, after]);

  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    analyticsReports.get(reportScope, selectedId, controller.signal).then((report) => {
      if (controller.signal.aborted) return;
      setActive(report);
      setLabel(report.label);
      setVisibility(report.visibility);
      setWindowType(report.spec.window.type);
      setIssue("");
      onApply(report.spec);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setIssue(errorMessage(error));
    });
    return () => controller.abort();
  }, [selectedId, reportScope, reopen, onApply]);

  function search(reportId: string | null) {
    const value = new URLSearchParams(params);
    if (reportId) value.set("saved_report", reportId);
    else value.delete("saved_report");
    return value;
  }

  function newReport() {
    setActive(null);
    setLabel("");
    setVisibility("private");
    setWindowType("fixed");
    setIssue("");
    setNotice("");
    setConfirmRemove(false);
    setExpanded(true);
    setParams(search(null), { replace: true });
  }

  async function copyLink(report: SavedReport) {
    const url = new URL(location.pathname, window.location.origin);
    url.search = new URLSearchParams({ ...reportScope, saved_report: report.id }).toString();
    try {
      await navigator.clipboard.writeText(url.href);
      setNotice("Report link copied.");
    } catch {
      setNotice("Copy the report link from your browser’s address bar.");
    }
  }

  async function send(intent: Mutation) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true);
    setPending(intent);
    setIssue("");
    setNotice("");
    try {
      if (intent.type === "save") {
        const report = await analyticsReports.save(reportScope, intent.id, intent.body, controller.signal);
        if (controller.signal.aborted) return;
        setActive(report);
        setLabel(report.label);
        setNotice("Report saved.");
        setParams(search(report.id), { replace: true });
      } else {
        await analyticsReports.remove(reportScope, intent.id, intent.revision, controller.signal);
        if (controller.signal.aborted) return;
        newReport();
        setNotice("Report removed.");
      }
      setPending(null);
      setAfter(undefined);
      setRevision((value) => value + 1);
    } catch (error) {
      if (!controller.signal.aborted) {
        setIssue(errorMessage(error));
        if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 429) {
          setPending(null);
        }
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const name = label.trim();
    if (!name || new TextEncoder().encode(name).byteLength > 80 || /[\x00-\x1f\x7f]/u.test(name)) {
      setIssue("Enter a report name of up to 80 UTF-8 bytes.");
      return;
    }
    const current = draft.window;
    const days = current.type === "fixed" ? (Date.parse(current.to) - Date.parse(current.from)) / 86_400_000 : current.days;
    if (!Number.isInteger(days) || days < 1 || days > 92) {
      setIssue("Choose a UTC window of up to 92 days.");
      return;
    }
    const spec = { ...draft, window: windowType === "rolling" ? { type: "rolling" as const, days } : current };
    void send({
      type: "save", id: loaded?.can_edit ? loaded.id : newReportId(),
      body: { expected_revision: loaded?.can_edit ? loaded.revision : 0, label: name, visibility, spec },
    });
  }

  return <div className="space-y-3">
    <Button type="button" variant="outline" size="sm" aria-expanded={visible} aria-controls={visible ? panelId : undefined}
      disabled={saving || Boolean(pending)} onClick={() => {
        if (selectedId) {
          setParams(search(null), { replace: true });
          setExpanded(false);
        } else setExpanded(!expanded);
      }}>
      <Bookmark className="h-4 w-4" aria-hidden /> Saved reports
    </Button>
    {visible && <section id={panelId} aria-label="Saved Usage reports"><Card className="space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-display text-lg font-semibold">Saved reports</h2>
        {selectedId && <Button type="button" size="sm" variant="outline" disabled={saving || Boolean(pending)} onClick={newReport}>
          New report
        </Button>}
      </div>
      {listIssue ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        {listIssue}
        <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Retry list</Button>
      </div> : list === null ? <p role="status" className="text-sm text-muted">Loading reports…</p> :
        list.length > 0 ? <ul className="flex flex-wrap gap-2">
          {list.map((report) => <li key={report.id}>
            <Link className={buttonClass({ variant: "outline", size: "sm" })}
              aria-current={selectedId === report.id ? "page" : undefined}
              aria-disabled={saving || Boolean(pending) || undefined}
              onClick={(event) => {
                if (saving || pending) event.preventDefault();
                else { setIssue(""); setNotice(""); setConfirmRemove(false); }
              }}
              to={{ pathname: location.pathname, search: search(report.id).toString() }}>
              <span className="max-w-56 truncate">{report.label}</span>
              <span className="text-xs text-muted">{report.visibility === "project" ? "Project" : "Private"}</span>
            </Link>
          </li>)}
        </ul> : <p className="text-sm text-muted">No saved reports in this project.</p>}
      {(after || next) && <div className="flex gap-2">
        {after && <Button type="button" size="sm" variant="outline" onClick={() => setAfter(undefined)}>First page</Button>}
        {next && <Button type="button" size="sm" variant="outline" onClick={() => setAfter(next)}>More reports</Button>}
      </div>}
      {selectedId && !loaded && !issue && <p role="status" className="text-sm text-muted">Opening report…</p>}
      {loaded && <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>{loaded.label} · Revision {loaded.revision}</span>
        {loaded.visibility === "project" && <Button type="button" size="sm" variant="outline"
          onClick={() => void copyLink(loaded)}>Copy report link</Button>}
        <Button type="button" size="sm" variant="outline" disabled={saving || Boolean(pending)} onClick={() => setReopen((value) => value + 1)}>
          Reload report
        </Button>
      </div>}
      {(!selectedId || loaded) && <form className="space-y-3" onSubmit={save} aria-label="Save current usage report">
        <fieldset disabled={saving || Boolean(pending)} className="grid items-end gap-3 md:grid-cols-3">
          <label className="block space-y-1 text-sm font-medium">Report name
            <Input aria-label="Report name" value={label} onChange={(event) => setLabel(event.target.value)} required maxLength={80} />
          </label>
          <label className="block space-y-1 text-sm font-medium">Visibility
            <Select aria-label="Report visibility" value={visibility} onValueChange={(value) => setVisibility(value as ReportVisibility)}>
              <option value="private">Only me</option>
              {!bound && <option value="project">Project readers</option>}
            </Select>
          </label>
          <label className="block space-y-1 text-sm font-medium">Date behavior
            <Select aria-label="Report date behavior" value={windowType} onValueChange={(value) => setWindowType(value as ReportWindow["type"])}>
              <option value="fixed">Keep current dates</option><option value="rolling">Roll with today in UTC</option>
            </Select>
          </label>
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={saving || Boolean(pending)}>
            {loaded?.can_edit ? "Save changes" : loaded ? "Save a copy" : "Save current report"}
          </Button>
          {loaded?.can_edit && !confirmRemove && <Button type="button" size="sm" variant="outline"
            disabled={saving || Boolean(pending)} onClick={() => setConfirmRemove(true)}>Remove report</Button>}
          {loaded?.can_edit && confirmRemove && <>
            <Button type="button" size="sm" variant="outline" disabled={saving || Boolean(pending)}
              onClick={() => void send({ type: "remove", id: loaded.id, revision: loaded.revision })}>Confirm removal</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirmRemove(false)}>Keep report</Button>
          </>}
        </div>
      </form>}
      {issue && <p role="alert" className="text-sm text-rose-500">{issue}</p>}
      {pending && !saving && <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void send(pending)}>Retry original change</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => { setPending(null); setIssue(""); setRevision((value) => value + 1); }}>
          Close retry
        </Button>
      </div>}
      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
    </Card></section>}
  </div>;
}
