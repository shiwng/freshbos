/**
 * Business profile and the businesses list: GET/PUT /api/business-profile, GET /api/businesses.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { businesses } from "../../db/schema";
import {
  activateInvitedMember,
  deleteTeamMemberRecord,
  getPrimaryBusiness,
  getTeamMemberByUserId,
  ROLE_DEFINITIONS,
  TeamMemberError,
  updateTeamMemberRecord,
} from "../services/auth-service";
import { markHasPassword } from "../services/auth-store";
import { deleteUserSubscriptions } from "../notifications/push";
import { sendSignInEmailConfirmation } from "./auth";
import { computeNeedsSetup } from "./session";
import { establishBusiness, SetupInput } from "./setup";
import type { OpContext } from "./types";
import {
  getBusinessProfile,
  isValidCurrency,
  isValidTimezone,
  readSettings,
  updateBusinessProfile,
  writeSettingsSection,
} from "../settings-store";
import { assertBusinessEmailChangeAllowed } from "./settings";
import { defineOp, OpError } from "./types";

/** GET /api/business-profile: the BusinessProfile from settings, with neutral defaults. */
export const getProfile = defineOp({
  access: "session",
  run: ({ db }) => getBusinessProfile(db),
});

const optText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Partial BusinessProfile. `logoUrl` is derived and cannot be set here; unknown keys are dropped. */
export const BusinessProfileUpdateInput = z.object({
  name: optText(200),
  email: optText(254),
  phone: optText(40),
  address1: optText(200),
  address2: optText(200),
  city: optText(100),
  province: optText(100),
  postalCode: optText(20),
  country: optText(56),
  currency: optText(3),
  locale: optText(35),
  timezone: optText(64),
  taxNumber: optText(60),
});

/** PUT /api/business-profile (owners and admins). Returns the updated profile. */
export const updateProfile = defineOp({
  access: "session",
  input: BusinessProfileUpdateInput,
  run: async (ctx, body) => {
    const auth = ctx.session!;
    if (auth.member.level < ROLE_DEFINITIONS.admin.level) {
      throw new OpError(403, "Only owners and admins can change the business profile");
    }
    if (body.currency && !isValidCurrency(body.currency.toUpperCase()))
      throw new OpError(400, "Unknown currency code");
    if (body.timezone && !isValidTimezone(body.timezone))
      throw new OpError(400, "Unknown timezone");
    assertBusinessEmailChangeAllowed(ctx, body.email);
    const profile = updateBusinessProfile(ctx.db, body as Record<string, string>);
    // Other businesses' menus list this one by name (#861).
    if (body.name) await ctx.services.identity.setBusinessName(profile.name);
    ctx.services.recordEvent("business_profile.update", "settings-api", {
      userSourceId: auth.userSourceId,
      fields: Object.keys(body),
    });
    return profile;
  },
});

/**
 * GET /api/businesses: the signed-in person's businesses (FreshBooks' business switcher): the ones
 * they belong to, with their role, and the ones they're invited to. `current` is this business.
 */
export const listBusinesses = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    const current = await ctx.services.identity.businessId();
    const list = await ctx.services.identity.listBusinessesOf(auth.userSourceId);
    const name = getBusinessProfile(ctx.db).name;
    // The directory's copy of this business's name can be stale (named at its first start, before
    // setup, or renamed since): put it right, so the person's other businesses list it too (#861).
    const listed = list.find((b) => b.businessId === current);
    if (name && listed && listed.name !== name) await ctx.services.identity.setBusinessName(name);
    const switches = mayListOtherBusinesses(auth);
    const data = list
      .filter((b) => switches || b.businessId === current || b.status === "invited")
      .map((b) => ({
        ...b,
        name: b.businessId === current ? name || b.name : b.name,
        current: b.businessId === current,
      }));
    return {
      ok: true as const,
      data,
      current,
      activeBusiness: data.find((b) => b.current) ?? null,
      canCreate: mayCreateBusiness(auth),
    };
  },
});

export const CreateBusinessInput = SetupInput.shape.business;

/**
 * Who may create a business: a member with Create New Business Entities in this business. Owners
 * always have it (Wes's decision on #290: any Owner can create a business); an owner can give it to
 * someone else. It's checked here, in the business they're in: an owner of another business who is
 * only a contractor here creates theirs from the business they own.
 */
function mayCreateBusiness(auth: NonNullable<OpContext["session"]>): boolean {
  return auth.member.permissions.capabilities.canCreateBusiness === true;
}

/**
 * Switch & Manage Multiple Businesses: without it, this business's switcher lists only this
 * business (and invitations, which the inviting business answers). Every role has it by default.
 */
function mayListOtherBusinesses(auth: NonNullable<OpContext["session"]>): boolean {
  return auth.member.permissions.capabilities.canManageMultipleBusinesses === true;
}

/**
 * How a business sends email (Settings → Email): the provider, its server or key, and the From
 * address. A business created from this one starts with the same (#752), so its invites and
 * invoices go out without setting email up again, as in FreshBooks. Templates, the signature and
 * the reply-to address stay with each business. Env EMAIL_ and SMTP_ settings apply to every business anyway.
 */
export const EmailSetup = z
  .object({
    provider: z.string().max(20),
    smtpHost: z.string().max(253),
    smtpPort: z.number().int().min(1).max(65535),
    smtpSecure: z.boolean(),
    smtpUser: z.string().max(254),
    smtpPass: z.string().max(1024),
    smtpFrom: z.string().max(320),
    apiKey: z.string().max(1024),
    transportChangedByRole: z.literal("owner"),
  })
  .partial();
export type EmailSetup = z.infer<typeof EmailSetup>;

/** This business's email setup, to copy into a new business (only what is set). */
export function emailSetupToCopy(
  db: OpContext["db"],
  { includeOwnerConfirmation = false }: { includeOwnerConfirmation?: boolean } = {},
): EmailSetup | null {
  const emails = (readSettings(db) as Record<string, any>).emails ?? {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(EmailSetup.shape) as Array<keyof EmailSetup>) {
    if (key === "transportChangedByRole") {
      if (includeOwnerConfirmation && emails.transportChangedByRole === "owner")
        out.transportChangedByRole = "owner";
      continue;
    }
    const value = emails[key];
    if (typeof value === "string" ? value.trim() !== "" : typeof value === "boolean")
      out[key] = typeof value === "string" ? value.trim() : value;
    else if (key === "smtpPort" && Number.isInteger(value) && value > 0) out[key] = value;
  }
  // Nothing set but the defaults (no provider, server or key): nothing to copy.
  if (!out.provider && !out.smtpHost && !out.apiKey) return null;
  const parsed = EmailSetup.safeParse(out);
  return parsed.success ? parsed.data : null;
}

/**
 * POST /api/businesses: a member with Create New Business Entities creates another business, with
 * themselves as its owner. The route
 * then sets it up in its own Durable Object (initialize).
 */
export const createBusiness = defineOp({
  access: "session",
  input: CreateBusinessInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    // A personal access token or a connected app acts in this business only: never makes another.
    if (auth.apiTokenId || auth.oauthGrantId)
      throw new OpError(403, "Create a business while signed in to Freshbos.");
    if (!mayCreateBusiness(auth))
      throw new OpError(
        403,
        "You don't have permission to create a business from this one (Create New Business Entities).",
      );
    const created = await ctx.services.identity.createBusiness(auth.userSourceId, input.name);
    ctx.services.recordEvent("business.created", "settings-api", {
      userSourceId: auth.userSourceId,
      businessId: created.businessId,
      name: input.name,
    });
    ctx.setStatus(201);
    return {
      ok: true as const,
      businessId: created.businessId,
      /** For the new business's own setup (src/routes/api/businesses.ts); never sent to the browser. */
      // Only someone who manages this business's settings takes its mail server along.
      emails:
        auth.member.level >= ROLE_DEFINITIONS.admin.level
          ? emailSetupToCopy(ctx.db, { includeOwnerConfirmation: auth.member.role === "owner" })
          : null,
      owner: {
        firstName: auth.member.firstName || auth.member.fullName || "Owner",
        lastName: auth.member.lastName,
        email: auth.member.email,
      },
    };
  },
});

export const InitializeBusinessInput = z.object({
  business: SetupInput.shape.business,
  owner: z.object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().max(100).default(""),
    email: z.string().trim().toLowerCase().max(254),
  }),
  /** The creating business's email setup (emailSetupToCopy). */
  emails: EmailSetup.nullable().optional(),
});

/**
 * Sets up a business just created (createBusiness), in its own object: the business, and its
 * creator as owner with the login they already have. Only its creator (a member in the directory)
 * may, and only once.
 */
export const initializeBusiness = defineOp({
  access: "public",
  input: InitializeBusinessInput,
  run: async (ctx, input) => {
    const userId = ctx.principalUserId;
    if (!userId) throw new OpError(401, "unauthorized");
    if (!(await computeNeedsSetup(ctx.services)))
      throw new OpError(409, "This business is already set up.");
    const owner = establishBusiness(ctx.db, input, { userSourceId: userId });
    if (owner.userSourceId !== userId) throw new OpError(409, "This business is already set up.");
    markHasPassword(ctx.sqlite, userId);
    await ctx.services.identity.setBusinessName(input.business.name);
    if (input.emails) {
      // Replies reach this business (its email: the owner's), not the one whose From it copied.
      const replyTo = input.emails.smtpFrom ? getBusinessProfile(ctx.db).email : "";
      writeSettingsSection(ctx.db, "emails", {
        ...input.emails,
        ...(input.emails.transportChangedByRole === "owner"
          ? { transportChangedByUserId: userId }
          : {}),
        ...(replyTo ? { replyToEmail: replyTo } : {}),
      });
    }
    ctx.services.recordEvent("setup.completed", "auth-api", { userSourceId: userId });
    return { ok: true as const, businessId: await ctx.services.identity.businessId() };
  },
});

/** The invited member here, for the person signed in (an invitation is answered before joining). */
async function invitedMember(ctx: OpContext) {
  const who = await ctx.services.identity.whoIs({
    url: ctx.request.url,
    forwardedProto: ctx.request.forwardedProto,
    authorization: ctx.request.authorization,
    cookie: ctx.request.cookie,
  });
  if (!who) throw new OpError(401, "unauthorized");
  const member = getTeamMemberByUserId(ctx.db, who.userId);
  if (!member || member.status !== "Invited")
    throw new OpError(404, "No invitation to this business.");
  return member;
}

/** POST /api/businesses/:id/accept: joins a business you were invited to (FreshBooks: Accept). */
export const acceptInvitation = defineOp({
  access: "public",
  run: async (ctx) => {
    const member = await invitedMember(ctx);
    const accepted = await ctx.services.identity.acceptInvitation(member.userSourceId);
    if (accepted === "verify_email") {
      // The link comes from this business's email settings (its owner is the one to ask when
      // there are none: see CANT_CONFIRM_EMAIL).
      const { sentTo } = await sendSignInEmailConfirmation(
        ctx,
        member.userSourceId,
        member.firstName,
      );
      throw new OpError(
        403,
        `First confirm your email address: we sent a link to ${sentTo}. Open it, then accept again.`,
        { code: "verify_email", sentTo },
      );
    }
    if (!accepted) throw new OpError(404, "No invitation to this business.");
    activateInvitedMember(ctx.db, member.userSourceId);
    // Until now the member had the name the inviter typed; from here on, their own (My Account).
    await adoptOwnName(ctx, member.userSourceId);
    ctx.services.recordEvent("auth.invite_accepted", "auth-api", {
      userSourceId: member.userSourceId,
    });
    return { ok: true as const, businessId: await ctx.services.identity.businessId() };
  },
});

/** The person's own name (My Account, else their login's) on their member record here. */
async function adoptOwnName(ctx: OpContext, userSourceId: string): Promise<void> {
  const own = await ctx.services.identity.nameOf(userSourceId);
  if (!own) return;
  try {
    updateTeamMemberRecord(ctx.db, userSourceId, own);
  } catch (err) {
    console.warn("Couldn't take the member's own name:", err);
  }
}

/** POST /api/businesses/:id/decline: turns an invitation down. */
export const declineInvitation = defineOp({
  access: "public",
  run: async (ctx) => {
    const member = await invitedMember(ctx);
    await ctx.services.identity.declineInvitation(member.userSourceId);
    deleteTeamMemberRecord(ctx.db, member.userSourceId);
    // The member is gone, so the bell names them from here (#834).
    ctx.services.recordEvent("team_members.invite_declined", "auth-api", {
      userSourceId: member.userSourceId,
      name: member.fullName || null,
      email: member.email || null,
    });
    return { ok: true as const };
  },
});

/** POST /api/businesses/:id/leave: leaves a business (anyone but its last owner). */
export const leaveBusiness = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    try {
      deleteTeamMemberRecord(ctx.db, auth.userSourceId);
    } catch (err) {
      if (err instanceof TeamMemberError)
        throw new OpError(
          400,
          err.message === "Cannot delete the last owner"
            ? "You're the last owner of this business. Make someone else an owner first."
            : err.message,
        );
      throw err;
    }
    await ctx.services.identity.removeMember(auth.userSourceId);
    deleteUserSubscriptions(ctx.db, auth.userSourceId);
    // Still signed in: their other businesses stay open.
    ctx.services.recordEvent("team_members.left", "team-api", { userSourceId: auth.userSourceId });
    return { ok: true as const };
  },
});
