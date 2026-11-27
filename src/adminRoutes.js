import express from 'express';
import pool from './db.js';
import multer from 'multer';
import supabase from './supabase.js';
import crypto from 'crypto';
import path from 'path';
import { readProductBody } from './catalog.js';
import { releaseOrderStock } from './orderService.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image files are allowed.'));
    }

    cb(null, true);
  },
});

const PRODUCT_ADMIN_FIELDS = `
  p.id, p.name, p.description, p.price, p.image, p.images, p.sizes, p.stock,
  p.category, p.brand, p.gender, p.story, p.occasions, p.status, p.review_note, p.created_at, p.updated_at,
  p.submitted_by_seller_id, sub.business_name AS submitted_by,
  COALESCE((SELECT jsonb_object_agg(ss.size::text, ss.quantity) FROM seller_stock ss JOIN sellers hs ON hs.id = ss.seller_id
            WHERE ss.product_id = p.id AND hs.is_house), '{}'::jsonb) AS house_stock,
  COALESCE((SELECT SUM(ss.quantity)::int FROM seller_stock ss JOIN sellers os ON os.id = ss.seller_id
            WHERE ss.product_id = p.id AND NOT os.is_house AND os.status = 'approved' AND ss.size = ANY(p.sizes)), 0) AS seller_stock_total,
  COALESCE((SELECT COUNT(DISTINCT ss.seller_id)::int FROM seller_stock ss JOIN sellers os ON os.id = ss.seller_id
            WHERE ss.product_id = p.id AND NOT os.is_house AND os.status = 'approved' AND ss.quantity > 0), 0) AS seller_count`;

// Get all products, with Asili's own per-size stock and other sellers' totals
router.get('/products', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT ${PRODUCT_ADMIN_FIELDS}
      FROM products p LEFT JOIN sellers sub ON sub.id = p.submitted_by_seller_id
      ORDER BY (p.status = 'pending') DESC, p.id DESC
    `);

    res.json(result.rows);
  } catch (error) {
    console.error('Admin products error:', error);

    res.status(500).json({
      message: 'Unable to load products.',
    });
  }
});

// houseStock: { "40": 3, "41": 0, ... } — Asili Kicks' own pairs per size.
function readHouseStock(body, sizes) {
  const raw = body.houseStock && typeof body.houseStock === 'object' && !Array.isArray(body.houseStock) ? body.houseStock : {};
  const stock = {};
  for (const size of sizes) {
    const quantity = raw[String(size)] === undefined || raw[String(size)] === '' ? 0 : Number(raw[String(size)]);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100000) return null;
    stock[size] = quantity;
  }
  return stock;
}

async function saveHouseStock(client, productId, sizes, stock) {
  const house = await client.query(`SELECT id FROM sellers WHERE is_house`);
  const houseId = house.rows[0].id;
  await client.query(`DELETE FROM seller_stock WHERE seller_id = $1 AND product_id = $2 AND NOT (size = ANY($3::int[]))`, [houseId, productId, sizes]);
  for (const size of sizes) {
    await client.query(
      `INSERT INTO seller_stock (seller_id, product_id, size, quantity) VALUES ($1, $2, $3, $4)
       ON CONFLICT (seller_id, product_id, size) DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()
       WHERE seller_stock.quantity IS DISTINCT FROM EXCLUDED.quantity`,
      [houseId, productId, size, stock[size]]
    );
  }
  await client.query(`SELECT asili_refresh_product_stock(ARRAY[$1]::int[])`, [productId]);
}

async function saveProduct(req, res, productId = null) {
  const { product, error } = readProductBody(req.body || {});
  if (error) return res.status(400).json({ message: error });
  const houseStock = readHouseStock(req.body || {}, product.sizes);
  if (!houseStock) return res.status(400).json({ message: 'Stock for each size must be a whole number of pairs (0 or more).' });
  const status = ['active', 'hidden'].includes(req.body?.status) ? req.body.status : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const values = [product.name, product.description, product.price, product.image, product.images,
      product.sizes, product.category, product.brand, product.gender, product.story, product.occasions];
    let saved;
    if (productId) {
      saved = await client.query(
        `UPDATE products SET name=$1, description=$2, price=$3, image=$4, images=$5, sizes=$6,
           category=$7, brand=$8, gender=$9, story=$10, occasions=$11, status=COALESCE($12, status), updated_at=NOW()
         WHERE id=$13 RETURNING id`, [...values, status, productId]
      );
      if (!saved.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Product not found.' }); }
    } else {
      saved = await client.query(
        `INSERT INTO products (name, description, price, image, images, sizes, category, brand, gender, story, occasions, status, stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12,'active'),0) RETURNING id`, [...values, status]
      );
    }
    const id = saved.rows[0].id;
    await saveHouseStock(client, id, product.sizes, houseStock);
    await client.query('COMMIT');
    const full = await pool.query(`SELECT ${PRODUCT_ADMIN_FIELDS} FROM products p LEFT JOIN sellers sub ON sub.id = p.submitted_by_seller_id WHERE p.id = $1`, [id]);
    return res.status(productId ? 200 : 201).json({
      message: productId ? 'Product updated successfully.' : 'Product created successfully.',
      product: full.rows[0],
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Save product error:', err.message);
    return res.status(500).json({ message: 'Unable to save product.' });
  } finally {
    client.release();
  }
}

// Add product
router.post('/products', (req, res) => saveProduct(req, res));

// Update product
router.put('/products/:id', (req, res) => {
  const productId = Number(req.params.id);
  if (!Number.isInteger(productId) || productId <= 0) return res.status(400).json({ message: 'Invalid product ID.' });
  return saveProduct(req, res, productId);
});

// Delete product
router.delete('/products/:id', async (req, res) => {
  try {
    const productId = Number(req.params.id);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({
        message: 'Invalid product ID.',
      });
    }

    const result = await pool.query(
      `
      DELETE FROM products
      WHERE id = $1
      RETURNING id, name
      `,
      [productId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: 'Product not found.',
      });
    }

    res.json({
      message: 'Product deleted successfully.',
      product: result.rows[0],
    });
    } catch (error) {
    console.error('Delete product error:', error);

    if (error.code === '23503') {
      return res.status(409).json({
        message:
          'This product cannot be deleted because it is included in existing orders. You can edit it or set its stock to 0 instead.',
      });
    }

    res.status(500).json({
      message: 'Unable to delete product.',
    });
  }
});

router.get('/orders', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        o.id, o.customer_name, o.email, o.phone, o.address, o.subtotal, o.delivery_fee, o.total,
        o.delivery_zone_name, o.payment_method, o.payment_status, o.mpesa_receipt, o.paid_at,
        o.status, o.created_at, o.updated_at,
        COALESCE(
          json_agg(
            json_build_object(
              'id', oi.id,
              'product_id', oi.product_id,
              'product_name', p.name,
              'size', oi.size,
              'quantity', oi.quantity,
              'price', oi.price,
              'seller_id', oi.seller_id,
              'seller_name', s.business_name,
              'seller_is_house', COALESCE(s.is_house, TRUE),
              'seller_phone', s.phone,
              'seller_pickup', s.pickup_location,
              'seller_price', oi.seller_price,
              'fulfilment_status', oi.fulfilment_status
            )
            ORDER BY oi.id
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'
        ) AS items
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      LEFT JOIN sellers s ON s.id = oi.seller_id
      GROUP BY o.id
      ORDER BY o.created_at DESC
      LIMIT 500
    `);

    res.json(result.rows);
  } catch (error) {
    console.error('Admin orders error:', error);

    res.status(500).json({
      message: 'Unable to load orders.',
    });
  }
});

router.patch('/orders/:id/status', async (req, res) => {
  const orderId = Number(req.params.id);
  const { status } = req.body || {};
  const allowedStatuses = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];

  if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ message: 'Invalid order ID.' });
  if (!allowedStatuses.includes(status)) return res.status(400).json({ message: 'Invalid order status.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`SELECT id, status, payment_method, payment_status FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const current = found.rows[0];
    if (!current) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Order not found.' }); }
    if (current.status === 'cancelled' && status !== 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'A cancelled order cannot be reopened because its pairs went back into stock. Ask the buyer to order again.' });
    }
    if (['shipped', 'delivered'].includes(status)) {
      const waiting = await client.query(
        `SELECT COUNT(*)::int AS count FROM order_items WHERE order_id = $1 AND fulfilment_status IN ('awaiting_seller', 'ready_for_pickup')`, [orderId]
      );
      if (waiting.rows[0].count) {
        await client.query('ROLLBACK');
        return res.status(409).json({ message: 'Some pairs are still with sellers. Mark them collected before dispatching this order.' });
      }
    }

    if (status === 'cancelled') await releaseOrderStock(client, orderId);
    const result = await client.query(
      `UPDATE orders
       SET status = $1,
           payment_status = CASE WHEN $1 = 'delivered' AND payment_method = 'cod' AND payment_status <> 'paid' THEN 'paid' ELSE payment_status END,
           paid_at = CASE WHEN $1 = 'delivered' AND payment_method = 'cod' AND paid_at IS NULL THEN NOW() ELSE paid_at END,
           updated_at = NOW()
       WHERE id = $2
       RETURNING id, customer_name, email, phone, address, total, status, payment_status, created_at, updated_at`,
      [status, orderId]
    );
    await client.query(
      `INSERT INTO security_audit_log(actor_type, actor_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, 'order.status_updated', 'order', $3, $4::jsonb)`,
      [req.identity.type, req.identity.id == null ? null : String(req.identity.id), String(orderId), JSON.stringify({ from: current.status, status })]
    );
    await client.query('COMMIT');

    res.json({
      message: status === 'cancelled' ? 'Order cancelled and its pairs returned to stock.' : 'Order status updated successfully.',
      order: result.rows[0],
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update order status error:', error);
    res.status(500).json({ message: 'Unable to update order status.' });
  } finally {
    client.release();
  }
});

router.get('/messages', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        id,
        name,
        email,
        message,
        created_at
      FROM messages
      ORDER BY created_at DESC
    `);

    res.json(result.rows);
  } catch (error) {
    console.error('Admin messages error:', error);

    res.status(500).json({
      message: 'Unable to load messages.',
    });
  }
});

router.get('/customers', async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const result = await pool.query(
      `SELECT c.id, c.full_name, c.email, c.phone, c.created_at,
         COUNT(DISTINCT o.id)::int AS order_count,
         COUNT(DISTINCT v.id)::int AS view_count,
         COALESCE((SELECT SUM(o2.total) FROM orders o2 WHERE o2.customer_id=c.id AND o2.status <> 'cancelled'), 0) AS lifetime_value,
         MAX(o.created_at) AS last_order_at,
         MAX(v.viewed_at) AS last_viewed_at
       FROM customer_accounts c
       LEFT JOIN orders o ON o.customer_id = c.id
       LEFT JOIN customer_product_views v ON v.customer_id = c.id
       GROUP BY c.id
       ORDER BY c.created_at DESC
       LIMIT $1 OFFSET $2`, [limit, offset]
    );
    res.json({ customers: result.rows, page, limit });
  } catch (error) {
    console.error('Admin customer list error:', error.message);
    res.status(500).json({ message: 'Unable to load customer records.' });
  }
});

router.get('/customers/:id', async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isSafeInteger(customerId) || customerId <= 0) return res.status(400).json({ message: 'Invalid customer ID.' });
  try {
    const customerResult = await pool.query(
      `SELECT id, full_name, email, phone, created_at FROM customer_accounts WHERE id=$1`, [customerId]
    );
    if (!customerResult.rowCount) return res.status(404).json({ message: 'Customer not found.' });
    const [orders, views] = await Promise.all([
      pool.query(
        `SELECT o.id, o.total, o.status, o.created_at,
           COALESCE(json_agg(json_build_object('productId', oi.product_id, 'name', p.name,
             'size', oi.size, 'quantity', oi.quantity, 'price', oi.price) ORDER BY oi.id)
             FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
         FROM orders o LEFT JOIN order_items oi ON oi.order_id=o.id
         LEFT JOIN products p ON p.id=oi.product_id WHERE o.customer_id=$1
         GROUP BY o.id ORDER BY o.created_at DESC LIMIT 100`, [customerId]
      ),
      pool.query(
        `SELECT * FROM (
           SELECT DISTINCT ON (v.product_id) v.product_id, p.name, p.image, p.price, v.viewed_at
           FROM customer_product_views v JOIN products p ON p.id=v.product_id
           WHERE v.customer_id=$1 ORDER BY v.product_id, v.viewed_at DESC
         ) recent ORDER BY viewed_at DESC LIMIT 100`, [customerId]
      ),
    ]);
    res.json({ customer: customerResult.rows[0], orders: orders.rows, recentlyViewed: views.rows });
  } catch (error) {
    console.error('Customer detail error:', error.message);
    res.status(500).json({ message: 'Unable to load customer record.' });
  }
});

router.get('/queue', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT status, COUNT(*)::int AS count FROM background_jobs GROUP BY status`
    );
    res.json({ jobs: Object.fromEntries(result.rows.map((row) => [row.status, row.count])) });
  } catch (error) {
    console.error('Queue summary error:', error.message);
    res.status(500).json({ message: 'Unable to load queue status.' });
  }
});

router.get('/dashboard', async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM products) AS total_products,

        (SELECT COUNT(*)::int FROM orders) AS total_orders,

        (
          SELECT COUNT(*)::int
          FROM orders
          WHERE status = 'pending'
        ) AS pending_orders,

        (
          SELECT COUNT(*)::int
          FROM messages
        ) AS total_messages,

        (
          SELECT COALESCE(SUM(total), 0)
          FROM orders
          WHERE status != 'cancelled'
        ) AS total_sales,
        (SELECT COUNT(*)::int FROM sellers WHERE status = 'pending') AS pending_sellers,
        (SELECT COUNT(*)::int FROM sellers WHERE status = 'approved' AND NOT is_house) AS active_sellers,
        (SELECT COUNT(*)::int FROM products WHERE status = 'pending') AS pending_products,
        (SELECT COUNT(*)::int FROM order_items oi JOIN orders o ON o.id = oi.order_id
           WHERE oi.fulfilment_status IN ('awaiting_seller', 'ready_for_pickup') AND o.status <> 'cancelled') AS pairs_to_collect,
        (SELECT COUNT(*)::int FROM orders WHERE payment_status = 'paid' AND status = 'cancelled') AS paid_cancelled_orders
    `);

    const stats = result.rows[0];

    const recentOrdersResult = await pool.query(`
      SELECT
        id,
        customer_name,
        total,
        status,
        payment_status,
        created_at
      FROM orders
      ORDER BY created_at DESC
      LIMIT 5
    `);

    res.json({
      stats: {
        totalProducts: stats.total_products,
        totalOrders: stats.total_orders,
        pendingOrders: stats.pending_orders,
        totalMessages: stats.total_messages,
        totalSales: Number(stats.total_sales),
        pendingSellers: stats.pending_sellers,
        activeSellers: stats.active_sellers,
        pendingProducts: stats.pending_products,
        pairsToCollect: stats.pairs_to_collect,
        paidCancelledOrders: stats.paid_cancelled_orders,
      },
      recentOrders: recentOrdersResult.rows,
    });
  } catch (error) {
    console.error('Admin dashboard error:', error);

    res.status(500).json({
      message: 'Unable to load dashboard data.',
    });
  }
});

router.post('/products/upload-image', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        message: 'Please select an image.',
      });
    }

    const extension = path.extname(req.file.originalname).toLowerCase();

    const fileName = `${crypto.randomUUID()}${extension}`;
    const filePath = `products/${fileName}`;

    const { error } = await supabase.storage
      .from('product-images')
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false,
      });

    if (error) {
      console.error('Supabase image upload error:', error);

      return res.status(500).json({
        message: 'Unable to upload product image.',
      });
    }

    const { data } = supabase.storage
      .from('product-images')
      .getPublicUrl(filePath);

    res.status(201).json({
      message: 'Product image uploaded successfully.',
      url: data.publicUrl,
      path: filePath,
    });
  } catch (error) {
    console.error('Product image upload error:', error);

    res.status(500).json({
      message: 'Unable to upload product image.',
    });
  }
});

export default router;
