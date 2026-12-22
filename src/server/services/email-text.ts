/**
 * Text that people outside the business type (a client's name, a portal invitee's name, an
 * uploaded file's name) and that Freshbos puts into an email sent from the business's address.
 * Such text must not read as the business's own words or carry a link: see emailSafeName.
 */

/** Common TLDs detected as bare web addresses when a personal message omits a scheme or path. */
const BARE_LINK_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "co",
  "ai",
  "app",
  "dev",
  "me",
  "info",
  "biz",
  "xyz",
  "site",
  "online",
  "store",
  "shop",
  "cloud",
  "tech",
  "link",
  "click",
  "page",
  "pro",
  "top",
  "live",
  "pay",
  "bank",
  "club",
  "vip",
  "icu",
  "space",
  "support",
  "cfd",
  "sbs",
  "cyou",
  "pw",
  "ws",
  "edu",
  "gov",
  "mil",
  "int",
  "example",
  "invalid",
  "test",
  "us",
  "uk",
  "ca",
  "au",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "eu",
  "ch",
  "se",
  "no",
  "dk",
  "fi",
  "jp",
  "cn",
  "in",
  "br",
  "ru",
  "pl",
  "be",
  "at",
  "nz",
  "sg",
  "hk",
  "kr",
  "mx",
  "za",
  "ly",
  "to",
  "cc",
  "tv",
  "gg",
  "tk",
  "ml",
  "ga",
  "cf",
  "gq",
  "sh",
  "is",
  "rs",
  "ua",
  "cz",
  "ie",
  "pt",
  "gr",
  "ro",
  "hr",
  "ee",
  "il",
  "tr",
  "id",
  "vn",
  "th",
  "ph",
  "my",
  "tw",
  "ar",
  "cl",
  "pe",
]);

/**
 * True when a client-authored invite note contains a URL or link-like web address (scheme,
 * protocol-relative link, `www.`, domain or IP address with path, or bare domain). Leaves ordinary
 * prose, abbreviations (`e.g.`), decimals (`$10.50`, `v2.0`), file names (`invoices.zip`) and email
 * addresses alone.
 */
export function inviteMessageHasLink(value: string | null | undefined): boolean {
  if (!value) return false;
  if (/\b[a-z][a-z0-9+.-]{1,15}:\/\//i.test(value)) return true;
  if (/\b(?:mailto|tel|sms|javascript|data|vbscript|file):/i.test(value)) return true;
  if (/(?:^|[\s(<[{"'])\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(value)) return true;
  if (/(?:^|[\s(<[{"'])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(value)) return true;
  // An @ in front (`@example.com/pay`) is still a link; after a name (`ap@example.com`) it's an email.
  if (/(?<![\w.-]|[\w.%+-]@)\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/[^\s]*/i.test(value)) return true;
  if (/(?<![\w.-])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\/[^\s]*/.test(value)) return true;
  const bareDomain = /(?<![@\w.-])\b((?:[a-z0-9-]+\.)+(xn--[a-z0-9-]+|[a-z]{2,24}))\b/gi;
  for (const match of value.matchAll(bareDomain)) {
    const full = match[1];
    const tld = match[2];
    const lowerTld = tld.toLowerCase();
    if (!lowerTld.startsWith("xn--") && !BARE_LINK_TLDS.has(lowerTld)) continue;
    // Avoid flagging a missing space after a period like "Done.To confirm" on a 2-letter TLD.
    const labels = full.split(".");
    if (
      labels.length === 2 &&
      tld.length === 2 &&
      tld !== lowerTld &&
      full !== full.toUpperCase()
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** Line breaks, tabs, other control characters and invisible direction marks. */
// eslint-disable-next-line no-control-regex
const NOT_ONE_LINE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/g;

/**
 * A name typed outside the business, made safe to put into an email: one line (control characters
 * and line breaks become a space, runs of spaces one), at most `max` characters. Null when nothing is
 * left or when it holds a link or web address (inviteMessageHasLink), so the caller uses neutral
 * wording instead.
 */
export function emailSafeName(value: string | null | undefined, max = 120): string | null {
  if (!value) return null;
  const line = value
    .replaceAll(NOT_ONE_LINE, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  if (!line || inviteMessageHasLink(line)) return null;
  return line;
}
