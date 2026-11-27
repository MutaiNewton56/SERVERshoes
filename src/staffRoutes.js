import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import pool from './db.js';

const router = Router();
const validPermissions = new Set([
  'dashboard.read', 'products.read', 'products.manage', 'orders.read',
  'orders.manage', 'messages.read', 'customers.read', 'staff.manage',
  'sellers.manage', 'settings.manage',
]);
const managerDefaults = {
  operations: ['dashboard.read', 'products.read', 'products.manage', 'orders.read', 'orders.manage', 'messages.read', 'customers.read', 'staff.manage', 'sellers.manage', 'settings.manage'],
  catalog: ['dashboard.read', 'products.read', 'products.manage', 'sellers.manage', 'staff.manage'],
  fulfilment: ['dashboard.read', 'orders.read', 'orders.manage', 'staff.manage'],
  'customer-care': ['dashboard.read', 'orders.read', 'messages.read', 'customers.read', 'staff.manage'],
  marketing: ['dashboard.read', 'products.read', 'customers.read', 'staff.manage'],
};
const staffDefaults = ['dashboard.read', 'orders.read'];
const cleanPermissions = (values) => Array.isArray(values) ? [...new Set(values.filter((item) => validPermissions.has(item)))] : [];
const isAdmin = (req) => req.identity.type === 'admin';
const visibleEmployee = (req, employee) => isAdmin(req) || (req.identity.role === 'manager' && employee.role === 'staff' && employee.department === req.identity.department);
const publicStaff = (row) => ({ id: row.id, name: row.full_name, email: row.email, role: row.role,
  department: row.department, permissions: row.permissions, isActive: row.is_active,
  forcePasswordChange: row.force_password_change, createdAt: row.created_at });
const writeAudit = async (client, req, action, targetId, metadata = {}) => client.query(
  `INSERT INTO security_audit_log(actor_type, actor_id, action, target_type, target_id, metadata)
   VALUES ($1, $2, $3, 'staff', $4, $5::jsonb)`,
  [req.identity.type, req.identity.id == null ? null : String(req.identity.id), action,
    targetId == null ? null : String(targetId), JSON.stringify(metadata)]
);

async function assignManagerSeat(client, staffId) {
  await client.query('SELECT pg_advisory_xact_lock($1)', [7413202612]);
  const seat = await client.query(
    `SELECT candidate.seat FROM (VALUES (1::smallint), (2::smallint)) AS candidate(seat)
     WHERE NOT EXISTS (SELECT 1 FROM manager_seats WHERE manager_seats.seat = candidate.seat)
     ORDER BY candidate.seat LIMIT 1`
  );
  if (!seat.rowCount) return false;
  await client.query('INSERT INTO manager_seats(seat, staff_id) VALUES ($1, $2)', [seat.rows[0].seat, staffId]);
  return true;
}

router.get('/', async (req, res) => {
  const values = [];
  let scope = '';
  if (!isAdmin(req)) {
    values.push(req.identity.department);
    scope = `WHERE department = $1 AND role = 'staff'`;
  }
  const result = await pool.query(
    `SELECT id, full_name, email, role, department, permissions, is_active,
            force_password_change, created_at
     FROM staff_accounts ${scope} ORDER BY created_at DESC`, values
  );
  res.json({ staff: result.rows.map(publicStaff), availableManagerSeats: isAdmin(req) ? Math.max(0, 2 - result.rows.filter((row) => row.role === 'manager' && row.is_active).length) : undefined });
});

router.post('/', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const requestedRole = req.body?.role === undefined ? 'staff' : req.body.role;
  const department = String(req.body?.department || '').trim().toLowerCase();
  const allowedDepartments = ['operations', 'catalog', 'fulfilment', 'customer-care', 'marketing'];
  if (name.length < 2 || name.length > 160) return res.status(400).json({ message: 'Enter a valid staff name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ message: 'Enter a valid staff email.' });
  if (!['staff', 'manager'].includes(requestedRole)) return res.status(400).json({ message: 'Choose a valid staff role.' });
  if (!allowedDepartments.includes(department)) return res.status(400).json({ message: 'Choose a valid department.' });
  if (!isAdmin(req) && (requestedRole !== 'staff' || department !== req.identity.department)) return res.status(403).json({ message: 'Managers can add staff only in their own department.' });
  const role = isAdmin(req) ? requestedRole : 'staff';
  const permissions = cleanPermissions(req.body?.permissions ?? (role === 'manager' ? managerDefaults[department] : staffDefaults));
  if (!isAdmin(req) && permissions.some((permission) => !req.identity.permissions.includes(permission))) return res.status(403).json({ message: 'You cannot grant access that you do not have.' });

  const temporaryPassword = crypto.randomBytes(18).toString('base64url');
  const passwordHash = await bcrypt.hash(temporaryPassword, 12);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO staff_accounts(full_name, email, password_hash, role, department,
       permissions, created_by_staff_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, full_name, email, role, department, permissions, is_active,
       force_password_change, created_at`,
      [name, email, passwordHash, role, department, permissions,
        req.identity.type === 'staff' ? req.identity.id : null]
    );
    const member = inserted.rows[0];
    if (role === 'manager' && !(await assignManagerSeat(client, member.id))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Both manager positions are already assigned.' });
    }
    await writeAudit(client, req, 'staff.created', member.id, { role, department, permissions });
    await client.query('COMMIT');
    return res.status(201).json({ message: 'Staff account created. Share the temporary password securely.', staff: publicStaff(member), temporaryPassword });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ message: 'A staff account with that email already exists.' });
    console.error('Create staff failed:', error.message);
    return res.status(500).json({ message: 'Unable to create staff account.' });
  } finally { client.release(); }
});

router.patch('/:id', async (req, res) => {
  const staffId = Number(req.params.id);
  if (!Number.isSafeInteger(staffId) || staffId <= 0) return res.status(400).json({ message: 'Invalid staff ID.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM staff_accounts WHERE id = $1 FOR UPDATE', [staffId]);
    const existing = found.rows[0];
    if (!existing) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Staff member not found.' }); }
    if (!visibleEmployee(req, existing)) { await client.query('ROLLBACK'); return res.status(403).json({ message: 'You can manage staff only in your own department.' }); }

    if (req.body?.role !== undefined && !['staff', 'manager'].includes(req.body.role)) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Choose a valid staff role.' }); }
    if (req.body?.isActive !== undefined && typeof req.body.isActive !== 'boolean') { await client.query('ROLLBACK'); return res.status(400).json({ message: 'isActive must be true or false.' }); }
    const role = isAdmin(req) ? (req.body?.role === undefined ? existing.role : req.body.role) : existing.role;
    const department = isAdmin(req) ? String(req.body?.department || existing.department).trim().toLowerCase() : existing.department;
    const permissions = req.body?.permissions === undefined ? existing.permissions : cleanPermissions(req.body.permissions);
    const active = req.body?.isActive === undefined ? existing.is_active : req.body.isActive;
    if (!isAdmin(req) && permissions.some((permission) => !req.identity.permissions.includes(permission))) { await client.query('ROLLBACK'); return res.status(403).json({ message: 'You cannot grant access that you do not have.' }); }
    if (isAdmin(req) && !['operations', 'catalog', 'fulfilment', 'customer-care', 'marketing'].includes(department)) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Choose a valid department.' }); }
    if (existing.id === req.identity.id && !active) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'You cannot deactivate your own account.' }); }

    if (role === 'manager' && (existing.role !== 'manager' || !existing.is_active) && active) {
      if (!isAdmin(req)) { await client.query('ROLLBACK'); return res.status(403).json({ message: 'Only the administrator can assign manager roles.' }); }
      if (!(await assignManagerSeat(client, staffId))) { await client.query('ROLLBACK'); return res.status(409).json({ message: 'Both manager positions are already assigned.' }); }
    }
    if ((role !== 'manager' || !active) && existing.role === 'manager') await client.query('DELETE FROM manager_seats WHERE staff_id = $1', [staffId]);
    const result = await client.query(
      `UPDATE staff_accounts SET role=$1, department=$2, permissions=$3,
       is_active=$4, token_version=token_version+1, updated_at=NOW() WHERE id=$5
       RETURNING id, full_name, email, role, department, permissions, is_active,
       force_password_change, created_at`, [role, department, permissions, active, staffId]
    );
    await writeAudit(client, req, 'staff.updated', staffId, { role, department, permissions, isActive: active });
    await client.query('COMMIT');
    return res.json({ staff: publicStaff(result.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update staff failed:', error.message);
    return res.status(500).json({ message: 'Unable to update staff account.' });
  } finally { client.release(); }
});

router.post('/:id/reset-password', async (req, res) => {
  const staffId = Number(req.params.id);
  if (!Number.isSafeInteger(staffId) || staffId <= 0) return res.status(400).json({ message: 'Invalid staff ID.' });
  const result = await pool.query('SELECT id, role, department FROM staff_accounts WHERE id=$1', [staffId]);
  const target = result.rows[0];
  if (!target) return res.status(404).json({ message: 'Staff member not found.' });
  if (!visibleEmployee(req, target)) return res.status(403).json({ message: 'You can manage staff only in your own department.' });
  const temporaryPassword = crypto.randomBytes(18).toString('base64url');
  const hash = await bcrypt.hash(temporaryPassword, 12);
  await pool.query(
    `UPDATE staff_accounts SET password_hash=$1, force_password_change=TRUE,
     token_version=token_version+1, updated_at=NOW() WHERE id=$2`, [hash, staffId]
  );
  await pool.query(
    `INSERT INTO security_audit_log(actor_type, actor_id, action, target_type, target_id)
     VALUES ($1,$2,'staff.password_reset','staff',$3)`,
    [req.identity.type, req.identity.id == null ? null : String(req.identity.id), String(staffId)]
  );
  res.json({ message: 'Password reset. Share the temporary password securely.', temporaryPassword });
});

export default router;
