import type { staffRoles } from "../db/schema.ts";

export type Role = (typeof staffRoles)[number];
export const permissions = ["reports", "orders", "payments", "customers", "catalog", "discounts", "content", "messages", "settings", "staff"] as const;
export type Permission = (typeof permissions)[number];

/** What each role may do. Change a role here and every route follows. */
export const roles: Record<Role, readonly Permission[]> = {
  owner: permissions,
  manager: permissions.filter((p) => p !== "staff"),
  editor: ["catalog", "content"],
  support: ["orders", "customers", "messages"],
};
export const can = (role: Role, permission: Permission) => roles[role].includes(permission);
