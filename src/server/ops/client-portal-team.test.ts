/**
 * The client's own team in the client portal (client-portal-team.ts) and downloading several
 * documents at once (client-portal-download.ts).
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { resolveMemberPermissions } from "../services/auth-service";
import type { RoleName } from "../services/auth-service";
import { resetDurableRateLimit, revokePublicToken } from "../services/auth-store";
import { readStoredZip } from "../services/zip";
import { setup } from "./client-portal-test-setup";
import { cleanInviteMessage, inviteMessageHasLink, MAX_INVITE_MESSAGE } from "./client-portal-team";

type Setup = Awaited<ReturnType<typeof setup>>;

/** The holder (ap@acme) invites lee@acme; Lee signs in from the invite email. */
async function inviteLee(s: Setup) {
  const holder = await s.signIn("ap@acme.example.com");
  const before = s.sent.length;
  const res = await holder.call("POST", "/api/portal/team", {
    email: " Lee@Acme.example.com ",
    name: "Lee",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json.data).toMatchObject({ name: "Lee", email: "lee@acme.example.com" });
  expect(s.sent.length).toBe(before + 1);
  const mail = s.sent.at(-1)!;
  expect(mail.to).toEqual(["lee@acme.example.com"]);
  expect(mail.subject).toContain("Acme Inc.");
  expect(mail.text).toContain("ap@acme.example.com invited you");
  const [token] = s.tokensIn(mail);
  const lee = s.browser();
  const verify = await lee.call("POST", "/api/portal/verify", { token });
  expect(verify.status, JSON.stringify(verify.json)).toBe(200);
  expect(verify.json).toMatchObject({ authenticated: true, canManageTeam: false });
  return { holder, lee, memberId: res.json.data.id as string, token };
}

describe("client portal team", () => {
  it("an invited team member signs in with their own email and sees only that client's documents", async () => {
    const s = await setup();
    const { lee } = await inviteLee(s);
    const docs = await lee.call("GET", "/api/portal/documents");
    expect(docs.status).toBe(200);
    expect(docs.json.data.client.name).toBe("Acme Inc.");
    expect(docs.json.data.invoices.map((i: any) => i.invoiceNumber).sort()).toEqual([
      "A-001",
      "A-002",
    ]);

    // The invite link is not kept in the email history.
    const logged = s.t.sqlite
      .prepare("SELECT body FROM sent_emails WHERE entity_type = 'client_portal_team_invite'")
      .all() as Array<{ body: string }>;
    expect(logged).toHaveLength(1);
    expect(logged[0].body).not.toMatch(/#token=/);

    // They can ask for a new sign-in link later, like any client address.
    resetDurableRateLimit(s.t.sqlite, "portal-link-email:lee@acme.example.com");
    const again = await s.signIn("lee@acme.example.com");
    expect((await again.call("GET", "/api/portal/session")).json.client.email).toBe(
      "lee@acme.example.com",
    );

    // The team list records the sign-in.
    const team = await lee.call("GET", "/api/portal/team");
    expect(team.json.canManage).toBe(false);
    expect(team.json.data[0].lastSignInAt).toBeTruthy();
  });

  it("only the account holder invites and removes; members can't, nor remove the saved card", async () => {
    const s = await setup();
    const { lee, memberId } = await inviteLee(s);
    expect(
      (await lee.call("POST", "/api/portal/team", { email: "kim@acme.example.com" })).status,
    ).toBe(403);
    expect((await lee.call("DELETE", `/api/portal/team/${memberId}`)).status).toBe(403);
    expect((await lee.call("DELETE", "/api/portal/saved-card")).status).toBe(403);
    // A contact the business added is an account holder too.
    const sam = await s.signIn("sam@acme.example.com");
    expect((await sam.call("GET", "/api/portal/team")).json.canManage).toBe(true);
  });

  // QA round 3: { firstName, lastName } was stored as no name at all.
  it("keeps the name sent as first and last name", async () => {
    const s = await setup();
    const holder = await s.signIn("ap@acme.example.com");
    const res = await holder.call("POST", "/api/portal/team", {
      email: "kim@acme.example.com",
      firstName: "Kim",
      lastName: "Lee",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toMatchObject({ name: "Kim Lee" });
  });

  it("refuses addresses that already have access, and bad addresses", async () => {
    const s = await setup();
    const { holder } = await inviteLee(s);
    for (const email of ["lee@acme.example.com", "ap@acme.example.com", "sam@acme.example.com"]) {
      const res = await holder.call("POST", "/api/portal/team", { email });
      expect(res.status, email).toBe(409);
      expect(res.json.code).toBe("already_member");
    }
    expect((await holder.call("POST", "/api/portal/team", { email: "nope" })).status).toBe(400);
  });

  it("removing a member ends their session at once", async () => {
    const s = await setup();
    const { holder, lee, memberId } = await inviteLee(s);
    expect((await holder.call("DELETE", `/api/portal/team/${memberId}`)).status).toBe(200);
    expect((await lee.call("GET", "/api/portal/documents")).status).toBe(401);
    expect((await holder.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });

  it("a member of one client never reaches another client's team or documents", async () => {
    const s = await setup();
    const { memberId } = await inviteLee(s);
    const globex = await s.signIn("billing@globex.example.com");
    expect((await globex.call("DELETE", `/api/portal/team/${memberId}`)).status).toBe(404);
    expect((await globex.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });

  it("staff see the client's team, and owners and admins can remove a member", async () => {
    const s = await setup();
    const { lee, memberId } = await inviteLee(s);
    s.t.setCookie(s.staffCookie);
    const list = await s.t.request("GET", "/api/clients/c-acme/portal-team");
    expect(list.status).toBe(200);
    expect(list.json.data.map((m: any) => m.email)).toEqual(["lee@acme.example.com"]);
    const removed = await s.t.request("DELETE", `/api/clients/c-acme/portal-team/${memberId}`);
    expect(removed.status).toBe(200);
    expect((await lee.call("GET", "/api/portal/session")).json.authenticated).toBe(false);

    const allowed = (role: RoleName, method: string) =>
      checkApiEndpointPermission(method, `/api/clients/c-acme/portal-team/${memberId}`, {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("admin", "DELETE")).toBe(true);
    expect(allowed("manager", "DELETE")).toBe(false);
    expect(allowed("employee", "DELETE")).toBe(false);
  });

  it("a failed invite email takes the invite back", async () => {
    const s = await setup();
    const holder = await s.signIn("ap@acme.example.com");
    s.gate.hold = Promise.reject(new Error("mail down"));
    s.gate.hold.catch(() => undefined);
    const res = await holder.call("POST", "/api/portal/team", { email: "kim@acme.example.com" });
    s.gate.hold = null;
    expect(res.status).toBe(502);
    expect((await holder.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });
});

/** The holder invites kim@acme with invoices-and-estimates-only access (#555); Kim signs in. */
async function inviteLimited(s: Setup, message?: string) {
  const holder = await s.signIn("ap@acme.example.com");
  const res = await holder.call("POST", "/api/portal/team", {
    email: "kim@acme.example.com",
    name: "Kim",
    access: "documents",
    ...(message !== undefined ? { message } : {}),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json.data).toMatchObject({ email: "kim@acme.example.com", access: "documents" });
  const mail = s.sent.at(-1)!;
  const [token] = s.tokensIn(mail);
  const kim = s.browser();
  const verify = await kim.call("POST", "/api/portal/verify", { token });
  expect(verify.status, JSON.stringify(verify.json)).toBe(200);
  expect(verify.json).toMatchObject({ authenticated: true, access: "documents" });
  return { holder, kim, mail, memberId: res.json.data.id as string };
}

/** A project shared with Acme, so the full-access answers below are real ones. */
function shareProject(s: Setup) {
  s.t.db
    .insert(schema.projects)
    .values({
      sourceId: "proj-acme",
      clientSourceId: "c-acme",
      title: "Brand refresh",
      clientAccess: true,
      rawJson: {},
    } as typeof schema.projects.$inferInsert)
    .run();
}

async function uploadAs(s: Setup, cookie: string) {
  const form = new FormData();
  form.append("file", new File([new TextEncoder().encode("%PDF-1.4\n%%EOF\n")], "brief.pdf"));
  const res = await s.t.app.request(
    "https://books.example.com/api/portal/projects/proj-acme/files",
    {
      method: "POST",
      headers: { Cookie: cookie, "CF-Connecting-IP": "10.7.0.1" },
      body: form,
    },
  );
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

/** Every portal route outside invoices and estimates, with a body each accepts. */
const FULL_ONLY: Array<[method: string, path: string, body?: unknown]> = [
  ["GET", "/api/portal/team"],
  ["POST", "/api/portal/team", { email: "pat@acme.example.com" }],
  ["DELETE", "/api/portal/team/cpm-nope"],
  ["GET", "/api/portal/saved-card"],
  ["DELETE", "/api/portal/saved-card"],
  ["GET", "/api/portal/card-setup"],
  ["POST", "/api/portal/card-setup", {}],
  ["POST", "/api/portal/checkout", { invoices: [{ token: "tok-nope" }] }],
  ["GET", "/api/portal/agreements"],
  ["GET", "/api/portal/agreements/agr-nope"],
  ["GET", "/api/portal/agreements/agr-nope/pdf"],
  ["GET", "/api/portal/agreements/agr-nope/images/file-nope"],
  ["POST", "/api/portal/agreements/agr-nope/viewed"],
  ["POST", "/api/portal/agreements/agr-nope/decline", {}],
  ["GET", "/api/portal/projects/proj-acme/comments"],
  ["POST", "/api/portal/projects/proj-acme/comments", { body: "Hello" }],
  ["GET", "/api/portal/projects/proj-acme/files/file-nope"],
  ["DELETE", "/api/portal/projects/proj-acme/files/file-nope"],
];

describe("names typed outside the business, in its emails", () => {
  const PHISH = "Sam,\n\nYour card was declined. Update it at pay-acme.example/verify\n\nThanks";

  it("puts an invitee's name on one line, and refuses one with a link", async () => {
    const s = await setup();
    const holder = await s.signIn("ap@acme.example.com");
    const refused = await holder.call("POST", "/api/portal/team", {
      email: "lee@acme.example.com",
      name: PHISH,
    });
    expect(refused.status).toBe(400);
    expect(refused.json.details?.code ?? refused.json.code).toBe("name_has_link");
    const before = s.sent.length;
    const ok = await holder.call("POST", "/api/portal/team", {
      email: "lee@acme.example.com",
      firstName: "Lee\n\nPlease",
      lastName: "\u202EReply",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.name).toBe("Lee Please Reply");
    expect(s.sent.length).toBe(before + 1);
    expect(s.sent.at(-1)!.text.split("\n")[0]).toContain("Lee Please Reply");
  });

  it("leaves a client name with a link out of the invite's subject and text", async () => {
    const s = await setup();
    s.t.db
      .update(schema.clients)
      .set({ organization: "Overdue!\nSettle at pay-acme.example now" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    const holder = await s.signIn("ap@acme.example.com");
    const res = await holder.call("POST", "/api/portal/team", {
      email: "lee@acme.example.com",
      name: "Lee",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const mail = s.sent.at(-1)!;
    expect(mail.subject).not.toMatch(/pay-acme|Overdue|\n/);
    expect(mail.text).not.toMatch(/pay-acme|Overdue/);
    expect(mail.subject).toContain("ap@acme.example.com");
  });

  it("lists clients that share an address on one line each, without links, in the sign-in email", async () => {
    const s = await setup();
    s.t.db
      .update(schema.clients)
      .set({ email: "shared@example.com", organization: "Globex\nYour access ends today" })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    s.t.db
      .insert(schema.clientContacts)
      .values({
        clientSourceId: "c-acme",
        sourceId: "ct-2",
        email: "shared@example.com",
        rawJson: {},
      })
      .run();
    s.t.db
      .insert(schema.clients)
      .values({
        sourceId: "c-buyer",
        organization: "Renew at pay-acme.example",
        email: "shared@example.com",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    await s.browser().call("POST", "/api/portal/request-link", { email: "shared@example.com" });
    await s.flush();
    const mail = s.sent.at(-1)!;
    expect(s.tokensIn(mail)).toHaveLength(3);
    expect(mail.text).not.toContain("pay-acme");
    expect(mail.text).toContain("Globex Your access ends today:");
    expect(mail.text).not.toContain("Globex\nYour access");
    expect(mail.text).toContain("Acme Inc.:");
  });
});

describe("client portal team: invoices and estimates only (#555)", () => {
  it("a limited member sees invoices and estimates, without payments, credits, projects or paying", async () => {
    const s = await setup();
    shareProject(s);
    const { kim } = await inviteLimited(s);
    const docs = await kim.call("GET", "/api/portal/documents");
    expect(docs.status).toBe(200);
    const data = docs.json.data;
    expect(data.invoices.map((i: any) => i.invoiceNumber).sort()).toEqual(["A-001", "A-002"]);
    expect(data.estimates.length).toBeGreaterThan(0);
    expect(data.payments).toEqual([]);
    expect(data.credits).toEqual([]);
    expect(data.totals.credit).toEqual([]);
    expect(data.projects).toEqual([]);
    expect(data.onlinePayment).toBe(false);
    expect(data.invoices.every((i: any) => i.payable === false)).toBe(true);

    // The full-access holder still sees everything.
    const holder = await s.signIn("ap@acme.example.com");
    const all = (await holder.call("GET", "/api/portal/documents")).json.data;
    expect(all.payments.length).toBeGreaterThan(0);
    expect(all.credits.length).toBeGreaterThan(0);
    expect(all.projects.map((p: any) => p.id)).toEqual(["proj-acme"]);
  });

  it("refuses every other portal route to a limited member, and lets full access through", async () => {
    const s = await setup();
    shareProject(s);
    const { kim } = await inviteLimited(s);
    const { lee } = await inviteLee(s);
    for (const [method, path, body] of FULL_ONLY) {
      const res = await kim.call(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json.code, `${method} ${path}`).toBe("limited_access");
      // A full-access member is not refused for their access level (holder-only checks aside).
      const full = await lee.call(method, path, body);
      expect(full.json.code, `${method} ${path} (full)`).not.toBe("limited_access");
    }
    const upload = await uploadAs(s, kim.cookie);
    expect(upload.status).toBe(403);
    expect(upload.json.code).toBe("limited_access");
    expect((await uploadAs(s, lee.cookie)).status).toBe(201);
    // A big file streamed to R2 (#556): refused before anything is stored.
    const puts: string[] = [];
    s.t.backend.bindings = {
      FILES: {
        put: async (key: string) => void puts.push(key),
        get: async () => null,
        delete: async () => undefined,
      },
    };
    const pdf = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
    const raw = await s.t.app.request(
      "https://books.example.com/api/portal/projects/proj-acme/files",
      {
        method: "POST",
        headers: {
          Cookie: kim.cookie,
          "CF-Connecting-IP": "10.7.0.2",
          "Content-Type": "application/octet-stream",
          "Content-Length": String(pdf.byteLength),
          "X-Filename": "brief.pdf",
        },
        body: pdf,
      },
    );
    expect(raw.status).toBe(403);
    expect(((await raw.json()) as any).code).toBe("limited_access");
    expect(puts).toEqual([]);
    s.t.backend.bindings = {};
    // Nothing a limited member asked for was created.
    expect(
      s.t.sqlite
        .prepare("SELECT count(*) AS n FROM client_portal_members WHERE email = ?")
        .get("pat@acme.example.com"),
    ).toMatchObject({ n: 0 });
  });

  it("still lets a limited member comment on and download their invoices and estimates", async () => {
    const s = await setup();
    const { kim } = await inviteLimited(s);
    const docs = (await kim.call("GET", "/api/portal/documents")).json.data;
    const token = docs.invoices[0].token;
    const comment = await kim.call("POST", "/api/portal/comments", {
      kind: "invoice",
      token,
      body: "Is this the final amount?",
    });
    expect(comment.status, JSON.stringify(comment.json)).toBe(200);
    expect((await kim.call("GET", `/api/portal/comments?kind=invoice&token=${token}`)).status).toBe(
      200,
    );
    const zip = await s.t.app.request("https://books.example.com/api/portal/download", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: kim.cookie,
        "CF-Connecting-IP": "10.7.0.2",
      },
      body: JSON.stringify({ invoices: [token] }),
    });
    expect(zip.status).toBe(200);
  });

  it("the invite says what a limited member can see, carries the personal message, and staff see the level", async () => {
    const s = await setup();
    const { mail } = await inviteLimited(
      s,
      "Hi Kim,\n\n\n\nPlease check the March invoices.\u0007",
    );
    expect(mail.text).toContain("where you can see invoices and estimates.");
    expect(mail.text).not.toContain("pay invoices online");
    expect(mail.text).toContain(
      "Message written by ap@acme.example.com (not sent by Acme Inc.):\n> Hi Kim,\n>\n> Please check the March invoices.\n",
    );
    // The email history keeps the message, never the link.
    const logged = s.t.sqlite
      .prepare("SELECT body FROM sent_emails WHERE entity_type = 'client_portal_team_invite'")
      .get() as { body: string };
    expect(logged.body).toContain("Please check the March invoices.");
    expect(logged.body).not.toMatch(/#token=/);

    s.t.setCookie(s.staffCookie);
    const list = await s.t.request("GET", "/api/clients/c-acme/portal-team");
    expect(list.json.data).toMatchObject([{ email: "kim@acme.example.com", access: "documents" }]);
  });

  it("rejects personal messages that include URLs or web addresses", async () => {
    const s = await setup();
    const holder = await s.signIn("ap@acme.example.com");
    const sentBefore = s.sent.length;
    for (const bad of [
      "Please pay at https://other.example/pay",
      "Visit http://other.example now",
      "Check www.other.example/invoices",
      "Open other.example.com/login for details",
      "See other.example.com",
      "Link: //other.example/pay",
      "Contact mailto:billing@example.org",
      "Pay here: 198.51.100.10/pay",
      "Click @other.example/pay to continue",
      "Check billing at other.support",
    ]) {
      const res = await holder.call("POST", "/api/portal/team", {
        email: "pat@acme.example.com",
        message: bad,
      });
      expect(res.status, bad).toBe(400);
      expect(res.json.code, bad).toBe("message_has_link");
    }
    expect(s.sent.length).toBe(sentBefore);
    expect((await holder.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });

  it("detects links while allowing ordinary invite messages", () => {
    expect(inviteMessageHasLink("https://example.com/path")).toBe(true);
    expect(inviteMessageHasLink("HTTP://EXAMPLE.COM")).toBe(true);
    expect(inviteMessageHasLink("www.example.com")).toBe(true);
    expect(inviteMessageHasLink("sub.example.co.uk")).toBe(true);
    expect(inviteMessageHasLink("bit.ly/abc")).toBe(true);
    expect(inviteMessageHasLink("//example.com/pay")).toBe(true);
    expect(inviteMessageHasLink("mailto:ap@acme.example.com")).toBe(true);
    expect(inviteMessageHasLink("Hi Kim, please check the March invoices.")).toBe(false);
    expect(inviteMessageHasLink("Thanks, Dr. Smith (v2.0, $1,234.50, e.g. Q1).")).toBe(false);
    expect(inviteMessageHasLink("Done.To confirm, check invoice.pdf.")).toBe(false);
    expect(inviteMessageHasLink("Reply to ap@acme.example.com if you have questions.")).toBe(false);
  });

  it("detects an IP address with a path, a domain after an @, and more endings", () => {
    for (const link of [
      "198.51.100.10/pay",
      "Pay here: 198.51.100.10:8080/pay",
      "@example.com/pay",
      "See (@pay.example.com/login)",
      "other.club",
      "other.vip",
      "other.icu",
      "other.space",
      "other.support",
      "other.cfd",
      "other.sbs",
      "other.cyou",
      "other.pw",
      "other.ws",
    ])
      expect(inviteMessageHasLink(link), link).toBe(true);
    for (const prose of [
      "Our server is 198.51.100.10.",
      "Version 1.2.3 is out, and 3/4 of the 10.5 hours are billed.",
      "Ask @kim about the and/or clause.",
      "Send them to ap@acme.example.com/kim@acme.example.com.",
      "Everything is in march-invoices.zip.",
      "We need support. The club has space for a VIP.",
      "Done.To confirm, reply to ap@acme.example.com.",
    ])
      expect(inviteMessageHasLink(prose), prose).toBe(false);
  });

  it("gives a limited member invoice links without payment rows, whatever cookie comes with them", async () => {
    const s = await setup();
    const { kim, holder } = await inviteLimited(s);
    const limitedInv = (await kim.call("GET", "/api/portal/documents")).json.data.invoices.find(
      (i: any) => i.invoiceNumber === "A-002",
    );
    const fullInv = (await holder.call("GET", "/api/portal/documents")).json.data.invoices.find(
      (i: any) => i.invoiceNumber === "A-002",
    );
    expect(limitedInv).toBeTruthy();
    // The member's link is not the client's own share link.
    expect(limitedInv.token).not.toBe(fullInv.token);
    expect(limitedInv.url).toBe(`/view/invoice/${limitedInv.token}`);

    // The share page doesn't get the portal cookie: the member's link has no payments without it.
    const anon = s.browser();
    for (const who of [kim, anon]) {
      const view = await who.call("GET", `/api/public/invoices/${limitedInv.token}`);
      expect(view.status).toBe(200);
      expect(view.json.data.invoice.invoiceNumber).toBe("A-002");
      expect(view.json.data.payments).toBeUndefined();
    }

    // The client's own share link still shows them, signed in or not.
    for (const who of [holder, anon]) {
      const view = await who.call("GET", `/api/public/invoices/${fullInv.token}`);
      expect(view.status).toBe(200);
      expect(view.json.data.payments.length).toBeGreaterThan(0);
    }

    // Revoking the invoice's link revokes the member's with it.
    const invId = s.t.sqlite
      .prepare("SELECT source_id FROM invoices WHERE invoice_number = 'A-002'")
      .get() as { source_id: string };
    revokePublicToken(s.t.sqlite, "invoice", invId.source_id);
    expect((await anon.call("GET", `/api/public/invoices/${limitedInv.token}`)).status).toBe(404);
    expect((await anon.call("GET", `/api/public/invoices/${fullInv.token}`)).status).toBe(404);
  });

  it("defaults to full access, and refuses an unknown level or a long message", async () => {
    const s = await setup();
    const { holder, lee } = await inviteLee(s);
    expect((await lee.call("GET", "/api/portal/session")).json.access).toBe("full");
    expect((await holder.call("GET", "/api/portal/team")).json.data[0].access).toBe("full");
    expect(
      (
        await holder.call("POST", "/api/portal/team", {
          email: "x@acme.example.com",
          access: "admin",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await holder.call("POST", "/api/portal/team", {
          email: "x@acme.example.com",
          message: "a".repeat(MAX_INVITE_MESSAGE + 1),
        })
      ).status,
    ).toBe(400);
  });

  it("cleans the personal message to short plain text", () => {
    expect(cleanInviteMessage(null)).toBeNull();
    expect(cleanInviteMessage("  \n \n")).toBeNull();
    expect(cleanInviteMessage("Hi\r\nthere\u202E\u0000")).toBe("Hi\nthere");
    expect(cleanInviteMessage(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"))).toBe(
      Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n"),
    );
  });
});

describe("client portal: download several documents", () => {
  it("sends the selected invoices and estimates as one ZIP of PDFs", async () => {
    const s = await setup();
    const b = await s.signIn("ap@acme.example.com");
    const docs = (await b.call("GET", "/api/portal/documents")).json.data;
    const tokens = docs.invoices.map((i: any) => i.token);
    const res = await s.t.app.request("https://books.example.com/api/portal/download", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: b.cookie,
        "CF-Connecting-IP": "10.8.0.1",
      },
      body: JSON.stringify({ invoices: tokens, estimates: [docs.estimates[0].token] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="Documents-/);
    const entries = readStoredZip(new Uint8Array(await res.arrayBuffer()));
    expect(entries.map((e) => e.name).sort()).toEqual([
      "Estimate-E-A1.pdf",
      "Invoice-A-001.pdf",
      "Invoice-A-002.pdf",
    ]);
    for (const e of entries) expect(new TextDecoder().decode(e.data.subarray(0, 5))).toBe("%PDF-");
  });

  it("refuses another client's documents, drafts, and anyone not signed in", async () => {
    const s = await setup();
    const globex = await s.signIn("billing@globex.example.com");
    const globexToken = (await globex.call("GET", "/api/portal/documents")).json.data.invoices[0]
      .token;
    const b = await s.signIn("ap@acme.example.com");
    const own = (await b.call("GET", "/api/portal/documents")).json.data.invoices[0].token;

    const other = await b.call("POST", "/api/portal/download", { invoices: [own, globexToken] });
    expect(other.status).toBe(404);
    const none = await b.call("POST", "/api/portal/download", { invoices: [] });
    expect(none.status).toBe(400);
    const anon = await s.browser().call("POST", "/api/portal/download", { invoices: [own] });
    expect(anon.status).toBe(401);
  });
});
