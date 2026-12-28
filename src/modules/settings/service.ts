import type { Executor, Tx } from "../../db/client.ts";
import { settings, type Settings } from "../../db/schema.ts";
import { HOME_STATE } from "../../lib/schemas.ts";

/** Used until someone saves the settings page. The same placeholders the website started with. */
export const defaultSettings: Settings = {
  supportEmail: null,
  orderEmails: [],
  returnsWindowDays: 14,
  maxQuantityPerLine: 10,
  lowStockLimit: 5,
  bankDetails: null,
  delivery: {
    standard: { label: "Standard", abuja: { fee: 3500, time: "2–3 working days" }, nationwide: { fee: 6000, time: "4–6 working days" } },
    express: { label: "Express", abuja: { fee: 6500, time: "Next working day" }, nationwide: { fee: 11000, time: "2–3 working days" } },
  },
};

export async function getSettings(db: Executor): Promise<Settings> {
  const [row] = await db.select().from(settings);
  return { ...defaultSettings, ...row?.value };
}

/** Changes some settings. The row is locked, so two people saving at once both keep their changes. */
export async function changeSettings(tx: Tx, changes: Partial<Settings>) {
  await tx.insert(settings).values({ id: 1, value: defaultSettings }).onConflictDoNothing();
  const [row] = await tx.select().from(settings).for("update");
  const value = { ...defaultSettings, ...row!.value, ...changes };
  await tx.update(settings).set({ value });
  return value;
}

/** Abuja has its own rate, because orders are sent from there. Every other state pays the nationwide one. */
export function deliveryQuote(config: Settings, method: "standard" | "express", state: string) {
  const option = config.delivery[method];
  return { method, label: option.label, ...(state === HOME_STATE ? option.abuja : option.nationwide) };
}
