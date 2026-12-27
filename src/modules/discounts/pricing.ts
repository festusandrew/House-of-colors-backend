/**
 * Works out what a bag costs. No database and no clock, so every rule here can
 * be tested directly. Sale prices are already in each line's `price`; a code is
 * then taken off that.
 */
export type PricedLine = { key: string; quantity: number; price: number; collections: string[] };
export type CodeRules = {
  name: string; type: "percent" | "amount" | "delivery"; value: number;
  scope: "all" | "collections" | "products"; targets: string[]; minimum: number;
};

const covers = (code: CodeRules, line: PricedLine) =>
  code.scope === "all" || (code.scope === "products" ? code.targets.includes(line.key) : line.collections.some((slug) => code.targets.includes(slug)));

export function priceBag(lines: PricedLine[], deliveryFee: number, code: CodeRules | null) {
  const totals = lines.map((line) => line.price * line.quantity);
  const subtotal = totals.reduce((sum, value) => sum + value, 0);
  const perLine = lines.map(() => 0);
  let discount = 0;
  let problem: string | null = null;

  if (code) {
    const eligible = lines.map((line, i) => (covers(code, line) ? totals[i]! : 0));
    const eligibleTotal = eligible.reduce((sum, value) => sum + value, 0);
    if (subtotal < code.minimum) problem = `${code.name} needs an order of at least ₦${code.minimum.toLocaleString("en-NG")}.`;
    else if (code.type === "delivery") discount = deliveryFee;
    else if (eligibleTotal === 0) problem = `${code.name} doesn’t apply to anything in your bag.`;
    else {
      discount = code.type === "percent" ? Math.round((eligibleTotal * code.value) / 100) : Math.min(code.value, eligibleTotal);
      // Shared between lines for sales reports. The running total means no naira is lost to rounding.
      let seen = 0;
      let given = 0;
      eligible.forEach((value, i) => {
        seen += value;
        const upTo = Math.round((discount * seen) / eligibleTotal);
        perLine[i] = upTo - given;
        given = upTo;
      });
    }
  }
  return { subtotal, discount, perLine, deliveryFee, total: subtotal - discount + deliveryFee, problem };
}
