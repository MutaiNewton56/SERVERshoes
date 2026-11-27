import { Router } from 'express';
import pool from './db.js';
import { optionalCustomerAuth } from './authMiddleware.js';
import { callbackSecretMatches, mpesaConfigured, normalizeKenyanPhone, parseStkCallback, stkPush, stkQuery } from './mpesa.js';
import { applyPaymentResult, hasOrderAccess, ORDER_PUBLIC_FIELDS } from './orderService.js';
import { paymentLimit } from './security.js';

const router = Router();
export const payOnDeliveryEnabled = () => process.env.PAY_ON_DELIVERY_ENABLED !== 'false';

router.get('/checkout-options', async (_req, res) => {
  try {
    const zones = await pool.query(
      `SELECT id, name, description, fee, eta FROM delivery_zones WHERE is_active ORDER BY sort_order, name`
    );
    res.json({
      zones: zones.rows.map((zone) => ({ ...zone, fee: Number(zone.fee) })),
      paymentMethods: [
        ...(mpesaConfigured() ? [{ id: 'mpesa', label: 'M-Pesa', note: 'Pay now with an STK prompt on your phone' }] : []),
        ...(payOnDeliveryEnabled() ? [{ id: 'cod', label: 'Pay on delivery', note: 'Cash or M-Pesa when your shoes arrive' }] : []),
      ],
    });
  } catch (error) {
    console.error('Checkout options error:', error.message);
    res.status(500).json({ message: 'Unable to load delivery options.' });
  }
});

async function loadOrderForBuyer(req, res) {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(404).json({ message: 'Order not found.' }); return null; }
  const result = await pool.query(`SELECT o.customer_id, ${ORDER_PUBLIC_FIELDS} FROM orders o WHERE o.id = $1`, [orderId]);
  const order = result.rows[0];
  if (!order || !hasOrderAccess(req, order)) { res.status(404).json({ message: 'Order not found.' }); return null; }
  return order;
}

async function refreshPendingPayment(orderId) {
  if (!mpesaConfigured()) return;
  const latest = await pool.query(
    `SELECT id, checkout_request_id FROM mpesa_payments
     WHERE order_id = $1 AND status = 'pending' AND checkout_request_id IS NOT NULL
       AND created_at < NOW() - INTERVAL '20 seconds'
       AND (last_checked_at IS NULL OR last_checked_at < NOW() - INTERVAL '15 seconds')
     ORDER BY created_at DESC LIMIT 1`, [orderId]
  );
  const payment = latest.rows[0];
  if (!payment) return;
  await pool.query(`UPDATE mpesa_payments SET last_checked_at = NOW() WHERE id = $1`, [payment.id]);
  try {
    const result = await stkQuery(payment.checkout_request_id);
    if (result.state === 'pending') return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyPaymentResult(client, payment.id, result);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    console.error('M-Pesa status check failed:', error.message);
  }
}

/** Buyer-facing order status, used after checkout to follow payment. */
router.get('/orders/:id', optionalCustomerAuth, async (req, res) => {
  try {
    let order = await loadOrderForBuyer(req, res);
    if (!order) return;
    if (order.payment_status === 'pending') {
      await refreshPendingPayment(order.id);
      order = await loadOrderForBuyer(req, res);
      if (!order) return;
    }
    const [items, payment] = await Promise.all([
      pool.query(
        `SELECT oi.product_id, p.name, oi.size, SUM(oi.quantity)::int AS quantity, oi.price
         FROM order_items oi JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = $1 GROUP BY oi.product_id, p.name, oi.size, oi.price ORDER BY p.name, oi.size`, [order.id]
      ),
      pool.query(
        `SELECT status, result_desc, created_at FROM mpesa_payments WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`, [order.id]
      ),
    ]);
    const { customer_id: _customerId, ...publicOrder } = order;
    res.json({ order: { ...publicOrder, items: items.rows, lastPayment: payment.rows[0] || null } });
  } catch (error) {
    console.error('Order status error:', error.message);
    res.status(500).json({ message: 'Unable to load this order right now.' });
  }
});

/** Sends an M-Pesa STK prompt for an unpaid order. */
router.post('/orders/:id/pay/mpesa', paymentLimit, optionalCustomerAuth, async (req, res) => {
  if (!mpesaConfigured()) return res.status(503).json({ message: 'M-Pesa payments are not available right now. Please choose pay on delivery.' });
  const phone = normalizeKenyanPhone(req.body?.phone);
  if (!phone) return res.status(400).json({ message: 'Enter a Safaricom number such as 0712 345 678.' });

  const order = await loadOrderForBuyer(req, res).catch(() => null);
  if (!order) { if (!res.headersSent) res.status(500).json({ message: 'Unable to start payment.' }); return; }

  const client = await pool.connect();
  let paymentId;
  let amount;
  try {
    await client.query('BEGIN');
    const locked = await client.query(`SELECT id, total, status, payment_status FROM orders WHERE id = $1 FOR UPDATE`, [order.id]);
    const current = locked.rows[0];
    if (current.status === 'cancelled') { await client.query('ROLLBACK'); return res.status(409).json({ message: 'This order was cancelled.' }); }
    if (current.payment_status === 'paid') { await client.query('ROLLBACK'); return res.status(409).json({ message: 'This order is already paid. Thank you!' }); }
    const recent = await client.query(
      `SELECT 1 FROM mpesa_payments WHERE order_id = $1 AND status = 'pending' AND created_at > NOW() - INTERVAL '75 seconds'`, [order.id]
    );
    if (recent.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ message: 'We just sent a prompt to your phone. Enter your M-Pesa PIN there, or wait a minute to resend.' }); }
    amount = Math.ceil(Number(current.total));
    const inserted = await client.query(
      `INSERT INTO mpesa_payments (order_id, phone, amount) VALUES ($1, $2, $3) RETURNING id`, [order.id, phone, amount]
    );
    paymentId = inserted.rows[0].id;
    await client.query(`UPDATE orders SET payment_method = 'mpesa', payment_status = 'pending', updated_at = NOW() WHERE id = $1`, [order.id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Payment start error:', error.message);
    return res.status(500).json({ message: 'Unable to start payment right now.' });
  } finally { client.release(); }

  try {
    const push = await stkPush({ phone, amount, accountReference: `ASILI${order.id}`, description: `Order ${order.id}` });
    await pool.query(
      `UPDATE mpesa_payments SET merchant_request_id = $1, checkout_request_id = $2, updated_at = NOW() WHERE id = $3`,
      [push.merchantRequestId, push.checkoutRequestId, paymentId]
    );
    return res.status(202).json({ message: push.customerMessage || 'Check your phone and enter your M-Pesa PIN to pay.', paymentStatus: 'pending' });
  } catch (error) {
    console.error('STK push failed:', error.message);
    const failClient = await pool.connect();
    try {
      await failClient.query('BEGIN');
      await applyPaymentResult(failClient, paymentId, { state: 'failed', resultDesc: 'M-Pesa prompt could not be sent.' });
      await failClient.query('COMMIT');
    } catch { await failClient.query('ROLLBACK'); } finally { failClient.release(); }
    return res.status(502).json({ message: 'We could not reach M-Pesa. Check the number and try again.' });
  }
});

/** Lets an M-Pesa buyer switch an unpaid order to pay on delivery. */
router.post('/orders/:id/payment-method', optionalCustomerAuth, async (req, res) => {
  if (req.body?.method !== 'cod' || !payOnDeliveryEnabled()) return res.status(400).json({ message: 'Pay on delivery is not available.' });
  try {
    const order = await loadOrderForBuyer(req, res);
    if (!order) return;
    const result = await pool.query(
      `UPDATE orders SET payment_method = 'cod', payment_status = 'unpaid', updated_at = NOW()
       WHERE id = $1 AND status <> 'cancelled' AND payment_status IN ('unpaid', 'failed')
       RETURNING id`, [order.id]
    );
    if (!result.rowCount) return res.status(409).json({ message: 'This order can no longer be switched to pay on delivery.' });
    res.json({ message: 'You will pay when your shoes arrive.' });
  } catch (error) {
    console.error('Payment method change error:', error.message);
    res.status(500).json({ message: 'Unable to update this order right now.' });
  }
});

/** Safaricom calls this with the STK push result. Always answer 200 so it does not retry forever. */
router.post('/payments/mpesa/callback/:secret', async (req, res) => {
  if (!callbackSecretMatches(req.params.secret)) return res.status(404).json({ message: 'API route not found.' });
  const parsed = parseStkCallback(req.body);
  if (parsed) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const payment = await client.query(`SELECT id FROM mpesa_payments WHERE checkout_request_id = $1`, [parsed.checkoutRequestId]);
      if (payment.rowCount) {
        await applyPaymentResult(client, payment.rows[0].id, {
          state: parsed.resultCode === 0 ? 'paid' : 'failed',
          resultCode: parsed.resultCode, resultDesc: parsed.resultDesc,
          amount: parsed.amount, receipt: parsed.receipt, raw: req.body,
        });
      } else {
        console.warn('M-Pesa callback for unknown CheckoutRequestID', parsed.checkoutRequestId);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('M-Pesa callback error:', error.message);
    } finally { client.release(); }
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

export default router;
