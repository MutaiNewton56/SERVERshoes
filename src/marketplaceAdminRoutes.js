import { Router } from 'express';
import pool from './db.js';
import { cleanText } from './catalog.js';

// Mounted at /api/admin after requireAuth + authorizeAdminRoute (see permissionForRoute).
const router = Router();
const audit = (db, req, action, targetType, targetId, metadata = {}) => db.query(
  `INSERT INTO security_audit_log(actor_type, actor_id, action, target_type, target_id, metadata)
   VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
  [req.identity.type, req.identity.id == null ? null : String(req.identity.id), action, targetType, String(targetId), JSON.stringify(metadata)]
);
const positiveId = (value) => { const id = Number(value); return Number.isSafeInteger(id) && id > 0 ? id : null; };

// ---------------------------------------------------------------------------
// Sellers
// ---------------------------------------------------------------------------
router.get('/sellers', async (req, res) => {
  const status = ['pending', 'approved', 'suspended', 'rejected'].includes(req.query.status) ? req.query.status : null;
  try {
    const result = await pool.query(
      `SELECT s.id, s.business_name, s.contact_name, s.email, s.phone, s.pickup_location, s.mpesa_number,
         s.status, s.is_house, s.admin_notes, s.approved_at, s.created_at,
         COALESCE(st.pairs, 0)::int AS pairs_listed, COALESCE(st.shoes, 0)::int AS shoes_listed,
         COALESCE(oi.to_collect, 0)::int AS pairs_to_collect, COALESCE(oi.due, 0) AS payout_due,
         COALESCE(oi.sold, 0)::int AS pairs_sold
       FROM sellers s
       LEFT JOIN LATERAL (SELECT SUM(quantity) AS pairs, COUNT(DISTINCT product_id) FILTER (WHERE quantity > 0) AS shoes
                          FROM seller_stock WHERE seller_id = s.id) st ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE i.fulfilment_status IN ('awaiting_seller', 'ready_for_pickup') AND o.status <> 'cancelled') AS to_collect,
                SUM(i.seller_price * i.quantity) FILTER (WHERE o.status = 'delivered' AND i.seller_paid_at IS NULL) AS due,
                SUM(i.quantity) FILTER (WHERE o.status <> 'cancelled') AS sold
         FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.seller_id = s.id) oi ON TRUE
       WHERE ($1::text IS NULL OR s.status = $1)
       ORDER BY s.is_house DESC, (s.status = 'pending') DESC, s.created_at DESC
       LIMIT 500`, [status]
    );
    res.json({ sellers: result.rows.map((row) => ({ ...row, payout_due: Number(row.payout_due) })) });
  } catch (error) {
    console.error('Admin sellers error:', error.message);
    res.status(500).json({ message: 'Unable to load sellers.' });
  }
});

router.get('/sellers/:id/stock', async (req, res) => {
  const sellerId = positiveId(req.params.id);
  if (!sellerId) return res.status(400).json({ message: 'Invalid seller.' });
  const result = await pool.query(
    `SELECT p.id AS product_id, p.name, p.price, p.status AS product_status, MAX(ss.seller_price) AS seller_price,
       jsonb_object_agg(ss.size::text, ss.quantity ORDER BY ss.size) AS sizes, SUM(ss.quantity)::int AS pairs
     FROM seller_stock ss JOIN products p ON p.id = ss.product_id
     WHERE ss.seller_id = $1 GROUP BY p.id ORDER BY p.name`, [sellerId]
  );
  res.json({ stock: result.rows });
});

router.patch('/sellers/:id', async (req, res) => {
  const sellerId = positiveId(req.params.id);
  const status = req.body?.status;
  if (!sellerId) return res.status(400).json({ message: 'Invalid seller.' });
  if (status !== undefined && !['approved', 'suspended', 'rejected', 'pending'].includes(status)) return res.status(400).json({ message: 'Invalid seller status.' });
  const adminNotes = req.body?.adminNotes === undefined ? undefined : cleanText(req.body.adminNotes, 2000);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`SELECT id, status, is_house FROM sellers WHERE id = $1 FOR UPDATE`, [sellerId]);
    const seller = found.rows[0];
    if (!seller) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Seller not found.' }); }
    if (seller.is_house && status && status !== 'approved') { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Asili Kicks’ own stock cannot be suspended.' }); }
    const nextStatus = status || seller.status;
    const result = await client.query(
      `UPDATE sellers SET status = $1,
         admin_notes = CASE WHEN $2::boolean THEN $3 ELSE admin_notes END,
         approved_at = CASE WHEN $1 = 'approved' AND approved_at IS NULL THEN NOW() ELSE approved_at END,
         token_version = CASE WHEN $1 <> 'approved' AND status = 'approved' THEN token_version + 1 ELSE token_version END,
         updated_at = NOW()
       WHERE id = $4 RETURNING id, business_name, status`,
      [nextStatus, adminNotes !== undefined, adminNotes ?? null, sellerId]
    );
    if (nextStatus !== seller.status) {
      // Approving or suspending a seller changes which pairs buyers can order.
      await client.query(
        `SELECT asili_refresh_product_stock(ARRAY(SELECT DISTINCT product_id FROM seller_stock WHERE seller_id = $1))`, [sellerId]
      );
    }
    await audit(client, req, 'seller.updated', 'seller', sellerId, { from: seller.status, status: nextStatus });
    await client.query('COMMIT');
    const verb = { approved: 'approved', suspended: 'suspended', rejected: 'rejected', pending: 'moved back to review' }[nextStatus];
    res.json({ message: `${result.rows[0].business_name} ${verb}.`, seller: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update seller error:', error.message);
    res.status(500).json({ message: 'Unable to update this seller.' });
  } finally { client.release(); }
});

// Marks everything currently owed to a seller (delivered, unpaid pairs) as paid out.
router.post('/sellers/:id/payouts', async (req, res) => {
  const sellerId = positiveId(req.params.id);
  if (!sellerId) return res.status(400).json({ message: 'Invalid seller.' });
  const reference = cleanText(req.body?.reference, 80);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE order_items oi SET seller_paid_at = NOW(), updated_at = NOW()
       FROM orders o
       WHERE oi.order_id = o.id AND oi.seller_id = $1 AND o.status = 'delivered' AND oi.seller_paid_at IS NULL
         AND oi.seller_price IS NOT NULL
       RETURNING oi.seller_price * oi.quantity AS amount`, [sellerId]
    );
    const amount = result.rows.reduce((total, row) => total + Number(row.amount), 0);
    if (!result.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ message: 'Nothing is owed to this seller right now.' }); }
    await audit(client, req, 'seller.payout_recorded', 'seller', sellerId, { amount, pairs: result.rowCount, reference });
    await client.query('COMMIT');
    res.json({ message: `Recorded a payout of KSh ${amount.toLocaleString()}.`, amount });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Seller payout error:', error.message);
    res.status(500).json({ message: 'Unable to record the payout.' });
  } finally { client.release(); }
});

// ---------------------------------------------------------------------------
// Collecting pairs from sellers
// ---------------------------------------------------------------------------
router.patch('/order-items/:id/fulfilment', async (req, res) => {
  const itemId = positiveId(req.params.id);
  const status = req.body?.status;
  if (!itemId) return res.status(400).json({ message: 'Invalid order item.' });
  if (!['awaiting_seller', 'ready_for_pickup', 'collected'].includes(status)) return res.status(400).json({ message: 'Invalid fulfilment status.' });
  const result = await pool.query(
    `UPDATE order_items oi SET fulfilment_status = $1, updated_at = NOW()
     FROM orders o, sellers s
     WHERE oi.id = $2 AND o.id = oi.order_id AND s.id = oi.seller_id AND NOT s.is_house
       AND o.status <> 'cancelled' AND oi.fulfilment_status <> 'cancelled'
     RETURNING oi.id, oi.order_id`, [status, itemId]
  );
  if (!result.rowCount) return res.status(409).json({ message: 'This pair cannot be updated (it may be Asili stock or a cancelled order).' });
  await audit(pool, req, 'order_item.fulfilment_updated', 'order_item', itemId, { status });
  res.json({ message: status === 'collected' ? 'Pair marked as collected from the seller.' : 'Pair updated.' });
});

// ---------------------------------------------------------------------------
// Delivery zones
// ---------------------------------------------------------------------------
function readZone(body = {}) {
  const name = cleanText(body.name, 120);
  const fee = Number(body.fee);
  if (!name) return { error: 'Zone name is required.' };
  if (!Number.isFinite(fee) || fee < 0 || fee > 1_000_000) return { error: 'Delivery fee must be 0 or more.' };
  const sortOrder = Number.isInteger(Number(body.sortOrder)) ? Number(body.sortOrder) : 0;
  return { zone: { name, fee: Math.round(fee * 100) / 100, description: cleanText(body.description, 500), eta: cleanText(body.eta, 80), isActive: body.isActive !== false, sortOrder } };
}

router.get('/delivery-zones', async (_req, res) => {
  const result = await pool.query(`SELECT * FROM delivery_zones ORDER BY sort_order, name`);
  res.json({ zones: result.rows.map((zone) => ({ ...zone, fee: Number(zone.fee) })) });
});

router.post('/delivery-zones', async (req, res) => {
  const { zone, error } = readZone(req.body);
  if (error) return res.status(400).json({ message: error });
  try {
    const result = await pool.query(
      `INSERT INTO delivery_zones (name, description, fee, eta, is_active, sort_order) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [zone.name, zone.description, zone.fee, zone.eta, zone.isActive, zone.sortOrder]
    );
    await audit(pool, req, 'delivery_zone.created', 'delivery_zone', result.rows[0].id, zone);
    res.status(201).json({ message: 'Delivery zone added.', zone: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ message: 'A zone with that name already exists.' });
    throw err;
  }
});

router.put('/delivery-zones/:id', async (req, res) => {
  const zoneId = positiveId(req.params.id);
  if (!zoneId) return res.status(400).json({ message: 'Invalid zone.' });
  const { zone, error } = readZone(req.body);
  if (error) return res.status(400).json({ message: error });
  try {
    const result = await pool.query(
      `UPDATE delivery_zones SET name=$1, description=$2, fee=$3, eta=$4, is_active=$5, sort_order=$6, updated_at=NOW()
       WHERE id=$7 RETURNING *`, [zone.name, zone.description, zone.fee, zone.eta, zone.isActive, zone.sortOrder, zoneId]
    );
    if (!result.rowCount) return res.status(404).json({ message: 'Zone not found.' });
    await audit(pool, req, 'delivery_zone.updated', 'delivery_zone', zoneId, zone);
    res.json({ message: 'Delivery zone saved.', zone: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ message: 'A zone with that name already exists.' });
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Reviewing shoes proposed by sellers
// ---------------------------------------------------------------------------
router.patch('/products/:id/review', async (req, res) => {
  const productId = positiveId(req.params.id);
  const status = req.body?.status;
  if (!productId) return res.status(400).json({ message: 'Invalid product.' });
  if (!['active', 'rejected', 'hidden'].includes(status)) return res.status(400).json({ message: 'Choose approve, reject or hide.' });
  const note = cleanText(req.body?.note, 1000);
  const result = await pool.query(
    `UPDATE products SET status = $1, review_note = $2, updated_at = NOW() WHERE id = $3 RETURNING id, name, status`,
    [status, note, productId]
  );
  if (!result.rowCount) return res.status(404).json({ message: 'Product not found.' });
  await audit(pool, req, 'product.reviewed', 'product', productId, { status, note });
  const verb = { active: 'is now live in the store', rejected: 'was rejected', hidden: 'is hidden from the store' }[status];
  res.json({ message: `${result.rows[0].name} ${verb}.`, product: result.rows[0] });
});

export default router;
