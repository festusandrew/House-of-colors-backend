import { z } from "zod";

/** Trimmed text with a plain message when it is empty. */
export const text = (message: string, max = 200) => z.string({ error: message }).trim().min(1, message).max(max, `Use ${max} characters or fewer.`);
export const optionalText = (max = 200) => z.string().trim().max(max, `Use ${max} characters or fewer.`).default("");
export const email = z.string({ error: "Enter an email address." }).trim().toLowerCase().max(254).pipe(z.email("Enter an email like name@example.com."));
export const phone = z.string({ error: "Enter a phone number." }).trim().max(30)
  .refine((value) => /^[+\d\s().-]+$/.test(value) && value.replace(/\D/g, "").length >= 10, "Enter a phone number with at least 10 digits.");
export const customerPassword = z.string({ error: "Enter a password." }).min(8, "Use at least 8 characters.").max(128, "Use 128 characters or fewer.");
export const staffPassword = z.string({ error: "Enter a password." }).min(12, "Use at least 12 characters.").max(128, "Use 128 characters or fewer.");
export const token = z.string().min(20).max(100);
export const slug = z.string().regex(/^[a-z0-9-]{1,80}$/);
export const orderNumber = z.string().trim().toUpperCase().regex(/^HOC-[A-Z0-9]{8}$/, "Enter an order number like HOC-7K3MQ2XD.");
export const naira = z.number().int("Use whole naira.").min(0, "Enter zero or more.").max(100_000_000);
export const day = z.iso.date("Use a date like 2027-01-31.").refine((d) => d >= "2000-01-01" && d < "2100-01-01", "Use a year from 2000 to 2099.");
export const colorHex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #1142B8.");
/** One value or several, as in ?size=S&size=M. */
export const list = <T extends z.ZodType>(item: T) => z.preprocess((v) => (v === undefined ? [] : Array.isArray(v) ? (v as unknown[]) : [v]), z.array(item).max(30));

/** Several products at once, as in ?keys=tee,linen. */
export const keyList = z.string().max(8100).optional().transform((v) => (v === undefined ? undefined : v.split(",").filter((key) => slug.safeParse(key).success).slice(0, 100)));

export const paging = { page: z.coerce.number().int().min(1).max(10_000).default(1), limit: z.coerce.number().int().min(1).max(100).default(24) };
export const pageInfo = (page: number, limit: number, total: number) => ({ number: page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });

/** Where the store is, as it is written in the list of states. */
export const HOME_STATE = "FCT Abuja";
/** Every state, and the capital. The store delivers to all of them. */
export const nigerianStates = [
  "Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa", "Benue", "Borno", "Cross River", "Delta",
  "Ebonyi", "Edo", "Ekiti", "Enugu", "FCT Abuja", "Gombe", "Imo", "Jigawa", "Kaduna", "Kano", "Katsina", "Kebbi",
  "Kogi", "Kwara", "Lagos", "Nasarawa", "Niger", "Ogun", "Ondo", "Osun", "Oyo", "Plateau", "Rivers", "Sokoto",
  "Taraba", "Yobe", "Zamfara",
] as const;

export const slugify = (value: string) => value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "untitled";
/** For LIKE searches: stops % and _ in what someone typed from acting as wildcards. */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
