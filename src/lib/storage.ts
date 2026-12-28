import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { eq, inArray } from "drizzle-orm";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Config } from "../config.ts";
import type { Db, Executor } from "../db/client.ts";
import { media, mediaFiles } from "../db/schema.ts";
import { invalid } from "./errors.ts";

/**
 * A photo is stored either as the name of one that ships with the website, such
 * as "utility", or as the path of an uploaded one, such as "media/3f2a.webp".
 */
export type Storage = {
  put(path: string, body: Buffer): Promise<void>;
  /** Only when photos are in the database, so this API hands them out. Null when there is no such photo. */
  read?(path: string): Promise<Buffer | null>;
  /** What the website should show: the name as it is, or a full address. */
  url(ref: string): string;
  /** The reverse, for saving. Refuses addresses from anywhere else. */
  toPaths(db: Executor, refs: string[]): Promise<string[]>;
};

export function createStorage(config: Config, db: Db): Storage {
  const base = config.S3_BUCKET ? config.MEDIA_URL! : config.PUBLIC_API_URL;
  const shared: Pick<Storage, "url" | "toPaths"> = {
    url: (ref) => (ref.startsWith("media/") ? `${base}/${ref}` : ref),
    async toPaths(db, refs) {
      const paths = refs.map((ref) => (ref.startsWith(`${base}/`) ? ref.slice(base.length + 1) : ref));
      const uploads = paths.filter((path) => path.includes("/"));
      const known = uploads.length ? new Set((await db.select({ path: media.path }).from(media).where(inArray(media.path, uploads))).map((m) => m.path)) : new Set();
      if (paths.some((path) => (path.includes("/") ? !known.has(path) : !/^[a-z0-9-]{1,60}$/.test(path)))) {
        throw invalid("One of the photos can’t be found. Upload it again.", { gallery: "Upload this photo again." });
      }
      return paths;
    },
  };

  if (config.MEDIA_IN_DATABASE) {
    return {
      ...shared,
      async put(path, body) { await db.insert(mediaFiles).values({ path, body }); },
      async read(path) { return (await db.select().from(mediaFiles).where(eq(mediaFiles.path, path)))[0]?.body ?? null; },
    };
  }

  if (!config.S3_BUCKET) {
    // Paths come from our own database, but never let one point outside the folder.
    const file = (path: string) => {
      const full = resolve(config.MEDIA_DIR, path.replace(/^media\//, ""));
      if (dirname(full) !== resolve(config.MEDIA_DIR)) throw new Error("Bad photo path");
      return full;
    };
    return {
      ...shared,
      async put(path, body) { await mkdir(config.MEDIA_DIR, { recursive: true }); await writeFile(file(path), body); },
    };
  }

  const client = new S3Client({
    region: config.S3_REGION,
    ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
    credentials: { accessKeyId: config.S3_ACCESS_KEY_ID!, secretAccessKey: config.S3_SECRET_ACCESS_KEY! },
  });
  const Bucket = config.S3_BUCKET;
  return {
    ...shared,
    // Each upload has a new name, so browsers and CDNs can keep it for ever.
    async put(Key, Body) { await client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType: "image/webp", CacheControl: "public, max-age=31536000, immutable" })); },
  };
}
