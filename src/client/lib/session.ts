// Client session: the single source of truth for "who is signed in" in the browser.
// Built only from GET /api/auth/session (HttpOnly cookie auth). Never falls back to
// hardcoded users, businesses or permissions, and never stores tokens in localStorage.
import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiSend, ensureOk } from "./api";
import { initials } from "./format";
import { endDemo } from "./demo";
import { currentPushSubscription } from "./pwa";

export type SessionPermissions = {
  role?: string;
  roleLabel?: string;
  level?: number;
  modules: Record<string, boolean>;
  capabilities: Record<string, boolean>;
};

export type SessionUser = {
  id: string;
  username: string;
  firstName: string;
  lastName: string;
  name: string;
  email: string;
  role: string;
  initials: string;
  phone: string;
  timezone: string;
};

export type SessionBusiness = { id: string; name: string };

export type SessionState = {
  authenticated: boolean;
  needsSetup: boolean;
  user: SessionUser | null;
  business: SessionBusiness | null;
  permissions: SessionPermissions;
  /** Set only on the public demo (docs/demo.md): when the visitor's demo ends, once they have one. */
  demo?: { expiresAt: number | null } | null;
};

export const NO_PERMISSIONS: SessionPermissions = { modules: {}, capabilities: {} };

/** The browser's own timezone; used as a neutral default, never a hardcoded city. */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function computeInitials(name: string): string {
  return initials(name);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

function normalizeUser(raw: unknown, fallbackRole: string): SessionUser | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const email = str(u.email);
  const firstName = str(u.firstName ?? u.first_name);
  const lastName = str(u.lastName ?? u.last_name);
  const name = str(u.fullName ?? u.name) || `${firstName} ${lastName}`.trim() || email;
  const id = str(u.id ?? u.sourceId ?? u.userSourceId);
  if (!id && !email) return null;
  return {
    id,
    username: str(u.username),
    firstName,
    lastName,
    name,
    email,
    role: str(u.roleLabel ?? u.role) || fallbackRole,
    initials: computeInitials(name),
    phone: str(u.phone),
    timezone: str(u.timezone) || browserTimezone(),
  };
}

function normalizePermissions(raw: unknown): SessionPermissions {
  if (!raw || typeof raw !== "object") return NO_PERMISSIONS;
  const p = raw as Record<string, unknown>;
  const bools = (v: unknown): Record<string, boolean> => {
    if (!v || typeof v !== "object") return {};
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, b]) => [k, b === true]),
    );
  };
  return {
    role: str(p.role) || undefined,
    roleLabel: str(p.roleLabel ?? p.label) || undefined,
    level: typeof p.level === "number" ? p.level : undefined,
    modules: bools(p.modules),
    capabilities: bools(p.capabilities),
  };
}

function normalizeBusiness(raw: unknown): SessionBusiness | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const name = str(b.name).trim();
  if (!name) return null;
  return { id: str(b.id ?? b.sourceId), name };
}

function normalizeDemo(raw: unknown): SessionState["demo"] {
  if (!raw || typeof raw !== "object") return null;
  const { expiresAt } = raw as { expiresAt?: unknown };
  return { expiresAt: typeof expiresAt === "number" ? expiresAt : null };
}

export async function fetchSession(): Promise<SessionState> {
  const res = await fetch("/api/auth/session", { credentials: "same-origin" });
  if (res.status === 401) {
    return {
      authenticated: false,
      needsSetup: false,
      user: null,
      business: null,
      permissions: NO_PERMISSIONS,
    };
  }
  await ensureOk(res);
  const data = (await res.json()) as Record<string, unknown>;
  const authenticated = data.authenticated === true;
  let needsSetup = data.needsSetup === true;
  if (!authenticated && typeof data.needsSetup !== "boolean") {
    // Older servers don't include needsSetup in the session payload; ask the setup endpoint directly.
    try {
      const s = await fetch("/api/setup/status", { credentials: "same-origin" });
      if (s.ok) needsSetup = ((await s.json()) as { needsSetup?: boolean }).needsSetup === true;
    } catch {
      // treat as "no setup needed"; the login screen will show
    }
  }
  const permissions = authenticated ? normalizePermissions(data.permissions) : NO_PERMISSIONS;
  const user = authenticated
    ? normalizeUser(data.user ?? data.currentUser, permissions.roleLabel ?? "")
    : null;
  return {
    authenticated: authenticated && user !== null,
    needsSetup,
    user,
    business: authenticated ? normalizeBusiness(data.business ?? data.activeBusiness) : null,
    permissions,
    demo: normalizeDemo(data.demo),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

export const SESSION_QUERY_KEY = ["auth-session"] as const;

export function useSession() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: SESSION_QUERY_KEY,
    queryFn: async () => {
      const next = await fetchSession();
      // Signed out without logout (expired, or revoked elsewhere): drop the last person's records
      // first, as logout does, so whoever signs in next on this tab never sees them.
      const before = queryClient.getQueryData<SessionState>(SESSION_QUERY_KEY);
      if (before?.authenticated && !next.authenticated)
        queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_QUERY_KEY[0] });
      return next;
    },
    staleTime: 60_000,
    retry: 1,
    // AuthGate renders its own "Can't reach the server" screen; don't also toast.
    meta: { silentError: true },
  });

  // Any API call that comes back 401 (see ensureOk) means the cookie expired: re-check the session.
  useEffect(() => {
    const onUnauthorized = () => {
      void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
    };
    window.addEventListener("freshbos:unauthorized", onUnauthorized);
    return () => window.removeEventListener("freshbos:unauthorized", onUnauthorized);
  }, [queryClient]);

  const refreshSession = async () => {
    await queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
  };

  const logout = async () => {
    // A demo has no password to come back with: signing out ends it.
    if (query.data?.demo) return endDemo();
    // Long enough for a slow device; a push service that never answers must not stop the sign-out.
    const pushSub = await withTimeout(currentPushSubscription(), 5000);
    const pushEndpoint = pushSub?.endpoint || undefined;
    await apiSend("/api/auth/logout", "POST", pushEndpoint ? { pushEndpoint } : undefined);
    if (pushSub) {
      try {
        await pushSub.unsubscribe();
      } catch {
        // Best-effort browser cleanup; the server already removed the subscription.
      }
    }
    // Drop every cached record from the previous user, then mark the session as signed out.
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_QUERY_KEY[0] });
    queryClient.setQueryData<SessionState>(SESSION_QUERY_KEY, {
      authenticated: false,
      needsSetup: false,
      user: null,
      business: null,
      permissions: NO_PERMISSIONS,
    });
  };

  return {
    isLoading: query.isLoading,
    error: query.error,
    retry: () => query.refetch(),
    state: query.data ?? null,
    refreshSession,
    logout,
  };
}

export type SessionHandle = ReturnType<typeof useSession>;

/** Legacy localStorage keys from older builds that held auth state; removed on boot. */
export function clearLegacyAuthStorage() {
  if (typeof window === "undefined") return;
  try {
    for (const key of [
      "freshbooks.sessionToken",
      "freshbooks.authenticated",
      "freshbooks.activeBusinessId",
      "freshbooks.activeUserEmail",
      "freshbooks.readNotifications",
    ]) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // storage unavailable (private mode); nothing to clean
  }
}

import { MIN_PASSWORD_LENGTH } from "../../shared/password-policy";

/** Minimum password length: the same constant the server enforces. */
export { MIN_PASSWORD_LENGTH };

export function passwordProblem(password: string, confirm?: string): string | null {
  if (!password) return "Enter a password.";
  if (password.length < MIN_PASSWORD_LENGTH)
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (confirm !== undefined && password !== confirm) return "Passwords don't match.";
  return null;
}
