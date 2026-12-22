import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { estimates } from "../../db/schema";
import { isRecord } from "../app-helpers";

/** Marks an estimate accepted by its client, with their typed signature. Returns when. */
export function recordEstimateAcceptance(
  db: DatabaseClient,
  est: Pick<typeof estimates.$inferSelect, "sourceId" | "auditLogsJson" | "rawJson">,
  signer: { name: string; comment: string | null; ip: string | null; userAgent: string },
): string {
  const acceptedAt = new Date().toISOString();
  const existingLogs = Array.isArray(est.auditLogsJson) ? est.auditLogsJson : [];
  const rawObj = isRecord(est.rawJson) ? est.rawJson : {};
  db.update(estimates)
    .set({
      accepted: true,
      status: "accepted",
      uiStatus: "accepted",
      displayStatus: "accepted",
      v3Status: "accepted",
      auditLogsJson: [
        ...existingLogs,
        {
          action: "accepted",
          signatureName: signer.name,
          comment: signer.comment,
          timestamp: acceptedAt,
          via: "client-portal",
        },
      ],
      updatedAt: acceptedAt.replace("T", " ").slice(0, 19),
      rawJson: {
        ...rawObj,
        accepted: true,
        status: "accepted",
        ui_status: "accepted",
        display_status: "accepted",
        v3_status: "accepted",
        signature: {
          name: signer.name,
          comment: signer.comment,
          acceptedAt,
          ip: signer.ip,
          userAgent: signer.userAgent,
        },
      },
    })
    .where(eq(estimates.sourceId, est.sourceId))
    .run();
  return acceptedAt;
}
