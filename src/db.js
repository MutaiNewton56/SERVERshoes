import 'dotenv/config';
import fs from 'node:fs';
import pg from "pg";

const { Pool } = pg;
const sslCa = process.env.DATABASE_SSL_CA
  ? fs.readFileSync(process.env.DATABASE_SSL_CA, 'utf8')
  : undefined;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Math.min(30, Math.max(2, Number(process.env.DB_POOL_MAX || 10))),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 10_000,
  query_timeout: 12_000,
  ssl: process.env.DATABASE_SSL === 'false'
    ? undefined
    : { rejectUnauthorized: true, ...(sslCa ? { ca: sslCa } : {}) },
});

pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL error:", err);
});

export default pool;
