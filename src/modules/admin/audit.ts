import type { Executor } from "../../db/client.ts";
import { auditLog } from "../../db/schema.ts";
import type { StaffMember } from "../../lib/sessions.ts";

/** Records who changed what. Call it inside the same transaction as the change. */
export const audit = (db: Executor, staff: StaffMember, action: string, target: string, details?: unknown) =>
  db.insert(auditLog).values({ staffId: staff.id, staffEmail: staff.email, action, target, details });
