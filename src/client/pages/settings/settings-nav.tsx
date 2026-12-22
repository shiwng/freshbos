import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { ROLE_DEFINITIONS } from "../../../shared/roles";
import { useSession } from "../../lib/session";

export interface SettingsNavItem {
  id: string;
  title: string;
}

/**
 * Every entry in the Settings section menu, in display order.
 * Shared by SettingsDetailPage and the five standalone pages (/settings/import, /ai, /mcp,
 * /webhooks, /backups) so they all show the same menu with the same visibility rules.
 */
export const SETTINGS_NAV_ITEMS = [
  { id: "business", title: "Basic Information" },
  { id: "finance", title: "Tax and Financial Information" },
  { id: "brand", title: "Brand Appearance" },
  { id: "emails", title: "Email Customization" },
  { id: "notifications", title: "Notifications" },
  { id: "payments", title: "Online Payments" },
  { id: "reminders", title: "Reminders & Late Fees" },
  { id: "payment-options", title: "Payment Options" },
  { id: "time-tracking", title: "Time Tracking" },
  { id: "expenses", title: "Expenses" },
  { id: "invoices", title: "Invoices" },
  { id: "recurring-templates", title: "Recurring Templates" },
  { id: "accounting", title: "Accounting" },
  { id: "import", title: "Import from FreshBooks" },
  { id: "ai", title: "AI Categorization" },
  { id: "mcp", title: "AI Assistants & MCP" },
  { id: "webhooks", title: "Webhooks" },
  { id: "oidc", title: "Single Sign-On (OIDC)" },
  { id: "backups", title: "Backups" },
  { id: "profile", title: "Account Profile & Security" },
] as const satisfies readonly SettingsNavItem[];

export type SettingsSectionId = (typeof SETTINGS_NAV_ITEMS)[number]["id"];

/** Off in the public demo (docs/demo.md); the server refuses them too. */
const NOT_IN_DEMO: ReadonlySet<string> = new Set([
  "import",
  "ai",
  "mcp",
  "webhooks",
  "oidc",
  "backups",
]);

/** Filters settings menu items by role: Backups and Single Sign-On are owner-only; Webhooks is owner/admin-only. */
export function visibleSettingsNavItems(
  permissions?: {
    role?: string | null;
    level?: number | null;
  },
  demo = false,
): SettingsNavItem[] {
  const isOwner = permissions?.role === "owner";
  const isAdmin = (permissions?.level ?? 0) >= ROLE_DEFINITIONS.admin.level;
  return SETTINGS_NAV_ITEMS.filter(
    (s) =>
      ((s.id !== "backups" && s.id !== "oidc") || isOwner) &&
      (s.id !== "webhooks" || isAdmin) &&
      !(demo && NOT_IN_DEMO.has(s.id)),
  );
}

export function SettingsSectionNav({ current }: { current: string }) {
  const navigate = useNavigate();
  const session = useSession();
  const list = visibleSettingsNavItems(session.state?.permissions, Boolean(session.state?.demo));
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollWidth <= nav.clientWidth) return;
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (!active) return;
    // Scroll only the menu strip itself (never scrollIntoView, which can scroll the page).
    const navRect = nav.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    const targetLeft =
      nav.scrollLeft + (activeRect.left - navRect.left) - (nav.clientWidth - activeRect.width) / 2;
    nav.scrollLeft = Math.max(0, Math.min(targetLeft, nav.scrollWidth - nav.clientWidth));
  }, [current, list.length]);

  return (
    <nav ref={navRef} aria-label="Settings sections" className="settings-section-nav">
      {list.map((s) => {
        const active = s.id === current;
        return (
          <button
            key={s.id}
            type="button"
            onClick={() => navigate({ to: `/settings/${s.id}` })}
            aria-current={active ? "page" : undefined}
          >
            {s.title}
          </button>
        );
      })}
    </nav>
  );
}

/**
 * Shared header + section menu wrapper for the standalone settings pages (/settings/import,
 * /settings/ai, /settings/mcp, /settings/webhooks, /settings/backups).
 */
export function SettingsPageFrame({
  section,
  title,
  description,
  showNav = true,
  children,
}: {
  section: string;
  title: string;
  description?: ReactNode;
  showNav?: boolean;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  if (!showNav) {
    return (
      <div className="settings-standalone-solo">
        <div style={{ marginBottom: 20 }}>
          <h1 className="settings-page-title">{title}</h1>
          {description ? (
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13.5 }}>
              {description}
            </p>
          ) : null}
        </div>
        <div className="settings-detail-stack">{children}</div>
      </div>
    );
  }
  return (
    <div className="settings-page-frame">
      <div style={{ marginBottom: 20 }}>
        <button
          type="button"
          className="back-link"
          onClick={() => navigate({ to: "/settings" })}
          style={{ marginBottom: 6 }}
        >
          <ArrowLeft size={15} aria-hidden="true" /> Settings
        </button>
        <h1 className="settings-page-title">{title}</h1>
        {description ? (
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13.5 }}>
            {description}
          </p>
        ) : null}
      </div>
      <div className="settings-detail-layout">
        <SettingsSectionNav current={section} />
        <div className="settings-detail-stack">{children}</div>
      </div>
    </div>
  );
}
