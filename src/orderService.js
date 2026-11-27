import crypto from 'node:crypto';
import { getSecret } from './authMiddleware.js';

export class OrderInputError extends Error {}

/** Unguessable per-order token so guest buyers can pay for and follow their own order. */
export function orderAccessToken(orderId) {
  return crypto.createHmac('sha256', getSecret()).update(`asili-order:${orderId}`).digest('base64url').slice(0, 43);
}

export function hasOrderAccess(req, order) {
  if (req.identity?.type === 'customer' && order.customer_id && Number(order.customer_id) === Number(req.identity.id)) return true;
  const supplied = Buffer.from(String(req.get('X-Order-Token') || ''));
  const expected = Buffer.from(orderAccessToken(order.id));
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

/**
 * Validates and merges cart lines, then reserves stock inside the caller's transaction.
 * Asili Kicks' own stock is used first; when it runs out, approved sellers' stock is used,
 * cheapest seller price first, then longest-listed first.
 * Returns { subtotal, lines: [{ productId, size, quantity, price, sellerId, sellerPrice, isHouse }] }.
 */
export async function reserveStock(client, items) {
  if (!Array.isArray(items) || items.length === 0) throw new OrderInputError('Order must contain at least one item.');
  if (items.length > 30) throw new OrderInputError('An order can contain up to 30 line items.');

  const merged = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new OrderInputError('Each order item must be an object.');
    const productId = Number(item.productId);
    const size = Number(item.size);
    const quantity = Number(item.quantity);
    if (!Number.isInteger(productId) || productId <= 0) throw new OrderInputError('Invalid product ID.');
    if (!Number.isInteger(size)) throw new OrderInputError('Invalid shoe size.');
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 50) throw new OrderInputError('Invalid quantity.');
    const key = `${productId}:${size}`;
    merged.set(key, { productId, size, quantity: (merged.get(key)?.quantity || 0) + quantity });
  }

  // A fixed lock order (product, then size) prevents deadlocks between concurrent checkouts.
  const wanted = [...merged.values()].sort((a, b) => a.productId - b.productId || a.size - b.size);
  const lines = [];
  let subtotal = 0;
  for (const want of wanted) {
    const productResult = await client.query(
      `SELECT id, name, price, sizes FROM products WHERE id = $1 AND status = 'active' FOR UPDATE`,
      [want.productId]
    );
    const product = productResult.rows[0];
    if (!product) throw new OrderInputError(`Shoe ${want.productId} is no longer available.`);
    if (!product.sizes.includes(want.size)) throw new OrderInputError(`${product.name} is not available in size ${want.size}.`);

    const stockResult = await client.query(
      `SELECT ss.id, ss.seller_id, ss.quantity, ss.seller_price, s.is_house
       FROM seller_stock ss JOIN sellers s ON s.id = ss.seller_id
       WHERE ss.product_id = $1 AND ss.size = $2 AND ss.quantity > 0 AND s.status = 'approved'
       ORDER BY s.is_house DESC, ss.seller_price ASC NULLS FIRST, ss.created_at ASC, ss.id
       FOR UPDATE OF ss`,
      [want.productId, want.size]
    );
    const available = stockResult.rows.reduce((total, row) => total + row.quantity, 0);
    if (available < want.quantity) {
      throw new OrderInputError(available
        ? `Only ${available} ${available === 1 ? 'pair' : 'pairs'} of ${product.name} left in size ${want.size}.`
        : `${product.name} is sold out in size ${want.size}.`);
    }

    let remaining = want.quantity;
    const price = Number(product.price);
    for (const row of stockResult.rows) {
      if (!remaining) break;
      const take = Math.min(remaining, row.quantity);
      await client.query(`UPDATE seller_stock SET quantity = quantity - $1, updated_at = NOW() WHERE id = $2`, [take, row.id]);
      lines.push({
        productId: want.productId, size: want.size, quantity: take, price,
        sellerId: row.seller_id, sellerPrice: row.is_house ? null : Number(row.seller_price), isHouse: row.is_house,
      });
      remaining -= take;
    }
    subtotal += price * want.quantity;
  }
  return { subtotal: Math.round(subtotal * 100) / 100, lines };
}

/** Puts an order's pairs back into the stock of the sellers they came from. Idempotent. */
export async function releaseOrderStock(client, orderId) {
  const order = await client.query(`SELECT id, stock_released FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
  if (!order.rowCount || order.rows[0].stock_released) return false;
  const items = await client.query(
    `SELECT product_id, size, quantity, seller_id, seller_price FROM order_items
     WHERE order_id = $1 AND seller_id IS NOT NULL ORDER BY product_id, size, seller_id`, [orderId]
  );
  for (const item of items.rows) {
    await client.query(
      `INSERT INTO seller_stock (seller_id, product_id, size, quantity, seller_price)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (seller_id, product_id, size)
       DO UPDATE SET quantity = seller_stock.quantity + EXCLUDED.quantity, updated_at = NOW()`,
      [item.seller_id, item.product_id, item.size, item.quantity, item.seller_price]
    );
  }
  await client.query(`UPDATE order_items SET fulfilment_status = 'cancelled', updated_at = NOW() WHERE order_id = $1`, [orderId]);
  await client.query(`UPDATE orders SET stock_released = TRUE, updated_at = NOW() WHERE id = $1`, [orderId]);
  return true;
}

/**
 * Records an M-Pesa result once. `result` is { state: 'paid'|'failed', resultCode, resultDesc, amount?, receipt?, raw? }.
 * Must run inside a transaction. Returns the updated payment status.
 */
export async function applyPaymentResult(client, paymentId, result) {
  const found = await client.query(`SELECT * FROM mpesa_payments WHERE id = $1 FOR UPDATE`, [paymentId]);
  const payment = found.rows[0];
  if (!payment) return null;
  if (payment.status === 'paid') {
    // A late callback may still carry the receipt number for a payment confirmed by query.
    if (result.receipt && !payment.mpesa_receipt) {
      await client.query(`UPDATE mpesa_payments SET mpesa_receipt = $1, raw_callback = COALESCE($2::jsonb, raw_callback), updated_at = NOW() WHERE id = $3`, [result.receipt, result.raw ? JSON.stringify(result.raw) : null, payment.id]);
      await client.query(`UPDATE orders SET mpesa_receipt = $1 WHERE id = $2 AND mpesa_receipt IS NULL`, [result.receipt, payment.order_id]);
    }
    return 'paid';
  }
  // Money actually received always wins, even if the attempt was earlier marked failed
  // (for example a timed-out prompt the buyer completed late). Other repeats are ignored.
  if (payment.status === 'failed' && result.state !== 'paid') return 'failed';

  let state = result.state;
  let resultDesc = result.resultDesc;
  if (state === 'paid' && result.amount !== null && result.amount !== undefined && Number(result.amount) < payment.amount) {
    state = 'failed';
    resultDesc = `Amount paid (${result.amount}) is less than the order total (${payment.amount}).`;
  }

  await client.query(
    `UPDATE mpesa_payments SET status = $1, result_code = $2, result_desc = $3, mpesa_receipt = $4,
       raw_callback = COALESCE($5::jsonb, raw_callback), updated_at = NOW() WHERE id = $6`,
    [state, Number.isFinite(result.resultCode) ? result.resultCode : null, resultDesc, result.receipt || null,
      result.raw ? JSON.stringify(result.raw) : null, payment.id]
  );

  if (state === 'paid') {
    await client.query(
      `UPDATE orders SET payment_status = 'paid', payment_method = 'mpesa', paid_at = NOW(),
         mpesa_receipt = COALESCE($1, mpesa_receipt),
         status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END, updated_at = NOW()
       WHERE id = $2 AND payment_status <> 'paid'`,
      [result.receipt || null, payment.order_id]
    );
  } else {
    await client.query(
      `UPDATE orders SET payment_status = 'failed', updated_at = NOW()
       WHERE id = $1 AND payment_status = 'pending'
         AND NOT EXISTS (SELECT 1 FROM mpesa_payments WHERE order_id = $1 AND status = 'pending' AND id <> $2)`,
      [payment.order_id, payment.id]
    );
  }
  return state;
}

export const ORDER_PUBLIC_FIELDS = `o.id, o.total, o.subtotal, o.delivery_fee, o.delivery_zone_name, o.status,
  o.payment_method, o.payment_status, o.mpesa_receipt, o.created_at, o.updated_at`;
