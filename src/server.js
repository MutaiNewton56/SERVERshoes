import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import pool from './db.js';
import { loginAdmin } from './adminAuth.js';
import adminRoutes from './adminRoutes.js';
import staffRoutes from './staffRoutes.js';
import { authRoutes, customerRoutes } from './accountRoutes.js';
import { authorizeAdminRoute, optionalCustomerAuth, requireAuth } from './authMiddleware.js';
import { adminLoginLimit, generalApiLimit, messageLimit, orderLimit } from './security.js';
import { CATEGORIES, GENDERS, OCCASIONS } from './catalog.js';
import { enqueueJob, QueueFullError } from './jobQueue.js';
import { mpesaConfigured } from './mpesa.js';
import { OrderInputError, orderAccessToken, reserveStock } from './orderService.js';
import paymentRoutes, { payOnDeliveryEnabled } from './paymentRoutes.js';
import { sellerAuthRoutes, sellerRoutes } from './sellerRoutes.js';
import marketplaceAdminRoutes from './marketplaceAdminRoutes.js';

const app = express();
const port = process.env.PORT || 5000;
if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);

const allowedOrigins = [
  'http://localhost:5173',
  process.env.CLIENT_URL,
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error('Origin is not allowed by CORS.'));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Order-Token'],
    maxAge: 600,
  })
);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use(express.json({ limit: '32kb', strict: true }));
app.use('/api', generalApiLimit);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'shoe-store-api' });
});

app.use('/api/auth', authRoutes);
app.use('/api/customers', customerRoutes);

app.post('/api/admin/login', adminLoginLimit, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email?.trim() || !password) {
      return res.status(400).json({
        message: 'Email and password are required.',
      });
    }

    const token = await loginAdmin(
      email.trim(),
      password
    );

    if (!token) {
      return res.status(401).json({
        message: 'Invalid admin credentials.',
      });
    }

    res.json({
      message: 'Admin login successful.',
      token,
    });
  } catch (error) {
    console.error('Admin login error:', error);

    res.status(500).json({
      message: 'Unable to log in right now.',
    });
  }
});

app.use('/api/sellers', sellerAuthRoutes);
app.use('/api/seller', sellerRoutes);
app.use('/api/admin/staff', requireAuth, authorizeAdminRoute, staffRoutes);
app.use('/api/admin', requireAuth, authorizeAdminRoute, marketplaceAdminRoutes, adminRoutes);
app.get('/api/admin/test', requireAuth, authorizeAdminRoute, (req, res) => {
  res.json({
    ok: true,
    message: 'Admin authentication is working.',
    admin: req.identity.email,
  });
});
app.get('/api/products', async (_req, res) => {
  try {
    // Stock shown to buyers combines Asili's own pairs with approved sellers' pairs.
    const result = await pool.query(`
      SELECT p.id, p.name, p.description, p.price, p.image, p.images, p.sizes,
             p.category, p.brand, p.gender, p.story, p.occasions,
             COALESCE(st.size_stock, '{}'::jsonb) AS size_stock,
             COALESCE(st.total, 0)::int AS stock
      FROM products p
      LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(x.size::text, x.qty) AS size_stock, SUM(x.qty) AS total
        FROM (
          SELECT ss.size, SUM(ss.quantity)::int AS qty
          FROM seller_stock ss JOIN sellers s ON s.id = ss.seller_id
          WHERE ss.product_id = p.id AND s.status = 'approved' AND ss.quantity > 0 AND ss.size = ANY(p.sizes)
          GROUP BY ss.size
        ) x
      ) st ON TRUE
      WHERE p.status = 'active' AND COALESCE(st.total, 0) > 0
      ORDER BY p.id DESC
      LIMIT 500
    `);

    res.json(result.rows.map((product) => ({
      ...product,
      sizes: [...new Set(product.sizes)].filter((size) => Number(product.size_stock[String(size)]) > 0),
    })));
  } catch (error) {
    console.error('Products error:', error);

    res.status(500).json({
      message: 'Unable to load products.',
    });
  }
});

app.get('/api/catalog', (_req, res) => {
  res.json({
    categories: CATEGORIES.map(([id, label]) => ({ id, label })),
    occasions: OCCASIONS.map(([id, label]) => ({ id, label })),
    genders: GENDERS,
  });
});

/**
 * Save contact messages
 */
app.post('/api/messages', messageLimit, async (req, res) => {
  try {
    const { name, email, message } = req.body || {};

    if (typeof name !== 'string' || !name.trim() || name.length > 150) {
      return res.status(400).json({ message: 'Name is required.' });
    }

    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.length > 255) {
      return res.status(400).json({ message: 'Email is required.' });
    }

    if (typeof message !== 'string' || !message.trim() || message.length > 10000) {
      return res.status(400).json({ message: 'Message is required.' });
    }

    const result = await pool.query(
      `
      INSERT INTO messages (name, email, message)
      VALUES ($1, $2, $3)
      RETURNING id, created_at
      `,
      [name.trim(), email.trim(), message.trim()]
    );

    res.status(201).json({
      message: 'Thanks! Your message was received.',
      id: result.rows[0].id,
      createdAt: result.rows[0].created_at,
    });
  } catch (error) {
    console.error('Message error:', error);

    res.status(500).json({
      message: 'Unable to save your message right now.',
    });
  }
});

/**
 * Create an order. Stock is reserved from Asili first, then from approved sellers.
 */
app.post('/api/orders', orderLimit, optionalCustomerAuth, async (req, res) => {
  const { items } = req.body || {};
  const customer = req.body?.customer && typeof req.body.customer === 'object' && !Array.isArray(req.body.customer)
    ? req.body.customer
    : {};
  const deliveryZoneId = Number(req.body?.deliveryZoneId);
  const paymentMethod = req.body?.paymentMethod === 'mpesa' ? 'mpesa' : 'cod';
  const idempotencyKey = req.get('Idempotency-Key')?.trim() || null;
  const idempotencyHash = idempotencyKey
    ? crypto.createHash('sha256').update(JSON.stringify({ customer, items, deliveryZoneId, paymentMethod, customerId: req.identity?.id || null })).digest('hex')
    : null;

  if (idempotencyKey && !/^[\w-]{16,128}$/.test(idempotencyKey)) {
    return res.status(400).json({ message: 'Idempotency-Key must be 16–128 letters, numbers, underscores, or hyphens.' });
  }

  if (req.identity?.type !== 'customer' && (typeof customer.name !== 'string' || !customer.name.trim())) {
    return res.status(400).json({ message: 'Customer name is required.' });
  }
  if (customer.name !== undefined && customer.name !== null && (typeof customer.name !== 'string' || customer.name.length > 160)) {
    return res.status(400).json({ message: 'Customer name is too long or invalid.' });
  }

  if (typeof customer.phone !== 'string' || !customer.phone.trim() || customer.phone.length > 40) {
    return res.status(400).json({ message: 'Phone number is required.' });
  }

  if (typeof customer.address !== 'string' || !customer.address.trim() || customer.address.length > 1000) {
    return res.status(400).json({ message: 'Address is required.' });
  }

  if (!Number.isInteger(deliveryZoneId) || deliveryZoneId <= 0) {
    return res.status(400).json({ message: 'Choose your delivery area.' });
  }
  if (paymentMethod === 'mpesa' && !mpesaConfigured()) {
    return res.status(400).json({ message: 'M-Pesa payments are not available right now. Please choose pay on delivery.' });
  }
  if (paymentMethod === 'cod' && !payOnDeliveryEnabled()) {
    return res.status(400).json({ message: 'Please pay with M-Pesa for this order.' });
  }
  if (customer.email !== undefined && customer.email !== null && customer.email !== '' && (typeof customer.email !== 'string' || customer.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email.trim()))) {
    return res.status(400).json({ message: 'Enter a valid email address.' });
  }
  const replyWithOrder = (status, message, order) => res.status(status).json({
    message,
    order: {
      id: order.id, total: order.total, subtotal: order.subtotal, deliveryFee: order.delivery_fee,
      status: order.status, paymentMethod: order.payment_method, paymentStatus: order.payment_status,
      createdAt: order.created_at, accessToken: orderAccessToken(order.id),
    },
  });
  const findExisting = (db) => db.query(
    `SELECT id, total, subtotal, delivery_fee, status, payment_method, payment_status, created_at, idempotency_hash
     FROM orders WHERE idempotency_key=$1`, [idempotencyKey]
  );

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const existingOrder = await findExisting(client);
      if (existingOrder.rowCount) {
        if (existingOrder.rows[0].idempotency_hash !== idempotencyHash) {
          await client.query('ROLLBACK');
          return res.status(409).json({ message: 'This Idempotency-Key was already used for a different order.' });
        }
        await client.query('COMMIT');
        return replyWithOrder(200, 'Order was already received.', existingOrder.rows[0]);
      }
    }

    let customerId = null;
    let customerName = customer.name?.trim() || req.identity?.name || '';
    let customerEmail = customer.email?.trim() || null;
    if (req.identity?.type === 'customer') {
      const accountResult = await client.query(
        `SELECT id, full_name, email FROM customer_accounts WHERE id=$1 AND is_active=TRUE`,
        [req.identity.id]
      );
      if (!accountResult.rowCount) throw new OrderInputError('Customer account is not available.');
      const account = accountResult.rows[0];
      if (customerEmail && customerEmail.toLowerCase() !== account.email.toLowerCase()) {
        throw new OrderInputError('Use the email address on your Asili account.');
      }
      customerId = account.id;
      customerName = account.full_name;
      customerEmail = account.email;
    }

    const zoneResult = await client.query(
      `SELECT id, name, fee FROM delivery_zones WHERE id = $1 AND is_active`, [deliveryZoneId]
    );
    const zone = zoneResult.rows[0];
    if (!zone) throw new OrderInputError('That delivery area is not available. Please choose another.');

    // Prices always come from the database, never from the browser.
    const { subtotal, lines } = await reserveStock(client, items);
    const deliveryFee = Number(zone.fee);
    const total = Math.round((subtotal + deliveryFee) * 100) / 100;

    const orderResult = await client.query(
      `
      INSERT INTO orders
        (customer_id, customer_name, email, phone, address, subtotal, delivery_fee, total,
         delivery_zone_id, delivery_zone_name, payment_method, payment_status, idempotency_key, idempotency_hash)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'unpaid', $12, $13)
      RETURNING id, total, subtotal, delivery_fee, status, payment_method, payment_status, created_at
      `,
      [
        customerId, customerName, customerEmail, customer.phone.trim(), customer.address.trim(),
        subtotal, deliveryFee, total, zone.id, zone.name, paymentMethod, idempotencyKey, idempotencyHash,
      ]
    );

    const order = orderResult.rows[0];

    for (const line of lines) {
      await client.query(
        `INSERT INTO order_items
           (order_id, product_id, size, quantity, price, seller_id, seller_price, fulfilment_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [order.id, line.productId, line.size, line.quantity, line.price, line.sellerId, line.sellerPrice,
          line.isHouse ? 'in_stock' : 'awaiting_seller']
      );
    }

    // Unpaid M-Pesa orders give their pairs back after a while so stock is not held forever.
    if (paymentMethod === 'mpesa') {
      await enqueueJob(client, 'order.expire_unpaid', { orderId: order.id },
        { delaySeconds: Math.max(5, Number(process.env.MPESA_UNPAID_ORDER_MINUTES || 30)) * 60 });
    }

    await client.query('COMMIT');

    return replyWithOrder(201, 'Order placed successfully.', order);
  } catch (error) {
    await client.query('ROLLBACK');

    if (idempotencyKey && error.code === '23505' && error.constraint === 'uq_orders_idempotency_key') {
      const existing = await findExisting(pool);
      if (existing.rowCount) {
        if (existing.rows[0].idempotency_hash !== idempotencyHash) return res.status(409).json({ message: 'This Idempotency-Key was already used for a different order.' });
        return replyWithOrder(200, 'Order was already received.', existing.rows[0]);
      }
    }

    if (error instanceof OrderInputError) return res.status(400).json({ message: error.message });
    if (error instanceof QueueFullError) return res.status(503).json({ message: 'Checkout is busy. Please try again shortly.' });
    console.error('Order database error:', error.code, error.message);
    return res.status(error.code === '40P01' ? 409 : 500).json({
      message: error.code === '40P01' ? 'Order is busy; please retry.' : 'Unable to place order right now.',
    });
  } finally {
    client.release();
  }
});

app.use('/api', paymentRoutes);

app.use((_req, res) => res.status(404).json({ message: 'API route not found.' }));
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === 'entity.too.large') return res.status(413).json({ message: 'Request body is too large.' });
  if (error.message === 'Origin is not allowed by CORS.') return res.status(403).json({ message: 'Origin is not allowed.' });
  console.error('Unhandled API error:', error.message);
  return res.status(500).json({ message: 'An unexpected server error occurred.' });
});

const server = app.listen(port, () => {
  console.log(`API running on http://localhost:${port}`);
});

server.requestTimeout = 30_000;
server.headersTimeout = 35_000;
server.keepAliveTimeout = 5_000;

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; closing HTTP server and database pool.`);
  const forceExit = setTimeout(() => process.exit(1), 10_000).unref();
  server.close(async () => {
    clearTimeout(forceExit);
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
