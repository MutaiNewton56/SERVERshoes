export class QueueFullError extends Error {
  constructor() {
    super('The background work queue is busy. Please retry shortly.');
    this.code = 'QUEUE_FULL';
  }
}

// Durable PostgreSQL-backed queue. Workers claim rows with SKIP LOCKED so several
// worker processes can consume jobs without duplicate execution.
export async function enqueueJob(pool, jobType, payload, { delaySeconds = 0 } = {}) {
  const pending = await pool.query(
    `SELECT COUNT(*)::int AS count FROM background_jobs
     WHERE status IN ('pending', 'processing')`
  );
  if (pending.rows[0].count >= Number(process.env.MAX_BACKGROUND_JOBS || 10000)) {
    throw new QueueFullError();
  }
  const result = await pool.query(
    `INSERT INTO background_jobs(job_type, payload, available_at)
     VALUES ($1, $2::jsonb, NOW() + ($3 * INTERVAL '1 second')) RETURNING id`,
    [jobType, JSON.stringify(payload), Math.max(0, Number(delaySeconds) || 0)]
  );
  return result.rows[0].id;
}
