import pg from "pg";
import { direct } from "./client.ts";

type Table = { name: string; columns: { name: string; type: string }[]; heavy: boolean };
const id = (name: string) => pg.escapeIdentifier(name);

/** Every table, with those that others refer to first. */
async function tablesOf(client: pg.Client): Promise<Table[]> {
  const { rows } = await client.query<{ name: string; needs: string[]; columns: Table["columns"] }>(`
    select c.relname as name,
      array(select distinct f.confrelid::regclass::text from pg_constraint f where f.conrelid = c.oid and f.contype = 'f' and f.confrelid <> c.oid) as needs,
      (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) order by a.attnum)
        from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`);
  const sorted: Table[] = [];
  while (sorted.length < rows.length) {
    const ready = rows.filter((r) => !sorted.some((s) => s.name === r.name) && r.needs.every((n) => sorted.some((s) => s.name === n)));
    if (!ready.length) throw new Error("Some tables refer to each other in a circle, so they can't be copied in order.");
    sorted.push(...ready.map(({ name, columns }) => ({ name, columns, heavy: columns.some((c) => c.type === "bytea") })));
  }
  return sorted;
}

/** Tells apart any two versions of a table's contents, however the rows are ordered. */
async function fingerprint(client: pg.Client, { name, columns }: Table) {
  const row = `md5(row(${columns.map((c) => id(c.name)).join(", ")})::text)`;
  const { rows: [r] } = await client.query<{ rows: number; sum: string }>(`select count(*)::int as rows, md5(coalesce(string_agg(h, '' order by h collate "C"), '')) as sum from (select ${row} as h from ${id(name)}) t`);
  return r!;
}

const versions = async (client: pg.Client) => JSON.stringify((await client.query("select hash from drizzle.__drizzle_migrations order by id")).rows);

/**
 * Fills a new, empty database from the old one, once. Both must have the same tables.
 *
 * Everything arrives in one transaction and is compared before it is kept, so a
 * failure leaves the new database empty and ready for another try. The old one is
 * only read. It refuses changes until `release` is called, so a version of the
 * server that still uses it can't take an order that would be left behind.
 *
 * Returns null, without reaching the old database, when the new one is already in use.
 */
export async function moveDatabase(fromUrl: string, toUrl: string) {
  const to = new pg.Client({ connectionString: direct(toUrl) });
  const from = new pg.Client({ connectionString: direct(fromUrl), connectionTimeoutMillis: 30_000 });
  for (const client of [to, from]) client.on("error", (error) => console.error("Database connection lost:", error.message));
  const release = () => from.end().catch(() => {});
  let done = false;
  await to.connect();
  try {
    await to.query("begin");
    await to.query("select pg_advisory_xact_lock(4815162345)");
    const tables = await tablesOf(to);
    for (const table of tables) if ((await to.query(`select 1 from ${id(table.name)} limit 1`)).rowCount) return null;

    await from.connect();
    // Repeatable read, so every table is seen as it was at one moment.
    await from.query("begin isolation level repeatable read");
    await from.query("set local lock_timeout = '30s'");
    if (await versions(from) !== await versions(to)) throw new Error("The old database has different tables. Update it to this version first.");
    await from.query(`lock table ${tables.map((t) => id(t.name)).join(", ")} in exclusive mode`);

    const counts: Record<string, number> = {};
    for (const table of tables) {
      const names = table.columns.map((c) => id(c.name)).join(", ");
      await from.query(`declare rows no scroll cursor for select ${table.columns.map((c) => `${id(c.name)}::text`).join(", ")} from ${id(table.name)}`);
      for (;;) {
        // As text, because Postgres reads back exactly what it wrote. Photos go one at a time to save memory.
        const { rows } = await from.query<(string | null)[]>({ text: `fetch ${table.heavy ? 1 : 200} from rows`, rowMode: "array" });
        if (!rows.length) break;
        const values = rows.map((_, r) => `(${table.columns.map((c, i) => `$${r * table.columns.length + i + 1}::text::${c.type}`).join(", ")})`).join(", ");
        await to.query(`insert into ${id(table.name)} (${names}) values ${values}`, rows.flat());
      }
      await from.query("close rows");
      const [old, copy] = [await fingerprint(from, table), await fingerprint(to, table)];
      if (old.rows !== copy.rows || old.sum !== copy.sum) throw new Error(`"${table.name}" didn't arrive intact, so nothing was kept.`);
      counts[table.name] = copy.rows;
    }
    // Numbering carries on where it was.
    const { rows: sequences } = await from.query<{ name: string; last: string | null }>("select sequencename as name, last_value::text as last from pg_sequences where schemaname = 'public'");
    for (const { name, last } of sequences) if (last) await to.query("select setval($1::regclass, $2::bigint)", [`public.${id(name)}`, last]);
    await to.query("commit");
    done = true;
    return { counts, release };
  } finally {
    // Closing without a commit undoes everything.
    await to.end();
    if (!done) await release();
  }
}
