import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { readFile } from "node:fs/promises";

export const OWNER = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";
export async function database() {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated,anon;
    grant execute on function auth.uid() to authenticated,anon;
    insert into auth.users values('${OWNER}'),('${OTHER}');`);
  await db.exec(
    await readFile(new URL("../../db/supabase.sql", import.meta.url), "utf8")
  );
  const migration = await readFile(
    new URL("../../db/supabase-v2.sql", import.meta.url),
    "utf8"
  );
  await db.exec(migration);
  return { db, migration };
}
export async function login(db, userId = OWNER) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
    userId,
  ]);
  await db.exec("set role authenticated");
}
export async function rpc(db, name, args = {}) {
  const entries = Object.entries(args);
  const params = entries.map((entry) =>
    typeof entry[1] === "object" && entry[1] !== null
      ? JSON.stringify(entry[1])
      : entry[1]
  );
  const fields = entries
    .map(([key], index) => `${key} => $${index + 1}`)
    .join(",");
  const response = await db.query(
    `select public.${name}(${fields}) as data`,
    params
  );
  return response.rows[0].data;
}
export function operation(kind, args) {
  return { id: crypto.randomUUID(), kind, args };
}
