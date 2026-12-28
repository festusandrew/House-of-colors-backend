import type { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";
import type { Config } from "../config.ts";

export type Email = { to: string; subject: string; text: string };
export type Mailer = { send(email: Email): Promise<void> };

/** Sends over the web, for hosts such as Railway that block ordinary email (SMTP). See https://resend.com/docs */
export function createResend(options: { apiKey: string; from: string; baseUrl?: string }): Mailer {
  return {
    async send({ to, subject, text }) {
      const response = await fetch(`${options.baseUrl ?? "https://api.resend.com"}/emails`, {
        method: "POST",
        headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: options.from, to: [to], subject, text }),
        signal: AbortSignal.timeout(15_000),
      });
      // The job that sends it tries again later.
      if (!response.ok) throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 300)}`);
    },
  };
}

export function createMailer(config: Config, log: FastifyBaseLogger): Mailer {
  if (config.SMTP_URL) {
    const transport = nodemailer.createTransport(config.SMTP_URL, { from: config.MAIL_FROM });
    return { send: async (email) => { await transport.sendMail(email); } };
  }
  if (config.RESEND_API_KEY) return createResend({ apiKey: config.RESEND_API_KEY, from: config.MAIL_FROM });
  return { send: async ({ to, subject, text }) => log.info(`Email (not sent, no email service is set)\nTo: ${to}\nSubject: ${subject}\n\n${text}`) };
}
