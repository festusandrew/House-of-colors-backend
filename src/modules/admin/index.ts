import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { Context } from "../../context.ts";
import { AppError } from "../../lib/errors.ts";
import { can } from "../../lib/permissions.ts";
import { currentStaff, type StaffMember } from "../../lib/sessions.ts";
import { adminBannerRoutes } from "./banners.ts";
import { adminCatalogRoutes } from "./catalog.ts";
import { adminContentRoutes } from "./content.ts";
import { adminCustomerRoutes } from "./customers.ts";
import { adminOrderRoutes } from "./orders.ts";
import { reportRoutes } from "./reports.ts";
import { staffRoutes } from "./staff.ts";

declare module "fastify" {
  interface FastifyRequest { staff: StaffMember }
}

export const adminRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  // A route without a permission stops the server from starting, so none can be left open by mistake.
  app.addHook("onRoute", (route) => {
    if (!route.config?.permission) throw new Error(`Admin route ${String(route.method)} ${route.url} needs a permission`);
  });
  app.decorateRequest("staff", null as unknown as StaffMember);
  app.addHook("onRequest", async (request) => {
    const needed = request.routeOptions.config.permission;
    if (needed === "none") return;
    const staff = await currentStaff(ctx, request);
    if (!staff) throw new AppError(401, "sign_in", "Sign in to continue.");
    if (!needed || (needed !== "any" && !can(staff.role, needed))) throw new AppError(403, "not_allowed", "Your role doesn’t allow this. Ask the store owner.");
    request.staff = staff;
  });

  for (const routes of [staffRoutes, reportRoutes, adminOrderRoutes, adminCustomerRoutes, adminCatalogRoutes, adminBannerRoutes, adminContentRoutes]) await app.register(routes(ctx));
};
