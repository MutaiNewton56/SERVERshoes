import 'dotenv/config';
import pool from './db.js';
import { releaseOrderStock } from './orderService.js';

let stopping = false;
let lastPrune = 0;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function claimJob() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`
      WITH candidate AS (
        SELECT id FROM background_jobs
        WHERE (status = 'pending' AND available_at <= NOW())
           OR (status = 'processing' AND locked_at < NOW() - INTERVAL '5 minutes')
        ORDER BY available_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE background_jobs AS job
      SET status = 'processing', locked_at = NOW(), attempts = attempts + 1
      FROM candidate WHERE job.id = candidate.id
      RETURNING job.id, job.job_type, job.payload, job.attempts
    `);
    await client.query('COMMIT');
    return result.rows[0] || null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

async function handleJob(job) {
  if (job.job_type === 'customer.product_viewed') {
    const customerId = Number(job.payload.customerId);
    const productId = Number(job.payload.productId);
    if (!Number.isSafeInteger(customerId) || !Number.isSafeInteger(productId)) throw new Error('Invalid product view job payload.');
    await pool.query(
      `INSERT INTO customer_product_views(customer_id, product_id, job_id)
       VALUES ($1, $2, $3) ON CONFLICT (job_id) WHERE job_id IS NOT NULL DO NOTHING`,
      [customerId, productId, job.id]
    );
    return;
  }
  if (job.job_type === 'order.expire_unpaid') {
    // An M-Pesa order that was never paid gives its pairs back to the sellers' stock.
    const orderId = Number(job.payload.orderId);
    if (!Number.isSafeInteger(orderId)) throw new Error('Invalid unpaid order job payload.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT id FROM orders WHERE id = $1 AND status = 'pending' AND payment_method = 'mpesa'
           AND payment_status IN ('unpaid', 'failed', 'pending') FOR UPDATE`, [orderId]
      );
      if (found.rowCount) {
        // Do not cancel while a prompt is still open on the buyer's phone; try again shortly.
        const open = await client.query(
          `SELECT 1 FROM mpesa_payments WHERE order_id = $1 AND status = 'pending' AND created_at > NOW() - INTERVAL '3 minutes'`, [orderId]
        );
        if (open.rowCount) throw new Error('M-Pesa prompt still open; will retry.');
        await releaseOrderStock(client, orderId);
        await client.query(`UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [orderId]);
        await client.query(
          `INSERT INTO security_audit_log(actor_type, action, target_type, target_id, metadata)
           VALUES ('system', 'order.expired_unpaid', 'order', $1, '{}'::jsonb)`, [String(orderId)]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    return;
  }
  throw new Error(`Unsupported background job type: ${job.job_type}`);
}

async function processJob(job) {
  try {
    await handleJob(job);
    await pool.query(
      `UPDATE background_jobs SET status='done', completed_at=NOW(), locked_at=NULL, last_error=NULL WHERE id=$1`,
      [job.id]
    );
  } catch (error) {
    const retry = Number(job.attempts) < 5;
    const backoffSeconds = Math.min(300, 2 ** Number(job.attempts));
    await pool.query(
      `UPDATE background_jobs SET status=$1, locked_at=NULL, last_error=$2,
       available_at=NOW() + ($3 * INTERVAL '1 second') WHERE id=$4`,
      [retry ? 'pending' : 'failed', String(error.message || error).slice(0, 1000), backoffSeconds, job.id]
    );
    console.error(`Background job ${job.id} (${job.job_type}) failed:`, error.message);
  }
}

async function workerLoop() {
  while (!stopping) {
    try {
      if (Date.now() - lastPrune > 60 * 60 * 1000) {
        await pool.query(`DELETE FROM background_jobs WHERE
          (status='done' AND completed_at < NOW() - INTERVAL '30 days') OR
          (status='failed' AND created_at < NOW() - INTERVAL '90 days')`);
        lastPrune = Date.now();
      }
      const job = await claimJob();
      if (job) await processJob(job);
      else await delay(500);
    } catch (error) {
      console.error('Queue worker error:', error.message);
      await delay(1500);
    }
  }
}

process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
console.log('Asili background worker started (concurrency 1).');
workerLoop().finally(() => pool.end());
