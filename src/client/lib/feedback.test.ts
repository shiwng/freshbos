import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  BUG_REPORT_TEMPLATE,
  FEATURE_REQUEST_TEMPLATE,
  FEATURE_REQUEST_URL,
  MAX_BROWSER_LENGTH,
  MAX_ERROR_LENGTH,
  MAX_PAGE_LENGTH,
  buildBugReportUrl,
  buildFeedbackDetails,
  describeBrowser,
  formatFeedbackText,
  scrubFeedbackError,
  scrubFeedbackPath,
} from "./feedback";

const TEMPLATES_DIR = path.resolve(__dirname, "../../../.github/ISSUE_TEMPLATE");

/** Reads fillable field ids (`type: input` or `type: textarea`) from a GitHub issue form YAML file. */
function readFormFieldIds(templateFile: string): Set<string> {
  const fullPath = path.join(TEMPLATES_DIR, templateFile);
  expect(existsSync(fullPath), `${templateFile} must exist`).toBe(true);
  const yaml = readFileSync(fullPath, "utf-8");
  const ids = new Set<string>();
  let currentType: string | null = null;
  for (const line of yaml.split(/\r?\n/)) {
    const typeMatch = /^\s*-\s*type:\s*([a-z]+)\s*$/.exec(line);
    if (typeMatch) {
      currentType = typeMatch[1];
      continue;
    }
    const idMatch = /^\s*id:\s*([A-Za-z0-9_-]+)\s*$/.exec(line);
    if (idMatch && (currentType === "input" || currentType === "textarea")) {
      ids.add(idMatch[1]);
    }
  }
  return ids;
}

describe("scrubFeedbackPath", () => {
  it("strips domain, query string, hash, record id, and share token", () => {
    expect(scrubFeedbackPath("https://books.example.com/invoices/123?token=secret#frag")).toBe(
      "/invoices/:id",
    );
    expect(
      scrubFeedbackPath("//books.example.com/portal/AbCdEfGhIjKlMnOpQrStUvWxYz?foo=bar#baz"),
    ).toBe("/portal/:id");
    expect(scrubFeedbackPath("/portal/3f2b8c1e-1d2a-4b5c-9e8f-0a1b2c3d4e5f")).toBe("/portal/:id");
    expect(scrubFeedbackPath("https://books.example.com/clients/42")).toBe("/clients/:id");
    expect(scrubFeedbackPath("")).toBe("/");
  });

  it("caps very long paths at MAX_PAGE_LENGTH", () => {
    // Many short segments: one overlong segment is replaced by :id before it is capped.
    const out = scrubFeedbackPath(`/${"abc/".repeat(125)}`);
    expect(Array.from(out).length).toBe(MAX_PAGE_LENGTH);
    expect(out.endsWith("…")).toBe(true);
  });

  it("replaces one overlong path segment with :id", () => {
    expect(scrubFeedbackPath(`/${"a".repeat(500)}`)).toBe("/:id");
  });
});

describe("scrubFeedbackError", () => {
  it("scrubs emails, URLs with tokens, record ids, and money amounts", () => {
    const raw =
      "Failed calling https://private.example.com/portal/AbCdEfGhIjKlMnOpQrStUvWxYz?token=secret123#frag for jane@example.com ($1,250.00)";
    const out = scrubFeedbackError(raw);
    expect(out).not.toContain("private.example.com");
    expect(out).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz");
    expect(out).not.toContain("secret123");
    expect(out).not.toContain("#frag");
    expect(out).not.toContain("jane@example.com");
    expect(out).not.toContain("1,250.00");
    expect(out).toBe("Failed calling /portal/:id for [email] ([amount])");
  });

  it("caps long errors at MAX_ERROR_LENGTH", () => {
    const out = scrubFeedbackError("x".repeat(MAX_ERROR_LENGTH + 200));
    expect(Array.from(out).length).toBe(MAX_ERROR_LENGTH);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("describeBrowser", () => {
  it("formats recognized browser and system pairs", () => {
    expect(
      describeBrowser(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome 143 on macOS");
    expect(
      describeBrowser(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.3650.0",
      ),
    ).toBe("Edge 143 on Windows");
    expect(
      describeBrowser("Mozilla/5.0 (X11; Linux x86_64; rv:134.0) Gecko/20100101 Firefox/134.0"),
    ).toBe("Firefox 134 on Linux");
    expect(
      describeBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari 18.2 on iOS");
  });

  it("returns the raw user agent (capped at MAX_BROWSER_LENGTH) when unrecognized", () => {
    expect(describeBrowser("")).toBe("Unknown");
    expect(describeBrowser("CustomClient/2.0")).toBe("CustomClient/2.0");
    const longUa = `CustomClient/${"z".repeat(400)}`;
    const out = describeBrowser(longUa);
    expect(Array.from(out).length).toBe(MAX_BROWSER_LENGTH);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("formatFeedbackText and GitHub issue links", () => {
  it("builds copy text with version and bug form details without duplicating version", () => {
    const details = buildFeedbackDetails({
      path: "https://books.example.com/invoices/99?secret=1#top",
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
      viewport: { width: 1440, height: 900 },
      error: "Boom for jane@example.com ($42.00)",
    });

    const copied = formatFeedbackText(details, true);
    expect(copied).toContain("Page: /invoices/:id\n");
    expect(copied).toContain(`Version: ${details.version}\n`);
    expect(copied).toContain("Browser: Chrome 143 on macOS\n");
    expect(copied).toContain("Window: 1440 × 900\n");
    expect(copied).toContain("Error: Boom for [email] ([amount])");

    const bugUrl = new URL(buildBugReportUrl(details));
    expect(bugUrl.searchParams.get("template")).toBe(BUG_REPORT_TEMPLATE);
    expect(bugUrl.searchParams.get("version")).toBe(details.version);
    const formDetails = bugUrl.searchParams.get("details") ?? "";
    expect(formDetails).toBe(formatFeedbackText(details, false));
    expect(formDetails).not.toContain("Version:");
    expect(formDetails).not.toContain("books.example.com");
    expect(formDetails).not.toContain("secret=1");
    expect(formDetails).not.toContain("#top");
    expect(formDetails).not.toContain("99");
    expect(formDetails).not.toContain("jane@example.com");
  });

  it("keeps the longest possible encoded bug-report URL under 8,000 characters", () => {
    // 500 4-byte UTF-8 characters (12 encoded chars each) plus max-length ASCII path and UA.
    const details = buildFeedbackDetails({
      path: `/${";".repeat(MAX_PAGE_LENGTH + 50)}`,
      userAgent: ";".repeat(MAX_BROWSER_LENGTH + 50),
      viewport: { width: 1440, height: 900 },
      error: "😀".repeat(MAX_ERROR_LENGTH + 100),
    });
    const url = buildBugReportUrl(details);
    expect(url.length).toBeLessThan(8000);
  });

  it("uses only field ids that exist in the two GitHub issue templates on disk", () => {
    const details = buildFeedbackDetails({
      path: "/invoices/123",
      userAgent: "CustomClient/1.0",
      viewport: { width: 1440, height: 900 },
      error: "Something failed",
    });

    const bugFields = readFormFieldIds(BUG_REPORT_TEMPLATE);
    const bugUrl = new URL(buildBugReportUrl(details));
    expect(bugUrl.searchParams.get("template")).toBe(BUG_REPORT_TEMPLATE);
    const bugParamKeys = [...bugUrl.searchParams.keys()].filter((k) => k !== "template");
    expect(bugParamKeys.length).toBeGreaterThan(0);
    for (const key of bugParamKeys) {
      expect(bugFields.has(key), `Unknown bug_report.yml field id: ${key}`).toBe(true);
    }

    const ideaFields = readFormFieldIds(FEATURE_REQUEST_TEMPLATE);
    const ideaUrl = new URL(FEATURE_REQUEST_URL);
    expect(ideaUrl.searchParams.get("template")).toBe(FEATURE_REQUEST_TEMPLATE);
    for (const key of [...ideaUrl.searchParams.keys()].filter((k) => k !== "template")) {
      expect(ideaFields.has(key), `Unknown feature_request.yml field id: ${key}`).toBe(true);
    }
  });
});
