import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool from './db.js';
import { getSecret, requireAuth, requireCustomer } from './authMiddleware.js';
import { enqueueJob, QueueFullError } from './jobQueue.js';
import { customerLoginLimit, registerLimit, staffLoginLimit } from './security.js';

export const authRoutes = Router();
export const customerRoutes = Router();

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
const validPassword = (password) => typeof password === 'string' && password.length >= 12 && password.length <= 128;
const tokenFor = (kind, user) => jwt.sign(
  { kind, sub: String(user.id), version: Number(user.token_version || 0) },
  getSecret(), { expiresIn: kind === 'staff' ? '4h' : kind === 'seller' ? '8h' : '2h', issuer: 'asili-kicks-api', audience: `asili-${kind}` }
);
export { tokenFor, audit, normalizeEmail, validEmail, validPassword };
const audit = (actorType, actorId, action, targetType = null, targetId = null, metadata = {}) =>
  pool.query(
    `INSERT INTO security_audit_log(actor_type, actor_id, action, target_type, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [actorType, actorId == null ? null : String(actorId), action, targetType, targetId == null ? null : String(targetId), JSON.stringify(metadata)]
  );

authRoutes.post('/register', registerLimit, async (req, res) => {
  const fullName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() || null : null;
  if (fullName.length < 2 || fullName.length > 160) return res.status(400).json({ message: 'Enter your full name.' });
  if (!validEmail(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
  if (!validPassword(password)) return res.status(400).json({ message: 'Password must be 12–128 characters.' });
  if (phone && phone.length > 40) return res.status(400).json({ message: 'Phone number is too long.' });
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      `INSERT INTO customer_accounts(full_name, email, password_hash, phone)
       VALUES ($1, $2, $3, $4)
       RETURNING id, full_name, email, phone, token_version`,
      [fullName, email, passwordHash, phone]
    );
    const customer = result.rows[0];
    await audit('customer', customer.id, 'customer.registered', 'customer', customer.id);
    return res.status(201).json({ message: 'Account created.', token: tokenFor('customer', customer), customer: { id: customer.id, name: customer.full_name, email: customer.email, phone: customer.phone } });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ message: 'An account with that email already exists.' });
    console.error('Customer registration failed:', error.message);
    return res.status(500).json({ message: 'Unable to create your account right now.' });
  }
});

authRoutes.post('/login', customerLoginLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  if (!validEmail(email) || typeof password !== 'string' || password.length > 128) return res.status(400).json({ message: 'Email and password are required.' });
  try {
    const result = await pool.query(
      `SELECT id, full_name, email, phone, password_hash, is_active, token_version
       FROM customer_accounts WHERE LOWER(email) = $1`, [email]
    );
    const customer = result.rows[0];
    const matches = await bcrypt.compare(password, customer?.password_hash || '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy');
    if (!customer || !customer.is_active || !matches) return res.status(401).json({ message: 'Invalid email or password.' });
    await audit('customer', customer.id, 'customer.login', 'customer', customer.id);
    return res.json({ message: 'Signed in.', token: tokenFor('customer', customer), customer: { id: customer.id, name: customer.full_name, email: customer.email, phone: customer.phone } });
  } catch (error) {
    console.error('Customer login failed:', error.message);
    return res.status(500).json({ message: 'Unable to sign in right now.' });
  }
});

authRoutes.post('/staff/login', staffLoginLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  if (!validEmail(email) || typeof password !== 'string' || password.length > 128) return res.status(400).json({ message: 'Email and password are required.' });
  try {
    const result = await pool.query(
      `SELECT id, full_name, email, password_hash, role, department, permissions,
              is_active, force_password_change, token_version
       FROM staff_accounts WHERE LOWER(email) = $1`, [email]
    );
    const staff = result.rows[0];
    const matches = await bcrypt.compare(password, staff?.password_hash || '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy');
    if (!staff || !staff.is_active || !matches) return res.status(401).json({ message: 'Invalid email or password.' });
    await audit('staff', staff.id, 'staff.login', 'staff', staff.id);
    return res.json({ message: 'Signed in.', token: tokenFor('staff', staff), account: { id: staff.id, name: staff.full_name, email: staff.email, role: staff.role, department: staff.department, permissions: staff.permissions, forcePasswordChange: staff.force_password_change } });
  } catch (error) {
    console.error('Staff login failed:', error.message);
    return res.status(500).json({ message: 'Unable to sign in right now.' });
  }
});

authRoutes.get('/me', requireAuth, (req, res) => res.json({ account: req.identity }));

authRoutes.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!validPassword(newPassword)) return res.status(400).json({ message: 'New password must be 12–128 characters.' });
  const table = { staff: 'staff_accounts', customer: 'customer_accounts', seller: 'sellers' }[req.identity.type] || null;
  if (!table) return res.status(400).json({ message: 'The administrator password is managed by the server operator.' });
  try {
    const found = await pool.query(`SELECT password_hash FROM ${table} WHERE id = $1`, [req.identity.id]);
    if (!found.rows[0] || !(await bcrypt.compare(String(currentPassword || ''), found.rows[0].password_hash))) return res.status(401).json({ message: 'Current password is incorrect.' });
    const hash = await bcrypt.hash(newPassword, 12);
    const sql = req.identity.type === 'staff'
      ? `UPDATE staff_accounts SET password_hash=$1, token_version=token_version+1,
         force_password_change=FALSE, updated_at=NOW() WHERE id=$2 RETURNING id, token_version`
      : `UPDATE ${table} SET password_hash=$1, token_version=token_version+1,
         updated_at=NOW() WHERE id=$2 RETURNING id, token_version`;
    const result = await pool.query(sql, [hash, req.identity.id]);
    await audit(req.identity.type, req.identity.id, 'account.password_changed', req.identity.type, req.identity.id);
    return res.json({ message: 'Password changed. Please sign in again.', requiresLogin: true, tokenVersion: result.rows[0].token_version });
  } catch (error) {
    console.error('Password update failed:', error.message);
    return res.status(500).json({ message: 'Unable to update password right now.' });
  }
});

customerRoutes.get('/me', requireCustomer, async (req, res) => {
  const result = await pool.query(
    `SELECT id, full_name, email, phone, created_at FROM customer_accounts WHERE id = $1`, [req.identity.id]
  );
  res.json({ customer: result.rows[0] });
});

customerRoutes.patch('/me', requireCustomer, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() || null : null;
  if (name.length < 2 || name.length > 160) return res.status(400).json({ message: 'Enter a valid name.' });
  if (phone && phone.length > 40) return res.status(400).json({ message: 'Phone number is too long.' });
  const result = await pool.query(
    `UPDATE customer_accounts SET full_name = $1, phone = $2, updated_at = NOW()
     WHERE id = $3 RETURNING id, full_name, email, phone`, [name, phone, req.identity.id]
  );
  res.json({ customer: { id: result.rows[0].id, name: result.rows[0].full_name, email: result.rows[0].email, phone: result.rows[0].phone } });
});

customerRoutes.get('/me/orders', requireCustomer, async (req, res) => {
  const result = await pool.query(
    `SELECT o.id, o.total, o.subtotal, o.delivery_fee, o.delivery_zone_name, o.status,
       o.payment_method, o.payment_status, o.created_at, o.updated_at,
       COALESCE(json_agg(json_build_object('productId', oi.product_id, 'name', p.name,
         'size', oi.size, 'quantity', oi.quantity, 'price', oi.price) ORDER BY oi.id)
         FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
     FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN products p ON p.id = oi.product_id
     WHERE o.customer_id = $1 GROUP BY o.id ORDER BY o.created_at DESC LIMIT 100`, [req.identity.id]
  );
  res.json({ orders: result.rows });
});

customerRoutes.get('/me/views', requireCustomer, async (req, res) => {
  const result = await pool.query(
    `SELECT * FROM (
       SELECT DISTINCT ON (v.product_id) v.product_id, p.name, p.image, p.images, p.price, v.viewed_at
       FROM customer_product_views v JOIN products p ON p.id = v.product_id
       WHERE v.customer_id = $1 ORDER BY v.product_id, v.viewed_at DESC
     ) recent ORDER BY viewed_at DESC LIMIT 50`, [req.identity.id]
  );
  res.json({ views: result.rows });
});

customerRoutes.post('/me/views', requireCustomer, async (req, res) => {
  const productId = Number(req.body?.productId);
  if (!Number.isSafeInteger(productId) || productId <= 0) return res.status(400).json({ message: 'Invalid product ID.' });
  const product = await pool.query(`SELECT id FROM products WHERE id = $1 AND status = 'active'`, [productId]);
  if (!product.rowCount) return res.status(404).json({ message: 'Shoe not found.' });
  try {
    const jobId = await enqueueJob(pool, 'customer.product_viewed', { customerId: req.identity.id, productId });
    res.status(202).json({ queued: true, jobId });
  } catch (error) {
    if (error instanceof QueueFullError) return res.status(503).json({ message: error.message });
    throw error;
  }
});
