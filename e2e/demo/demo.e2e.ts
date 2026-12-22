import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/** Starts a demo from the front page; returns the milliseconds from the click to a filled dashboard. */
async function startDemo(page: Page): Promise<number> {
  await page.goto("/");
  const button = page.getByRole("button", { name: /Try the demo|Start a new demo/ });
  // Enabled once Turnstile's (always passing) test widget has answered.
  await expect(button).toBeEnabled({ timeout: 30_000 });
  const clicked = Date.now();
  await button.click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByText("Umbrella Labs").first()).toBeVisible();
  return Date.now() - clicked;
}

test("a visitor starts a demo and lands on a filled dashboard", async ({ page }) => {
  const ms = await startDemo(page);
  console.log(`Demo ready ${ms} ms after the click`);
  await expect(page.getByRole("region", { name: "Demo" })).toContainText("This is a demo.");
  await expect(page.getByRole("region", { name: "Demo" })).toContainText(/deletes itself in 3 h/);

  await expect(page.getByRole("link", { name: "AI Assistants" })).toHaveCount(0);

  await page.goto("/invoices");
  await expect(page.getByText("Globex Corporation").first()).toBeVisible();

  // What reaches outside is refused by the server, not only hidden.
  const refused = await page.evaluate(async () => {
    const call = async (path: string, body: unknown) => {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, demo: ((await res.json()) as { demo?: string }).demo };
    };
    return [
      await call("/api/integrations/webhooks", {
        url: "https://example.com/hook",
        events: ["invoice.paid"],
      }),
      await call("/api/businesses", {
        name: "Second",
        country: "US",
        currency: "USD",
        timezone: "UTC",
      }),
      await call("/api/team-members", { firstName: "A", email: "a@example.com", role: "admin" }),
    ];
  });
  for (const answer of refused) expect(answer).toEqual({ status: 403, demo: "off" });
});

test("sent email lands in the Demo outbox", async ({ page }) => {
  await startDemo(page);
  const sent = await page.evaluate(async () => {
    const list = (await (await fetch("/api/resources/invoices")).json()) as {
      data: Array<{ sourceId: string; status?: string; displayStatus?: string }>;
    };
    const res = await fetch("/api/emails/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entityType: "invoice",
        entitySourceId: list.data[0]!.sourceId,
        toEmail: "marcus@example.com",
        subject: "Your invoice from the demo",
        message: "Hello from the demo.",
      }),
    });
    return res.status;
  });
  expect(sent).toBeLessThan(300);
  await page.getByRole("link", { name: "Demo outbox" }).click();
  await expect(page.getByText("Your invoice from the demo")).toBeVisible();
});

test("two visitors never see each other's demo, and Start over deletes it", async ({
  page,
  browser,
}) => {
  await startDemo(page);
  const mine = (await page.context().cookies()).find((c) => c.name === "freshbos_business")!.value;

  const other = await browser.newContext();
  const theirs = await other.newPage();
  await startDemo(theirs);
  const reach = await theirs.evaluate(async (id) => {
    const res = await fetch("/api/resources/invoices", { headers: { "X-Freshbos-Business": id } });
    return res.status;
  }, mine);
  expect(reach).toBe(403);
  await other.close();

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(page.getByRole("heading", { name: "Try Freshbos" })).toBeVisible();
  const gone = await page.request.get("/api/resources/invoices", {
    headers: { "X-Freshbos-Business": mine },
  });
  expect(gone.status()).toBe(410);
});

test("a visitor whose demo is gone sees that it ended, and can start another", async ({
  page,
  context,
}) => {
  await startDemo(page);
  const cookies = await context.cookies();
  await page.request.post("/api/demo/end", {
    data: {},
    headers: { Origin: new URL(page.url()).origin },
  });
  // As the browser is when the demo expired by itself: its cookies are still there.
  await context.addCookies(cookies);
  await page.reload();
  await expect(page.getByRole("heading", { name: "This demo has ended" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start a new demo" })).toBeEnabled();
});
