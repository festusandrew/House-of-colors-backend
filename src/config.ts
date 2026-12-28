import { z } from "zod";

const flag = (fallback: boolean) => z.enum(["true", "false"]).default(fallback ? "true" : "false").transform((v) => v === "true");
const origin = z.url({ protocol: /^https?$/ }).transform((value) => value.replace(/\/$/, ""));

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().default(4000),
    DATABASE_URL: z.string({ error: "DATABASE_URL is required. Locally, run `pnpm dev`, which starts a database for you." }).trim().regex(/^postgres(ql)?:\/\//, "must start with postgresql:// and have nothing before it"),
    MOVE_FROM_DATABASE_URL: z.string().optional(),
    DB_SLEEPS: flag(false),
    DB_POOL_MAX: z.coerce.number().int().positive().default(10),
    SITE_URL: origin.default("http://localhost:3000"),
    PUBLIC_API_URL: origin.default("http://localhost:4000"),
    CORS_ORIGINS: z.string().default("").transform((v) => v.split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean)),
    TRUST_PROXY: z.string().optional(),
    WEBSITE_KEY: z.string().min(32, "must be at least 32 characters").optional(),
    SECRETS_KEY: z.string().min(32, "must be at least 32 characters").optional(),
    FLUTTERWAVE_SECRET_KEY: z.string().startsWith("FLWSECK", "must be the secret key, which starts with FLWSECK").optional(),
    FLUTTERWAVE_SECRET_HASH: z.string().min(16, "must be at least 16 characters").optional(),
    PAYMENT_WINDOW_MINUTES: z.coerce.number().int().min(15).default(60),
    SMTP_URL: z.string().optional(),
    RESEND_API_KEY: z.string().startsWith("re_").optional(),
    BREVO_API_KEY: z.string().trim().startsWith("xkeysib-", "must be an API key, which starts with xkeysib-").optional(),
    EMAIL_TO_LOG: flag(false),
    MAIL_FROM: z.string().default("House of Colors <orders@example.com>"),
    S3_BUCKET: z.string().optional(),
    S3_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().default("auto"),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    MEDIA_URL: origin.optional(),
    MEDIA_IN_DATABASE: flag(false),
    MEDIA_DIR: z.string().default(".data/media"),
    RUN_JOBS: flag(true),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  })
  .superRefine((env, ctx) => {
    const need = (ok: unknown, message: string) => { if (!ok) ctx.addIssue({ code: "custom", message }); };
    if (env.S3_BUCKET) need(env.MEDIA_URL && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY, "S3_BUCKET also needs MEDIA_URL, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.");
    need(!env.S3_BUCKET || !env.MEDIA_IN_DATABASE, "Set either S3_BUCKET or MEDIA_IN_DATABASE, not both.");
    if (env.NODE_ENV !== "production") return;
    need(env.SITE_URL.startsWith("https://") && env.PUBLIC_API_URL.startsWith("https://"), "SITE_URL and PUBLIC_API_URL must use https in production.");
    need(env.SECRETS_KEY, "SECRETS_KEY is required in production. It protects the codes staff sign in with. Use random text of 32 or more characters, and keep it the same.");
    need(!env.FLUTTERWAVE_SECRET_KEY || env.FLUTTERWAVE_SECRET_HASH, "FLUTTERWAVE_SECRET_KEY also needs FLUTTERWAVE_SECRET_HASH in production, or payment webhooks are refused.");
    need(env.SMTP_URL || env.RESEND_API_KEY || env.BREVO_API_KEY || env.EMAIL_TO_LOG, "SMTP_URL, RESEND_API_KEY or BREVO_API_KEY is required in production, or nobody receives order emails or password resets. On a test site, EMAIL_TO_LOG=true prints emails in the log.");
    need(!env.BREVO_API_KEY || !env.MAIL_FROM.includes("@example.com"), "BREVO_API_KEY also needs MAIL_FROM, the sender you confirmed in Brevo, such as House of Colors <you@gmail.com>.");
    need(!env.EMAIL_TO_LOG || env.SMTP_URL || env.RESEND_API_KEY || env.BREVO_API_KEY || !env.FLUTTERWAVE_SECRET_KEY || env.FLUTTERWAVE_SECRET_KEY.startsWith("FLWSECK_TEST"), "EMAIL_TO_LOG is only for test sites. Set up email before taking real payments.");
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // An empty line in .env means "not set".
  const given = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  // Render tells each service its own address.
  const result = schema.safeParse({ PUBLIC_API_URL: given.RENDER_EXTERNAL_URL, ...given });
  if (result.success) return result.data;
  throw new Error(`Configuration problem:\n${result.error.issues.map((i) => `- ${i.path.join(".")} ${i.message}`.replace("-  ", "- ")).join("\n")}`);
}
