import { pino } from "pino";

type DbError = Error & { code?: string; constraint?: string; query?: string; params?: unknown };

/**
 * What to log about an error. A failed query's own message lists every value in
 * it, such as addresses and password hashes, so only its cause is kept.
 */
export function describeError(error: unknown): { type: string; message: string; code?: string; constraint?: string; query?: string; stack?: string; cause?: unknown } {
  if (!(error instanceof Error)) return { type: typeof error, message: String(error) };
  const { code, constraint, query, params } = error as DbError;
  if (query !== undefined && params !== undefined) {
    const cause = error.cause as DbError | undefined;
    return { type: "DatabaseError", message: cause?.message ?? "A query failed", ...(cause?.code ? { code: cause.code } : {}), ...(cause?.constraint ? { constraint: cause.constraint } : {}), query, stack: (error.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)).join("\n") };
  }
  return { type: error.name, message: error.message, ...(code ? { code } : {}), ...(constraint ? { constraint } : {}), ...(error.stack ? { stack: error.stack } : {}), ...(error.cause ? { cause: describeError(error.cause) } : {}) };
}

export const createLogger = (level: string, destination?: pino.DestinationStream) =>
  pino({ level, serializers: { err: describeError }, redact: ["req.headers.cookie", "req.headers.authorization"] }, destination ?? pino.destination(1));
