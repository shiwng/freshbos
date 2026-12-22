import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMediaQuery } from "../lib/use-media-query";
import { PushSettings } from "./push-settings";
import { AppearanceSettings, ThemeMenuControl } from "./theme-control";
import { TeamNotificationSettings } from "../pages/notification-settings";
import { TwoFactorSettings } from "./two-factor-settings";
import type { FormEvent, ReactNode } from "react";
import { formatPageTitle, titleForPath } from "../lib/page-title";
import { availableShortcuts, shortcutForChord } from "../lib/shortcuts";
import { useEstimateWording } from "../lib/estimate-wording";
import { Link, Outlet, useMatches, useNavigate, useRouterState } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Bell,
  BookOpen,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  CreditCard,
  FileText,
  FolderKanban,
  HelpCircle,
  Keyboard,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Receipt,
  Search,
  Settings,
  Sparkles,
  Timer,
  User,
  Users,
  Wallet,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { AccessReviewBanner } from "./AccessReviewBanner";
import { DemoBanner } from "./DemoBanner";
import { UpdateBanner } from "./UpdateBanner";
import { OffsiteBackupBanner } from "./OffsiteBackupBanner";
import { useToast } from "./toast";
import { FloatingTimer, openFloatingTimer } from "./kit/FloatingTimer";
import { LogoMark } from "./Logo";
import { DailyLimitNotice } from "./daily-limit-notice";
import { NoAccessScreen } from "./route-status";
import { ApiError, apiGet, apiSend, errorMessage, useExpenses, useResourceList } from "../lib/api";
import { useBusinessProfile } from "../lib/business";
import { BusinessSwitcher } from "./business-switcher";
import { useDebouncedValue } from "../lib/use-debounced-value";
import { shortcutIgnoredFor } from "../lib/shortcut-target";
import { formatDate, money as formatMoney } from "../lib/format";
import {
  markNotificationsReadApi,
  relativeTime,
  setNotificationReadState,
  splitInternalLink,
  toNotification,
} from "../lib/notifications";
import type { NotificationItem, NotificationsResponse } from "../lib/notifications";
import { timezoneOptions } from "../lib/locale-options";
import { MIN_PASSWORD_LENGTH, passwordProblem, useSession } from "../lib/session";
import type { SessionHandle, SessionPermissions, SessionUser } from "../lib/session";
import { isPublicPath } from "../lib/public-path";
import { DemoLanding } from "../pages/demo";
import { LoginScreen } from "../pages/login";
import { OnboardingWizard } from "../pages/onboarding";
import { FeedbackModal } from "./feedback-modal";
import { DialogBox, ModalBackdrop } from "./form-bits";

export type { SessionUser } from "../lib/session";

type NavLeaf = { label: string; to: string; moduleKey?: string };
type NavEntry = {
  label: string;
  to: string;
  moduleKey?: string;
  icon?: LucideIcon;
  hasChevron?: boolean;
  /** Sub-paths that have their own sidebar entry, so this one isn't highlighted there. */
  notActiveUnder?: string[];
  children?: NavLeaf[];
};

const PRIMARY_NAV: NavEntry[] = [
  { label: "Dashboard", to: "/", moduleKey: "dashboard", icon: LayoutDashboard },
  { label: "Clients", to: "/clients", moduleKey: "clients", icon: Users },
  {
    label: "Estimates",
    to: "/estimates",
    moduleKey: "estimates",
    icon: FileText,
    children: [{ label: "Agreements", to: "/agreements", moduleKey: "estimates" }],
  },
  {
    label: "Invoices",
    to: "/invoices",
    moduleKey: "invoices",
    icon: Receipt,
    children: [
      { label: "Recurring Templates", to: "/recurring-templates", moduleKey: "invoices" },
      { label: "Retainers", to: "/retainers", moduleKey: "invoices" },
    ],
  },
  {
    label: "Payments",
    to: "/payments",
    moduleKey: "payments",
    icon: CreditCard,
    children: [
      { label: "Online Payments", to: "/online-payments", moduleKey: "payments" },
      { label: "Checkout Links", to: "/checkout-links", moduleKey: "payments" },
    ],
  },
  {
    label: "Expenses",
    to: "/expenses",
    moduleKey: "expenses",
    icon: Wallet,
    children: [
      { label: "Recurring Expenses", to: "/recurring-expenses", moduleKey: "expenses" },
      { label: "Mileage", to: "/mileage", moduleKey: "expenses" },
      { label: "Bills", to: "/bills", moduleKey: "bills" },
      { label: "Vendors", to: "/vendors", moduleKey: "vendors" },
      { label: "Document inbox", to: "/uploads", moduleKey: "expenses" },
    ],
  },
  { label: "Projects", to: "/projects", moduleKey: "projects", icon: FolderKanban },
  { label: "Time Tracking", to: "/time-tracking", moduleKey: "timeTracking", icon: Clock },
  {
    label: "Accounting",
    to: "/accounting",
    moduleKey: "accounting",
    icon: BookOpen,
    children: [
      { label: "Journal Entries", to: "/journal-entries", moduleKey: "accounting" },
      { label: "Chart of Accounts", to: "/accounts", moduleKey: "accounting" },
      { label: "Tax Payments", to: "/tax-payments", moduleKey: "accounting" },
      { label: "Bank Reconciliation", to: "/banking/reconcile", moduleKey: "banking" },
    ],
  },
  { label: "Reports", to: "/reports", moduleKey: "reports", icon: BarChart3 },
];

const UTILITY_NAV: NavEntry[] = [
  { label: "Apps", to: "/apps", moduleKey: "apps" },
  { label: "Team Members", to: "/team-members", moduleKey: "teamMembers" },
  { label: "Items and Services", to: "/items", moduleKey: "itemsAndServices" },
  {
    label: "Bank Connections",
    to: "/banking",
    moduleKey: "banking",
    notActiveUnder: ["/banking/reconcile"],
  },
  {
    label: "Settings",
    to: "/settings",
    moduleKey: "settings",
    hasChevron: true,
    notActiveUnder: ["/settings/mcp"],
  },
  // Every member manages their own AI connections and tokens, so this has no module.
  { label: "AI Assistants", to: "/settings/mcp", icon: Sparkles },
];

const DOCS_URL = `${REPO_URL}#readme`;

function canUse(permissions: SessionPermissions, moduleKey: string | undefined): boolean {
  if (!moduleKey) return true;
  return permissions.modules[moduleKey] === true;
}

/** The first main-menu page this member may open (members without Dashboard access land there instead of on "/"). */
function firstAllowedPath(permissions: SessionPermissions): string | null {
  const entry = PRIMARY_NAV.find((item) => canUse(permissions, item.moduleKey));
  return entry ? entry.to : null;
}

/** Matches of each kind the search box asks the server for. */
const SEARCH_FETCH = 5;

/** A search result's stored vis_state: 0 active, 1 deleted, 2 archived. */
function searchVisibility(row: Record<string, unknown>): number {
  const raw =
    row.rawJson && typeof row.rawJson === "object" ? (row.rawJson as Record<string, unknown>) : {};
  return Number(row.visibilityState ?? row.visibility_state ?? raw.vis_state ?? 0) || 0;
}

/** "Archived" after an archived search result's name. */
function ArchivedTag({ row }: { row: Record<string, unknown> }) {
  if (searchVisibility(row) !== 2) return null;
  return (
    <span className="muted" style={{ fontSize: 12, marginLeft: 6 }}>
      (Archived)
    </span>
  );
}

export function AppShell() {
  const currentPathname = useRouterState({ select: (s) => s.location.pathname });
  // Default tab title for the page ("Invoices · Freshbos"). A layout effect, so a page's own
  // usePageTitle (a normal effect) runs after it and wins.
  // Signed-out pages don't read the business profile.
  const wording = useEstimateWording(!isPublicPath(currentPathname));
  useLayoutEffect(() => {
    document.title = formatPageTitle(wording(titleForPath(currentPathname)));
  }, [currentPathname, wording]);
  if (isPublicPath(currentPathname)) {
    return <Outlet />;
  }
  return <AuthGate pathname={currentPathname} />;
}

function AuthGate({ pathname }: { pathname: string }) {
  const session = useSession();
  const navigate = useNavigate();
  const state = session.state;

  // Signed-in users who land on /login go to the dashboard.
  useEffect(() => {
    if (state?.authenticated && pathname === "/login") navigate({ to: "/" });
  }, [state?.authenticated, pathname, navigate]);
  // Signed out on an address that isn't a page: go to /login, rather than a sign-in form under a
  // tab titled after the mistyped address (#523). Real pages keep their address, to return to.
  const unknownPath = useRouterState({
    select: (s) => s.matches.some((m) => m.status === "notFound" || m._notFound === true),
  });
  const signedOut = Boolean(state && !state.needsSetup && !state.authenticated);
  useEffect(() => {
    if (signedOut && unknownPath && pathname !== "/login")
      void navigate({ to: "/login", replace: true });
  }, [signedOut, unknownPath, pathname, navigate]);

  if (session.isLoading) {
    return (
      <div className="auth-page" aria-busy="true">
        <LogoMark size={40} />
        <p className="muted">Loading…</p>
      </div>
    );
  }

  if (!state) {
    // Recovery mode (the database couldn't start): every API call answers 503.
    const body =
      session.error instanceof ApiError
        ? (session.error.body as {
            recovery?: boolean;
            updateFailed?: boolean;
            dailyLimit?: boolean;
          })
        : null;
    if (body?.recovery) {
      return (
        <div className="auth-page">
          <div className="auth-card">
            {body.dailyLimit ? (
              <DailyLimitNotice onRetry={() => session.retry()} />
            ) : (
              <>
                <h1 className="auth-title">
                  {APP_NAME} couldn't start{body.updateFailed ? " after an update" : ""}
                </h1>
                <p className="muted">
                  {body.updateFailed
                    ? "The database couldn't be updated. The owner can restore it to before the update."
                    : "The owner can see what went wrong and try again."}
                </p>
                <a className="btn primary" href="/recovery">
                  Go to recovery
                </a>
              </>
            )}
          </div>
        </div>
      );
    }
    return (
      <div className="auth-page">
        <div className="auth-card">
          <h1 className="auth-title">Can't reach the server</h1>
          <p className="muted">
            {errorMessage(session.error, `${APP_NAME} couldn't load your session.`)}
          </p>
          <button type="button" className="btn primary" onClick={() => session.retry()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (state.needsSetup) {
    return <OnboardingWizard onFinished={session.refreshSession} />;
  }

  if (!state.authenticated || !state.user) {
    if (state.demo) return <DemoLanding onStarted={session.refreshSession} />;
    return <LoginScreen onAuthenticated={session.refreshSession} />;
  }

  // The OAuth consent screen (connecting an MCP app) stands alone, without the app's navigation.
  if (pathname === "/oauth/consent") return <Outlet />;
  // The timer's pop-out window stands alone too.
  if (pathname === "/timer") return <Outlet />;

  return <AuthenticatedShell session={session} user={state.user} />;
}

function AuthenticatedShell({ session, user }: { session: SessionHandle; user: SessionUser }) {
  // Pages format money/dates with the business currency and locale, so load the profile before rendering them.
  const profile = useBusinessProfile();
  if (profile.isLoading) {
    return (
      <div className="auth-page" aria-busy="true">
        <LogoMark size={40} />
        <p className="muted">Loading…</p>
      </div>
    );
  }
  return <AuthenticatedApp session={session} user={user} />;
}

function AuthenticatedApp({ session, user }: { session: SessionHandle; user: SessionUser }) {
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false);
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const feedbackReturnFocusRef = useRef<HTMLElement | null>(null);
  const openFeedback = (returnFocusTo?: HTMLElement | null) => {
    feedbackReturnFocusRef.current = returnFocusTo ?? null;
    setFeedbackModalOpen(true);
  };
  useEffect(() => {
    if (feedbackModalOpen) return;
    const target = feedbackReturnFocusRef.current;
    if (!target) return;
    feedbackReturnFocusRef.current = null;
    if (target.isConnected) target.focus();
  }, [feedbackModalOpen]);
  // Route guard: every in-app route declares its permission module (route-tree staticData.module).
  // The server enforces access on the API too; this keeps users out of pages they can't use.
  const requiredModule = useMatches({
    select: (matches) => {
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i].staticData?.module;
        if (m) return m;
      }
      return undefined;
    },
  });
  const [accountProfileModalOpen, setAccountProfileModalOpen] = useState(false);
  // Off-canvas navigation on small screens; closes whenever the route changes.
  const [navOpen, setNavOpen] = useState(false);
  const currentPath = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => setNavOpen(false), [currentPath]);
  // On narrow screens the closed sidebar sits off-canvas: keep it out of the tab order and away
  // from screen readers until it's opened (#523).
  const offCanvasNav = useMediaQuery(OFF_CANVAS_NAV_QUERY);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);
  const permissions = session.state?.permissions ?? { modules: {}, capabilities: {} };
  const routeAllowed = canUse(permissions, requiredModule);
  const navigate = useNavigate();
  const homePath = firstAllowedPath(permissions);
  // Members without the Dashboard module (e.g. employees) start on their first allowed page.
  useEffect(() => {
    if (
      !routeAllowed &&
      requiredModule === "dashboard" &&
      homePath &&
      homePath !== "/" &&
      window.location.pathname === "/"
    ) {
      void navigate({ to: homePath, replace: true });
    }
  }, [routeAllowed, requiredModule, homePath, navigate]);
  const toast = useToast();
  const chordPrefixRef = useRef<"g" | "c" | null>(null);
  const chordTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (shortcutIgnoredFor(e.target)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "?") {
        e.preventDefault();
        setShortcutsModalOpen((v) => !v);
        return;
      }
      if (e.shiftKey) return;

      const key = e.key.toLowerCase();
      if (!chordPrefixRef.current && (key === "g" || key === "c")) {
        chordPrefixRef.current = key as "g" | "c";
        if (chordTimeoutRef.current) window.clearTimeout(chordTimeoutRef.current);
        chordTimeoutRef.current = window.setTimeout(() => {
          chordPrefixRef.current = null;
        }, 1100);
        return;
      }

      if (chordPrefixRef.current) {
        const prefix = chordPrefixRef.current;
        chordPrefixRef.current = null;
        if (chordTimeoutRef.current) window.clearTimeout(chordTimeoutRef.current);
        const match = shortcutForChord(permissions, prefix, key);
        if (match) {
          e.preventDefault();
          navigate({ to: match.to });
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, permissions]);

  const handleLogout = async () => {
    try {
      await session.logout();
      navigate({ to: "/login" });
    } catch (err) {
      toast(`Sign-out failed: ${errorMessage(err)}`, "error");
    }
  };

  return (
    <div className={`app-shell ${navOpen ? "nav-open" : ""}`}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <Sidebar
        session={session}
        permissions={permissions}
        inert={offCanvasNav && !navOpen}
        onOpenFeedback={() => openFeedback()}
      />
      {navOpen ? (
        <div className="sidebar-scrim" aria-hidden="true" onClick={() => setNavOpen(false)} />
      ) : null}
      <div className="main">
        <TopBar
          navOpen={navOpen}
          onToggleNav={() => setNavOpen((v) => !v)}
          user={user}
          permissions={permissions}
          onOpenShortcuts={() => setShortcutsModalOpen(true)}
          onOpenFeedback={(returnFocusTo) => openFeedback(returnFocusTo)}
          onOpenAccountProfile={() => setAccountProfileModalOpen(true)}
          onLogout={handleLogout}
        />
        <main className="content" id="main-content" tabIndex={-1}>
          <AccessReviewBanner />
          {session.state?.demo ? <DemoBanner expiresAt={session.state.demo.expiresAt} /> : null}
          <UpdateBanner role={permissions.role} />
          <OffsiteBackupBanner role={permissions.role} />
          {routeAllowed ? <Outlet /> : <NoAccessScreen homeTo={firstAllowedPath(permissions)} />}
        </main>
      </div>

      {canUse(permissions, "timeTracking") ? <FloatingTimer /> : null}

      {accountProfileModalOpen ? (
        <AccountProfileModal
          session={session}
          user={user}
          permissions={permissions}
          onClose={() => setAccountProfileModalOpen(false)}
        />
      ) : null}

      {shortcutsModalOpen ? (
        <ShortcutsModal permissions={permissions} onClose={() => setShortcutsModalOpen(false)} />
      ) : null}

      {feedbackModalOpen ? <FeedbackModal onClose={() => setFeedbackModalOpen(false)} /> : null}
    </div>
  );
}

function ShortcutsModal({
  permissions,
  onClose,
}: {
  permissions: SessionPermissions;
  onClose: () => void;
}) {
  const wording = useEstimateWording();
  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} aria-labelledby="shortcuts-title" style={{ width: 540 }}>
        <div className="modal-head">
          <h3 id="shortcuts-title">Keyboard Shortcuts</h3>
          <button
            type="button"
            className="btn ghost sm"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            Press these keys one after the other, anywhere outside a text field. Press{" "}
            <kbd className="kbd">?</kbd> to toggle this list.
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {availableShortcuts(permissions).map((sc) => (
              <div key={sc.label} className="shortcut-row">
                <span>{wording(sc.label)}</span>
                <span style={{ display: "inline-flex", gap: 4 }}>
                  {sc.keys.map((k, idx) => (
                    <kbd key={idx} className="kbd">
                      {k}
                    </kbd>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn primary" onClick={onClose}>
            Got it
          </button>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

/** Matches the styles.css breakpoint where the sidebar becomes an off-canvas drawer. */
const OFF_CANVAS_NAV_QUERY = "(max-width: 900px)";

function Sidebar({
  session,
  permissions,
  inert = false,
  onOpenFeedback,
}: {
  session: SessionHandle;
  permissions: SessionPermissions;
  inert?: boolean;
  onOpenFeedback: () => void;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const profile = useBusinessProfile();
  const businessName = session.state?.business?.name || profile.name || APP_NAME;
  const roleLabel = permissions.roleLabel || session.state?.user?.role || "";

  const visiblePrimaryNav = PRIMARY_NAV.filter((entry) => canUse(permissions, entry.moduleKey)).map(
    (entry) => ({
      ...entry,
      children: entry.children?.filter((child) => canUse(permissions, child.moduleKey)),
    }),
  );
  const visibleUtilityNav = UTILITY_NAV.filter(
    (entry) =>
      canUse(permissions, entry.moduleKey) &&
      // Off in the public demo (docs/demo.md).
      !(session.state?.demo && entry.to === "/settings/mcp"),
  );

  return (
    <aside className="sidebar" id="app-sidebar" aria-label="Sidebar" inert={inert}>
      <BusinessSwitcher
        businessName={businessName}
        roleLabel={roleLabel}
        canOpenSettings={canUse(permissions, "settings")}
      />
      <nav className="nav" aria-label="Main">
        {visiblePrimaryNav.map((entry) => (
          <NavGroup key={entry.to} entry={entry} pathname={pathname} />
        ))}
        {visibleUtilityNav.length > 0 && <div className="nav-divider" />}
        {visibleUtilityNav.map((entry) => (
          <NavGroup key={entry.to} entry={entry} pathname={pathname} isUtility />
        ))}
      </nav>

      <div className="sidebar-footer">
        <button type="button" className="sidebar-feedback" onClick={onOpenFeedback}>
          <MessageSquare size={14} aria-hidden="true" /> Feedback
        </button>
        <span className="sidebar-brand" aria-label={`${APP_NAME} ${APP_VERSION}`}>
          <LogoMark size={22} />
          <span>{APP_NAME}</span>
          <span className="sidebar-version" title={`Build ${APP_COMMIT}`}>
            v{APP_VERSION}
          </span>
        </span>
      </div>
    </aside>
  );
}

function AccountProfileModal({
  session,
  user,
  permissions,
  onClose,
}: {
  session: SessionHandle;
  user: SessionUser;
  permissions: SessionPermissions;
  onClose: () => void;
}) {
  const toast = useToast();
  const navigate = useNavigate();

  const [firstName, setFirstName] = useState(user.firstName);
  const [lastName, setLastName] = useState(user.lastName);
  const [email, setEmail] = useState(user.email);
  const [phone, setPhone] = useState(user.phone);
  const [timezone, setTimezone] = useState(user.timezone);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const timezones = useMemo(() => {
    const list = timezoneOptions();
    if (timezone && !list.some((z) => z.value === timezone))
      list.unshift({ value: timezone, label: timezone });
    return list;
  }, [timezone]);

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (!firstName.trim()) return setProfileError("First name is required.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      return setProfileError("Enter a valid email address.");
    setProfileError(null);
    setSavingProfile(true);
    try {
      await apiSend("/api/auth/profile", "PUT", {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim(),
        phone: phone.trim(),
        timezone,
      });
      await session.refreshSession();
      toast("Profile saved", "success");
    } catch (err) {
      setProfileError(errorMessage(err, "Couldn't save your profile."));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!currentPassword) return setPasswordError("Enter your current password.");
    const problem = passwordProblem(newPassword, confirmPassword);
    if (problem) return setPasswordError(problem);
    setPasswordError(null);
    setSavingPassword(true);
    try {
      await apiSend("/api/auth/change-password", "POST", { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast("Password changed", "success");
    } catch (err) {
      setPasswordError(errorMessage(err, "Couldn't change your password."));
    } finally {
      setSavingPassword(false);
    }
  };

  const roleLabel = permissions.roleLabel || user.role;

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} aria-labelledby="account-title" style={{ width: 620 }}>
        <div className="modal-head" style={{ gap: 10 }}>
          <span className="avatar">{user.initials}</span>
          <div>
            <h3 id="account-title">Your account</h3>
            <div className="muted" style={{ fontSize: 12 }}>
              {user.email}
              {roleLabel ? ` · ${roleLabel}` : ""}
            </div>
          </div>
          <button
            type="button"
            className="btn ghost sm"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSaveProfile} noValidate>
          <div className="modal-body">
            <h4 className="modal-section-title">Profile</h4>
            {profileError ? (
              <div className="auth-error" role="alert">
                {profileError}
              </div>
            ) : null}
            <div className="form-grid">
              <div className="field">
                <label htmlFor="acct-first">First name</label>
                <input
                  id="acct-first"
                  className="input"
                  autoComplete="given-name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-last">Last name</label>
                <input
                  id="acct-last"
                  className="input"
                  autoComplete="family-name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-email">Email</label>
                <input
                  id="acct-email"
                  type="email"
                  className="input"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-phone">Phone</label>
                <input
                  id="acct-phone"
                  type="tel"
                  className="input"
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                />
              </div>
              <div className="field full">
                <label htmlFor="acct-tz">Timezone</label>
                <select
                  id="acct-tz"
                  className="select"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                >
                  {timezones.map((z) => (
                    <option key={z.value} value={z.value}>
                      {z.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" className="btn primary" disabled={savingProfile}>
                {savingProfile ? "Saving…" : "Save profile"}
              </button>
            </div>
          </div>
        </form>

        <form
          onSubmit={handleChangePassword}
          noValidate
          style={{ borderTop: "1px solid var(--border)" }}
        >
          <div className="modal-body">
            <h4 className="modal-section-title">Change password</h4>
            {passwordError ? (
              <div className="auth-error" role="alert">
                {passwordError}
              </div>
            ) : null}
            <div className="form-grid">
              <div className="field full">
                <label htmlFor="acct-current-pw">Current password</label>
                <input
                  id="acct-current-pw"
                  type="password"
                  className="input"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-new-pw">New password</label>
                <input
                  id="acct-new-pw"
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
                <span className="field-hint">At least {MIN_PASSWORD_LENGTH} characters.</span>
              </div>
              <div className="field">
                <label htmlFor="acct-confirm-pw">Confirm new password</label>
                <input
                  id="acct-confirm-pw"
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" className="btn" disabled={savingPassword}>
                {savingPassword ? "Changing…" : "Change password"}
              </button>
            </div>
          </div>
        </form>

        <AppearanceSettings />

        <TwoFactorSettings />

        <PushSettings />

        <TeamNotificationSettings />

        <div className="modal-foot" style={{ justifyContent: "space-between" }}>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              onClose();
              navigate({ to: "/account" });
            }}
          >
            My Account →
          </button>
          <button type="button" className="btn ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

function NavGroup({
  entry,
  pathname,
  isUtility = false,
}: {
  entry: NavEntry;
  pathname: string;
  isUtility?: boolean;
}) {
  const wording = useEstimateWording();
  const label = wording(entry.label);
  const childActive =
    entry.children?.some((c) => pathname === c.to || pathname.startsWith(`${c.to}/`)) ?? false;
  const selfActive =
    (pathname === entry.to || (entry.to !== "/" && pathname.startsWith(`${entry.to}/`))) &&
    !entry.notActiveUnder?.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  const inSection = selfActive || childActive;
  // What the arrow last chose. Without a choice, a section is open while you are in it.
  const [arrowOpen, setArrowOpen] = useState<boolean>();
  // Only "open" outlasts coming in or leaving: going to a closed section's page opens it.
  useEffect(() => setArrowOpen((open) => open || undefined), [inSection]);

  const hasChildren = Boolean(entry.children && entry.children.length > 0);
  const isExpanded = hasChildren && (arrowOpen ?? inSection);
  const Icon = entry.icon;

  return (
    <div className={`nav-group ${isExpanded ? "group-open" : ""}`}>
      <div style={{ position: "relative" }}>
        {/* exact: the router's own "active" lights every parent path (Bank Connections on Bank
            Reconciliation, Settings on AI Assistants); selfActive and childActive decide instead. */}
        <Link
          to={entry.to}
          activeOptions={{ exact: true }}
          aria-current={selfActive ? "page" : undefined}
          className={`nav-item ${isUtility ? "nav-item--utility" : ""} ${inSection ? "active" : ""}`}
        >
          {Icon ? <Icon size={18} /> : null}
          <span>{label}</span>
          {!hasChildren && entry.hasChevron ? <ChevronRight className="chev" size={15} /> : null}
        </Link>
        {hasChildren ? (
          <button
            type="button"
            className="nav-chev-btn"
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${label}`}
            aria-expanded={isExpanded}
            onClick={() => setArrowOpen(!isExpanded)}
          >
            <ChevronDown className={`chev ${isExpanded ? "open" : ""}`} size={15} />
          </button>
        ) : null}
      </div>
      {entry.children && hasChildren && (
        // inert from the first moment: visibility only hides the links once they have slid shut.
        <div className="nav-sub-slide" inert={!isExpanded}>
          <div className="nav-sub">
            {entry.children.map((c) => {
              const isChildCurrent = pathname === c.to || pathname.startsWith(`${c.to}/`);
              return (
                <Link
                  key={c.to}
                  to={c.to}
                  activeOptions={{ exact: true }}
                  aria-current={isChildCurrent ? "page" : undefined}
                  className={`nav-item ${isChildCurrent ? "active" : ""}`}
                >
                  {c.label}
                </Link>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** A single row inside the top-bar notification bell menu (#694). */
export function BellNotificationRow({
  item: n,
  toggling = false,
  onOpen,
  onToggleRead,
}: {
  item: NotificationItem;
  toggling?: boolean;
  onOpen: (target: NotificationItem) => void;
  onToggleRead: (target: NotificationItem) => void;
}) {
  const titleId = useId();
  return (
    <div className={`notif-row ${n.read ? "" : "unread"}`}>
      <div className="notif-row-main">
        <button type="button" className="notif-item" onClick={() => onOpen(n)}>
          <span id={titleId} className="notif-title">
            {n.title}
          </span>
          {n.message ? <span className="notif-msg">{n.message}</span> : null}
          {n.createdAt ? (
            <span className="faint notif-when">{relativeTime(n.createdAt)}</span>
          ) : null}
        </button>
        <button
          type="button"
          className={`notif-read-toggle ${n.read ? "is-read" : "is-unread"}`}
          aria-label={n.read ? "Mark as unread" : "Mark as read"}
          aria-describedby={titleId}
          title={n.read ? "Mark as unread" : "Mark as read"}
          disabled={toggling}
          onClick={() => onToggleRead(n)}
        >
          <span className="notif-dot" aria-hidden="true" />
        </button>
      </div>
      {n.action ? (
        <button
          type="button"
          className="btn ghost sm notif-action"
          onClick={() => onOpen({ ...n, to: n.action!.to })}
        >
          {n.action.label}
        </button>
      ) : null}
    </div>
  );
}

function amountOf(row: Record<string, unknown>): { value: unknown; currency: string | undefined } {
  const amt = row.amount;
  if (amt && typeof amt === "object") {
    const a = amt as { amount?: unknown; code?: unknown };
    return { value: a.amount, currency: typeof a.code === "string" ? a.code : undefined };
  }
  const code = row.currencyCode ?? row.currency_code;
  return { value: amt, currency: typeof code === "string" && code ? code : undefined };
}

function TopBar({
  navOpen,
  onToggleNav,
  user,
  permissions,
  onOpenShortcuts,
  onOpenFeedback,
  onOpenAccountProfile,
  onLogout,
}: {
  navOpen: boolean;
  onToggleNav: () => void;
  user: SessionUser;
  permissions: SessionPermissions;
  onOpenShortcuts: () => void;
  onOpenFeedback: (returnFocusTo: HTMLElement | null) => void;
  onOpenAccountProfile: () => void;
  onLogout: () => Promise<void>;
}) {
  const [open, setOpen] = useState<"search" | "notifications" | "help" | "account" | null>(null);
  const [search, setSearch] = useState("");
  const searchButton = useRef<HTMLButtonElement>(null);
  const helpButton = useRef<HTMLButtonElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const wording = useEstimateWording();

  // The server searches (a few matches of each kind, never every record of large books), once the
  // typing pauses, and only in modules the user can see.
  const searching = open === "search";
  const typed = useDebouncedValue(search.trim(), 250);
  const searchOn = searching && typed.length > 0;
  const clientsQuery = useResourceList<Record<string, unknown>>("clients", typed, {
    enabled: searchOn && canUse(permissions, "clients"),
    // Archived records are found too, as in FreshBooks ("in most searches") (#342).
    list: { limit: SEARCH_FETCH, includeArchived: true },
  });
  const invoicesQuery = useResourceList<Record<string, unknown>>("invoices", typed, {
    enabled: searchOn && canUse(permissions, "invoices"),
    // Archived records are found too, as in FreshBooks ("in most searches") (#342).
    list: { limit: SEARCH_FETCH, includeArchived: true },
  });
  const estimatesQuery = useResourceList<Record<string, unknown>>("estimates", typed, {
    enabled: searchOn && canUse(permissions, "estimates"),
    // Archived records are found too, as in FreshBooks ("in most searches") (#342).
    list: { limit: SEARCH_FETCH, includeArchived: true },
  });
  const expensesQuery = useExpenses(
    { q: typed, limit: SEARCH_FETCH, includeArchived: true },
    { enabled: searchOn && canUse(permissions, "expenses") },
  );

  const notificationsQuery = useQuery({
    queryKey: ["notifications"],
    queryFn: () => apiGet<NotificationsResponse>("/api/notifications"),
    staleTime: 30_000,
    retry: false,
    // The notifications menu shows its own error state.
    meta: { silentError: true },
  });

  const notifications = useMemo<NotificationItem[]>(() => {
    const list = notificationsQuery.data?.data ?? notificationsQuery.data?.notifications ?? [];
    return Array.isArray(list) ? list.map(toNotification) : [];
  }, [notificationsQuery.data]);

  const unreadCount =
    notificationsQuery.data?.unreadCount ?? notifications.filter((n) => !n.read).length;
  // The red count is of notifications that came in since the bell was last opened: opening it clears
  // the count, and the items stay unread (bold) until clicked or "Mark all as read", as in FreshBooks.
  // The mark is kept on the account, so opening the bell on one device clears it on all (#595).
  const [openedAt, setOpenedAt] = useState("");
  const [togglingIds, setTogglingIds] = useState<Set<string>>(() => new Set());
  const serverSeenAt = notificationsQuery.data?.seenAt ?? "";
  const seenAt = openedAt > serverSeenAt ? openedAt : serverSeenAt;
  const newCount =
    openedAt > serverSeenAt
      ? notifications.filter((n) => !n.read && n.createdAt > seenAt).length
      : (notificationsQuery.data?.unseenCount ??
        notifications.filter((n) => !n.read && n.createdAt > seenAt).length);
  const openNotifications = () => {
    const opening = open !== "notifications";
    setOpen(opening ? "notifications" : null);
    if (opening && newCount > 0) {
      const latest = notifications.reduce(
        (max, n) => (n.createdAt > max ? n.createdAt : max),
        seenAt,
      );
      setOpenedAt(latest || new Date().toISOString());
      void apiSend("/api/notifications/seen", "POST", { at: latest || undefined }).catch(() => {
        // Not saved: the count comes back on the next load, nothing else is lost.
      });
    }
  };

  const markRead = async (body: { ids?: string[]; all?: boolean }) => {
    try {
      await markNotificationsReadApi(body);
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
    } catch (err) {
      toast(`Couldn't update notifications: ${errorMessage(err)}`, "error");
    }
  };

  const toggleRead = async (n: NotificationItem) => {
    setTogglingIds((prev) => new Set(prev).add(n.id));
    try {
      await setNotificationReadState(n.id, !n.read);
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
    } catch (err) {
      toast(`Couldn't update notification: ${errorMessage(err)}`, "error");
    } finally {
      setTogglingIds((prev) => {
        const next = new Set(prev);
        next.delete(n.id);
        return next;
      });
    }
  };

  const handleNotificationClick = (n: NotificationItem) => {
    setOpen(null);
    if (!n.read) void markRead({ ids: [n.id] });
    // A follow-up's link carries what to open, e.g. "/invoices/inv-1?email=thanks".
    const { path, search: queryParams } = splitInternalLink(n.to);
    navigate({ to: path, search: queryParams });
  };

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    // Escape closes the open menu and puts focus back on the button that opened it.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const active = document.activeElement;
      const dropdown = active instanceof HTMLElement ? active.closest(".dropdown") : null;
      setOpen(null);
      if (open === "search") searchButton.current?.focus();
      else dropdown?.querySelector<HTMLElement>("button")?.focus();
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The server matched these (names, numbers, emails, notes, vendors, categories, statuses...).
  // Each query fetches SEARCH_FETCH (5) rows so we know when more matches exist beyond the
  // displayed slice (#1093).
  const searchResults = useMemo(() => {
    if (!typed || !search.trim()) return null;
    // While the debounce catches up, keep the popup open (it shows "Searching…") instead of closing
    // and reopening it on every keystroke.
    if (search.trim() !== typed) {
      return {
        clients: [],
        invoices: [],
        estimates: [],
        expenses: [],
        hasMore: { clients: false, invoices: false, estimates: false, expenses: false },
      };
    }
    const allClients = clientsQuery.data ?? [];
    const allInvoices = invoicesQuery.data ?? [];
    const allEstimates = estimatesQuery.data ?? [];
    // Archived expenses, not deleted ones (includeArchived returns both).
    const allExpenses = (expensesQuery.data ?? []).filter((e) => searchVisibility(e) !== 1);
    return {
      clients: allClients.slice(0, 4),
      invoices: allInvoices.slice(0, 4),
      estimates: allEstimates.slice(0, 3),
      expenses: allExpenses.slice(0, 4),
      hasMore: {
        clients: allClients.length > 4,
        invoices: allInvoices.length > 4,
        estimates: allEstimates.length > 3,
        expenses: allExpenses.length > 4,
      },
    };
  }, [
    search,
    typed,
    clientsQuery.data,
    invoicesQuery.data,
    estimatesQuery.data,
    expensesQuery.data,
  ]);

  const moreSearchPath = (basePath: string) => `${basePath}?q=${encodeURIComponent(typed)}`;

  // Every result's page, in the order shown: Arrow keys move the highlight, Enter opens it (#523).
  const resultPaths = useMemo(
    () =>
      searchResults
        ? [
            ...searchResults.clients.map(
              (c) => `/clients/${encodeURIComponent(String(c.sourceId ?? c.id ?? ""))}`,
            ),
            ...(searchResults.hasMore.clients ? [moreSearchPath("/clients")] : []),
            ...searchResults.invoices.map(
              (i) => `/invoices/${encodeURIComponent(String(i.sourceId ?? i.id ?? ""))}`,
            ),
            ...(searchResults.hasMore.invoices ? [moreSearchPath("/invoices")] : []),
            ...searchResults.estimates.map(
              (e) => `/estimates/${encodeURIComponent(String(e.sourceId ?? e.id ?? ""))}`,
            ),
            ...(searchResults.hasMore.estimates ? [moreSearchPath("/estimates")] : []),
            ...searchResults.expenses.map(
              (x) => `/expenses/${encodeURIComponent(String(x.sourceId ?? x.source_id ?? ""))}`,
            ),
            ...(searchResults.hasMore.expenses ? [moreSearchPath("/expenses")] : []),
          ]
        : [],
    [searchResults, typed],
  );
  const [highlight, setActiveResult] = useState(0);
  const activeResult = highlight < resultPaths.length ? highlight : 0;
  useEffect(() => setActiveResult(0), [resultPaths]);
  const resultIdBase = useId();
  /** Props that mark a result as highlighted (and give it an id for aria-activedescendant). */
  const resultProps = (to: string) => {
    const index = resultPaths.indexOf(to);
    return {
      id: `${resultIdBase}-r${index}`,
      role: "option",
      "aria-selected": index === activeResult,
      onFocus: () => setActiveResult(index),
      className: `global-search-item${index === activeResult ? " is-active" : ""}`,
      onMouseEnter: () => setActiveResult(index),
      onClick: () => go(to),
    };
  };

  const searchError = [clientsQuery, invoicesQuery, estimatesQuery, expensesQuery].some(
    (query) => query.isEnabled && query.isError,
  );
  const searchLoading =
    search.trim() !== typed ||
    clientsQuery.isLoading ||
    invoicesQuery.isLoading ||
    estimatesQuery.isLoading ||
    expensesQuery.isLoading;

  const go = (to: string) => {
    setOpen(null);
    setSearch("");
    const { path, search: queryParams } = splitInternalLink(to);
    navigate({ to: path, search: queryParams });
  };

  return (
    <header className="topbar" ref={ref}>
      <button
        type="button"
        className="icon-btn nav-toggle"
        aria-label={navOpen ? "Close navigation" : "Open navigation"}
        aria-expanded={navOpen}
        aria-controls="app-sidebar"
        onClick={onToggleNav}
      >
        {navOpen ? <X size={18} /> : <Menu size={18} />}
      </button>
      {searching && (
        <div className="search-wrap topbar-search">
          <Search />
          <input
            className="input"
            autoFocus
            aria-label="Search"
            placeholder="Search clients, invoices, estimates, expenses…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            role="combobox"
            aria-expanded={resultPaths.length > 0}
            aria-controls={resultPaths.length ? `${resultIdBase}-results` : undefined}
            aria-autocomplete="list"
            aria-activedescendant={
              resultPaths.length > 0 ? `${resultIdBase}-r${activeResult}` : undefined
            }
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                if (resultPaths.length === 0) return;
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                setActiveResult((i) => (i + step + resultPaths.length) % resultPaths.length);
              } else if (e.key === "Enter") {
                const to = resultPaths[activeResult];
                if (!to || search.trim() !== typed) return;
                e.preventDefault();
                go(to);
              }
            }}
          />
          {searchResults ? (
            <div className="global-search-pop topbar-search-pop">
              {searchError && resultPaths.length > 0 && (
                <div role="alert" style={{ padding: "8px 12px", color: "var(--danger-text)" }}>
                  Couldn't load search results. Some results may be missing.
                </div>
              )}
              {resultPaths.length === 0 ? (
                <div
                  style={{
                    padding: 18,
                    textAlign: "center",
                    color: "var(--text-muted)",
                    fontSize: 13,
                  }}
                >
                  {searchLoading ? (
                    "Searching…"
                  ) : searchError ? (
                    <span role="alert">Couldn't load search results. Try again.</span>
                  ) : (
                    `No matching records for “${search}”`
                  )}
                </div>
              ) : (
                <div
                  role="listbox"
                  aria-label="Search results"
                  className="global-search-results"
                  id={`${resultIdBase}-results`}
                >
                  {searchResults.clients.length > 0 ? (
                    <div role="group" aria-label="Clients">
                      <div className="global-search-group-lbl" aria-hidden="true">
                        Clients
                      </div>
                      {searchResults.clients.map((c) => {
                        const id = String(c.sourceId ?? c.id ?? "");
                        const name =
                          String(c.organization || "").trim() ||
                          [c.fname ?? c.firstName, c.lname ?? c.lastName]
                            .filter(Boolean)
                            .join(" ") ||
                          "Client";
                        return (
                          <button
                            key={id}
                            type="button"
                            {...resultProps(`/clients/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              {name}
                              <ArchivedTag row={c} />
                            </span>
                            <span className="muted" style={{ fontSize: 12 }}>
                              {String(c.email ?? "")}
                            </span>
                          </button>
                        );
                      })}
                      {searchResults.hasMore.clients ? (
                        <button
                          type="button"
                          {...resultProps(moreSearchPath("/clients"))}
                          style={{ color: "var(--accent)", fontSize: 12.5, fontWeight: 600 }}
                        >
                          <span>More matches — view all matching clients</span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {searchResults.invoices.length > 0 ? (
                    <div role="group" aria-label="Invoices">
                      <div className="global-search-group-lbl" aria-hidden="true">
                        Invoices
                      </div>
                      {searchResults.invoices.map((inv) => {
                        const id = String(inv.sourceId ?? inv.id ?? "");
                        const { value, currency } = amountOf(inv);
                        return (
                          <button
                            key={id}
                            type="button"
                            {...resultProps(`/invoices/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              #{String(inv.invoice_number ?? inv.invoiceNumber ?? id)}
                              {inv.current_organization
                                ? ` — ${String(inv.current_organization)}`
                                : ""}
                              <ArchivedTag row={inv} />
                            </span>
                            <span style={{ fontWeight: 600 }}>
                              {formatMoney(value as number | string, currency)}
                            </span>
                          </button>
                        );
                      })}
                      {searchResults.hasMore.invoices ? (
                        <button
                          type="button"
                          {...resultProps(moreSearchPath("/invoices"))}
                          style={{ color: "var(--accent)", fontSize: 12.5, fontWeight: 600 }}
                        >
                          <span>More matches — view all matching invoices</span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {searchResults.estimates.length > 0 ? (
                    <div role="group" aria-label={wording("Estimates")}>
                      <div className="global-search-group-lbl" aria-hidden="true">
                        {wording("Estimates")}
                      </div>
                      {searchResults.estimates.map((est) => {
                        const id = String(est.sourceId ?? est.id ?? "");
                        const { value, currency } = amountOf(est);
                        return (
                          <button
                            key={id}
                            type="button"
                            {...resultProps(`/estimates/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              #{String(est.estimate_number ?? est.estimateNumber ?? id)}
                              {est.current_organization
                                ? ` — ${String(est.current_organization)}`
                                : ""}
                              <ArchivedTag row={est} />
                            </span>
                            <span style={{ fontWeight: 600 }}>
                              {formatMoney(value as number | string, currency)}
                            </span>
                          </button>
                        );
                      })}
                      {searchResults.hasMore.estimates ? (
                        <button
                          type="button"
                          {...resultProps(moreSearchPath("/estimates"))}
                          style={{ color: "var(--accent)", fontSize: 12.5, fontWeight: 600 }}
                        >
                          <span>More matches — view all matching {wording("estimates")}</span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {searchResults.expenses.length > 0 ? (
                    <div role="group" aria-label="Expenses">
                      <div className="global-search-group-lbl" aria-hidden="true">
                        Expenses
                      </div>
                      {searchResults.expenses.map((exp) => {
                        const id = String(exp.sourceId ?? exp.source_id ?? "");
                        return (
                          <button
                            key={id}
                            type="button"
                            {...resultProps(`/expenses/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              {exp.vendor || "Expense"} —{" "}
                              {exp.category_name || "Uncategorized Expenses"}
                              <ArchivedTag row={exp} />
                            </span>
                            <span style={{ fontWeight: 600 }}>
                              {formatMoney(
                                exp.amount,
                                exp.currencyCode || exp.currency_code || undefined,
                              )}
                            </span>
                          </button>
                        );
                      })}
                      {searchResults.hasMore.expenses ? (
                        <button
                          type="button"
                          {...resultProps(moreSearchPath("/expenses"))}
                          style={{ color: "var(--accent)", fontSize: 12.5, fontWeight: 600 }}
                        >
                          <span>More matches — view all matching expenses</span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      <div className="spacer" />

      <button
        type="button"
        className="icon-btn"
        ref={searchButton}
        title="Search"
        aria-label="Search"
        aria-expanded={searching}
        onClick={() => setOpen(searching ? null : "search")}
      >
        <Search size={19} />
      </button>

      <div className="dropdown">
        <button
          type="button"
          className="icon-btn"
          title="Notifications"
          aria-expanded={open === "notifications"}
          onClick={openNotifications}
        >
          {/* Named by its content, so the visible count is part of the name (WCAG 2.5.3). */}
          <Bell size={19} aria-hidden="true" />
          <span className="sr-only">Notifications</span>
          {newCount > 0 ? (
            <span className="notif-badge">
              {newCount > 9 ? "9+" : newCount}
              <span className="sr-only"> new</span>
            </span>
          ) : null}
        </button>
        {open === "notifications" && (
          <div className="menu notif-menu">
            <div className="notif-head">
              <span>Notifications</span>
              {unreadCount > 0 ? (
                <button
                  type="button"
                  className="link-btn"
                  style={{ width: "auto" }}
                  onClick={() => markRead({ all: true })}
                >
                  <CheckCheck size={13} /> Mark all as read
                </button>
              ) : null}
            </div>
            <div style={{ maxHeight: 360, overflowY: "auto" }}>
              {notificationsQuery.isLoading ? (
                <div className="notif-empty">Loading…</div>
              ) : notificationsQuery.isError ? (
                <div className="notif-empty">Couldn't load notifications.</div>
              ) : notifications.length === 0 ? (
                <div className="notif-empty">You're all caught up.</div>
              ) : (
                notifications.map((n) => (
                  <BellNotificationRow
                    key={n.id}
                    item={n}
                    toggling={togglingIds.has(n.id)}
                    onOpen={handleNotificationClick}
                    onToggleRead={(item) => void toggleRead(item)}
                  />
                ))
              )}
            </div>
            <div className="notif-foot">
              <Link to="/notifications" className="notif-view-all" onClick={() => setOpen(null)}>
                View all notifications
              </Link>
            </div>
          </div>
        )}
      </div>

      <div className="dropdown">
        <button
          type="button"
          className="icon-btn"
          ref={helpButton}
          title="Help"
          aria-label="Help"
          aria-expanded={open === "help"}
          onClick={() => setOpen(open === "help" ? null : "help")}
        >
          <HelpCircle size={19} />
        </button>
        {open === "help" && (
          <div className="menu" style={{ width: 235 }} onClick={() => setOpen(null)}>
            <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
              <BookOpen size={16} /> Documentation
            </a>
            <button type="button" onClick={() => onOpenFeedback(helpButton.current)}>
              <MessageSquare size={16} aria-hidden="true" /> Send feedback / report a bug
            </button>
            {canUse(permissions, "timeTracking") ? (
              <button type="button" onClick={() => openFloatingTimer()}>
                <Timer size={16} /> Open timer
              </button>
            ) : null}
            <button type="button" onClick={onOpenShortcuts}>
              <Keyboard size={16} /> Keyboard shortcuts
            </button>
          </div>
        )}
      </div>

      <div className="dropdown">
        <button
          type="button"
          className="avatar-btn"
          title={`${user.name} (${user.email})`}
          aria-label={`${user.initials}, account menu`}
          aria-expanded={open === "account"}
          onClick={() => setOpen(open === "account" ? null : "account")}
        >
          <span>{user.initials}</span>
        </button>
        {open === "account" && (
          <div className="account-menu">
            <div className="account-menu-head">
              <span className="avatar">{user.initials}</span>
              <div style={{ minWidth: 0 }}>
                <div className="name">{user.name}</div>
                <div
                  className="muted"
                  style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {user.email}
                </div>
              </div>
            </div>
            <ThemeMenuControl />
            <button
              type="button"
              onClick={() => {
                setOpen(null);
                onOpenAccountProfile();
              }}
            >
              <User size={16} /> Your account
            </button>
            {canUse(permissions, "settings") ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(null);
                  navigate({ to: "/settings" });
                }}
              >
                <Settings size={16} /> Settings
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setOpen(null);
                void onLogout();
              }}
            >
              <LogOut size={16} /> Sign out
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

export function Section({
  title,
  actions,
  children,
}: {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="card mb">
      {title && (
        <div className="card-head">
          <h2>{title}</h2>
          {actions && <div className="actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
