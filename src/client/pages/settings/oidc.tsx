/**
 * Settings → Single Sign-On (OIDC) (`/settings/oidc`), owner only (#1114).
 * Configures install-level OpenID Connect (Pocket ID or any generic OIDC provider)
 * with optional automatic non-owner user provisioning. Saving requires fresh owner auth.
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Check, ShieldCheck } from "lucide-react";
import { ApiError, apiGet, apiSend, errorMessage } from "../../lib/api";
import { useSession } from "../../lib/session";
import { Field, Modal, TextField } from "../../components/form-bits";
import { Toggle } from "../../components/inputs";
import { Loading } from "../../components/ui";
import { useToast } from "../../components/toast";

type OidcSettingsData = {
  enabled: boolean;
  providerName: string;
  issuerUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  autoProvision: boolean;
  defaultRole: "employee" | "contractor" | "accountant" | "manager" | "admin";
  defaultBusinessId: string;
  allowedDomains: string[];
  callbackUrl: string;
  twoFactorRequired: boolean;
  businesses: Array<{ id: string; name: string; primary: boolean }>;
};

const NON_OWNER_ROLE_OPTIONS = [
  { value: "employee", label: "Employee" },
  { value: "contractor", label: "Contractor" },
  { value: "accountant", label: "Accountant" },
  { value: "manager", label: "Manager" },
  { value: "admin", label: "Admin" },
];

export function OidcSettingsSection() {
  const session = useSession();
  const isOwner = session.state?.permissions.role === "owner";
  const qc = useQueryClient();
  const toast = useToast();

  const { data, isLoading, error } = useQuery({
    queryKey: ["settings-oidc"],
    queryFn: async () => (await apiGet<{ data: OidcSettingsData }>("/api/settings/oidc")).data,
    enabled: isOwner,
  });

  const [enabled, setEnabled] = useState(false);
  const [providerName, setProviderName] = useState("SSO");
  const [issuerUrl, setIssuerUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState<string | null>("");
  const [autoProvision, setAutoProvision] = useState(false);
  const [defaultRole, setDefaultRole] = useState("employee");
  const [defaultBusinessId, setDefaultBusinessId] = useState("");
  const [allowedDomains, setAllowedDomains] = useState("");
  const [copied, setCopied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [needsCode, setNeedsCode] = useState(false);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setProviderName(data.providerName || "SSO");
    setIssuerUrl(data.issuerUrl || "");
    setClientId(data.clientId || "");
    setClientSecret("");
    setAutoProvision(data.autoProvision);
    setDefaultRole(data.defaultRole || "employee");
    setDefaultBusinessId(data.defaultBusinessId || data.businesses[0]?.id || "");
    setAllowedDomains((data.allowedDomains ?? []).join(", "));
    setNeedsCode(Boolean(data.twoFactorRequired));
  }, [data]);

  if (!isOwner) {
    return (
      <div className="notice warn" role="alert">
        Only the account owner can configure Single Sign-On.
      </div>
    );
  }
  if (isLoading) return <Loading />;
  if (error || !data) {
    return (
      <div className="notice warn" role="alert">
        {errorMessage(error, "Couldn't load Single Sign-On settings.")}
      </div>
    );
  }

  const handleCopyCallback = async () => {
    try {
      await navigator.clipboard.writeText(data.callbackUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast("Couldn't copy to clipboard", "error");
    }
  };

  const handleTest = async () => {
    setTestResult(null);
    setTesting(true);
    try {
      const res = await apiSend<{ issuer: string; keyCount: number }>(
        "/api/settings/oidc/test",
        "POST",
        {
          issuerUrl: issuerUrl.trim(),
        },
      );
      setTestResult({
        ok: true,
        message: `Connected to ${res.issuer} (${res.keyCount} signing ${res.keyCount === 1 ? "key" : "keys"} found).`,
      });
    } catch (err) {
      setTestResult({ ok: false, message: errorMessage(err, "Connection test failed.") });
    } finally {
      setTesting(false);
    }
  };

  const openConfirm = (e: FormEvent) => {
    e.preventDefault();
    setSaveError(null);
    setPassword("");
    setCode("");
    setNeedsCode(Boolean(data.twoFactorRequired));
    setConfirmOpen(true);
  };

  const handleConfirmSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    try {
      await apiSend("/api/settings/oidc", "PUT", {
        enabled,
        providerName: providerName.trim() || "SSO",
        issuerUrl: issuerUrl.trim(),
        clientId: clientId.trim(),
        clientSecret: clientSecret === null ? null : clientSecret || undefined,
        autoProvision,
        defaultRole,
        defaultBusinessId: defaultBusinessId || undefined,
        allowedDomains,
        password,
        ...(needsCode && code.trim() ? { code: code.trim() } : {}),
      });
      setConfirmOpen(false);
      setClientSecret("");
      await qc.invalidateQueries({ queryKey: ["settings-oidc"] });
      toast("Single Sign-On settings saved", "success");
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setSaveError(errorMessage(err, "Couldn't save Single Sign-On settings."));
    } finally {
      setSaving(false);
    }
  };

  const clearingSecret = clientSecret === null;

  return (
    <>
      <form onSubmit={openConfirm} style={{ display: "grid", gap: 18 }}>
        <div>
          <h2
            style={{
              fontSize: 16,
              fontWeight: 700,
              margin: "0 0 4px",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <ShieldCheck size={16} /> Single Sign-On (OIDC)
          </h2>
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            Sign team members in with Pocket ID or any OpenID Connect provider. Local email and
            password sign-in always stays available for the owner as a break-glass fallback.
          </p>
        </div>

        <Field label="Callback URL (register this in your identity provider)">
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              className="input"
              readOnly
              aria-label="Callback URL"
              value={data.callbackUrl}
              onFocus={(e) => e.currentTarget.select()}
              style={{ flex: 1, fontFamily: "monospace", fontSize: 12.5 }}
            />
            <button type="button" className="btn btn-secondary" onClick={handleCopyCallback}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </Field>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "10px 0",
            borderTop: "1px solid var(--border-subtle)",
            borderBottom: "1px solid var(--border-subtle)",
            gap: 16,
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>Enable OIDC sign-in</div>
            <div className="muted" style={{ fontSize: 12.5 }}>
              Show a &ldquo;Sign in with {providerName.trim() || "SSO"}&rdquo; button on the login
              page.
            </div>
          </div>
          <Toggle checked={enabled} onChange={setEnabled} ariaLabel="Enable OIDC sign-in" />
        </div>

        <div
          style={{
            display: "grid",
            gap: 14,
            gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
          }}
        >
          <TextField
            label="Provider Name"
            value={providerName}
            onChange={setProviderName}
            placeholder="Pocket ID"
          />
          <TextField
            label="Client ID"
            value={clientId}
            onChange={setClientId}
            placeholder="freshbos-client-id"
          />
        </div>

        <Field label="Issuer URL">
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input
              className="input"
              aria-label="Issuer URL"
              placeholder="https://id.example.com"
              value={issuerUrl}
              onChange={(e) => setIssuerUrl(e.target.value)}
              style={{ flex: 1, minWidth: 220 }}
            />
            <button
              type="button"
              className="btn btn-secondary"
              disabled={testing || !issuerUrl.trim()}
              onClick={handleTest}
            >
              {testing ? "Testing…" : "Test connection"}
            </button>
          </div>
        </Field>

        {testResult ? (
          <div className={`notice${testResult.ok ? "" : " warn"}`} role="status">
            {testResult.message}
          </div>
        ) : null}

        <Field label="Client Secret (optional for PKCE public clients)">
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <input
              className="input"
              aria-label="Client Secret"
              type="password"
              autoComplete="new-password"
              value={clientSecret ?? ""}
              disabled={clearingSecret}
              placeholder={
                clearingSecret
                  ? "Will be removed when you save"
                  : data.hasClientSecret
                    ? "•••• (saved) — enter a new value to replace"
                    : "Optional client secret"
              }
              onChange={(e) => setClientSecret(e.target.value)}
              style={{ flex: 1 }}
            />
            {data.hasClientSecret ? (
              clearingSecret ? (
                <button type="button" className="btn sm" onClick={() => setClientSecret("")}>
                  Undo
                </button>
              ) : (
                <button type="button" className="btn sm" onClick={() => setClientSecret(null)}>
                  Remove
                </button>
              )
            ) : null}
          </div>
        </Field>

        <div
          style={{
            display: "grid",
            gap: 14,
            padding: 14,
            border: "1px solid var(--border)",
            borderRadius: 8,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>Automatic user provisioning</div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                Create a new team member on first OIDC sign-in. Returning users are recognized by
                issuer and subject, never by email. Existing Freshbos accounts must be linked in My
                Account.
              </div>
            </div>
            <Toggle
              checked={autoProvision}
              onChange={setAutoProvision}
              ariaLabel="Automatic user provisioning"
            />
          </div>

          <div
            style={{
              display: "grid",
              gap: 14,
              gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            }}
          >
            <Field label="Allowed email domains">
              <input
                className="input"
                aria-label="Allowed email domains"
                placeholder="example.com"
                value={allowedDomains}
                onChange={(e) => setAllowedDomains(e.target.value)}
              />
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                Only addresses in these domains are provisioned (comma-separated). Required for
                Google, Microsoft and other providers anyone can sign up with.
              </div>
            </Field>

            <Field label="Default Role for new members">
              <select
                className="input"
                aria-label="Default Role for new members"
                value={defaultRole}
                onChange={(e) => setDefaultRole(e.target.value)}
              >
                {NON_OWNER_ROLE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </Field>

            {data.businesses.length > 1 ? (
              <Field label="Default Business">
                <select
                  className="input"
                  aria-label="Default Business"
                  value={defaultBusinessId}
                  onChange={(e) => setDefaultBusinessId(e.target.value)}
                >
                  {data.businesses.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name || (b.primary ? "Primary business" : b.id)}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button type="submit" className="btn primary">
            Save Single Sign-On settings
          </button>
        </div>
      </form>

      {confirmOpen ? (
        <Modal
          title="Confirm Single Sign-On settings"
          onClose={saving ? () => {} : () => setConfirmOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmOpen(false)}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="submit"
                form="oidc-settings-confirm"
                className="btn primary"
                disabled={saving || !password || (needsCode && !code.trim())}
              >
                {saving ? "Saving…" : "Confirm & Save"}
              </button>
            </>
          }
        >
          <form
            id="oidc-settings-confirm"
            onSubmit={handleConfirmSave}
            style={{ display: "grid", gap: 12 }}
          >
            <p style={{ margin: 0, fontSize: 13.5 }}>
              Single Sign-On controls who can sign in to this install. Confirm it&apos;s you to save
              these changes.
            </p>
            <label style={{ display: "grid", gap: 4 }}>
              <span>Your password</span>
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={saving}
                autoFocus
              />
            </label>
            {needsCode ? (
              <label style={{ display: "grid", gap: 4 }}>
                <span>Code from your authenticator app, or a backup code</span>
                <input
                  className="input"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  disabled={saving}
                />
              </label>
            ) : null}
            {saveError ? (
              <div className="notice warn" role="alert">
                {saveError}
              </div>
            ) : null}
          </form>
        </Modal>
      ) : null}
    </>
  );
}
