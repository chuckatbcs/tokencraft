import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { clearRetainedHandoff, discardUnscopedHandoff } from "./retainedDraft";

export function RetainedDraftBoundary() {
  const { user, loading, signOutStatus } = useAuth();
  const { pathname, search } = useLocation();
  useEffect(() => {
    if (loading) return;
    if (pathname !== "/playground" || !user || signOutStatus) {
      clearRetainedHandoff();
      return;
    }
    const params = new URLSearchParams(search);
    const account = params.get("account_id");
    const project = params.get("project_id");
    discardUnscopedHandoff(user.id, account && project ? { account_id: account, project_id: project } : undefined);
  }, [loading, pathname, search, signOutStatus, user?.id]);
  useEffect(() => {
    window.addEventListener("pagehide", clearRetainedHandoff);
    return () => window.removeEventListener("pagehide", clearRetainedHandoff);
  }, []);
  return null;
}
