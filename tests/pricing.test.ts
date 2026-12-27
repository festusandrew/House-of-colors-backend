import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { csvRow } from "../src/lib/csv.ts";
import { priceBag, type CodeRules } from "../src/modules/discounts/pricing.ts";
import { discountStatus } from "../src/modules/discounts/service.ts";
import { isFromPaystack } from "../src/modules/payments/paystack.ts";

const code = (changes: Partial<CodeRules> = {}): CodeRules => ({ name: "CODE", type: "percent", value: 10, scope: "all", targets: [], minimum: 0, ...changes });
const line = (key: string, price: number, quantity = 1, collections: string[] = []) => ({ key, price, quantity, collections });

describe("pricing a bag", () => {
  it("adds delivery to the subtotal", () => expect(priceBag([line("a", 1000, 2)], 500, null)).toMatchObject({ subtotal: 2000, discount: 0, total: 2500 }));
  it("takes a percentage off products, never delivery", () => expect(priceBag([line("a", 1000)], 500, code())).toMatchObject({ discount: 100, total: 1400 }));
  it("shares a discount between lines without losing a naira", () => {
    const { discount, perLine } = priceBag([line("a", 333), line("b", 333), line("c", 335)], 0, code({ type: "amount", value: 100 }));
    expect(discount).toBe(100);
    expect(perLine.reduce((a, b) => a + b)).toBe(100);
  });
  it("never takes off more than the products cost", () => expect(priceBag([line("a", 1000)], 500, code({ type: "amount", value: 9000 })).total).toBe(500));
  it("only discounts what the code covers", () => {
    expect(priceBag([line("a", 1000), line("b", 1000)], 0, code({ scope: "products", targets: ["b"] })).perLine).toEqual([0, 100]);
    expect(priceBag([line("a", 1000, 1, ["x"]), line("b", 1000)], 0, code({ scope: "collections", targets: ["x"] })).perLine).toEqual([100, 0]);
    expect(priceBag([line("a", 1000)], 0, code({ scope: "products", targets: ["b"] })).problem).toMatch(/doesn’t apply/);
  });
  it("checks the minimum spend, and gives free delivery", () => {
    expect(priceBag([line("a", 1000)], 500, code({ minimum: 1001 }))).toMatchObject({ discount: 0, total: 1500, problem: expect.stringContaining("at least") });
    expect(priceBag([line("a", 1000)], 500, code({ type: "delivery", value: 0 })).total).toBe(1000);
  });
});

it("counts the last day of a discount as active", () => {
  const d = { starts: "2027-01-10", ends: "2027-01-12", paused: false };
  expect(["2027-01-09", "2027-01-10", "2027-01-12", "2027-01-13"].map((on) => discountStatus(d, on))).toEqual(["Scheduled", "Active", "Active", "Ended"]);
});

it("stops spreadsheets running text as formulas", () => expect(csvRow(["=HYPERLINK(1)", 'a "b"', -5])).toBe('"\'=HYPERLINK(1)","a ""b""","-5"\r\n'));

describe("Paystack signatures", () => {
  const body = Buffer.from('{"event":"charge.success"}');
  const sign = (secret: string, text: string) => createHmac("sha512", secret).update(text).digest("hex");
  const now = 1_800_000_000;
  const signed = (t: number, secret = "whsec_a") => ({ "paystack-signature": `t=${t},v1=old:${"0".repeat(128)},v1=key:${sign(secret, `${t}.${body.toString()}`)}` });
  it("accepts the newer header, even while secrets are being changed", () => expect(isFromPaystack(body, signed(now), "sk", "whsec_a", now)).toBe(true));
  it("refuses old, wrong or missing signatures", () => {
    expect(isFromPaystack(body, signed(now - 301), "sk", "whsec_a", now)).toBe(false);
    expect(isFromPaystack(body, signed(now, "whsec_b"), "sk", "whsec_a", now)).toBe(false);
    expect(isFromPaystack(body, {}, "sk", "whsec_a", now)).toBe(false);
  });
  it("does not fall back to the older header once a signing secret is set", () => {
    const old = { "x-paystack-signature": sign("sk", body.toString()) };
    expect(isFromPaystack(body, old, "sk")).toBe(true);
    expect(isFromPaystack(body, old, "sk", "whsec_a", now)).toBe(false);
  });
});

describe("configuration", () => {
  const live = { NODE_ENV: "production", DATABASE_URL: "postgres://x", SITE_URL: "https://a.com", PUBLIC_API_URL: "https://api.a.com", SMTP_URL: "smtps://x" };
  it("accepts a complete production setup", () => expect(loadConfig(live).PORT).toBe(4000));
  it("explains what is missing", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is required/);
    expect(() => loadConfig({ ...live, SITE_URL: "http://a.com" })).toThrow(/https/);
    expect(() => loadConfig({ ...live, SMTP_URL: "" })).toThrow(/SMTP_URL/);
  });
});
