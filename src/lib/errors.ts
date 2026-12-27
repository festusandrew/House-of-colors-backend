/** An error whose message is safe and useful to show to the person using the site. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  /** Messages for single form fields, by field name. */
  readonly fields: Record<string, string> | undefined;

  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export const notFound = (what: string) => new AppError(404, "not_found", `${what} not found.`);
export const conflict = (message: string, fields?: Record<string, string>) => new AppError(409, "conflict", message, fields);
export const invalid = (message: string, fields?: Record<string, string>) => new AppError(400, "invalid", message, fields);

/** The constraint a database error broke, if it was a duplicate. */
export function duplicateOf(error: unknown): string | null {
  for (let e = error; e instanceof Error; e = e.cause) {
    const { code, constraint } = e as { code?: string; constraint?: string };
    if (code === "23505") return constraint ?? "unknown";
  }
  return null;
}
