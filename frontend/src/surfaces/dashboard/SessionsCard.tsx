import { useCallback, useEffect, useRef, useState } from "react";
import { Laptop, Loader2 } from "lucide-react";
import { Badge, Button, Card } from "@/components/ui";
import { api, ApiError, type ApiSession } from "@/lib/api";
import { NoticeRow, type Notice } from "./SettingsNotice";

function useDeviceSessions() {
  const [sessions, setSessions] = useState<ApiSession[] | "failed" | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const generation = useRef(0);
  // A later sign-out owns the notice even when a previous list is still useful.
  const noticeGeneration = useRef(0);

  const load = useCallback(async (success?: string) => {
    const request = ++generation.current;
    const message = ++noticeGeneration.current;
    setNotice(null);
    setSessions(null);
    try {
      const result = await api.listSessions();
      if (request !== generation.current) return;
      setSessions(result.sessions);
      if (success && message === noticeGeneration.current) setNotice({ tone: "ok", text: success });
    } catch (err) {
      if (request !== generation.current) return;
      setSessions("failed");
      if (message !== noticeGeneration.current) return;
      setNotice({ tone: "err", text: err instanceof ApiError ? err.message : "Couldn't load sessions." });
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      generation.current++;
      noticeGeneration.current++;
    };
  }, [load]);

  async function terminate(id?: string) {
    const action = ++noticeGeneration.current;
    setBusyId(id ?? "others");
    setNotice(null);
    try {
      const result = id === undefined ? await api.revokeOtherSessions() : await api.revokeSession(id);
      if (action !== noticeGeneration.current) return;
      if (result?.ok !== true) throw new Error("Missing sign-out confirmation");
      void load(id === undefined ? "All other sessions were signed out." : undefined);
    } catch (err) {
      if (action !== noticeGeneration.current) return;
      const fallback = id === undefined ? "Couldn't sign out other sessions." : "Couldn't terminate that session.";
      setNotice({ tone: "err", text: err instanceof ApiError ? err.message : fallback });
    } finally {
      setBusyId(null);
    }
  }

  return { sessions, notice, busyId, load, terminate };
}

export function SessionsCard() {
  const { sessions, notice, busyId, load, terminate } = useDeviceSessions();
  return (
    <Card className="p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display font-semibold">Sessions</h3>
        <Button variant="outline" size="sm" onClick={() => terminate()} disabled={busyId !== null}>
          {busyId === "others" ? "Signing out…" : "Sign out other sessions"}
        </Button>
      </div>
      <p className="mt-1 text-sm text-muted">Everywhere you're currently signed in.</p>
      <NoticeRow notice={notice} />

      {sessions === "failed" ? (
        <Button variant="outline" size="sm" disabled={busyId !== null} onClick={() => void load()}>Reload sessions</Button>
      ) : sessions === null ? (
        <div className="mt-4 flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> Loading sessions…
        </div>
      ) : sessions.length === 0 ? (
        <p className="mt-4 text-sm text-muted">No live sessions found.</p>
      ) : (
        <div className="mt-4 space-y-2">
          {sessions.map((s) => (
            <div
              key={s.id}
              className="flex items-center justify-between rounded-lg border border-border bg-surface2/40 px-4 py-3"
            >
              <div className="flex min-w-0 items-center gap-3">
                <Laptop className="h-4 w-4 shrink-0 text-muted" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm font-medium text-fg">
                    <span className="truncate">{describeAgent(s.user_agent)}</span>
                    {s.this_device && <Badge tone="brand">this device</Badge>}
                  </div>
                  <div className="truncate text-xs text-muted">
                    {s.ip ?? "unknown ip"} · signed in {shortDate(s.created_at)}
                  </div>
                </div>
              </div>
              {!s.this_device && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => terminate(s.id)}
                  disabled={busyId !== null}
                  className="shrink-0 border-rose-500/40 text-rose-500 hover:border-rose-500"
                >
                  {busyId === s.id ? "…" : "Terminate"}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function describeAgent(ua: string | null): string {
  if (!ua) return "Unknown device";
  if (ua.includes("iPhone")) return "iPhone";
  if (ua.includes("Android")) return "Android";
  if (ua.includes("Macintosh")) return uaBrowser(ua, "Mac");
  if (ua.includes("Windows")) return uaBrowser(ua, "Windows");
  if (ua.includes("Linux")) return uaBrowser(ua, "Linux");
  return ua.slice(0, 48);
}

function uaBrowser(ua: string, os: string): string {
  if (ua.includes("Edg/")) return `Edge on ${os}`;
  if (ua.includes("Firefox/")) return `Firefox on ${os}`;
  if (ua.includes("Chrome/")) return `Chrome on ${os}`;
  if (ua.includes("Safari/")) return `Safari on ${os}`;
  return os;
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " +
    d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
