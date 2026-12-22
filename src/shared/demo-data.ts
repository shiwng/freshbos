/**
 * The fictional business of the demo: one list of steps, run by `pnpm run seed:demo` over the HTTP
 * API (scripts/seed-demo.mjs) and by the public demo inside the database Durable Object
 * (src/server/demo/seed.ts).
 *
 * All names, companies and addresses are made up; emails use the reserved example.com domain.
 *
 * Node runs this file directly for the script (type stripping), so it keeps to erasable syntax
 * and imports nothing.
 */
export const DEMO_TIMEZONE = "America/New_York";

export const DEMO_BUSINESS = {
  name: "Acme Studio",
  country: "US",
  currency: "USD",
  timezone: DEMO_TIMEZONE,
  locale: "en-US",
  address1: "100 Example Avenue, Suite 4",
  city: "Springfield",
  province: "Oregon",
  postalCode: "97000",
  phone: "555-0100",
  email: "hello@example.com",
};

export const DEMO_OWNER = { firstName: "Alex", lastName: "Rivera" };

/** Invited, never signed in. */
export const DEMO_TEAM_MEMBER = {
  firstName: "Jordan",
  lastName: "Lee",
  email: "jordan@example.com",
  role: "manager",
};

/** A created record, as the API returns it. */
export type DemoRecord = { sourceId: string } & Record<string, unknown>;

/** What to do next. The runner answers `create` with the record, `expenseCategories` with the list. */
export type DemoStep =
  | { do: "create"; resource: string; body: Record<string, unknown> }
  | { do: "expenseCategories" }
  | { do: "acceptEstimate"; sourceId: string; signerName: string };

type Plan<T> = Generator<DemoStep, T, unknown>;

function* create(resource: string, body: Record<string, unknown>): Plan<DemoRecord> {
  return (yield { do: "create", resource, body }) as DemoRecord;
}

/** Today in the demo business's timezone, so nothing lands on tomorrow once UTC has rolled over. */
export function demoToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: DEMO_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** The demo's records, with dates relative to `todayIso` so it always looks current. */
export function* demoPlan(todayIso: string): Plan<void> {
  const now = new Date(`${todayIso}T12:00:00Z`);
  const day = (monthsAgo: number, dayOfMonth: number): string => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1));
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(dayOfMonth, last));
    return d.toISOString().slice(0, 10);
  };
  const addDays = (iso: string, days: number): string => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const clampToToday = (iso: string) => (iso > todayIso ? todayIso : iso);

  // Taxes, items and services.
  const salesTax = yield* create("taxes", { name: "Sales Tax", amount: "8.5" });
  yield* create("taxes", { name: "Reduced Rate", amount: "5" });
  const items = {
    design: yield* create("items", {
      name: "Design",
      description: "UI and visual design, per hour",
      unitCost: 120,
      tax1: salesTax.sourceId,
    }),
    dev: yield* create("items", {
      name: "Development",
      description: "Web development, per hour",
      unitCost: 140,
      tax1: salesTax.sourceId,
    }),
    strategy: yield* create("items", {
      name: "Strategy workshop",
      description: "Half-day discovery workshop",
      unitCost: 1200,
    }),
    hosting: yield* create("items", {
      name: "Hosting & maintenance",
      description: "Monthly care plan",
      unitCost: 250,
    }),
    photo: yield* create("items", {
      name: "Product photography",
      description: "Per shoot day",
      unitCost: 900,
    }),
  };
  const services = {
    design: yield* create("services", { name: "Design", rate: 120 }),
    dev: yield* create("services", { name: "Development", rate: 140 }),
    meetings: yield* create("services", { name: "Meetings", rate: 100 }),
  };

  // Clients.
  const clientSpecs = [
    {
      organization: "Globex Corporation",
      firstName: "Marcus",
      lastName: "Reid",
      email: "marcus@example.com",
      city: "Springfield",
    },
    {
      organization: "Initech",
      firstName: "Priya",
      lastName: "Shah",
      email: "priya@example.com",
      city: "Austin",
    },
    {
      organization: "Umbrella Labs",
      firstName: "Elena",
      lastName: "Ruiz",
      email: "elena@example.com",
      city: "Denver",
    },
    {
      organization: "Kettle & Leaf Tea Co.",
      firstName: "Tom",
      lastName: "Okafor",
      email: "tom@example.com",
      city: "Seattle",
    },
    {
      organization: "Northwind Cycles",
      firstName: "Nina",
      lastName: "Berg",
      email: "nina@example.com",
      city: "Boulder",
    },
    {
      organization: "Hooli Health",
      firstName: "Sam",
      lastName: "Patel",
      email: "sam@example.com",
      city: "San Jose",
    },
    {
      organization: "Crumb & Co. Bakery",
      firstName: "Lena",
      lastName: "Fischer",
      email: "lena@example.com",
      city: "Portland",
    },
  ];
  const clients: DemoRecord[] = [];
  for (const c of clientSpecs) {
    clients.push(
      yield* create("clients", {
        ...c,
        street: "1 Example Road",
        province: "",
        country: "United States",
      }),
    );
  }
  const [globex, initech, umbrella, kettle, northwind, hooli, crumb] = clients as [
    DemoRecord,
    DemoRecord,
    DemoRecord,
    DemoRecord,
    DemoRecord,
    DemoRecord,
    DemoRecord,
  ];

  // Invoices across the last eleven months, then payments.
  const line = (item: DemoRecord, qty: number, taxed = true) => ({
    name: item.name,
    description: item.description,
    qty,
    unitCost: Number(item.unitCostAmount ?? item.unitCost ?? item.rate ?? 0),
    itemSourceId: item.sourceId,
    ...(taxed ? { taxName1: "Sales Tax", taxPercent1: 8.5 } : {}),
  });
  // [client, monthsAgo, day, lines, state, notes]
  const invoiceSpecs: Array<[DemoRecord, number, number, Array<ReturnType<typeof line>>, string]> =
    [
      [globex, 10, 4, [line(items.strategy, 1, false), line(items.design, 18)], "paid"],
      [initech, 9, 19, [line(items.dev, 32)], "paid"],
      [umbrella, 8, 6, [line(items.design, 24), line(items.dev, 12)], "paid"],
      [kettle, 7, 22, [line(items.photo, 2)], "paid"],
      [northwind, 6, 3, [line(items.dev, 40), line(items.hosting, 1, false)], "paid"],
      [hooli, 5, 8, [line(items.strategy, 1, false), line(items.dev, 20)], "paid"],
      [globex, 4, 17, [line(items.design, 10)], "partial"],
      [crumb, 3, 5, [line(items.photo, 1), line(items.design, 6)], "paid"],
      // Issued two months ago, so they are past their 30-day due date whatever today's date is.
      [umbrella, 2, 1, [line(items.dev, 28)], "overdue"],
      [initech, 2, 21, [line(items.hosting, 3, false)], "overdue"],
      [kettle, 0, 2, [line(items.design, 16), line(items.dev, 8)], "sent"],
      [northwind, 0, 9, [line(items.hosting, 1, false), line(items.dev, 6)], "draft"],
    ];
  for (const [client, monthsAgo, dom, lines, state] of invoiceSpecs) {
    const createDate = clampToToday(day(monthsAgo, dom));
    // Overdue invoices were due 30 days after they were issued; the current "sent" one is due in 30 days.
    const dueDate = addDays(createDate, 30);
    const inv = yield* create("invoices", {
      clientSourceId: client.sourceId,
      createDate,
      dueDate,
      status: state === "draft" ? "draft" : "sent",
      lines,
      notes: "Thank you for your business!",
      terms: "Payment due within 30 days.",
    });
    if (state === "paid" || state === "partial") {
      const total = Number(inv.amount);
      const amount = state === "paid" ? total : Math.round(total * 50) / 100;
      yield* create("payments", {
        invoiceSourceId: inv.sourceId,
        amount,
        date: clampToToday(addDays(createDate, 12)),
        type: monthsAgo % 2 ? "Bank Transfer" : "Credit Card",
        note: state === "paid" ? "" : "Deposit",
      });
    }
  }

  // Estimates: one accepted by the client through the client portal, one sent, one draft.
  const estAccepted = yield* create("estimates", {
    clientSourceId: hooli.sourceId,
    createDate: clampToToday(day(0, 1)),
    status: "sent",
    lines: [line(items.strategy, 1, false), line(items.design, 30), line(items.dev, 60)],
    notes: "Patient portal redesign, phase 1.",
  });
  yield { do: "acceptEstimate", sourceId: estAccepted.sourceId, signerName: "Sam Patel" };
  yield* create("estimates", {
    clientSourceId: crumb.sourceId,
    createDate: clampToToday(day(0, 6)),
    status: "sent",
    lines: [line(items.photo, 2), line(items.design, 12)],
    notes: "Spring menu photo shoot and print design.",
  });
  yield* create("estimates", {
    clientSourceId: globex.sourceId,
    createDate: clampToToday(day(0, 10)),
    status: "draft",
    lines: [line(items.dev, 80), line(items.hosting, 12, false)],
  });

  // Expenses in the default categories.
  const categories = (yield { do: "expenseCategories" }) as DemoRecord[];
  const cat = (name: string) => categories.find((c) => c.category === name)?.sourceId;
  const expenseSpecs: Array<[string, string, number, number[]]> = [
    ["Software", "Figment Design Tools", 45, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ["Online Services", "CloudNine Hosting", 89, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ["Office Space", "Springfield Coworking", 650, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ["Phone", "Example Fiber", 79.99, [1, 3, 5, 7, 9]],
    ["Hardware", "Gadget Depot", 1899, [8]],
    ["Airfare", "Skyway Airlines", 412.6, [6]],
    ["Restaurants/Dining", "The Corner Bistro", 86.4, [2, 5, 0]],
    ["Office Supplies", "Paper & Co.", 64.25, [9, 4, 1]],
    ["Advertising", "Pixel Ads", 300, [7, 3, 1]],
    ["Accounting", "Ledger & Lane CPA", 750, [10, 2]],
  ];
  let expenseCount = 0;
  for (const [category, vendor, amount, months] of expenseSpecs) {
    for (const m of months) {
      yield* create("expenses", {
        categorySourceId: cat(category),
        vendor,
        amount,
        date: clampToToday(day(m, 3 + ((expenseCount * 5) % 24))),
        notes: "",
      });
      expenseCount += 1;
    }
  }

  // A project with time entries.
  const project = yield* create("projects", {
    title: "Website redesign",
    clientSourceId: umbrella.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 130,
    budget: 120 * 3600, // the hours budget is stored in seconds
    description: "New marketing site and component library.",
    dueDate: day(-2, 15),
  });
  const notes = [
    "Wireframes",
    "Homepage design",
    "Component library",
    "Client review call",
    "Responsive fixes",
    "CMS integration",
    "QA pass",
  ];
  let entryCount = 0;
  for (let daysAgo = 20; daysAgo >= 0; daysAgo -= 1) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - daysAgo);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const date = d.toISOString().slice(0, 10);
    const service =
      entryCount % 4 === 3 ? services.meetings : entryCount % 2 ? services.dev : services.design;
    yield* create("timeEntries", {
      clientSourceId: umbrella.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: service.sourceId,
      note: notes[entryCount % notes.length],
      duration: (2 + (entryCount % 4)) * 3600 + (entryCount % 2) * 1800,
      billable: true,
      billed: false,
      isLogged: true,
      startedAt: `${date}T12:00:00`,
    });
    entryCount += 1;
  }
}
