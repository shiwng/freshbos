import { api, create, expect, test, today, uniq } from "./helpers";

/** A 1×1 PNG receipt, unique per call (Freshbos flags the same receipt file twice as a duplicate). */
function receiptPng(): Buffer {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  return Buffer.concat([png, Buffer.from(crypto.randomUUID())]);
}

test("expense with a receipt and tax included in the total", async ({ page }) => {
  const tax = uniq("VAT");
  await create(page, "taxes", { name: tax, amount: "5" });
  const vendor = uniq("Paper Supply Co");

  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  await page.getByRole("textbox", { name: /^Total \(tax included\)/ }).fill("105");
  await expect(page.getByRole("checkbox", { name: "Amount includes tax" })).toBeChecked();
  await page.getByRole("button", { name: `+ ${tax} (5%)` }).click();
  // 105.00 including 5% tax is 100.00 + 5.00.
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*\$100\.00\s*\+\s*\$5\.00 tax/);
  await page.getByLabel("Description / Notes").fill("Printer paper");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: receiptPng(),
  });
  await expect(page.getByRole("complementary").getByText("receipt.png")).toBeVisible();
  await page.getByRole("button", { name: "Save Expense" }).click();
  // A rerun against the same database can match an earlier run's expense: keep both.
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await expect(async () => {
    if (await duplicate.isVisible())
      await duplicate.getByRole("button", { name: "Save anyway" }).click();
    await expect(page).toHaveURL(/\/expenses(\/\d+)?$/, { timeout: 1000 });
  }).toPass();

  const { data: expenses } = await api(page, "GET", "/api/resources/expenses");
  const expense = expenses.find((e: any) => e.vendor === vendor);
  expect(expense).toBeTruthy();
  // The amount is the total paid; the tax in it is split out.
  expect(expense.amount).toBe("105.00");
  expect(expense.rawJson.subtotalAmount).toBe("100.00");
  expect(expense.rawJson.taxAmount1.amount).toBe("5.00");
  expect(expense.hasReceipt).toBe(true);
  await page.goto(`/expenses/${expense.sourceId}`);
  await expect(page.getByRole("main")).toContainText("$105.00");
  await expect(page.getByRole("main")).toContainText("receipt.png");
});

test("an expense in a hidden category still shows it, and keeps it when saved", async ({
  page,
}) => {
  const name = uniq("Old travel");
  const category = await create(page, "expenseCategories", { title: name, category: name });
  const template = { vendor: uniq("Skyway Airlines"), amount: "21.00", currencyCode: "USD" };
  const categorySourceId = category.sourceId;
  const { sourceId } = await create(page, "expenses", {
    ...template,
    date: "2026-03-05",
    categorySourceId,
  });
  const recurring = await api(page, "POST", "/api/expenses/recurring", {
    frequency: "m",
    nextDate: "2099-01-15",
    template: { ...template, categorySourceId },
  });
  await api(page, "PUT", `/api/resources/expenseCategories/${categorySourceId}`, {
    visibilityState: 2,
  });

  await page.goto(`/expenses/${sourceId}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Category", { exact: true })).toHaveText(name);
  await dialog.getByLabel("Description / Notes").fill("Client workshop");
  await dialog.getByRole("button", { name: "Save Changes" }).click();
  await expect(page.getByText("Expense updated")).toBeVisible();
  const { data } = await api(page, "GET", `/api/expenses/${sourceId}`);
  expect(data.expense).toMatchObject({
    notes: "Client workshop",
    category_source_id: categorySourceId,
  });

  for (const path of [
    `/expenses/${sourceId}/edit`,
    `/recurring-expenses/${recurring.data.sourceId}/edit`,
  ]) {
    await page.goto(path);
    await expect(page.getByRole("button", { name: `Category ${name}` }), path).toBeVisible();
  }
});

test("grouped expense category menu shows Operating Expenses, COGS, and indented subcategories (#1179)", async ({
  page,
}) => {
  const vendor = uniq("Grouped Cat Vendor");
  const parentName = uniq("Workshop Travel");
  const subName = uniq("Rail Pass");
  const parent = await create(page, "expenseCategories", {
    title: parentName,
    category: parentName,
  });
  const sub = await create(page, "expenseCategories", {
    title: subName,
    category: subName,
    parentSourceId: parent.sourceId,
  });

  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  await page
    .getByRole("textbox", { name: /^Total \(tax included\)|^Subtotal \/ Amount/ })
    .fill("42.50");

  // Open the grouped Category picker and verify Operating Expenses + Cost of Goods Sold groups.
  await page.getByRole("button", { name: /^Category / }).click();
  const listbox = page.getByRole("listbox");
  await expect(listbox.getByRole("group", { name: "Operating Expenses" })).toBeVisible();
  await expect(listbox.getByRole("group", { name: "Cost of Goods Sold" })).toBeVisible();

  // Search for the subcategory: both its parent and the indented subcategory appear under Operating Expenses.
  await page.getByRole("combobox", { name: "Search categories" }).fill(subName);
  const opGroup = listbox.getByRole("group", { name: "Operating Expenses" });
  const mainOpt = opGroup.getByRole("option", { name: parentName, exact: true });
  await expect(mainOpt).toBeVisible();
  await expect(mainOpt).toHaveClass(/cat-opt--main/);
  const subOpt = opGroup.getByRole("option", { name: new RegExp(`^${subName}`) });
  await expect(subOpt).toHaveClass(/cat-opt--sub/);
  await subOpt.click();

  await expect(page.getByRole("button", { name: `Category ${subName}` })).toBeVisible();
  await page.getByRole("button", { name: "Save Expense" }).click();
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await expect(async () => {
    if (await duplicate.isVisible())
      await duplicate.getByRole("button", { name: "Save anyway" }).click();
    await expect(page).toHaveURL(/\/expenses(\/\d+)?$/, { timeout: 1000 });
  }).toPass();

  const { data: expenses } = await api(page, "GET", "/api/resources/expenses");
  const saved = expenses.find((e: any) => e.vendor === vendor);
  expect(saved).toMatchObject({ categorySourceId: sub.sourceId });
});

test("an open expense's heading shows its category's icon, and follows one chosen in the form", async ({
  page,
}) => {
  const { data: categories } = await api(page, "GET", "/api/resources/expenseCategories");
  const meals = categories.find((c: any) => c.category === "Meals & Entertainment");
  const expense = await create(page, "expenses", {
    vendor: uniq("Heading Icon Vendor"),
    amount: "12.00",
    date: "2026-03-05",
    categorySourceId: meals.sourceId,
  });
  // The expense's own answer fills the form again, so choose only after it has arrived.
  const loaded = page.waitForResponse((r) => r.url().endsWith(`/api/expenses/${expense.sourceId}`));
  await page.goto(`/expenses/${expense.sourceId}`);
  await loaded;
  const drawer = page.getByRole("dialog");
  const icon = drawer.locator(".cat-opt-icon").first();
  await expect(icon).toHaveClass(/lucide-utensils/);
  await drawer.getByRole("button", { name: /^Category/ }).click();
  await page.getByRole("combobox", { name: "Search categories" }).fill("Travel");
  await page.getByRole("option", { name: "Travel", exact: true }).first().click();
  await expect(icon).toHaveClass(/lucide-plane/);
});

test("an expense in a subcategory of our own has its parent's icon on its card and in the list", async ({
  page,
}) => {
  const { data: categories } = await api(page, "GET", "/api/resources/expenseCategories");
  const travel = categories.find((c: any) => c.category === "Travel");
  const name = uniq("Rail Pass");
  const sub = await create(page, "expenseCategories", {
    title: name,
    category: name,
    parentSourceId: travel.sourceId,
  });
  const vendor = uniq("Subcategory Vendor");
  // The cards are the four newest expenses by date: tomorrow's stays among them.
  await create(page, "expenses", {
    vendor,
    amount: "18.00",
    date: today(1),
    categorySourceId: sub.sourceId,
  });
  await page.goto("/expenses");
  const card = page.locator(".ui-receipt-card", { hasText: vendor });
  await expect(card.locator(".cat-opt-icon")).toHaveClass(/lucide-plane/);
  const row = page.getByRole("row", { name: new RegExp(vendor) });
  await expect(row.locator(".cat-opt-icon")).toHaveClass(/lucide-plane/);
});

test("bill with lines and tax, then paid", async ({ page }) => {
  const tax = uniq("Bill Tax");
  await create(page, "taxes", { name: tax, amount: "10" });
  const vendor = uniq("Bolt Supply");

  await page.goto("/bills/new");
  await page.getByRole("combobox", { name: /^Vendor/ }).fill(vendor);
  const lines = page.getByRole("group", { name: "Bill lines" });
  // Line 1: 2 × 40.00 = 80.00 with 10% tax (8.00). Line 2: 20.00, no tax.
  await lines.getByRole("textbox", { name: "Description" }).nth(0).fill("Shelving");
  await lines.getByRole("textbox", { name: "Rate" }).nth(0).fill("40");
  await lines.getByRole("textbox", { name: "Qty" }).nth(0).fill("2");
  await lines
    .getByRole("combobox", { name: "Tax", exact: true })
    .nth(0)
    .selectOption({ label: `${tax} (10%)` });
  await lines.getByRole("button", { name: "Add a Line" }).click();
  await lines.getByRole("textbox", { name: "Description" }).nth(1).fill("Delivery");
  await lines.getByRole("textbox", { name: "Rate" }).nth(1).fill("20");
  await expect(lines).toContainText(/Subtotal\s*\$100\.00/);
  await expect(lines).toContainText(/Tax\s*\$8\.00/);
  await expect(lines).toContainText(/Total\s*\$108\.00/);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).not.toHaveURL(/\/bills\/new$/);

  // Bills are listed by vendor; open it and pay it in full.
  const row = page.getByRole("row").filter({ hasText: vendor });
  await expect(row).toContainText("$108.00");
  await row.click();
  await expect(page.getByRole("main")).toContainText(/Still owed\s*\$108\.00/);
  await expect(page.getByRole("textbox", { name: "Payment Amount" })).toHaveValue("$108.00");
  await page.getByLabel("Payment Method").selectOption("Check");
  await page.getByRole("button", { name: "Record Payment" }).click();
  await expect(page.getByText("Recorded $108.00 payment on bill")).toBeVisible();
  await expect(row).toContainText(/paid/i);
  await expect(row).not.toContainText(/unpaid/i);

  const { data: vendors } = await api(page, "GET", "/api/resources/billVendors");
  const vendorRow = vendors.find((v: any) => JSON.stringify(v).includes(vendor));
  const { data: bills } = await api(page, "GET", "/api/resources/bills");
  const bill = bills.find((b: any) => b.vendorSourceId === vendorRow.sourceId);
  expect(bill).toMatchObject({ amount: "108.00", paidAmount: "108.00", status: "paid" });
  expect(bill.rawJson.tax_amount.amount).toBe("8.00");

  // Changing only the notes doesn't send the lines, so the amounts can't move.
  const save = async () => {
    const put = page.waitForRequest(
      (r) => r.method() === "PUT" && r.url().includes("/api/resources/bills/"),
    );
    await page.getByRole("button", { name: "Save Bill" }).click();
    await expect(page.getByRole("dialog", { name: /^Edit Bill/ })).toBeHidden();
    return (await put).postDataJSON();
  };
  await row.click();
  await page.getByRole("button", { name: "Edit Bill" }).click();
  await page.getByRole("dialog").getByLabel("Notes").fill("Paid by check");
  const noteOnly = await save();
  expect(noteOnly).toMatchObject({ notes: "Paid by check" });
  expect(noteOnly).not.toHaveProperty("lines");
  await row.click();
  await page.getByRole("button", { name: "Edit Bill" }).click();
  await lines.getByRole("textbox", { name: "Qty" }).nth(0).fill("3");
  expect((await save()).lines).toHaveLength(2);
});

test("JPY bill with typed tax reopens and saves in Edit Bill", async ({ page }) => {
  const tax = uniq("JP GST");
  await create(page, "taxes", { name: tax, amount: "5" });
  const vendor = uniq("Tokyo Supplier");
  const vendorRow = await create(page, "billVendors", { name: vendor, currencyCode: "JPY" });
  const bill = await create(page, "bills", {
    vendorSourceId: vendorRow.sourceId,
    billNumber: uniq("JP-TYPED"),
    issueDate: "2026-03-01",
    dueDate: "2026-03-15",
    currencyCode: "JPY",
    lines: [{ quantity: "1", unitCost: "1502", taxName: tax, taxAmount: "80" }],
  });

  await page.goto("/bills");
  await page.getByRole("row").filter({ hasText: vendor }).click();
  await page.getByRole("button", { name: "Edit Bill" }).click();
  const dialog = page.getByRole("dialog", { name: /^Edit Bill/ });
  const taxInput = dialog.getByRole("textbox", { name: "Tax amount", exact: true });
  await expect(taxInput).toHaveValue("¥80");
  await expect(taxInput).not.toHaveAttribute("aria-invalid", "true");
  await expect(taxInput).toHaveAttribute("placeholder", "75");
  await expect(
    dialog.getByRole("textbox", { name: "Second tax amount", exact: true }),
  ).toHaveAttribute("placeholder", "0");
  await dialog.getByLabel("Notes").fill("Note only");
  const put = page.waitForRequest(
    (r) => r.method() === "PUT" && r.url().includes(`/api/resources/bills/${bill.sourceId}`),
  );
  await dialog.getByRole("button", { name: "Save Bill" }).click();
  await expect(dialog).toBeHidden();
  const body = (await put).postDataJSON();
  expect(body).toMatchObject({ notes: "Note only" });
  expect(body).not.toHaveProperty("lines");
});

/** #717 a pasted amount with too many decimals stays in the field, refused, and the total still shows. */
test("a pasted 77.777 stays visible and refused, and the expense total doesn't go blank", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/expenses/new");
  const amount = page.getByRole("textbox", { name: /Total \(tax included\)|Subtotal \/ Amount/ });
  await amount.fill("50");
  await page.evaluate(() => navigator.clipboard.writeText("77.777"));
  await amount.press("ControlOrMeta+a");
  await amount.press("ControlOrMeta+v");
  await expect(amount).toHaveValue("77.777");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await expect(amount).toHaveAccessibleDescription(/Up to 2 decimals/);
  const main = page.getByRole("main");
  await expect(main).toContainText(/Expense Total[^$]*\$77\.78/);
  // Leaving and coming back keeps it refused until it is corrected.
  await page.getByLabel("Description / Notes").focus();
  await expect(amount).toHaveValue("77.777");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.focus();
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.press("End");
  await amount.press("Backspace");
  await expect(amount).toHaveValue("77.77");
  await expect(amount).not.toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Description / Notes").focus();
  await expect(amount).toHaveValue("77.77");
  await expect(main).toContainText(/Expense Total[^$]*\$77\.77/);
});

/** #717 Save stops while an amount is refused: the field gets focus, and nothing is saved. */
test("Save Expense stops on a refused amount and focuses it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const vendor = uniq("Refused Amount Stationery");
  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  const amount = page.getByRole("textbox", { name: /Total \(tax included\)|Subtotal \/ Amount/ });
  await page.evaluate(() => navigator.clipboard.writeText("12.345"));
  await amount.focus();
  await amount.press("ControlOrMeta+v");
  await expect(amount).toHaveValue("12.345");
  await page.getByRole("button", { name: "Save Expense" }).click();
  await expect(amount).toBeFocused();
  await expect(page).toHaveURL(/\/expenses\/new$/);
  const { data } = await api(page, "GET", "/api/resources/expenses");
  expect(data.some((e: any) => JSON.stringify(e).includes(vendor))).toBe(false);
  // Corrected, it saves.
  await amount.press("End");
  await amount.press("Backspace");
  await page.getByRole("button", { name: "Save Expense" }).click();
  // A retry's first expense can look like a duplicate: save this one anyway.
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await Promise.race([
    page.waitForURL((u) => !u.pathname.endsWith("/expenses/new")),
    duplicate.waitFor().then(() => duplicate.getByRole("button", { name: "Save anyway" }).click()),
  ]);
  await expect(page).not.toHaveURL(/\/expenses\/new$/);
});

// What a scan answers: amounts as they are stored, with two decimals for JPY too.
const SCANNED_JPY = { date: "2026-03-05", total: "1100.00", tax: "100.00", currency: "JPY" };

test("a scanned receipt in JPY fills whole yen and can be saved", async ({ page }) => {
  const vendor = uniq("Kyoto Stationery");
  await page.route("**/api/expenses/scan-receipt", (route) =>
    route.fulfill({
      json:
        route.request().method() === "GET"
          ? { available: true, reason: null }
          : { scanned: true, fields: { ...SCANNED_JPY, vendor, taxName: "CT" }, category: null },
    }),
  );
  await page.goto("/expenses?receipt=1");
  const receipt = page.getByRole("dialog");
  await receipt
    .locator('input[type="file"]')
    .last()
    .setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: receiptPng() });
  await expect(receipt.getByText("Filled in from the receipt.")).toBeVisible();
  await expect(receipt.getByLabel("Amount", { exact: true })).toHaveValue("¥1,100");
  await receipt.getByRole("button", { name: "Create Expense" }).click();
  await expect(receipt).toBeHidden();
  const { data: expenses } = await api(page, "GET", "/api/resources/expenses");
  expect(expenses.find((e: any) => e.vendor === vendor)?.amount).toBe("1100.00");
});

test("a scanned bill in JPY fills its tax in whole yen and can be saved", async ({ page }) => {
  const billNumber = uniq("K");
  // Its own 3.7% tax, a rate no other test sets up, so exactly one of the business's taxes matches
  // the scanned tax: other tests here add 10% ones in parallel, and with two (or none of several)
  // matching, saving asks which one it is.
  await create(page, "taxes", { name: uniq("Bill VAT"), amount: "3.7" });
  const fields = {
    ...SCANNED_JPY,
    total: "1037.00",
    tax: "37.00",
    vendor: uniq("Nara Paper"),
    billNumber,
    dueDate: "2026-04-05",
  };
  await page.route("**/api/bills/scan", (route) =>
    route.fulfill({ json: { scanned: true, fields } }),
  );
  await page.goto("/bills/new");
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: "bill.png", mimeType: "image/png", buffer: receiptPng() });
  await expect(page.getByText("Filled in from the bill.")).toBeVisible();
  await expect(page.getByLabel("Tax amount", { exact: true })).toHaveValue("¥37");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).not.toHaveURL(/\/bills\/new$/);
  const { data: bills } = await api(page, "GET", "/api/resources/bills");
  expect(bills.find((b: any) => b.billNumber === billNumber)?.amount).toBe("1037.00");
});

test("an emailed receipt in JPY opens with whole yen", async ({ page }) => {
  await page.route("**/api/expenses/drafts", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            sourceId: "draft-jpy",
            fields: {
              vendor: "Osaka Rail",
              date: "2026-03-05",
              amount: "1100.00",
              currencyCode: "JPY",
            },
          },
        ],
      },
    }),
  );
  await page.goto("/expenses");
  await page
    .getByRole("button", { name: /^Review/ })
    .first()
    .click();
  await expect(page.getByRole("dialog").getByLabel("Amount", { exact: true })).toHaveValue(
    "¥1,100",
  );
});

test("JPY expense with 10% included tax rounds to whole yen and saves after switching currency", async ({
  page,
}) => {
  const tax = uniq("CT");
  await create(page, "taxes", { name: tax, amount: "10" });
  const vendor = uniq("Tokyo Paper Co");

  // Inline New Expense panel: placeholder rounds to whole yen (91, not 90.91 or 91.00).
  await page.goto("/expenses");
  await page.getByRole("button", { name: "New Expense", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Single Expense (Inline)" }).click();
  await page.locator("#inline-expense-currency").selectOption("JPY");
  await page.locator("#inline-expense-amount").fill("1000");
  await page.locator("#inline-expense-tax").selectOption({ label: `${tax} (10%)` });
  await expect(page.locator("#inline-expense-tax-amount")).toHaveAttribute("placeholder", "91");

  // Full Expense Form: USD -> EUR keeps a typed tax beside a rate; switching to JPY recalculates whole yen.
  await page.goto("/expenses/new");
  await page.getByRole("combobox", { name: "Merchant / Vendor *" }).fill(vendor);
  await page.getByRole("textbox", { name: /^Total \(tax included\)/ }).fill("100");
  await page.getByRole("button", { name: `+ ${tax} (10%)` }).click();
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*\$90\.91\s*\+\s*\$9\.09 tax/);
  await page.locator(".expense-tax-row .money-input input").fill("9.10");
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*\$90\.90\s*\+\s*\$9\.10 tax/);
  await page.getByRole("button", { name: /^Currency\b/ }).click();
  await page.getByRole("option", { name: /^EUR\b/ }).click();
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*€90\.90\s*\+\s*€9\.10 tax/);
  await page.getByRole("textbox", { name: /^Total \(tax included\)/ }).fill("1000");
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*€909\.09\s*\+\s*€90\.91 tax/);
  await page.getByRole("button", { name: /^Currency\b/ }).click();
  await page.getByRole("option", { name: /^JPY\b/ }).click();
  await expect(page.getByRole("main")).toContainText(/Subtotal\s*¥909\s*\+\s*¥91 tax/);
  await page.getByRole("button", { name: "Save Expense" }).click();
  const duplicate = page.getByRole("dialog", { name: "Possible duplicate expense" });
  await Promise.race([
    page.waitForURL((u) => !u.pathname.endsWith("/expenses/new")),
    duplicate.waitFor().then(() => duplicate.getByRole("button", { name: "Save anyway" }).click()),
  ]);
  await expect(page).not.toHaveURL(/\/expenses\/new$/);

  const { data: expenses } = await api(page, "GET", "/api/resources/expenses");
  const expense = expenses.find((e: any) => e.vendor === vendor);
  expect(expense).toBeTruthy();
  expect(expense.currencyCode).toBe("JPY");
  expect(expense.amount).toBe("1000.00");
  expect(expense.rawJson.subtotalAmount).toBe("909.00");
  expect(expense.rawJson.taxAmount1.amount).toBe("91.00");

  // Reopen the saved JPY expense in the full edit form, change only the note, and save.
  await page.goto(`/expenses/${expense.sourceId}/edit`);
  await page.getByLabel("Description / Notes").fill("Edited note");
  await page.getByRole("button", { name: "Save Expense" }).click();
  await expect(page).not.toHaveURL(/\/edit$/);
  const { data: updated } = await api(page, "GET", `/api/resources/expenses/${expense.sourceId}`);
  expect(updated.notes).toBe("Edited note");
  expect(updated.amount).toBe("1000.00");
  expect(updated.rawJson.taxAmount1.amount).toBe("91.00");
});
