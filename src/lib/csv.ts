/** Quotes a value, and defuses text a spreadsheet would run as a formula. */
const cell = (value: string | number) => {
  const text = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return `"${text.replaceAll('"', '""')}"`;
};
export const csvRow = (values: (string | number)[]) => `${values.map(cell).join(",")}\r\n`;
