import { Router } from 'express';
import bcrypt from 'bcryptjs';
import pool from './db.js';
import { requireSeller } from './authMiddleware.js';
import { audit, normalizeEmail, tokenFor, validEmail, validPassword } from './accountRoutes.js';
import { cleanText, readProductBody } from './catalog.js';
import { normalizeKenyanPhone } from './mpesa.js';
import { sellerApplyLimit, sellerLoginLimit } from './security.js';
import { imageUploadHandlers } from './uploads.js';

export const sellerAuthRoutes = Router(); // /api/sellers
export const sellerRoutes = Router(); // /api/seller (signed-in sellers only)

const DUMMY_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
const sellerView = (row) => ({
  id: row.id, businessName: row.business_name, contactName: row.contact_name, email: row.email,
  phone: row.phone, pickupLocation: row.pickup_location, mpesaNumber: row.mpesa_number, status: row.status,
});

sellerAuthRoutes.post('/apply', sellerApplyLimit, async (req, res) => {
  const body = req.body || {};
  const businessName = cleanText(body.businessName, 160);
  const contactName = cleanText(body.contactName, 160);
  const email = normalizeEmail(body.email);
  const phone = normalizeKenyanPhone(body.phone);
  const pickupLocation = cleanText(body.pickupLocation, 1000);
  const mpesaNumber = body.mpesaNumber ? normalizeKenyanPhone(body.mpesaNumber) : phone;
  if (!businessName || businessName.length < 2) return res.status(400).json({ message: 'Enter your shop or business name.' });
  if (!contactName || contactName.length < 2) return res.status(400).json({ message: 'Enter the name of the contact person.' });
  if (!validEmail(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
  if (!phone) return res.status(400).json({ message: 'Enter a Kenyan phone number such as 0712 345 678.' });
  if (!mpesaNumber) return res.status(400).json({ message: 'Enter a valid M-Pesa number for payouts.' });
  if (!pickupLocation) return res.status(400).json({ message: 'Tell us where Asili can collect shoes from you.' });
  if (!validPassword(body.password)) return res.status(400).json({ message: 'Password must be 12–128 characters.' });
  try {
    const passwordHash = await bcrypt.hash(body.password, 12);
    const result = await pool.query(
      `INSERT INTO sellers (business_name, contact_name, email, phone, password_hash, pickup_location, mpesa_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [businessName, contactName, email, phone, passwordHash, pickupLocation, mpesaNumber]
    );
    await audit('seller', result.rows[0].id, 'seller.applied', 'seller', result.rows[0].id);
    res.status(201).json({ message: 'Thank you! The Asili team will review your application and email you once you can start listing stock.' });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ message: 'A seller account with that email already exists. Sign in instead.' });
    console.error('Seller application failed:', error.message);
    res.status(500).json({ message: 'Unable to send your application right now.' });
  }
});

sellerAuthRoutes.post('/login', sellerLoginLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  if (!validEmail(email) || typeof password !== 'string' || password.length > 128) return res.status(400).json({ message: 'Email and password are required.' });
  try {
    const result = await pool.query(`SELECT * FROM sellers WHERE LOWER(email) = $1 AND NOT is_house`, [email]);
    const seller = result.rows[0];
    const matches = await bcrypt.compare(password, seller?.password_hash || DUMMY_HASH);
    if (!seller || !matches) return res.status(401).json({ message: 'Invalid email or password.' });
    if (seller.status === 'pending') return res.status(403).json({ message: 'Your seller application is still being reviewed. We will email you when it is approved.' });
    if (seller.status !== 'approved') return res.status(403).json({ message: 'This seller account is not active. Please contact the Asili team.' });
    await audit('seller', seller.id, 'seller.login', 'seller', seller.id);
    res.json({ message: 'Signed in.', token: tokenFor('seller', seller), seller: sellerView(seller) });
  } catch (error) {
    console.error('Seller login failed:', error.message);
    res.status(500).json({ message: 'Unable to sign in right now.' });
  }
});

sellerRoutes.use(requireSeller);

sellerRoutes.get('/me', async (req, res) => {
  try {
    const [seller, summary] = await Promise.all([
      pool.query(`SELECT * FROM sellers WHERE id = $1`, [req.identity.id]),
      pool.query(
        `SELECT
           (SELECT COALESCE(SUM(quantity), 0)::int FROM seller_stock WHERE seller_id = $1) AS pairs_listed,
           (SELECT COUNT(DISTINCT product_id)::int FROM seller_stock WHERE seller_id = $1 AND quantity > 0) AS shoes_listed,
           (SELECT COUNT(*)::int FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.seller_id = $1 AND oi.fulfilment_status = 'awaiting_seller' AND o.status <> 'cancelled') AS to_prepare,
           (SELECT COALESCE(SUM(oi.seller_price * oi.quantity), 0) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.seller_id = $1 AND o.status = 'delivered' AND oi.seller_paid_at IS NULL) AS payout_due`,
        [req.identity.id]
      ),
    ]);
    const row = summary.rows[0];
    res.json({ seller: sellerView(seller.rows[0]), summary: {
      pairsListed: row.pairs_listed, shoesListed: row.shoes_listed, toPrepare: row.to_prepare, payoutDue: Number(row.payout_due),
    } });
  } catch (error) {
    console.error('Seller profile error:', error.message);
    res.status(500).json({ message: 'Unable to load your seller account.' });
  }
});

sellerRoutes.patch('/me', async (req, res) => {
  const phone = normalizeKenyanPhone(req.body?.phone);
  const mpesaNumber = normalizeKenyanPhone(req.body?.mpesaNumber);
  const pickupLocation = cleanText(req.body?.pickupLocation, 1000);
  if (!phone || !mpesaNumber) return res.status(400).json({ message: 'Enter valid Kenyan phone and M-Pesa numbers.' });
  if (!pickupLocation) return res.status(400).json({ message: 'Enter your pickup location.' });
  const result = await pool.query(
    `UPDATE sellers SET phone = $1, mpesa_number = $2, pickup_location = $3, updated_at = NOW() WHERE id = $4 RETURNING *`,
    [phone, mpesaNumber, pickupLocation, req.identity.id]
  );
  res.json({ message: 'Details saved.', seller: sellerView(result.rows[0]) });
});

// Shoes a seller can stock: every live shoe, plus shoes they proposed that are awaiting review.
sellerRoutes.get('/catalog', async (req, res) => {
  const search = cleanText(req.query.q, 100);
  try {
    const result = await pool.query(
      `SELECT p.id, p.name, p.brand, p.category, p.gender, p.price, p.image, p.sizes, p.status,
         COALESCE((SELECT jsonb_object_agg(ss.size::text, ss.quantity) FROM seller_stock ss
                   WHERE ss.product_id = p.id AND ss.seller_id = $1), '{}'::jsonb) AS my_stock,
         (SELECT MAX(ss.seller_price) FROM seller_stock ss WHERE ss.product_id = p.id AND ss.seller_id = $1) AS my_price
       FROM products p
       WHERE (p.status = 'active' OR (p.status = 'pending' AND p.submitted_by_seller_id = $1))
         AND ($2::text IS NULL OR CONCAT_WS(' ', p.name, p.brand, p.category, p.description) ILIKE '%' || $2 || '%')
       ORDER BY EXISTS (SELECT 1 FROM seller_stock ss WHERE ss.product_id = p.id AND ss.seller_id = $1) DESC, p.name
       LIMIT 200`,
      [req.identity.id, search]
    );
    res.json({ products: result.rows });
  } catch (error) {
    console.error('Seller catalog error:', error.message);
    res.status(500).json({ message: 'Unable to load shoes.' });
  }
});

/**
 * Sets this seller's stock for one shoe.
 * Body: { productId, sellerPrice, sizes: { "40": 3, "41": 0 } } — sellerPrice is what Asili pays per pair.
 */
sellerRoutes.put('/stock', async (req, res) => {
  const productId = Number(req.body?.productId);
  const sellerPrice = Number(req.body?.sellerPrice);
  const sizes = req.body?.sizes && typeof req.body.sizes === 'object' && !Array.isArray(req.body.sizes) ? req.body.sizes : null;
  if (!Number.isInteger(productId) || productId <= 0) return res.status(400).json({ message: 'Choose a shoe.' });
  if (!sizes || !Object.keys(sizes).length) return res.status(400).json({ message: 'Enter how many pairs you have in each size.' });
  if (!Number.isFinite(sellerPrice) || sellerPrice <= 0) return res.status(400).json({ message: 'Enter the price you want per pair.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the shoe first: checkout locks shoe then stock, so the same order avoids deadlocks.
    const found = await client.query(
      `SELECT id, name, price, sizes FROM products
       WHERE id = $1 AND (status = 'active' OR (status = 'pending' AND submitted_by_seller_id = $2)) FOR UPDATE`,
      [productId, req.identity.id]
    );
    const product = found.rows[0];
    if (!product) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Shoe not found.' }); }
    if (sellerPrice > Number(product.price)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: `Your price must not be more than the Asili selling price (KSh ${Number(product.price).toLocaleString()}).` });
    }
    for (const [sizeKey, value] of Object.entries(sizes)) {
      const size = Number(sizeKey);
      const quantity = value === '' || value === null ? 0 : Number(value);
      if (!product.sizes.includes(size)) { await client.query('ROLLBACK'); return res.status(400).json({ message: `${product.name} is not offered in size ${sizeKey}.` }); }
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100000) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Pairs per size must be a whole number (0 or more).' }); }
      await client.query(
        `INSERT INTO seller_stock (seller_id, product_id, size, quantity, seller_price) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (seller_id, product_id, size) DO UPDATE SET quantity = EXCLUDED.quantity, seller_price = EXCLUDED.seller_price, updated_at = NOW()`,
        [req.identity.id, productId, size, quantity, Math.round(sellerPrice * 100) / 100]
      );
    }
    // Keep one price per shoe for this seller.
    await client.query(`UPDATE seller_stock SET seller_price = $1 WHERE seller_id = $2 AND product_id = $3`, [Math.round(sellerPrice * 100) / 100, req.identity.id, productId]);
    await client.query('COMMIT');
    res.json({ message: `Stock saved for ${product.name}.` });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Seller stock error:', error.message);
    res.status(error.code === '40P01' ? 409 : 500).json({ message: 'Unable to save stock right now. Please try again.' });
  } finally { client.release(); }
});

// Propose a shoe that is not in the Asili catalogue yet. It goes live after Asili approves it.
sellerRoutes.post('/products', async (req, res) => {
  const { product, error } = readProductBody(req.body || {});
  if (error) return res.status(400).json({ message: error });
  try {
    const result = await pool.query(
      `INSERT INTO products (name, description, price, image, images, sizes, category, brand, gender, story, occasions, status, submitted_by_seller_id, stock)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, 0) RETURNING id, name, status`,
      [product.name, product.description, product.price, product.image, product.images, product.sizes,
        product.category, product.brand, product.gender, product.story, product.occasions, req.identity.id]
    );
    await audit('seller', req.identity.id, 'seller.product_proposed', 'product', result.rows[0].id);
    res.status(201).json({ message: 'Thanks! Asili will review this shoe. You can add your stock for it now.', product: result.rows[0] });
  } catch (err) {
    console.error('Seller product proposal error:', err.message);
    res.status(500).json({ message: 'Unable to submit this shoe right now.' });
  }
});

sellerRoutes.get('/products', async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, brand, category, gender, price, image, sizes, status, review_note, created_at
     FROM products WHERE submitted_by_seller_id = $1 ORDER BY created_at DESC LIMIT 200`, [req.identity.id]
  );
  res.json({ products: result.rows });
});

sellerRoutes.post('/upload-image', ...imageUploadHandlers('sellers'));

// Pairs Asili has sold from this seller's stock. Buyer details stay with Asili, who delivers.
sellerRoutes.get('/orders', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT oi.id, oi.order_id, oi.product_id, p.name AS product_name, p.image, oi.size, oi.quantity,
         oi.seller_price, oi.fulfilment_status, oi.seller_paid_at, o.status AS order_status, o.created_at
       FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
       WHERE oi.seller_id = $1
       ORDER BY (oi.fulfilment_status = 'awaiting_seller' AND o.status <> 'cancelled') DESC, o.created_at DESC
       LIMIT 300`, [req.identity.id]
    );
    res.json({ items: result.rows });
  } catch (error) {
    console.error('Seller orders error:', error.message);
    res.status(500).json({ message: 'Unable to load your orders.' });
  }
});

sellerRoutes.patch('/order-items/:id', async (req, res) => {
  const itemId = Number(req.params.id);
  const status = req.body?.status;
  if (!Number.isSafeInteger(itemId) || itemId <= 0) return res.status(400).json({ message: 'Invalid order item.' });
  if (!['ready_for_pickup', 'awaiting_seller'].includes(status)) return res.status(400).json({ message: 'Invalid status.' });
  const from = status === 'ready_for_pickup' ? 'awaiting_seller' : 'ready_for_pickup';
  const result = await pool.query(
    `UPDATE order_items oi SET fulfilment_status = $1, updated_at = NOW()
     FROM orders o
     WHERE oi.id = $2 AND oi.seller_id = $3 AND oi.fulfilment_status = $4 AND o.id = oi.order_id AND o.status <> 'cancelled'
     RETURNING oi.id`, [status, itemId, req.identity.id, from]
  );
  if (!result.rowCount) return res.status(409).json({ message: 'This pair can no longer be updated.' });
  res.json({ message: status === 'ready_for_pickup' ? 'Marked ready. Asili will collect it soon.' : 'Marked as not ready yet.' });
});

sellerRoutes.get('/earnings', async (req, res) => {
  const result = await pool.query(
    `SELECT
       COALESCE(SUM(oi.seller_price * oi.quantity) FILTER (WHERE o.status = 'delivered' AND oi.seller_paid_at IS NULL), 0) AS due,
       COALESCE(SUM(oi.seller_price * oi.quantity) FILTER (WHERE oi.seller_paid_at IS NOT NULL), 0) AS paid,
       COALESCE(SUM(oi.seller_price * oi.quantity) FILTER (WHERE o.status NOT IN ('delivered', 'cancelled')), 0) AS upcoming,
       COALESCE(SUM(oi.quantity) FILTER (WHERE o.status <> 'cancelled'), 0)::int AS pairs_sold
     FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.seller_id = $1`, [req.identity.id]
  );
  const row = result.rows[0];
  res.json({ due: Number(row.due), paid: Number(row.paid), upcoming: Number(row.upcoming), pairsSold: row.pairs_sold });
});
