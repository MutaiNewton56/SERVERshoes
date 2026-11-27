import jwt from 'jsonwebtoken';
import pool from './db.js';

function getSecret() {
  if (!process.env.JWT_SECRET) throw new Error('JWT secret is not configured.');
  return process.env.JWT_SECRET;
}

function readBearer(req) {
  const value = req.headers.authorization;
  return value?.startsWith('Bearer ') ? value.slice(7) : null;
}

export async function resolveIdentity(token) {
  const claims = jwt.verify(token, getSecret());

  if (claims.kind && (claims.iss !== 'asili-kicks-api' || claims.aud !== `asili-${claims.kind}`)) {
    throw new Error('Invalid token issuer or audience.');
  }

  // Preserve existing administrator tokens issued before this account system.
  if (claims.role === 'admin' && !claims.sub && !claims.kind) {
    return { type: 'admin', id: null, role: 'admin', email: claims.email, permissions: ['*'] };
  }

  if (claims.kind === 'admin' && claims.role === 'admin') {
    return { type: 'admin', id: null, role: 'admin', email: claims.email, permissions: ['*'] };
  }

  if (claims.kind === 'staff' && claims.sub) {
    const result = await pool.query(
      `SELECT id, full_name, email, role, department, permissions, is_active,
              force_password_change, token_version
       FROM staff_accounts WHERE id = $1`, [claims.sub]
    );
    const user = result.rows[0];
    if (!user || !user.is_active || Number(user.token_version) !== Number(claims.version)) {
      throw new Error('Account is inactive or this session has expired.');
    }
    return { type: 'staff', id: user.id, name: user.full_name, email: user.email,
      role: user.role, department: user.department, permissions: user.permissions || [],
      forcePasswordChange: user.force_password_change };
  }

  if (claims.kind === 'customer' && claims.sub) {
    const result = await pool.query(
      `SELECT id, full_name, email, phone, is_active, token_version
       FROM customer_accounts WHERE id = $1`, [claims.sub]
    );
    const user = result.rows[0];
    if (!user || !user.is_active || Number(user.token_version) !== Number(claims.version)) {
      throw new Error('Account is inactive or this session has expired.');
    }
    return { type: 'customer', id: user.id, name: user.full_name,
      email: user.email, phone: user.phone };
  }

  if (claims.kind === 'seller' && claims.sub) {
    const result = await pool.query(
      `SELECT id, business_name, contact_name, email, phone, status, token_version, is_house
       FROM sellers WHERE id = $1`, [claims.sub]
    );
    const seller = result.rows[0];
    if (!seller || seller.is_house || seller.status !== 'approved' || Number(seller.token_version) !== Number(claims.version)) {
      throw new Error('Account is inactive or this session has expired.');
    }
    return { type: 'seller', id: seller.id, name: seller.contact_name, businessName: seller.business_name,
      email: seller.email, phone: seller.phone };
  }

  throw new Error('Invalid account token.');
}

export function requireAuth(req, res, next) {
  const token = readBearer(req);
  if (!token) return res.status(401).json({ message: 'Sign in is required.' });
  resolveIdentity(token).then((identity) => {
    req.identity = identity;
    next();
  }).catch((error) => {
    if (error.code && !['22P02', '23503'].includes(error.code)) {
      console.error('Session lookup failed:', error.code);
      return res.status(503).json({ message: 'Account services are temporarily unavailable.' });
    }
    res.status(401).json({ message: error.name === 'TokenExpiredError' ? 'Your session has expired.' : 'Invalid or expired session.' });
  });
}

export function optionalCustomerAuth(req, res, next) {
  const token = readBearer(req);
  if (!token) return next();
  resolveIdentity(token).then((identity) => {
    if (identity.type !== 'customer') return res.status(403).json({ message: 'A customer account is required for this action.' });
    req.identity = identity;
    next();
  }).catch((error) => {
    if (error.code && !['22P02', '23503'].includes(error.code)) return res.status(503).json({ message: 'Account services are temporarily unavailable.' });
    return res.status(401).json({ message: 'Invalid or expired session.' });
  });
}

export function requireSeller(req, res, next) {
  return requireAuth(req, res, () => {
    if (req.identity.type !== 'seller') return res.status(403).json({ message: 'Seller access is required.' });
    next();
  });
}

export function requireCustomer(req, res, next) {
  return requireAuth(req, res, () => {
    if (req.identity.type !== 'customer') return res.status(403).json({ message: 'Customer access is required.' });
    next();
  });
}

const permissionForRoute = (req) => {
  const path = req.originalUrl.split('?')[0].replace(/^\/api\/admin/, '') || '/';
  const method = req.method;
  if (path === '/test') return 'dashboard.read';
  if (path === '/dashboard') return 'dashboard.read';
  if (path === '/products' && method === 'GET') return 'products.read';
  if (path.startsWith('/products')) return 'products.manage';
  if (path === '/orders' && method === 'GET') return 'orders.read';
  if (path.startsWith('/orders/')) return 'orders.manage';
  if (path === '/messages' && method === 'GET') return 'messages.read';
  if ((path === '/customers' || path.startsWith('/customers/')) && method === 'GET') return 'customers.read';
  if (path === '/staff' || path.startsWith('/staff/')) return 'staff.manage';
  if (path === '/sellers' || path.startsWith('/sellers/')) return 'sellers.manage';
  if (path.startsWith('/order-items/')) return 'orders.manage';
  if (path === '/delivery-zones' && method === 'GET') return 'orders.read';
  if (path === '/delivery-zones' || path.startsWith('/delivery-zones/')) return 'settings.manage';
  if (path === '/queue') return 'dashboard.read';
  return null;
};

export function authorizeAdminRoute(req, res, next) {
  if (req.identity?.type === 'admin') {
    req.admin = { role: 'admin', email: req.identity.email };
    return next();
  }
  if (req.identity?.type !== 'staff') return res.status(403).json({ message: 'Staff access is required.' });
  if (req.identity.forcePasswordChange) return res.status(428).json({ message: 'Change your temporary password before continuing.' });

  const required = permissionForRoute(req);
  if (required && req.identity.permissions.includes(required)) {
    req.admin = req.identity;
    return next();
  }
  return res.status(403).json({ message: 'Your role does not have access to this action.' });
}

export function requireStaffOrAdmin(req, res, next) {
  if (req.identity?.type === 'admin' || req.identity?.type === 'staff') return next();
  return res.status(403).json({ message: 'Staff access is required.' });
}

export { getSecret };
