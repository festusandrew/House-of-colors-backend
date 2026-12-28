import type { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";
import type { Config } from "../config.ts";

export type Email = { to: string | string[]; subject: string; text: string };
export type Mailer = { send(email: Email): Promise<void> };

/** Sends over the web, for hosts such as Render that block ordinary email (SMTP). See https://resend.com/docs */
export function createResend(options: { apiKey: string; from: string; baseUrl?: string }): Mailer {
  return {
    async send({ to, subject, text }) {
      const response = await fetch(`${options.baseUrl ?? "https://api.resend.com"}/emails`, {
        method: "POST",
        headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: options.from, to: [to].flat(), subject, text }),
        signal: AbortSignal.timeout(15_000),
      });
      // The job that sends it tries again later.
      if (!response.ok) throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 300)}`);
    },
  };
}

/**
 * Sends over the web, and works before the store has its own domain. Brevo then replaces a
 * sender such as you@gmail.com with one of its own, so replies are pointed back at it.
 * See https://developers.brevo.com/reference/sendtransacemail
 */
export function createBrevo(options: { apiKey: string; from: string; baseUrl?: string }): Mailer {
  const [, name, email] = /^(.*?)\s*<(.+)>$/.exec(options.from.trim()) ?? [null, "", options.from.trim()];
  const sender = { email, ...(name ? { name: name.replace(/^"|"$/g, "") } : {}) };
  return {
    async send({ to, subject, text }) {
      const response = await fetch(`${options.baseUrl ?? "https://api.brevo.com"}/v3/smtp/email`, {
        method: "POST",
        headers: { "api-key": options.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ sender, replyTo: sender, to: [to].flat().map((address) => ({ email: address })), subject, textContent: text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Brevo ${response.status}: ${(await response.text()).slice(0, 300)}`);
    },
  };
}

/** Whether emails really leave, rather than going to the log. */
export const canEmail = (config: Config) => Boolean(config.SMTP_URL || config.RESEND_API_KEY || config.BREVO_API_KEY);

export function createMailer(config: Config, log: FastifyBaseLogger): Mailer {
  if (config.SMTP_URL) {
    const transport = nodemailer.createTransport(config.SMTP_URL, { from: config.MAIL_FROM });
    return { send: async (email) => { await transport.sendMail(email); } };
  }
  if (config.RESEND_API_KEY) return createResend({ apiKey: config.RESEND_API_KEY, from: config.MAIL_FROM });
  if (config.BREVO_API_KEY) return createBrevo({ apiKey: config.BREVO_API_KEY, from: config.MAIL_FROM });
  return { send: async ({ to, subject, text }) => log.info(`Email (not sent, no email service is set)\nTo: ${[to].flat().join(", ")}\nSubject: ${subject}\n\n${text}`) };
}
