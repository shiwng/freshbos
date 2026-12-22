/**
 * Projects → project → Team → Team rates (#559, #578): each member's billable rate and cost rate on
 * one project. FreshBooks: "The new rates will apply to the current project only". A changed
 * billable rate re-prices only this project's unbilled time; time already on an invoice keeps its
 * invoiced amount. Rates are for owners and admins (members who edit the team), as in FreshBooks.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { projects } from "../../db/schema";
import {
  ProjectRateError,
  projectCurrencyOf,
  projectTeamRates,
  setProjectMemberRates,
} from "../repositories/project-member-rates";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const ProjectInput = z.object({ sourceId: z.string().trim().min(1).max(200) });

const Rate = z.union([z.number(), z.string().max(40), z.null()]).optional();

export const SetTeamRatesInput = ProjectInput.extend({
  rates: z
    .array(
      z.object({
        userSourceId: z.string().trim().min(1).max(200),
        billableRate: Rate,
        costRate: Rate,
      }),
    )
    .max(500),
});

function requireRateEditor(ctx: OpContext): void {
  if (!ctx.session?.member.permissions.capabilities.canEditTeamRoles)
    throw new OpError(403, "Only owners and admins can see or change team rates");
}

function requireProject(ctx: OpContext, sourceId: string): void {
  const p = ctx.db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
  if (!p) throw new OpError(404, "Project not found");
  // Client Access: a hidden client's project answers 404, as GET /api/resources/projects does.
  assertVisible(ctx, "projects", p);
}

/** GET /api/projects/:sourceId/team-rates */
export const teamRates = defineOp({
  access: "session",
  input: ProjectInput,
  run: (ctx, { sourceId }) => {
    requireRateEditor(ctx);
    requireProject(ctx, sourceId);
    return {
      ok: true as const,
      data: projectTeamRates(ctx.db, sourceId),
      // Billable rates are in the project's currency, cost rates in the base currency (#756).
      currency: projectCurrencyOf(ctx.db, sourceId),
      baseCurrency: loadReportBusinessInfo(ctx.db).baseCurrency.toUpperCase(),
    };
  },
});

/** PUT /api/projects/:sourceId/team-rates: `{ rates: [{ userSourceId, billableRate, costRate }] }`. */
export const setTeamRates = defineOp({
  access: "session",
  input: SetTeamRatesInput,
  run: (ctx, { sourceId, rates }) => {
    requireRateEditor(ctx);
    requireProject(ctx, sourceId);
    const before = new Map(projectTeamRates(ctx.db, sourceId).map((m) => [m.userSourceId, m]));
    const unknown = rates.find((r) => !before.has(r.userSourceId));
    if (unknown) throw new OpError(400, "That team member isn't on this project");
    try {
      setProjectMemberRates(ctx.db, sourceId, rates);
    } catch (err) {
      if (err instanceof ProjectRateError) throw new OpError(400, err.message);
      throw err;
    }
    const after = projectTeamRates(ctx.db, sourceId);
    const changes = after
      .filter((m) => {
        const b = before.get(m.userSourceId);
        return b && (b.billableRate !== m.billableRate || b.costRate !== m.costRate);
      })
      .map((m) => ({
        member: m.name,
        billableRate: [before.get(m.userSourceId)!.billableRate, m.billableRate],
        costRate: [before.get(m.userSourceId)!.costRate, m.costRate],
      }));
    if (changes.length) {
      ctx.services.recordEvent("projects.team_rates", "projects-api", {
        userSourceId: ctx.session!.userSourceId,
        projectSourceId: sourceId,
        changes,
      });
    }
    return { ok: true as const, data: after };
  },
});

export const projectTeamRateOps = {
  "projects.teamRates": teamRates,
  "projects.setTeamRates": setTeamRates,
};
