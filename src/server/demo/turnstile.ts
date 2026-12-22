/** Cloudflare Turnstile, checked on the server: a token the browser sends proves nothing by itself. */
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const TIMEOUT_MS = 10_000;

export type TurnstileResult = "ok" | "failed" | "unavailable";

/** Asks Cloudflare whether `token` is a fresh, solved challenge of ours. Each works once. */
export async function verifyTurnstile(
  input: { secretKey: string; token: string; clientIp: string },
  fetcher: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): Promise<TurnstileResult> {
  if (!input.token || input.token.length > 2048) return "failed";
  const body = new URLSearchParams({ secret: input.secretKey, response: input.token });
  if (input.clientIp && input.clientIp !== "unknown") body.set("remoteip", input.clientIp);
  try {
    const res = await fetcher(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = (await res.json()) as {
      success?: unknown;
      "error-codes"?: unknown;
    };
    if (answer.success === true) return "ok";
    console.warn("[demo] Turnstile refused a token:", answer["error-codes"]);
    return "failed";
  } catch (err) {
    console.error(
      "[demo] Turnstile couldn't be reached:",
      err instanceof Error ? err.message : err,
    );
    return "unavailable";
  }
}
