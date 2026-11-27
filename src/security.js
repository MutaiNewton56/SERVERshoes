const buckets = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [key, value] of buckets) if (value.resetAt <= now) buckets.delete(key);
}, 60_000).unref();

export function rateLimit({ windowMs, max, keyPrefix = 'api' }) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${keyPrefix}:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
      if (buckets.size > 50_000) buckets.delete(buckets.keys().next().value);
    }
    bucket.count += 1;
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    res.setHeader('RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({ message: 'Too many requests. Please retry shortly.' });
    }
    next();
  };
}

export const generalApiLimit = rateLimit({ windowMs: 60_000, max: 180, keyPrefix: 'api' });
export const adminLoginLimit = rateLimit({ windowMs: 15 * 60_000, max: 10, keyPrefix: 'admin-login' });
export const customerLoginLimit = rateLimit({ windowMs: 15 * 60_000, max: 10, keyPrefix: 'customer-login' });
export const staffLoginLimit = rateLimit({ windowMs: 15 * 60_000, max: 10, keyPrefix: 'staff-login' });
export const registerLimit = rateLimit({ windowMs: 60 * 60_000, max: 5, keyPrefix: 'register' });
export const orderLimit = rateLimit({ windowMs: 60_000, max: 8, keyPrefix: 'order' });
export const messageLimit = rateLimit({ windowMs: 10 * 60_000, max: 5, keyPrefix: 'message' });
export const paymentLimit = rateLimit({ windowMs: 60_000, max: 6, keyPrefix: 'payment' });
export const sellerLoginLimit = rateLimit({ windowMs: 15 * 60_000, max: 10, keyPrefix: 'seller-login' });
export const sellerApplyLimit = rateLimit({ windowMs: 60 * 60_000, max: 5, keyPrefix: 'seller-apply' });
