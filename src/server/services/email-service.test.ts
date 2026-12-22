import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  buildMimeMessage,
  businessEmailIsInstallOwned,
  configureEmailBinding,
  configureEmailRuntime,
  createEmailTransport,
  EmailNotConfiguredError,
  emailSetupProblem,
  isEmailConfigured,
  parseAddressList,
  resolveEmailTransportConfig,
  sendEmail,
} from "./email-service";
import type { EmailBinding, EmailTransportConfig } from "./email-service";

const baseConfig: EmailTransportConfig = {
  provider: "smtp",
  apiKey: null,
  host: null,
  port: 587,
  secure: false,
  user: null,
  pass: null,
  from: "billing@example.com",
  fromName: "Acme Inc.",
  allowInsecure: false,
};

const message = {
  from: "billing@example.com",
  fromName: "Acme Inc.",
  to: ["jane@example.com"],
  cc: [],
  subject: "Invoice 0001",
  body: "Hello",
  pdfAttachment: { filename: "Invoice-0001.pdf", buffer: Buffer.from("%PDF-1.4") },
};

afterEach(() => {
  vi.unstubAllGlobals();
  configureEmailBinding(null);
  configureEmailRuntime({ runtime: "node" });
});

describe("email transports", () => {
  it("returns null when the selected provider is not configured", () => {
    expect(createEmailTransport({ ...baseConfig })).toBeNull();
    expect(createEmailTransport({ ...baseConfig, provider: "resend" })).toBeNull();
    expect(
      createEmailTransport({ ...baseConfig, host: "smtp.example.com", from: null }),
    ).toBeNull();
    expect(createEmailTransport({ ...baseConfig, host: "smtp.example.com" })?.provider).toBe(
      "smtp",
    );
  });

  it("sends through the Resend HTTP API", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const transport = createEmailTransport({
      ...baseConfig,
      provider: "resend",
      apiKey: "re_test",
    })!;
    const result = await transport.send(message);
    expect(result.response).toContain("msg_1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    const body = JSON.parse(String(init.body));
    expect(body.to).toEqual(["jane@example.com"]);
    expect(body.from).toBe('"Acme Inc." <billing@example.com>');
    expect(body.attachments[0].filename).toBe("Invoice-0001.pdf");
  });

  it("reports Postmark errors as failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ErrorCode: 300, Message: "Invalid email" }), {
            status: 422,
          }),
      ),
    );
    const transport = createEmailTransport({
      ...baseConfig,
      provider: "postmark",
      apiKey: "pm_test",
    })!;
    await expect(transport.send(message)).rejects.toThrow(/Invalid email/);
  });
});

describe("MIME building", () => {
  it("strips CR/LF from headers so a subject cannot add recipients", () => {
    const mime = buildMimeMessage({
      ...message,
      subject: "Hi\r\nBcc: evil@example.com",
      pdfAttachment: null,
    });
    const headerBlock = mime.split("\r\n\r\n")[0];
    expect(headerBlock).not.toMatch(/^Bcc:/m);
  });

  it("adds the document's attached files after the PDF", () => {
    const mime = buildMimeMessage({
      ...message,
      fileAttachments: [
        {
          filename: 'photo"\r\n.png',
          mediaType: "image/png",
          buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        },
      ],
    });
    const parts = mime.split(/\r\n--/);
    expect(parts.filter((p) => p.includes("Content-Disposition: attachment"))).toHaveLength(2);
    expect(mime).toContain('Content-Type: application/pdf; name="Invoice-0001.pdf"');
    expect(mime).toContain('Content-Type: image/png; name="photo_ .png"');
    expect(mime).toContain(Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"));
  });

  it("rejects invalid recipient addresses", () => {
    expect(() => parseAddressList("jane@example.com, not-an-email")).toThrow(
      /Invalid email address/,
    );
  });
});

describe("Reply-To from Settings → Email", () => {
  async function sentBody(provider: "resend" | "postmark", replyToEmail: string) {
    const { db } = createTestApp();
    writeSettingsSection(db, "emails", {
      provider,
      apiKey: "key_test",
      smtpFrom: "billing@example.com",
      replyToEmail,
    });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ id: "msg_1", MessageID: "pm_1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await sendEmail(db, { to: "jane@example.com", subject: "Hello", body: "Hi" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return JSON.parse(String(init.body));
  }

  it("is sent by every provider when it is set", async () => {
    expect((await sentBody("resend", "replies@example.com")).reply_to).toBe("replies@example.com");
    expect((await sentBody("postmark", "replies@example.com")).ReplyTo).toBe("replies@example.com");
    const header = buildMimeMessage({
      ...message,
      replyTo: "replies@example.com",
      pdfAttachment: null,
    }).split("\r\n\r\n")[0];
    expect(header).toMatch(/^Reply-To: replies@example\.com$/m);
  });

  it("is left out when it is empty or not a valid address", async () => {
    expect(await sentBody("resend", "")).not.toHaveProperty("reply_to");
    expect(
      await sentBody("postmark", "not an address\r\nBcc: evil@example.com"),
    ).not.toHaveProperty("ReplyTo");
    expect(buildMimeMessage({ ...message, pdfAttachment: null })).not.toMatch(/^Reply-To:/m);
  });
});

describe("switching the email provider in Settings", () => {
  it("drops the saved API key unless a new one is entered, so it never reaches another provider", () => {
    const { db } = createTestApp();
    writeSettingsSection(db, "emails", {
      provider: "resend",
      apiKey: "re_old",
      smtpFrom: "billing@example.com",
    });
    expect(resolveEmailTransportConfig(db).apiKey).toBe("re_old");

    // Resend → Postmark with no new key: the Resend key must not become Postmark's server token.
    writeSettingsSection(db, "emails", { provider: "postmark", smtpFrom: "billing@example.com" });
    expect(resolveEmailTransportConfig(db)).toMatchObject({ provider: "postmark", apiKey: null });
    expect(isEmailConfigured(db)).toBe(false);

    // A key entered with the switch is kept, and later saves for the same provider keep it.
    writeSettingsSection(db, "emails", { provider: "resend", apiKey: "re_new" });
    writeSettingsSection(db, "emails", { provider: "resend", smtpFrom: "hello@example.com" });
    expect(resolveEmailTransportConfig(db)).toMatchObject({ provider: "resend", apiKey: "re_new" });
  });
});

describe("Cloudflare Email Service", () => {
  function fakeBinding(impl?: EmailBinding["send"]) {
    const send = vi.fn(impl ?? (async () => ({ messageId: "<cf-1@example.com>" })));
    const binding: EmailBinding = { send };
    configureEmailBinding(binding);
    return send;
  }

  it("is only available when the Worker has the EMAIL binding", () => {
    expect(createEmailTransport({ ...baseConfig, provider: "cloudflare" })).toBeNull();
    fakeBinding();
    expect(createEmailTransport({ ...baseConfig, provider: "cloudflare" })?.provider).toBe(
      "cloudflare",
    );
    expect(createEmailTransport({ ...baseConfig, provider: "cloudflare", from: null })).toBeNull();
  });

  it("sends through the binding with the PDF, cc and Reply-To", async () => {
    const send = fakeBinding();
    const transport = createEmailTransport({ ...baseConfig, provider: "cloudflare" })!;
    const result = await transport.send({
      ...message,
      cc: ["ap@example.com"],
      replyTo: "replies@example.com",
    });
    expect(result.response).toContain("<cf-1@example.com>");
    const sent = send.mock.calls[0][0];
    expect(sent).toMatchObject({
      from: { email: "billing@example.com", name: "Acme Inc." },
      to: ["jane@example.com"],
      cc: ["ap@example.com"],
      replyTo: "replies@example.com",
      subject: "Invoice 0001",
      text: "Hello",
    });
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments![0]).toMatchObject({
      disposition: "attachment",
      filename: "Invoice-0001.pdf",
      type: "application/pdf",
    });
    expect(Buffer.from(sent.attachments![0].content as Uint8Array).toString()).toBe("%PDF-1.4");
  });

  it("explains Email Service errors", async () => {
    fakeBinding(async () => {
      throw Object.assign(new Error("Recipient not allowed by plan"), {
        code: "E_RECIPIENT_PLAN_RESTRICTED",
      });
    });
    const transport = createEmailTransport({ ...baseConfig, provider: "cloudflare" })!;
    await expect(transport.send({ ...message, pdfAttachment: null })).rejects.toThrow(
      /E_RECIPIENT_PLAN_RESTRICTED\): sending to customers needs the Workers Paid plan/,
    );
  });

  it("counts as configured from Settings once the binding exists", () => {
    const { db } = createTestApp();
    writeSettingsSection(db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
    expect(isEmailConfigured(db)).toBe(false);
    fakeBinding();
    expect(isEmailConfigured(db)).toBe(true);
  });
});

describe("what's missing when email isn't configured", () => {
  it("names the missing piece for the provider in use, in errors and on Settings", async () => {
    const t = createTestApp();
    const { db } = t;
    expect(emailSetupProblem(db)).toBe("no From address for SMTP");
    writeSettingsSection(db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
    expect(emailSetupProblem(db)).toBe(
      "this Worker has no EMAIL binding for Cloudflare Email Service",
    );
    expect(new EmailNotConfiguredError(db).message).toBe(
      "Email is not configured (this Worker has no EMAIL binding for Cloudflare Email Service). Set it up in Settings → Email.",
    );
    writeSettingsSection(db, "emails", { provider: "resend", smtpFrom: "billing@example.com" });
    expect(emailSetupProblem(db)).toBe("no Resend API key");

    // Settings → Email and the Apps page read the provider in use and the problem from here.
    writeSettingsSection(db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
    configureEmailBinding({ send: async () => ({ messageId: "<cf@example.com>" }) });
    expect(emailSetupProblem(db)).toBeNull();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const settings = await t.request("GET", "/api/settings");
    expect(settings.json.emails).toMatchObject({
      configured: true,
      problem: null,
      activeProvider: "cloudflare",
    });
  });
});

describe("whose mail a business's SMTP setup is", () => {
  it("is the install's only when the server and the account in use both come from the Worker", () => {
    const { db } = createTestApp();
    configureEmailRuntime({ runtime: "worker", env: { SMTP_HOST: "smtp.example.com" } });
    writeSettingsSection(db, "emails", { provider: "smtp", smtpFrom: "billing@example.com" });
    // The Worker's server, no account at all: the install's.
    expect(businessEmailIsInstallOwned(db)).toBe(true);
    // The Worker's server with the business's own account on it: the business's mail.
    writeSettingsSection(db, "emails", {
      provider: "smtp",
      smtpFrom: "billing@example.com",
      smtpUser: "acme-books",
      smtpPass: "acme-own-password",
    });
    expect(businessEmailIsInstallOwned(db)).toBe(false);
    // The Worker sets the account too: that one is used, and it's the install's.
    configureEmailRuntime({
      runtime: "worker",
      env: { SMTP_HOST: "smtp.example.com", SMTP_USER: "install", SMTP_PASS: "install-pass" },
    });
    expect(businessEmailIsInstallOwned(db)).toBe(true);
  });
});
