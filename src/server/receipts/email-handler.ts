/**
 * Receipts emailed in: the Worker's `email()` handler (src/server.ts), for Cloudflare Email Routing.
 *
 * Route an address such as receipts@books.example.com to this Worker (docs/receipts.md). For each
 * message it:
 *   1. refuses mail over MAX_EMAIL_BYTES, and mail to another address when RECEIPTS_EMAIL is set,
 *   2. requires DMARC to pass for the domain of the one `From:` address, read from the
 *      `Authentication-Results` header Email Routing adds (so a forged `From:` can't post expenses
 *      as a team member),
 *   3. parses the MIME message (postal-mime) and passes the `From:` address and the attachments to
 *      the database Durable Object, which checks the sender is a team member (./inbox.ts).
 * Anything refused gets an SMTP rejection, so the sender sees a bounce explaining why.
 */
import { isBusinessId } from "../business-id";
import PostalMime, { addressParser } from "postal-mime";
import type { Email } from "postal-mime";
import { MAX_UPLOAD_BYTES } from "../file-storage";
import { MAX_RECEIPT_ATTACHMENTS, normalizeAddress } from "./types";
import type { InboundReceiptEmail, IngestResult } from "./types";

/** Whole-message limit. Email Routing itself accepts up to 25 MiB. */
export const MAX_EMAIL_BYTES = 20 * 1024 * 1024;

/** The parts of Cloudflare's `ForwardableEmailMessage` this handler uses. */
export type IncomingEmail = {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
};

export type ReceiptEmailDeps = {
  /**
   * Hands the parsed receipt to a business's database Durable Object: `businessId` from the address
   * (`receipts+<businessId>@…`), or null for the plain address (business #1).
   */
  deliver(email: InboundReceiptEmail, businessId: string | null): Promise<IngestResult>;
  /** RECEIPTS_EMAIL: when set, mail to any other address is refused. */
  inboxAddress?: string | null;
  /** Local development only: Email Routing's `Authentication-Results` header isn't there. */
  skipDmarc?: boolean;
};

/**
 * The one address in the `From:` header, or null when there is none, the header appears more than
 * once, it lists several addresses (DMARC checks one domain, so the rest would be unchecked), or it
 * uses group syntax (`Name: a@example.com;`), which mail parsers read differently.
 */
export function singleFromAddress(headers: Email["headers"]): string | null {
  const from = headers.filter((h) => h.key === "from");
  if (from.length !== 1) return null;
  const parsed = addressParser(from[0].value);
  if (parsed.length !== 1 || ("group" in parsed[0] && parsed[0].group)) return null;
  const address = "address" in parsed[0] ? parsed[0].address : undefined;
  return normalizeAddress(address) || null;
}

/**
 * True when the first `Authentication-Results` header was added by Cloudflare's MX
 * (`mx.cloudflare.net`) and records `dmarc=pass` for the domain of the one `From:` address
 * (`header.from=`). Later ones may come from the sender.
 */
export function dmarcPassed(headers: Email["headers"]): boolean {
  const first = headers.find((h) => h.key === "authentication-results");
  if (!first) return false;
  const value = first.value.trim();
  if (!/^mx\.cloudflare\.net\b/i.test(value)) return false;
  const dmarc = /(?:^|;)\s*dmarc=pass\b([^;]*)/i.exec(value);
  if (!dmarc) return false;
  const checked = /\bheader\.from=([^\s;]+)/i.exec(dmarc[1])?.[1];
  const from = singleFromAddress(headers);
  if (!checked || !from) return false;
  const domain = (d: string) => d.toLowerCase().replace(/\.$/, "");
  return domain(checked) === domain(from.slice(from.lastIndexOf("@") + 1));
}

function bytesOf(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/**
 * The parsed message in the shape the Durable Object takes, or a reason to refuse it. The sender is
 * the one `From:` address, the one DMARC was checked for: never the envelope sender, which nothing
 * checks.
 */
export function toInboundReceipt(parsed: Email): InboundReceiptEmail | { reject: string } {
  const from = singleFromAddress(parsed.headers);
  if (!from) return { reject: "Send each receipt from one address." };
  const attachments = parsed.attachments
    .filter((a) => !a.related)
    .map((a) => ({ filename: (a.filename ?? "receipt").slice(0, 200), bytes: bytesOf(a.content) }))
    .filter((a) => a.bytes.byteLength > 0 && a.bytes.byteLength <= MAX_UPLOAD_BYTES)
    .slice(0, MAX_RECEIPT_ATTACHMENTS);
  return {
    from,
    subject: parsed.subject ?? null,
    messageId: parsed.messageId ?? null,
    attachments,
  };
}

/** `receipts+tag@example.com` → `receipts@example.com` and `tag` (null without one). */
export function subaddress(address: string | null): { address: string | null; tag: string | null } {
  if (!address) return { address, tag: null };
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  const plus = local.indexOf("+");
  if (at < 1 || plus < 0) return { address, tag: null };
  return { address: `${local.slice(0, plus)}${address.slice(at)}`, tag: local.slice(plus + 1) };
}

/** The `email()` handler. Never throws: failures become an SMTP rejection. */
export async function handleReceiptEmail(
  message: IncomingEmail,
  deps: ReceiptEmailDeps,
): Promise<void> {
  try {
    if (message.rawSize > MAX_EMAIL_BYTES) {
      message.setReject("Message too large: receipts can be up to 10 MB each, 20 MB in total.");
      return;
    }
    const inbox = normalizeAddress(deps.inboxAddress);
    const { address: to, tag } = subaddress(normalizeAddress(message.to));
    if (inbox && to !== inbox) {
      message.setReject("Unknown recipient.");
      return;
    }
    // receipts+<businessId>@…: a business other than #1 (Email Routing subaddressing).
    const businessId = tag === null ? null : isBusinessId(tag) ? tag : undefined;
    if (businessId === undefined) {
      message.setReject("Unknown recipient.");
      return;
    }
    const parsed = await PostalMime.parse(message.raw);
    if (!deps.skipDmarc && !dmarcPassed(parsed.headers)) {
      message.setReject(
        "Sender authentication (DMARC) failed. Send receipts from your own mailbox, not through a forwarding service.",
      );
      return;
    }
    const inbound = toInboundReceipt(parsed);
    if ("reject" in inbound) {
      message.setReject(inbound.reject);
      return;
    }
    const result = await deps.deliver(inbound, businessId);
    if (!result.ok) message.setReject(result.reason);
  } catch (err) {
    console.error("[receipts] Could not process an emailed receipt", err);
    message.setReject("The receipt could not be processed. Try again, or upload it in the app.");
  }
}
