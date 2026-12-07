import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

// Throwaway database built from the real migration; dropped afterwards.
const ROOT = path.resolve(__dirname, "../../..");

export default async function setup(): Promise<() => Promise<void>> {
  if (!process.env.DATABASE_URL) {
    try {
      process.loadEnvFile(path.join(ROOT, ".env"));
    } catch {
      /* no .env */
    }
  }
  const base = process.env.DATABASE_URL ?? "postgresql://forefi:forefi@localhost:5442/forefi";
  const name = `forefi_admin_test_${randomBytes(4).toString("hex")}`;

  const admin = new Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(base);
  url.pathname = `/${name}`;
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  try {
    for (const f of ["0001_init.sql", "0002_api_prefs.sql", "0003_sources_rounds.sql"]) {
      await db.query(readFileSync(path.join(ROOT, "infra/supabase/migrations", f), "utf8"));
    }
  } finally {
    await db.end();
  }

  process.env.DATABASE_URL = url.toString();
  process.env.ADMIN_PASSWORD = "test-password";

  return async () => {
    const c = new Client({ connectionString: base });
    await c.connect();
    await c.query(`drop database if exists ${name} with (force)`);
    await c.end();
  };
}
