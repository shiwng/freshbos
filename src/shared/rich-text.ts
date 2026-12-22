/**
 * Rich text for proposal sections (FreshBooks: proposals have formatted sections with images,
 * https://support.freshbooks.com/hc/en-us/articles/115013162648).
 *
 * `sanitizeRichText` is a strict allowlist sanitiser written without a DOM, so it runs the same in
 * the Worker, the Durable Object and the browser. The server sanitises every section before it is
 * stored; the browser sanitises again before rendering (defence in depth).
 *
 * Allowed: p, br, strong, em, u, s, h2, h3, ul, ol, li, blockquote, a (http, https and mailto links
 * only, always rel="noopener noreferrer" target="_blank") and img as a reference to a stored file
 * (`<img data-file-id="…" alt="…">`, never a free `src`). Every other tag is dropped (its text kept),
 * except script, style and similar, which are dropped with their content. Every other attribute is
 * dropped. Some tags are mapped: b → strong, i → em, strike/del → s, h1 → h2, h4–h6 → h3, div → p.
 *
 * Content with no tags at all (sections written before rich text) becomes paragraphs: a blank line
 * starts a new paragraph and a single line break becomes <br>.
 */

/** Longest stored section (sanitised HTML); longer input is cut before parsing. */
export const MAX_RICH_TEXT_LENGTH = 100_000;

const FILE_ID = /^[A-Za-z0-9_.:-]{1,120}$/;

const ALLOWED = new Set([
  "p",
  "br",
  "strong",
  "em",
  "u",
  "s",
  "h2",
  "h3",
  "ul",
  "ol",
  "li",
  "blockquote",
  "a",
  "img",
]);
const VOID = new Set(["br", "img"]);
const MAP: Record<string, string> = {
  b: "strong",
  i: "em",
  strike: "s",
  del: "s",
  h1: "h2",
  h4: "h3",
  h5: "h3",
  h6: "h3",
  div: "p",
};
/** Elements dropped together with everything inside them. */
const DROP_WITH_CONTENT = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "iframe",
  "noscript",
  "noembed",
  "noframes",
  "xmp",
  "template",
  "svg",
  "math",
  "object",
  "embed",
  "select",
  "head",
  "plaintext",
]);
const BLOCK = new Set(["p", "h2", "h3", "ul", "ol", "li", "blockquote"]);

export type RichTextOptions = {
  /** Whether an image's file id may be kept (e.g. the file exists). Default: any well-formed id. */
  allowFileId?: (fileId: string) => boolean;
  /** When given, images get a `src` from it (null drops the image). Used only for rendering. */
  imageSrc?: (fileId: string) => string | null;
  /** Told the file id of every image the output keeps, as it is written. */
  onImage?: (fileId: string) => void;
};

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decodes the common named and all numeric character references. Unknown names stay as written. */
export function decodeEntities(text: string): string {
  return text.replaceAll(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (match, ref: string) => {
    if (ref[0] === "#") {
      const code =
        ref[1] === "x" || ref[1] === "X"
          ? Number.parseInt(ref.slice(2), 16)
          : Number.parseInt(ref.slice(1), 10);
      if (
        !Number.isFinite(code) ||
        code <= 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      )
        return "�";
      return String.fromCodePoint(code);
    }
    const named = NAMED[ref.toLowerCase()];
    return named ?? match;
  });
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const HTML_TAG =
  /<\/?(p|br|strong|b|em|i|u|s|strike|del|ins|h[1-6]|ul|ol|li|blockquote|a|img|div|span|font|table|tr|td|th|tbody|thead|section|article|code|pre|sub|sup|mark|small|hr|script|style|iframe|frame|frameset|svg|math|object|embed|template|textarea|title|noscript|select|head|body|html|meta|link|base|form|input|button|video|audio|source|details|summary|dialog|marquee|xmp|plaintext|noembed|noframes)(\s|>|\/)|<!--/i;

/**
 * True when the text holds HTML markup. Text written before rich text ("Build the <thing>") has no
 * HTML elements and is kept as text, escaped.
 */
export function looksLikeHtml(text: string): boolean {
  return HTML_TAG.test(text);
}

/** Plain text (no tags) as paragraphs; line breaks kept. */
export function plainTextToHtml(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .split(/\n\s*\n/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) => `<p>${para.split("\n").map(escapeHtml).join("<br>")}</p>`)
    .join("");
}

function safeHref(raw: string): string | null {
  // Browsers ignore control characters and whitespace inside a scheme ("java\tscript:").
  // eslint-disable-next-line no-control-regex
  const href = decodeEntities(raw).replaceAll(/[\u0000- \u007f-\u009f]/g, "");
  if (!/^(https?:\/\/|mailto:)/i.test(href)) return null;
  return href.slice(0, 2000);
}

type Attrs = Map<string, string>;

function parseAttrs(source: string): Attrs {
  const attrs: Attrs = new Map();
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const name = m[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

/**
 * Sanitises rich text to the allowlist above. Plain text (no tags) becomes paragraphs.
 * Never throws; returns "" for non-strings.
 */
export function sanitizeRichText(input: unknown, options: RichTextOptions = {}): string {
  if (typeof input !== "string" || !input) return "";
  let source = input.length > MAX_RICH_TEXT_LENGTH ? input.slice(0, MAX_RICH_TEXT_LENGTH) : input;
  // NUL characters are dropped (browsers replace them anyway).
  source = source.replaceAll("\u0000", "");
  if (!looksLikeHtml(source)) return plainTextToHtml(decodeEntities(source));

  const out: string[] = [];
  const stack: string[] = [];
  let i = 0;
  const n = source.length;

  const text = (s: string) => {
    if (s) out.push(escapeHtml(decodeEntities(s)));
  };
  const close = (tag: string) => {
    const at = stack.lastIndexOf(tag);
    if (at < 0) return;
    while (stack.length > at) out.push(`</${stack.pop()}>`);
  };

  while (i < n) {
    const lt = source.indexOf("<", i);
    if (lt < 0) {
      text(source.slice(i));
      break;
    }
    text(source.slice(i, lt));
    i = lt;

    // Comments, doctype, CDATA, processing instructions: dropped.
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (source[i + 1] === "!" || source[i + 1] === "?") {
      const end = source.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }

    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(source.slice(i));
    if (!m) {
      // A lone "<" is text.
      text("<");
      i += 1;
      continue;
    }
    i += m[0].length;
    const closing = m[1] === "/";
    const rawName = m[2].toLowerCase();

    if (DROP_WITH_CONTENT.has(rawName)) {
      if (!closing && !/\/\s*$/.test(m[3])) {
        const endRe = new RegExp(`</${rawName}\\s*>`, "i");
        const rest = source.slice(i);
        const end = endRe.exec(rest);
        i = end ? i + end.index + end[0].length : n;
      }
      continue;
    }

    const name = MAP[rawName] ?? rawName;
    if (!ALLOWED.has(name)) continue;

    if (closing) {
      if (!VOID.has(name)) close(name);
      continue;
    }

    const attrs = parseAttrs(m[3]);
    if (name === "br") {
      out.push("<br>");
      continue;
    }
    if (name === "img") {
      const fileId = (attrs.get("data-file-id") ?? "").trim();
      if (!FILE_ID.test(fileId)) continue;
      if (options.allowFileId && !options.allowFileId(fileId)) continue;
      const alt = escapeHtml(decodeEntities(attrs.get("alt") ?? "").slice(0, 300));
      if (options.imageSrc) {
        const src = options.imageSrc(fileId);
        if (!src) continue;
        options.onImage?.(fileId);
        out.push(
          `<img src="${escapeHtml(src)}" data-file-id="${escapeHtml(fileId)}" alt="${alt}">`,
        );
      } else {
        options.onImage?.(fileId);
        out.push(`<img data-file-id="${escapeHtml(fileId)}" alt="${alt}">`);
      }
      continue;
    }
    if (name === "a") {
      const href = safeHref(attrs.get("href") ?? "");
      if (!href) continue;
      // Links don't nest.
      close("a");
      out.push(`<a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">`);
      stack.push("a");
      continue;
    }
    // A new block closes an open paragraph (as browsers do), so <p> never nests.
    if (BLOCK.has(name) && name !== "li") close("p");
    if (name === "li") close("li");
    if (name === "p" || name === "h2" || name === "h3") {
      close("h2");
      close("h3");
    }
    out.push(`<${name}>`);
    stack.push(name);
  }
  while (stack.length) out.push(`</${stack.pop()}>`);
  // Empty paragraphs from editors ("<p></p>") are dropped; "<p><br></p>" stays as a spacer.
  let html = out.join("");
  for (let pass = 0; pass < 3; pass += 1) {
    const next = html.replaceAll(/<(p|h2|h3|li|strong|em|u|s|blockquote|ul|ol)><\/\1>/g, "");
    if (next === html) break;
    html = next;
  }
  return html;
}

/**
 * The ids of the stored files a section's images refer to: the ones the text keeps once
 * sanitised. Collected by the sanitiser as it writes each image, never by reading its output
 * again, so what is checked is exactly what is kept (an alt text can't hide an image).
 */
export function richTextFileIds(html: unknown): string[] {
  if (typeof html !== "string") return [];
  const ids = new Set<string>();
  sanitizeRichText(html, { onImage: (id) => ids.add(id) });
  return [...ids];
}

export type RichTextBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "listItem"; text: string; marker: string; depth: number }
  | { kind: "image"; fileId: string; alt: string };

/**
 * Sanitised rich text as blocks of plain text (for the binary PDF and plain-text emails). Inline
 * formatting is dropped; links keep their text.
 */
export function richTextBlocks(html: unknown): RichTextBlock[] {
  const clean = sanitizeRichText(html);
  const blocks: RichTextBlock[] = [];
  const lists: Array<{ ordered: boolean; count: number }> = [];
  let current: { kind: "heading" | "paragraph" | "quote" | "listItem"; marker?: string } | null =
    null;
  let buffer = "";
  let quoteDepth = 0;

  const flush = () => {
    const textValue = buffer
      .split("\n")
      .map((line) => line.replaceAll(/[ \t]+/g, " ").trim())
      .join("\n")
      .trim();
    buffer = "";
    if (!textValue) return;
    const kind = current?.kind ?? (quoteDepth > 0 ? "quote" : "paragraph");
    if (kind === "listItem") {
      blocks.push({
        kind,
        text: textValue,
        marker: current?.marker ?? "•",
        depth: Math.max(0, lists.length - 1),
      });
    } else {
      blocks.push({ kind, text: textValue });
    }
  };

  const re = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    if (m[4] !== undefined) {
      buffer += decodeEntities(m[4]);
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2];
    switch (tag) {
      case "br":
        buffer += "\n";
        break;
      case "img": {
        flush();
        const attrs = parseAttrs(m[3]);
        blocks.push({
          kind: "image",
          fileId: decodeEntities(attrs.get("data-file-id") ?? ""),
          alt: decodeEntities(attrs.get("alt") ?? ""),
        });
        break;
      }
      case "p":
      case "h2":
      case "h3":
        flush();
        current = closing
          ? null
          : { kind: tag === "p" ? (quoteDepth > 0 ? "quote" : "paragraph") : "heading" };
        break;
      case "blockquote":
        flush();
        quoteDepth = Math.max(0, quoteDepth + (closing ? -1 : 1));
        current = null;
        break;
      case "ul":
      case "ol":
        flush();
        if (closing) lists.pop();
        else lists.push({ ordered: tag === "ol", count: 0 });
        current = null;
        break;
      case "li": {
        flush();
        if (closing) {
          current = null;
          break;
        }
        const list = lists.at(-1);
        if (list) list.count += 1;
        current = {
          kind: "listItem",
          marker: list?.ordered ? `${list.count}.` : "•",
        };
        break;
      }
      default:
        break;
    }
  }
  flush();
  return blocks;
}

/** Sanitised rich text as plain text (paragraphs separated by blank lines). */
export function richTextToPlain(html: unknown): string {
  return richTextBlocks(html)
    .map((b) =>
      b.kind === "image"
        ? b.alt
          ? `[${b.alt}]`
          : ""
        : b.kind === "listItem"
          ? `${"  ".repeat(b.depth)}${b.marker} ${b.text}`
          : b.text,
    )
    .filter(Boolean)
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Proposal sections
// ---------------------------------------------------------------------------

export type ProposalSectionType = "overview" | "scope" | "timeline" | "custom";

export type ProposalSection = {
  id: string;
  title: string;
  type: ProposalSectionType;
  /** Sanitised rich text (HTML from the allowlist above). */
  content: string;
};

const MAX_SECTIONS = 50;
const SECTION_TYPES = new Set(["overview", "scope", "timeline"]);
const LEGACY_TITLES: Record<string, string> = {
  overview: "Overview",
  scope: "Scope",
  timeline: "Timeline",
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Proposal sections from any stored or submitted shape (an array of {id,title,type,content}, the
 * legacy {overview, scope, timeline} object, or a JSON string of either), with every section's
 * content sanitised. Empty sections are dropped.
 */
export function normalizeProposalSections(
  value: unknown,
  options: RichTextOptions = {},
): ProposalSection[] {
  let src = value;
  if (typeof src === "string") {
    try {
      src = JSON.parse(src);
    } catch {
      return [];
    }
  }
  let entries: Array<Record<string, unknown>> = [];
  if (Array.isArray(src)) {
    entries = src.filter(isObject);
  } else if (isObject(src)) {
    entries = Object.entries(src)
      .filter(([, v]) => typeof v === "string")
      .map(([k, v]) => ({ id: `sec-${k}`, title: LEGACY_TITLES[k] ?? k, type: k, content: v }));
  }
  return entries
    .slice(0, MAX_SECTIONS)
    .map((s, i) => {
      const type = String(s.type ?? "");
      return {
        id:
          String(s.id ?? `sec-${i + 1}`)
            .replaceAll(/[^A-Za-z0-9_-]/g, "")
            .slice(0, 64) || `sec-${i + 1}`,
        title: String(s.title ?? "").slice(0, 200),
        type: (SECTION_TYPES.has(type) ? type : "custom") as ProposalSectionType,
        content: sanitizeRichText(String(s.content ?? ""), options),
      };
    })
    .filter((s) => s.title.trim() || s.content.trim());
}

/** Every file id referenced by images in the sections. */
export function proposalSectionFileIds(value: unknown): string[] {
  const ids = new Set<string>();
  // Collected while the sections are sanitised the way they're saved: sanitising the output a
  // second time could cut it at the length limit and miss the images past the cut.
  normalizeProposalSections(value, { onImage: (id) => ids.add(id) });
  return [...ids];
}
