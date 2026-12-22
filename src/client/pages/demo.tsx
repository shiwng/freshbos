/** The public demo's front page (docs/demo.md): what it is, a human check, and "Try the demo". */
import { useEffect, useRef, useState } from "react";
import { APP_NAME } from "../../shared/app-info";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import type { DemoStatus } from "../lib/demo";
import { usePageTitle } from "../lib/page-title";
import { setTabBusiness } from "../lib/tab-business";
import { AuthLayout, FormError } from "./login";

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type Turnstile = {
  render(
    element: HTMLElement,
    options: {
      sitekey: string;
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
    },
  ): string;
  reset(id: string): void;
  remove(id: string): void;
};

const turnstileOf = () => (window as { turnstile?: Turnstile }).turnstile;

function loadTurnstile(): Promise<Turnstile> {
  return new Promise((resolve, reject) => {
    const ready = turnstileOf();
    if (ready) return resolve(ready);
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.addEventListener("load", () => {
      const api = turnstileOf();
      if (api) resolve(api);
      else reject(new Error("Turnstile didn't load"));
    });
    script.addEventListener("error", () => reject(new Error("Turnstile didn't load")));
    document.head.appendChild(script);
  });
}

const CHECK_FAILED =
  "The human check couldn't load. Turn off content blockers for this page, or reload.";

export function DemoLanding({ onStarted }: { onStarted: () => Promise<void> }) {
  usePageTitle("Try the demo");
  const [status, setStatus] = useState<DemoStatus | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const siteKey = status?.available ? status.siteKey : null;

  const load = () => {
    setError(null);
    apiGet<DemoStatus>("/api/demo/status")
      .then(setStatus)
      .catch((err) => setError(errorMessage(err)));
  };
  useEffect(load, []);

  useEffect(() => {
    if (!siteKey) return;
    let live = true;
    loadTurnstile()
      .then((turnstile) => {
        if (!live || !box.current) return;
        widget.current = turnstile.render(box.current, {
          sitekey: siteKey,
          callback: setToken,
          "expired-callback": () => setToken(null),
          "error-callback": () => {
            setToken(null);
            setError(CHECK_FAILED);
          },
        });
      })
      .catch(() => live && setError(CHECK_FAILED));
    return () => {
      live = false;
      if (widget.current) turnstileOf()?.remove(widget.current);
      widget.current = null;
    };
  }, [siteKey]);

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const { businessId } = await apiSend<{ businessId: string }>("/api/demo/start", "POST", {
        token,
      });
      setTabBusiness(businessId);
      await onStarted();
    } catch (err) {
      setError(errorMessage(err));
      setStarting(false);
      // Each token works once.
      setToken(null);
      if (widget.current) turnstileOf()?.reset(widget.current);
    }
  };

  const hours = status?.hours ?? 4;
  return (
    <AuthLayout>
      <h1 className="auth-title">{status?.ended ? "This demo has ended" : `Try ${APP_NAME}`}</h1>
      <p className="muted">
        {status?.ended
          ? "Its data has been deleted. You can start a new one."
          : `${APP_NAME} is open-source invoicing and accounting that you host yourself. The demo gives you a small design studio of your own, with made-up clients, invoices and expenses to click around in.`}
      </p>
      <p className="muted">
        No sign-up. Nothing is emailed or charged, and everything you enter is deleted after{" "}
        {hours === 1 ? "an hour" : `${hours} hours`}. Please don't enter real data.
      </p>
      <FormError message={error} />
      {status?.busy ? (
        <div role="status">
          <p>
            <strong>The demo is busy right now.</strong> Every spot is taken. Try again soon.
          </p>
        </div>
      ) : null}
      {status && !status.available ? (
        <p role="status">The demo isn't set up yet. Come back a little later.</p>
      ) : null}
      {siteKey ? <div ref={box} style={{ minHeight: 65, margin: "12px 0" }} /> : null}
      {starting ? (
        <p role="status" aria-busy="true">
          Setting up your demo…
        </p>
      ) : null}
      {status?.available === false ? null : (
        <button
          type="button"
          className="btn primary auth-submit"
          onClick={start}
          disabled={starting || !token}
        >
          {status?.ended ? "Start a new demo" : "Try the demo"}
        </button>
      )}
    </AuthLayout>
  );
}
