import type { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";
import type { Config } from "../config.ts";

export type Email = { to: string; subject: string; text: string };
export type Mailer = { send(email: Email): Promise<void> };

export function createMailer(config: Config, log: FastifyBaseLogger): Mailer {
  if (!config.SMTP_URL) {
    return { send: async ({ to, subject, text }) => log.info(`Email (not sent, SMTP_URL is empty)\nTo: ${to}\nSubject: ${subject}\n\n${text}`) };
  }
  const transport = nodemailer.createTransport(config.SMTP_URL, { from: config.MAIL_FROM });
  return { send: async (email) => { await transport.sendMail(email); } };
}
