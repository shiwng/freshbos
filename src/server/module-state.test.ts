/**
 * No mutable state at module level in src/server, outside the allowlist below (#290).
 *
 * Cloudflare can run several Durable Objects of one class in one isolate, sharing its module
 * globals. A module variable holding something of one business (its storage, a cached report, a
 * setup code, a request in flight) would be seen by another business's object. Keep such state per
 * database (src/server/runtime/per-database.ts) or pass it in. What may stay at module level is the
 * same for every business: env-derived configuration, static assets, caches keyed by objects that
 * belong to one database, and scratch state of a synchronous render that each render starts afresh.
 *
 * Flagged: a top-level `let` or `var`; a top-level `const` holding `new Map/Set/WeakMap/WeakSet`
 * that the file adds to, deletes from or clears; and a top-level `const x = []` that the file
 * pushes to. Test-only files (with "test" in their name) are skipped.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

const ROOT = import.meta.dirname;

/** `file:name` → why it is safe to share between Durable Objects of different businesses. */
const ALLOWED: Record<string, string> = {
  // Install-wide configuration, the same for every object of this Worker (from env and bindings).
  "security/secret-box.ts:configuredKey": "SETTINGS_ENCRYPTION_KEY (env)",
  "services/email-service.ts:envOverrides": "email env vars",
  "services/email-service.ts:runtimeName": "runtime kind",
  "services/email-service.ts:smtpConnector": "cloudflare:sockets connect",
  "services/email-service.ts:emailBinding": "EMAIL binding",
  "services/banking-service.ts:envVars": "Plaid env vars",
  "ai/decider.ts:aiBinding": "AI binding",
  "ai/decider.ts:workersAiLocalOnly": "whether the AI binding runs locally only",
  "services/pdf-font.ts:fontSource": "ASSETS binding for the fallback fonts",
  "services/pdf-shaper.ts:shaperSource": "the import of harfbuzz.wasm",
  "runtime/env.ts:cache": "WeakMap keyed by the env object",
  // Static data, loaded once: the same bytes for everyone.
  "services/pdf-font.ts:regular": "embedded Noto Sans",
  "services/pdf-font.ts:bold": "embedded Noto Sans Bold",
  "services/pdf-font.ts:standardFonts": "embedded WinAnsi fonts",
  "services/pdf-font.ts:cjkFonts": "fallback fonts",
  "services/pdf-font.ts:cjkFailedAt": "when a fallback font asset last failed to load",
  "services/pdf-shaper.ts:harfbuzz":
    "the HarfBuzz instance, which holds only those fonts between calls",
  "services/pdf-shaper.ts:hbFonts": "WeakMap keyed by the font",
  "services/pdf-shaper.ts:bidiInstance": "bidi-js, which keeps no text",
  "services/pdf-shaper.ts:thaiWords": "a Thai word segmenter",
  "services/auth-store.ts:dummyHashValue": "a password hash of a constant, for timing",
  // Public data from outside, the same for every business.
  "ops/system.ts:releaseCache": "the latest Freshbos release on GitHub",
  "services/banking-service.ts:webhookKeyCache": "Plaid's webhook verification keys, by key id",
  "paypal.ts:tokens": "PayPal access tokens, keyed by the credentials they were issued for",
  "business-routing.ts:doNames":
    "the Worker's lookup of business id to Durable Object name (the same for every request)",
  // Caches keyed by an object that belongs to one database or one request.
  "auth/handler.ts:instances": "WeakMap keyed by the database handle",
  "payments/card-setup.ts:startingSetups": "WeakMap keyed by the database handle",
  "ops/card-setup.ts:sendingCardRequests": "WeakMap keyed by the database handle",
  "repositories/resources.ts:transactionDepth": "WeakMap keyed by the database handle",
  "backups/restore-points.ts:ensured": "WeakSet keyed by the database handle",
  "services/banking-service.ts:modelCache": "WeakMap keyed by the database handle",
  "agreements/agreements.ts:finishingByDb": "WeakMap keyed by the database handle",
  "ops/paypal.ts:webhookVerificationsInFlight": "WeakMap keyed by the database handle",
  "services/proposal-images.ts:proposalPdfQueue": "WeakMap keyed by the database handle",
  // Scratch state of synchronous work, reset at its start (nothing else runs in the middle).
  "repositories/request-cache.ts:scope": "one synchronous report run, checked against its db",
  "repositories/reports.ts:reportScale": "set and put back around one synchronous report",
  "services/pdf-service.ts:R": "the render in progress: fresh at the start of every render",
  "services/pdf-service.ts:NEXT_CJK_FONTS": "set and cleared around one synchronous render",
  "services/pdf-font.ts:documentCjkFonts": "set and cleared around one synchronous render",
  "services/pdf-font.ts:documentShapedFonts": "set and cleared around one synchronous render",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) return [];
    if (entry.name.includes("test")) return [];
    return [path];
  });
}

const MUTABLE_COLLECTIONS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

/** Module-level mutable state in `text`, by name. */
export function moduleState(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const found: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const list = statement.declarationList;
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of list.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      if (!isConst) {
        found.push(name);
        continue;
      }
      const init = decl.initializer;
      if (!init) continue;
      const escaped = name.replaceAll("$", String.raw`\$`);
      const collection =
        ts.isNewExpression(init) &&
        ts.isIdentifier(init.expression) &&
        MUTABLE_COLLECTIONS.has(init.expression.text);
      if (collection && new RegExp(`\\b${escaped}\\.(set|add|delete|clear)\\(`).test(text))
        found.push(name);
      const emptyArray = ts.isArrayLiteralExpression(init) && init.elements.length === 0;
      if (emptyArray && new RegExp(`\\b${escaped}\\.(push|unshift|splice)\\(`).test(text))
        found.push(name);
    }
  }
  return found;
}

describe("module-level state in src/server", () => {
  const files = sourceFiles(ROOT);

  it("finds the files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("has no mutable module state outside the allowlist", () => {
    const unexpected: string[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      for (const name of moduleState(rel, readFileSync(file, "utf-8"))) {
        const key = `${rel}:${name}`;
        seen.add(key);
        if (!(key in ALLOWED)) unexpected.push(key);
      }
    }
    // Keep it per database (perDatabase in src/server/runtime/per-database.ts), or, if it really is
    // the same for every business, add it to ALLOWED with the reason.
    expect(unexpected).toEqual([]);
    // An entry whose state is gone comes off the list.
    expect(Object.keys(ALLOWED).filter((key) => !seen.has(key))).toEqual([]);
  });

  it("flags the kinds of state it is meant to", () => {
    const text = `
      let a = 1;
      var b = 2;
      const c = new Map<string, number>();
      c.set("x", 1);
      const d = new Set(["fixed"]);
      const e: string[] = [];
      e.push("x");
      const f = perDatabase(() => new Map());
      const g = new WeakMap<object, number>();
      g.set({}, 1);
      function inner() { let h = 1; const i = new Map(); i.set(1, 1); return h; }
    `;
    expect(moduleState("x.ts", text)).toEqual(["a", "b", "c", "e", "g"]);
  });
});
