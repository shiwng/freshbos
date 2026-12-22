/**
 * Fills a visitor's new business with the demo data (src/shared/demo-data.ts), in one transaction
 * inside its Durable Object: about 150 records, without an HTTP or RPC call for each.
 */
import { eq } from "drizzle-orm";
import { estimates } from "../../db/schema";
import { DEMO_BUSINESS, DEMO_TEAM_MEMBER, demoPlan, demoToday } from "../../shared/demo-data";
import type { DemoStep } from "../../shared/demo-data";
import type { AppServices } from "../app-context";
import { establishBusiness } from "../ops/setup";
import { recordEstimateAcceptance } from "../repositories/estimate-acceptance";
import {
  createTypedResource,
  inTransaction,
  isTypedResource,
  listResources,
} from "../repositories/resources";
import { createTeamMemberRecord, touchLastLogin } from "../services/auth-service";
import { setDemoExpiry } from "./seed-state";

export type DemoSeedInput = {
  businessName: string;
  owner: { userId: string; firstName: string; lastName: string; email: string };
  expiresAt: number;
};

export function seedDemo(services: Pick<AppServices, "db" | "sqlite">, input: DemoSeedInput): void {
  const { db, sqlite } = services;
  const { owner } = input;
  const actor = {
    userSourceId: owner.userId,
    name: `${owner.firstName} ${owner.lastName}`,
  };
  const run = (step: DemoStep): unknown => {
    if (step.do === "expenseCategories") return listResources(db, "expenseCategories");
    if (step.do === "create") {
      if (!isTypedResource(step.resource)) throw new Error(`Unknown resource ${step.resource}`);
      return createTypedResource(db, step.resource, step.body, { actor });
    }
    const estimate = db.select().from(estimates).where(eq(estimates.sourceId, step.sourceId)).get();
    if (estimate)
      recordEstimateAcceptance(db, estimate, {
        name: step.signerName,
        comment: null,
        ip: null,
        userAgent: "",
      });
    return null;
  };
  inTransaction(db, () => {
    establishBusiness(
      db,
      { business: { ...DEMO_BUSINESS, name: input.businessName }, owner },
      { userSourceId: owner.userId },
    );
    // In this business's team only: the directory never hears of them (every demo has the same one).
    createTeamMemberRecord(db, DEMO_TEAM_MEMBER, { status: "Invited" });
    const plan = demoPlan(demoToday());
    for (let next = plan.next(); !next.done;) next = plan.next(run(next.value));
    setDemoExpiry(sqlite, input.expiresAt);
  });
  touchLastLogin(db, owner.userId);
}
