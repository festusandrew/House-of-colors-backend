import { sql } from "drizzle-orm";
import {
  bigint, bigserial, boolean, check, customType, date, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";

/** Money is stored as whole naira everywhere. */
const naira = (name: string) => integer(name);
const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () => uuid().primaryKey().default(sql`gen_random_uuid()`);
const created = () => at("created_at").notNull().defaultNow();
const bytes = customType<{ data: Buffer }>({ dataType: () => "bytea" });

// These words are the ones the website shows, so nothing has to translate them.
export const sizes = ["XS", "S", "M", "L", "XL"] as const;
export const categories = ["Shirts", "Trousers", "Dresses", "Matching Sets"] as const;
export const fits = ["Boxy", "Relaxed", "Tailored", "Fitted"] as const;
export const productStatuses = ["Live", "Draft", "Archived"] as const;
export const orderStatuses = ["Received", "Packed", "On its way", "Delivered", "Cancelled"] as const;
export const paymentStatuses = ["pending", "paid", "refunding", "refunded"] as const;
export const bannerPlacements = ["bar", "home", "shop"] as const;
export const bannerLayouts = ["words", "picture"] as const;
export const bannerTones = ["ink", "vermilion", "cobalt", "sand"] as const;
export const staffRoles = ["owner", "manager", "editor", "support"] as const;

export const productStatus = pgEnum("product_status", productStatuses);
export const orderStatus = pgEnum("order_status", orderStatuses);
export const paymentStatus = pgEnum("payment_status", paymentStatuses);
export const staffRole = pgEnum("staff_role", staffRoles);

// ---- Catalogue ---------------------------------------------------------------

export const products = pgTable("products", {
  id: id(),
  /** Short name in web addresses. Never changes once created. */
  key: text().notNull().unique(),
  name: text().notNull(),
  subtitle: text().notNull(),
  // Plain text, so new categories and fits need no database change.
  category: text().notNull(),
  fit: text().notNull(),
  price: naira("price").notNull(),
  color: text().notNull(),
  colorHex: text("color_hex").notNull(),
  description: text().notNull(),
  gallery: text().array().notNull(),
  status: productStatus().notNull().default("Draft"),
  isNew: boolean("is_new").notNull().default(false),
  isBestSeller: boolean("is_best_seller").notNull().default(false),
  lowStockLimit: integer("low_stock_limit"),
  position: integer().notNull().default(0),
  /** Lower-case words that search looks through. Kept up to date on save. */
  searchText: text("search_text").notNull().default(""),
  createdAt: created(),
  updatedAt: at("updated_at").notNull().defaultNow(),
}, (t) => [
  check("price_positive", sql`${t.price} > 0`),
  index("products_listing").on(t.status, t.position, t.createdAt),
  index("products_category").on(t.category),
  index("products_search").using("gin", t.searchText.op("gin_trgm_ops")),
]);

export const variants = pgTable("variants", {
  id: id(),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  size: text().notNull(),
  position: integer().notNull(),
  /** Null means stock is not tracked, so the size can always be bought. */
  stock: integer(),
}, (t) => [uniqueIndex("variants_product_size").on(t.productId, t.size), check("stock_not_negative", sql`${t.stock} >= 0`)]);

export const collections = pgTable("collections", {
  id: id(),
  slug: text().notNull().unique(),
  name: text().notNull(),
  tagline: text().notNull(),
  image: text().notNull(),
  visible: boolean().notNull().default(false),
  position: integer().notNull().default(0),
}, (t) => [uniqueIndex("collections_name").on(sql`lower(${t.name})`)]);

export const collectionProducts = pgTable("collection_products", {
  collectionId: uuid("collection_id").notNull().references(() => collections.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.collectionId, t.productId] }), index("collection_products_product").on(t.productId)]);

// ---- Discounts ----------------------------------------------------------------

export const discounts = pgTable("discounts", {
  id: id(),
  kind: text({ enum: ["code", "sale"] }).notNull(),
  name: text().notNull(),
  type: text({ enum: ["percent", "amount", "delivery"] }).notNull(),
  value: integer().notNull(),
  scope: text({ enum: ["all", "collections", "products"] }).notNull(),
  /** Collection slugs or product keys, which never change. */
  targets: text().array().notNull().default(sql`'{}'`),
  minimum: naira("minimum").notNull().default(0),
  /** Total uses allowed. Zero means no limit. */
  usageLimit: integer("usage_limit").notNull().default(0),
  uses: integer().notNull().default(0),
  oncePerCustomer: boolean("once_per_customer").notNull().default(false),
  /** Whole days in Nigeria. The end date is included. */
  starts: date().notNull(),
  ends: date(),
  paused: boolean().notNull().default(false),
  createdAt: created(),
}, (t) => [
  uniqueIndex("discounts_name").on(t.kind, sql`upper(${t.name})`),
  check("percent_range", sql`${t.type} <> 'percent' or ${t.value} between 1 and 100`),
]);

/** Adverts around the shop. One that shows off a discount disappears when the discount stops working. */
export const banners = pgTable("banners", {
  id: id(),
  /** "bar" is the strip above every page. */
  placement: text({ enum: bannerPlacements }).notNull(),
  /** "words" is text beside an optional photo. "picture" is finished artwork, shown whole. */
  layout: text({ enum: bannerLayouts }).notNull(),
  tone: text({ enum: bannerTones }).notNull(),
  title: text().notNull(),
  text: text().notNull().default(""),
  button: text().notNull().default(""),
  /** A page of the shop, such as /shop, or a full https address. */
  link: text().notNull().default(""),
  image: text(),
  discountId: uuid("discount_id").references(() => discounts.id, { onDelete: "restrict" }),
  /** Whole days in Nigeria. The end date is included. */
  starts: date().notNull(),
  ends: date(),
  paused: boolean().notNull().default(false),
  createdAt: created(),
}, (t) => [index("banners_discount").on(t.discountId)]);

// ---- People --------------------------------------------------------------------

/** Everyone who has ordered or made an account. Guests have no password. */
export const customers = pgTable("customers", {
  id: id(),
  /** Always lower case. */
  email: text().notNull().unique(),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  phone: text().notNull().default(""),
  passwordHash: text("password_hash"),
  emailVerifiedAt: at("email_verified_at"),
  createdAt: created(),
});

export const staff = pgTable("staff", {
  id: id(),
  email: text().notNull().unique(),
  name: text().notNull(),
  role: staffRole().notNull(),
  passwordHash: text("password_hash"),
  /** Two-step sign-in. Secrets are encrypted, see lib/two-step.ts. Null until it is set up. */
  totpSecret: bytes("totp_secret"),
  /** A new authenticator app, until its first code shows that it works. */
  totpPending: bytes("totp_pending"),
  /** The last code used, so none works twice. */
  totpLastStep: integer("totp_last_step"),
  recoveryCodes: text("recovery_codes").array().notNull().default(sql`'{}'`),
  disabledAt: at("disabled_at"),
  createdAt: created(),
});

/** Only a hash of each session or link token is stored, so a leaked copy is useless. */
export const sessions = pgTable("sessions", {
  tokenHash: bytes("token_hash").primaryKey(),
  customerId: uuid("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  staffId: uuid("staff_id").references(() => staff.id, { onDelete: "cascade" }),
  /** For staff: false until they have also given a code. A session that is only half signed in opens nothing. */
  secondStep: boolean("second_step").notNull().default(false),
  createdAt: created(),
  expiresAt: at("expires_at").notNull(),
}, (t) => [
  check("one_owner", sql`num_nonnulls(${t.customerId}, ${t.staffId}) = 1`),
  index("sessions_customer").on(t.customerId), index("sessions_staff").on(t.staffId), index("sessions_expiry").on(t.expiresAt),
]);

export const linkTokens = pgTable("link_tokens", {
  tokenHash: bytes("token_hash").primaryKey(),
  purpose: text({ enum: ["verify-email", "reset-password", "staff-password"] }).notNull(),
  customerId: uuid("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  staffId: uuid("staff_id").references(() => staff.id, { onDelete: "cascade" }),
  expiresAt: at("expires_at").notNull(),
}, (t) => [index("link_tokens_customer").on(t.customerId), index("link_tokens_staff").on(t.staffId)]);

/** Failed sign-ins, kept in the database so the limit holds across all servers. */
export const signInFailures = pgTable("sign_in_failures", {
  id: bigserial({ mode: "bigint" }).primaryKey(),
  account: text().notNull(),
  at: at("at").notNull().defaultNow(),
}, (t) => [index("sign_in_failures_account").on(t.account, t.at)]);

export const favourites = pgTable("favourites", {
  customerId: uuid("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.customerId, t.productId] }), index("favourites_product").on(t.productId)]);

// ---- Orders ------------------------------------------------------------------------

export const orders = pgTable("orders", {
  id: id(),
  number: text().notNull().unique(),
  customerId: uuid("customer_id").notNull().references(() => customers.id),
  /** True when placed while signed in, so it shows in the account straight away. */
  signedIn: boolean("signed_in").notNull(),
  // The details as given for this order, so later profile changes do not rewrite it.
  email: text().notNull(),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  phone: text().notNull(),
  line1: text().notNull(),
  line2: text().notNull().default(""),
  city: text().notNull(),
  state: text().notNull(),
  deliveryMethod: text("delivery_method", { enum: ["standard", "express"] }).notNull(),
  deliveryLabel: text("delivery_label").notNull(),
  deliveryTime: text("delivery_time").notNull(),
  deliveryFee: naira("delivery_fee").notNull(),
  paymentMethod: text("payment_method", { enum: ["card", "transfer"] }).notNull(),
  paymentStatus: paymentStatus("payment_status").notNull().default("pending"),
  paidAt: at("paid_at"),
  /** When an unpaid order is cancelled. Null when staff check payment by hand. */
  paymentDueAt: at("payment_due_at"),
  status: orderStatus().notNull().default("Received"),
  subtotal: naira("subtotal").notNull(),
  discountId: uuid("discount_id").references(() => discounts.id, { onDelete: "set null" }),
  discountCode: text("discount_code"),
  discountAmount: naira("discount_amount").notNull().default(0),
  total: naira("total").notNull(),
  staffNote: text("staff_note").notNull().default(""),
  /** Set by the shopper's browser, so a double click makes one order. */
  idempotencyKey: uuid("idempotency_key").notNull().unique(),
  requestHash: text("request_hash").notNull(),
  placedAt: at("placed_at").notNull().defaultNow(),
}, (t) => [
  index("orders_placed").on(t.placedAt), index("orders_status").on(t.status, t.placedAt),
  index("orders_customer").on(t.customerId, t.placedAt), index("orders_discount").on(t.discountId),
  index("orders_payment_due").on(t.paymentDueAt).where(sql`payment_status = 'pending' and status <> 'Cancelled'`),
  check("total_adds_up", sql`${t.total} = ${t.subtotal} - ${t.discountAmount} + ${t.deliveryFee} and ${t.total} >= 0`),
]);

export const orderLines = pgTable("order_lines", {
  id: bigserial({ mode: "bigint" }).primaryKey(),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  variantId: uuid("variant_id").references(() => variants.id, { onDelete: "set null" }),
  key: text().notNull(),
  name: text().notNull(),
  color: text().notNull(),
  colorHex: text("color_hex").notNull(),
  image: text().notNull(),
  size: text().notNull(),
  quantity: integer().notNull(),
  /** What the shopper paid for one, and the usual price before any sale. */
  price: naira("price").notNull(),
  fullPrice: naira("full_price").notNull(),
  /** This line's share of the discount code, for sales reports. */
  discount: naira("discount").notNull().default(0),
  /** Whether this line is currently holding stock. */
  stockTaken: boolean("stock_taken").notNull(),
}, (t) => [index("order_lines_order").on(t.orderId), index("order_lines_variant").on(t.variantId), check("quantity_positive", sql`${t.quantity} > 0`)]);

export const orderEvents = pgTable("order_events", {
  id: bigserial({ mode: "bigint" }).primaryKey(),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  staffId: uuid("staff_id").references(() => staff.id, { onDelete: "set null" }),
  text: text().notNull(),
  at: at("at").notNull().defaultNow(),
}, (t) => [index("order_events_order").on(t.orderId)]);

export const payments = pgTable("payments", {
  id: id(),
  orderId: uuid("order_id").notNull().references(() => orders.id),
  provider: text({ enum: ["flutterwave", "manual"] }).notNull(),
  reference: text().notNull().unique(),
  amount: naira("amount").notNull(),
  status: text({ enum: ["started", "failed", "paid", "refunding", "refunded"] }).notNull().default("started"),
  /** The provider's own number and reference, known once the money has arrived. Refunds need them. */
  providerId: text("provider_id"),
  providerReference: text("provider_reference"),
  /** Our name for the latest refund. */
  refundReference: text("refund_reference"),
  /** The payment page, and when it stops working. */
  url: text("authorization_url"),
  urlExpiresAt: at("url_expires_at"),
  createdAt: created(),
}, (t) => [index("payments_order").on(t.orderId), index("payments_provider_reference").on(t.providerReference), index("payments_refunding").on(t.createdAt).where(sql`status = 'refunding'`)]);

// ---- Content and settings ------------------------------------------------------------

export type StorySection = { heading: string; body: string[] };
export const stories = pgTable("stories", {
  id: id(),
  slug: text().notNull().unique(),
  title: text().notNull(),
  kicker: text().notNull(),
  summary: text().notNull(),
  image: text().notNull(),
  alt: text().notNull(),
  secondImage: text("second_image").notNull(),
  secondAlt: text("second_alt").notNull().default(""),
  sections: jsonb().$type<StorySection[]>().notNull(),
  productKeys: text("product_keys").array().notNull().default(sql`'{}'`),
  published: boolean().notNull().default(false),
  createdAt: created(),
});

export const media = pgTable("media", {
  /** File name in storage, such as media/3f2a….webp. */
  path: text().primaryKey(),
  width: integer().notNull(),
  height: integer().notNull(),
  size: bigint({ mode: "number" }).notNull(),
  staffId: uuid("staff_id").references(() => staff.id, { onDelete: "set null" }),
  createdAt: created(),
});

/** The photos themselves, only on hosts with nowhere else to keep them. */
export const mediaFiles = pgTable("media_files", {
  path: text().primaryKey(),
  body: bytes("body").notNull(),
});

export const subscribers = pgTable("subscribers", {
  email: text().primaryKey(),
  /** Used in the confirm and unsubscribe links. */
  token: uuid().notNull().unique().default(sql`gen_random_uuid()`),
  confirmedAt: at("confirmed_at"),
  createdAt: created(),
});

export const messages = pgTable("messages", {
  id: id(),
  name: text().notNull(),
  email: text().notNull(),
  orderNumber: text("order_number").notNull().default(""),
  message: text().notNull(),
  handledAt: at("handled_at"),
  createdAt: created(),
}, (t) => [index("messages_created").on(t.createdAt)]);

/** Shoppers asking for a product in a colour it does not come in. */
export const colorRequests = pgTable("color_requests", {
  id: id(),
  productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  color: text().notNull(),
  /** The colour in lower case, so "Wine Red" and "wine red" count as one. */
  colorKey: text("color_key").notNull(),
  size: text(),
  email: text().notNull(),
  note: text().notNull().default(""),
  handledAt: at("handled_at"),
  createdAt: created(),
}, (t) => [
  // One per person, product and colour, so asking twice does not make demand look bigger.
  uniqueIndex("color_requests_once").on(t.productId, t.email, t.colorKey),
  index("color_requests_created").on(t.createdAt),
]);

export type DeliveryOption = { label: string; abuja: { fee: number; time: string }; nationwide: { fee: number; time: string } };
export type Settings = {
  supportEmail: string | null;
  /** Who hears about each purchase. With none, every owner does. */
  orderEmails: string[];
  returnsWindowDays: number;
  maxQuantityPerLine: number;
  lowStockLimit: number;
  /** Shown to shoppers who pay by transfer when no payment provider is connected. */
  bankDetails: string | null;
  delivery: { standard: DeliveryOption; express: DeliveryOption };
};
/** Always exactly one row. */
export const settings = pgTable("settings", {
  id: integer().primaryKey().default(1),
  value: jsonb().$type<Settings>().notNull(),
}, (t) => [check("one_row", sql`${t.id} = 1`)]);

// ---- Behind the scenes -----------------------------------------------------------------

/** Work to do after a change is saved, such as sending an email. Rows are deleted when done. */
export const jobs = pgTable("jobs", {
  id: bigserial({ mode: "bigint" }).primaryKey(),
  kind: text().notNull(),
  payload: jsonb().notNull(),
  runAt: at("run_at").notNull().defaultNow(),
  attempts: integer().notNull().default(0),
  lastError: text("last_error"),
  /** Set once every attempt has failed. The row stays so someone can look at it. */
  failedAt: at("failed_at"),
}, (t) => [index("jobs_due").on(t.runAt).where(sql`failed_at is null`)]);

export const auditLog = pgTable("audit_log", {
  id: bigserial({ mode: "bigint" }).primaryKey(),
  staffId: uuid("staff_id").references(() => staff.id, { onDelete: "set null" }),
  staffEmail: text("staff_email").notNull(),
  action: text().notNull(),
  target: text().notNull(),
  details: jsonb(),
  at: at("at").notNull().defaultNow(),
}, (t) => [index("audit_log_at").on(t.at)]);
