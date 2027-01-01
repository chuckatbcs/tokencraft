import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError, type ApiUser } from "./api";
import { watchAppearance } from "./watch-appearance.mjs";
import { staticPreview } from "./gateway";

type SignOutStatus = "pending" | "failed" | "unavailable" | null;
type SignOutAttempt = { sessionId: string; manager?: string; destination?: "/"; request?: AbortController };
type BrowserSession = { id: string | null; user: ApiUser | null; ssoProviders: string[] };
const signOutTimeoutMs = 10_000;

// A 401 on a targeted logout can mean the browser cookie already expired.
// Remember only the local opt-out deadline, never an account or session ID.
const optOut = "tokencraft:local-sign-out";
const acknowledgedOptOut = "tokencraft:acknowledged-sign-out";
let wasAuthenticated = false;

function pendingOptOut() {
  try {
    const deadline = localStorage.getItem(optOut);
    return deadline && Number(deadline) > Date.now() && localStorage.getItem(acknowledgedOptOut) !== deadline
      ? deadline : null;
  } catch { return null; }
}

export function mayResumeVisit() {
  return !wasAuthenticated && !pendingOptOut();
}

/**
 * Real auth state, backed by the api-gateway session cookie. Wraps the whole app;
 * `useAuth()` anywhere gives the current user (or null) plus login/signup/logout.
 *
 * `loading` is true only during the initial `/me` probe on page load, so route
 * guards can wait instead of flashing a redirect.
 */
type AuthContextValue = {
  user: ApiUser | null;
  /** Connected SSO providers ("google", …) from /me — login-method factoids in settings. */
  ssoProviders: string[];
  loading: boolean;
  signOutStatus: SignOutStatus;
  signedOutManager: string | null;
  dismissSignOut: () => void;
  login: (email: string, password: string) => Promise<ApiUser>;
  /** `invitation` (code or token) redeems an invite during signup — see api.signup. */
  signup: (email: string, password: string, displayName?: string, invitation?: string) => Promise<ApiUser>;
  logout: (destination?: "/") => Promise<void>;
  continueSession: () => void;
  /** Re-fetch `/me` (e.g. after changing email so `email_verified` refreshes). */
  refresh: () => Promise<void>;
};

const AuthCtx = createContext<AuthContextValue>({
  user: null,
  ssoProviders: [],
  loading: true,
  signOutStatus: null,
  signedOutManager: null,
  dismissSignOut: () => {},
  login: async () => {
    throw new Error("AuthProvider missing");
  },
  signup: async () => {
    throw new Error("AuthProvider missing");
  },
  logout: async () => {},
  continueSession: () => {},
  refresh: async () => {},
});

const signedOut: BrowserSession = { id: null, user: null, ssoProviders: [] };

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [session, setSession] = useState(signedOut);
  const [loading, setLoading] = useState(!staticPreview);
  const [signedOutManager, setSignedOutManager] = useState<string | null>(null);
  const [signOutStatus, setSignOutStatus] = useState<SignOutStatus>(null);
  const sessionId = useRef<string | null>(null);
  const sessionRead = useRef<AbortController | null>(null);
  const signOutAttempt = useRef<SignOutAttempt | null>(null);
  const sessionEvents = useRef<BroadcastChannel | null>(null);

  const cancelSessionRead = useCallback(() => {
    sessionRead.current?.abort();
    sessionRead.current = null;
  }, []);

  const refresh = useCallback(async () => {
    if (signOutAttempt.current) return;
    cancelSessionRead();
    const controller = new AbortController();
    sessionRead.current = controller;
    // A delayed /me may overlap sign-out in another tab. Acknowledge only the
    // deadline seen before this request, without ever erasing a newer one.
    const previousOptOut = pendingOptOut();
    try {
      const result = await api.me(controller.signal);
      if (sessionRead.current === controller) {
        wasAuthenticated = true;
        if (previousOptOut && pendingOptOut() === previousOptOut) {
          try { localStorage.setItem(acknowledgedOptOut, previousOptOut); }
          catch { /* The gateway also guards resumption. */ }
        }
        setSignedOutManager(null);
        sessionId.current = result.session_id;
        setSession({ id: result.session_id, user: { ...result.user, appearance: result.appearance, craft_profile: result.craft_profile, account_manager_url: result.account_manager_url, shared_language: result.shared_language, preferred_locale: result.preferred_locale }, ssoProviders: result.sso_providers });
      }
    } catch (error) {
      if (sessionRead.current === controller && error instanceof ApiError && error.status === 401) {
        sessionId.current = null;
        setSession(signedOut);
      }
    } finally {
      if (sessionRead.current === controller) {
        sessionRead.current = null;
        setLoading(false);
      }
    }
  }, [cancelSessionRead]);

  useEffect(() => {
    if (staticPreview) return;
    void refresh();
    return () => {
      cancelSessionRead();
      signOutAttempt.current?.request?.abort();
    };
  }, [cancelSessionRead, refresh]);

  // Keep a live workspace mounted. Never let a late preference response
  // overwrite a login, a logout, a new session, or an explicit profile refresh.
  useEffect(() => {
    const id = session.id;
    if (!id || staticPreview) return;
    return watchAppearance(async signal => {
      if (sessionRead.current || signOutAttempt.current) return;
      const next = await api.me(signal);
      if (signal.aborted || id !== sessionId.current || id !== next.session_id || sessionRead.current) return;
      setSession(previous => {
        if (previous.id !== id || !previous.user || next.user.id !== previous.user.id) return previous;
        if (JSON.stringify(previous.user.appearance) === JSON.stringify(next.appearance)) return previous;
        return { ...previous, user: { ...previous.user, appearance: next.appearance } };
      });
    });
  }, [session.id]);

  useEffect(() => {
    if (typeof BroadcastChannel !== "function") return;
    let channel: BroadcastChannel;
    try { channel = new BroadcastChannel("tokencraft:session"); }
    catch { return; }
    sessionEvents.current = channel;
    channel.onmessage = ({ data }) => {
      if (typeof data !== "string" || signOutAttempt.current) return;
      if (sessionId.current === data) {
        cancelSessionRead();
        sessionId.current = null;
        setSession(signedOut);
        setLoading(false);
      } else if (!sessionId.current && sessionRead.current) {
        // A probe started before the other tab signed out may still be returning.
        void refresh();
      }
    };
    return () => {
      sessionEvents.current = null;
      channel.close();
    };
  }, [cancelSessionRead, refresh]);

  const signedIn = useCallback(({ user, session_id }: { user: ApiUser; session_id: string }) => {
    if (signOutAttempt.current) return;
    wasAuthenticated = true;
    setSignedOutManager(null);
    sessionId.current = session_id;
    setSession({ id: session_id, user, ssoProviders: [] });
    setLoading(false);
    // Login and signup return identity immediately. Fetch avatar and SSO details separately.
    void refresh();
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    const result = await api.login(email, password);
    signedIn(result);
    return result.user;
  }, [signedIn]);

  const signup = useCallback(async (email: string, password: string, displayName?: string, invitation?: string) => {
    const result = await api.signup(email, password, displayName, invitation);
    signedIn(result);
    return result.user;
  }, [signedIn]);

  const logout = useCallback(async (destination?: "/") => {
    const attempt: SignOutAttempt | null = signOutAttempt.current ?? (session.id ? { sessionId: session.id, destination, manager: session.user?.account_manager_url } : null);
    if (!attempt || attempt.request) return;
    const request = new AbortController();
    attempt.request = request;
    signOutAttempt.current = attempt;
    cancelSessionRead();
    sessionId.current = null;
    setSession(signedOut);
    setLoading(false);
    setSignOutStatus("pending");
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(signOutTimeoutMs)]);
      // Use the session shown when the user clicked, even if another tab now has a newer cookie.
      // Targeted revocation also avoids a delayed response deleting that newer cookie.
      const result = await api.revokeSession(attempt.sessionId, signal);
      if (result?.ok !== true) throw new Error("Sign-out confirmation missing");
    } catch (error) {
      if (request.signal.aborted) return;
      // An expired or revoked cookie cannot keep this browser signed in.
      if (!(error instanceof ApiError && error.status === 401)) {
        attempt.request = undefined;
        setSignOutStatus(error instanceof ApiError && error.status === 404 ? "unavailable" : "failed");
        return;
      }
    }
    if (request.signal.aborted) return;
    if (attempt.manager) {
      try { localStorage.setItem(optOut, String(Date.now() + 30 * 86400_000)); }
      catch { /* A normal revocation also set an HttpOnly marker. */ }
    }
    try { sessionEvents.current?.postMessage(attempt.sessionId); }
    catch { /* The gateway has already confirmed sign-out. */ }
    if (attempt.destination) {
      setSignedOutManager(attempt.manager ?? null);
      navigate(attempt.destination, { replace: true });
    }
    signOutAttempt.current = null;
    setSignOutStatus(null);
  }, [cancelSessionRead, navigate, session.id, session.user?.account_manager_url]);

  const continueSession = useCallback(() => {
    if (signOutStatus !== "unavailable" || signOutAttempt.current?.request) return;
    signOutAttempt.current = null;
    setSignOutStatus(null);
    setLoading(true);
    void refresh();
  }, [refresh, signOutStatus]);

  return <AuthCtx.Provider value={{ user: session.user, ssoProviders: session.ssoProviders,
    loading, signOutStatus, signedOutManager, dismissSignOut: () => setSignedOutManager(null), login, signup, logout, continueSession, refresh }}>{children}</AuthCtx.Provider>;
}

export const useAuth = () => useContext(AuthCtx);
