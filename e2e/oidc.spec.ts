import { api, expect, OWNER, test } from "./helpers";

/**
 * Single Sign-On (OIDC) settings and sign-in screen visibility (#1114):
 * - Owner opens Settings → Single Sign-On (OIDC), sees read-only Callback URL and non-owner default roles
 * - Saving requires fresh owner password confirmation
 * - Enabling OIDC shows the "Sign in with <Provider>" button on /login while keeping local login available
 */
test("Owner configures OIDC settings with fresh auth and login page shows SSO button", async ({
  page,
  browser,
}) => {
  try {
    await page.goto("/settings");
    await page.getByRole("link", { name: /Single Sign-On \(OIDC\)/i }).click();
    await expect(page).toHaveURL(/\/settings\/oidc$/);
    await expect(
      page.getByRole("heading", { name: /Single Sign-On \(OIDC\)/i, level: 1 }),
    ).toBeVisible();

    const callbackInput = page.getByLabel("Callback URL");
    await expect(callbackInput).toHaveValue(/\/api\/auth\/oidc\/callback$/);

    // Default role selector offers only non-owner roles (never Owner).
    const roleSelect = page.getByLabel("Default Role for new members");
    const roleOptions = await roleSelect.locator("option").allTextContents();
    expect(roleOptions).toContain("Employee");
    expect(roleOptions).not.toContain("Owner");

    await page.getByLabel("Provider Name").fill("Pocket ID");
    await page.getByLabel("Issuer URL").fill("https://id.example.com");
    await page.getByLabel("Client ID").fill("freshbos-e2e-client");
    await page.getByRole("switch", { name: "Enable OIDC sign-in" }).click();

    await page.getByRole("button", { name: "Save Single Sign-On settings" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Your password").fill(OWNER.password);
    await dialog.getByRole("button", { name: "Confirm & Save" }).click();
    await expect(page.getByText("Single Sign-On settings saved")).toBeVisible();

    // Fresh signed-out browser context sees the SSO button alongside local email + password sign-in.
    const fresh = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const loginPage = await fresh.newPage();
    await loginPage.goto("/login");
    await expect(loginPage.getByRole("link", { name: "Sign in with Pocket ID" })).toHaveAttribute(
      "href",
      "/api/auth/oidc/start",
    );
    await expect(loginPage.getByLabel("Email or username")).toBeVisible();
    await expect(loginPage.getByLabel("Password")).toBeVisible();
    await fresh.close();
  } finally {
    // Always leave OIDC disabled so other E2E tests see the default login screen.
    await api(page, "PUT", "/api/settings/oidc", {
      enabled: false,
      providerName: "SSO",
      issuerUrl: "",
      clientId: "",
      clientSecret: null,
      autoProvision: false,
      defaultRole: "employee",
      password: OWNER.password,
    });
  }
});
