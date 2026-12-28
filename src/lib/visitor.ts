import type { FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import { sameText } from "./crypto.ts";

/**
 * The website can pass shoppers' requests on to this API, so both share one address
 * and sign-in cookies work. Those all arrive from the website's own servers, so it says
 * who each visitor is. Only a request with the shared key is believed.
 */
export function visitorIp({ WEBSITE_KEY }: Config, { headers, ip }: FastifyRequest) {
  const { "x-website-key": key, "x-visitor-ip": visitor } = headers;
  const believed = WEBSITE_KEY && typeof key === "string" && sameText(key, WEBSITE_KEY);
  return believed && typeof visitor === "string" && visitor ? visitor : ip;
}
