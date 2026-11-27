// Safaricom Daraja (M-Pesa Express / STK push) client.
// Docs: https://developer.safaricom.co.ke — uses the Lipa Na M-Pesa Online APIs.
import crypto from 'node:crypto';

const BASE_URLS = {
  sandbox: 'https://sandbox.safaricom.co.ke',
  production: 'https://api.safaricom.co.ke',
};

let cachedToken = null;

const env = () => ({
  mode: process.env.MPESA_ENV === 'production' ? 'production' : 'sandbox',
  consumerKey: process.env.MPESA_CONSUMER_KEY,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET,
  shortcode: process.env.MPESA_SHORTCODE,
  passkey: process.env.MPESA_PASSKEY,
  transactionType: process.env.MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline'
    ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
  // For Buy Goods (till) accounts PartyB is the till number; for Paybill it is the shortcode.
  partyB: process.env.MPESA_PARTY_B || process.env.MPESA_SHORTCODE,
  callbackBaseUrl: (process.env.MPESA_CALLBACK_BASE_URL || '').replace(/\/+$/, ''),
  callbackSecret: process.env.MPESA_CALLBACK_SECRET,
});

export function mpesaConfigured() {
  const config = env();
  return Boolean(config.consumerKey && config.consumerSecret && config.shortcode && config.passkey
    && /^https:\/\//.test(config.callbackBaseUrl) && config.callbackSecret && config.callbackSecret.length >= 24);
}

// Accepts 07XXXXXXXX, 01XXXXXXXX, 7XXXXXXXX, +2547XXXXXXXX, 2547XXXXXXXX. Returns 2547XXXXXXXX or null.
export function normalizeKenyanPhone(value) {
  const digits = String(value || '').replace(/[\s()+-]/g, '');
  let phone = digits;
  if (/^0[17]\d{8}$/.test(digits)) phone = `254${digits.slice(1)}`;
  else if (/^[17]\d{8}$/.test(digits)) phone = `254${digits}`;
  return /^254[17]\d{8}$/.test(phone) ? phone : null;
}

// Daraja expects YYYYMMDDHHmmss in Kenyan time (EAT, UTC+3, no daylight saving).
function timestamp() {
  const eat = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${eat.getUTCFullYear()}${pad(eat.getUTCMonth() + 1)}${pad(eat.getUTCDate())}${pad(eat.getUTCHours())}${pad(eat.getUTCMinutes())}${pad(eat.getUTCSeconds())}`;
}

async function darajaFetch(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${BASE_URLS[env().mode]}${path}`, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { errorMessage: text.slice(0, 300) }; }
    return { ok: response.ok, status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function accessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const config = env();
  const basic = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString('base64');
  const { ok, data } = await darajaFetch('/oauth/v1/generate?grant_type=client_credentials', {
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!ok || !data.access_token) throw new Error('Could not authenticate with M-Pesa.');
  cachedToken = { value: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3599) * 1000 };
  return cachedToken.value;
}

function credentials() {
  const config = env();
  const ts = timestamp();
  return { config, ts, password: Buffer.from(`${config.shortcode}${config.passkey}${ts}`).toString('base64') };
}

export function callbackUrl() {
  const config = env();
  return `${config.callbackBaseUrl}/api/payments/mpesa/callback/${config.callbackSecret}`;
}

export function callbackSecretMatches(candidate) {
  const secret = env().callbackSecret || '';
  const a = Buffer.from(String(candidate || ''));
  const b = Buffer.from(secret);
  return secret.length >= 24 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Sends the STK push prompt to the buyer's phone. */
export async function stkPush({ phone, amount, accountReference, description }) {
  const { config, ts, password } = credentials();
  const token = await accessToken();
  const { ok, data } = await darajaFetch('/mpesa/stkpush/v1/processrequest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: config.shortcode,
      Password: password,
      Timestamp: ts,
      TransactionType: config.transactionType,
      Amount: amount,
      PartyA: phone,
      PartyB: config.partyB,
      PhoneNumber: phone,
      CallBackURL: callbackUrl(),
      AccountReference: String(accountReference).slice(0, 12),
      TransactionDesc: String(description).slice(0, 13),
    }),
  });
  if (!ok || String(data.ResponseCode) !== '0') {
    const reason = data.errorMessage || data.ResponseDescription || 'M-Pesa did not accept the request.';
    const error = new Error(reason);
    error.mpesa = data;
    throw error;
  }
  return {
    merchantRequestId: data.MerchantRequestID,
    checkoutRequestId: data.CheckoutRequestID,
    customerMessage: data.CustomerMessage,
  };
}

/**
 * Asks M-Pesa for the result of an STK push.
 * Returns { state: 'pending' } while the buyer has not finished, otherwise
 * { state: 'paid' | 'failed', resultCode, resultDesc }.
 */
export async function stkQuery(checkoutRequestId) {
  const { config, ts, password } = credentials();
  const token = await accessToken();
  const { data } = await darajaFetch('/mpesa/stkpushquery/v1/query', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ BusinessShortCode: config.shortcode, Password: password, Timestamp: ts, CheckoutRequestID: checkoutRequestId }),
  });
  if (data.ResultCode === undefined || data.ResultCode === null) return { state: 'pending' };
  const resultCode = Number(data.ResultCode);
  return { state: resultCode === 0 ? 'paid' : 'failed', resultCode, resultDesc: data.ResultDesc || null };
}

/** Reads Daraja's STK callback body. */
export function parseStkCallback(body) {
  const callback = body?.Body?.stkCallback;
  if (!callback?.CheckoutRequestID) return null;
  const items = Object.fromEntries((callback.CallbackMetadata?.Item || []).map((item) => [item.Name, item.Value]));
  return {
    checkoutRequestId: String(callback.CheckoutRequestID),
    resultCode: Number(callback.ResultCode),
    resultDesc: callback.ResultDesc || null,
    amount: items.Amount === undefined ? null : Number(items.Amount),
    receipt: items.MpesaReceiptNumber ? String(items.MpesaReceiptNumber).slice(0, 40) : null,
  };
}
