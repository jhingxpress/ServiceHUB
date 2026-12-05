// ServiceHub API slice 1: auth (JWT access + rotating refresh), service
// browsing, booking creation, and role-scoped booking access. Replaces the
// Supabase Auth/PostgREST surface used by these flows; authorization rules
// below re-implement the equivalent RLS policies.
const fastify = require('fastify')({ logger: { level: 'info' } });
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { migrate, seed } = require('./migrate');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = Number(process.env.PORT || 8080);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const signAccess = (u) =>
  jwt.sign({ sub: u.id, role: u.role, name: u.full_name }, JWT_SECRET, { expiresIn: '15m' });

async function issueRefresh(userId) {
  const token = crypto.randomBytes(48).toString('hex');
  await pool.query(
    `INSERT INTO refresh_tokens(user_id,token_hash,expires_at)
     VALUES($1,$2,now()+interval '30 days')`,
    [userId, sha256(token)]);
  return token;
}

const publicUser = (u) => ({ id: u.id, email: u.email, full_name: u.full_name, role: u.role });

// Bearer-auth decorator: attaches req.user = {sub, role, name}.
fastify.decorate('auth', async (req, reply) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  try {
    req.user = jwt.verify(token, JWT_SECRET);
  } catch {
    return reply.code(401).send({ error: 'unauthenticated' });
  }
});

fastify.get('/healthz', async () => {
  await pool.query('SELECT 1');
  return { ok: true };
});

// ---------- auth ----------

fastify.post('/v1/auth/login', async (req, reply) => {
  const { email, password } = req.body || {};
  if (!email || !password) return reply.code(400).send({ error: 'email and password required' });
  const { rows } = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash)))
    return reply.code(401).send({ error: 'invalid credentials' });
  if (user.status !== 'active') return reply.code(403).send({ error: `account ${user.status}` });
  return {
    access_token: signAccess(user),
    refresh_token: await issueRefresh(user.id),
    token_type: 'bearer',
    expires_in: 900,
    user: publicUser(user),
  };
});

fastify.post('/v1/auth/refresh', async (req, reply) => {
  const { refresh_token } = req.body || {};
  if (!refresh_token) return reply.code(400).send({ error: 'refresh_token required' });
  const { rows } = await pool.query(
    `UPDATE refresh_tokens SET revoked_at=now()
     WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING user_id`,
    [sha256(refresh_token)]);
  if (!rows.length) return reply.code(401).send({ error: 'invalid refresh token' });
  const { rows: [user] } = await pool.query(
    "SELECT * FROM users WHERE id=$1 AND status='active'", [rows[0].user_id]);
  if (!user) return reply.code(401).send({ error: 'invalid refresh token' });
  // Rotation: the presented token is revoked, a fresh pair is issued.
  return {
    access_token: signAccess(user),
    refresh_token: await issueRefresh(user.id),
    token_type: 'bearer',
    expires_in: 900,
    user: publicUser(user),
  };
});

fastify.post('/v1/auth/logout', async (req) => {
  const { refresh_token } = req.body || {};
  if (refresh_token) {
    await pool.query('UPDATE refresh_tokens SET revoked_at=now() WHERE token_hash=$1', [sha256(refresh_token)]);
  }
  return { ok: true };
});

fastify.get('/v1/me', { preHandler: fastify.auth }, async (req) => {
  const { rows: [u] } = await pool.query(
    'SELECT id,email,full_name,role,status FROM users WHERE id=$1', [req.user.sub]);
  if (!u) return { error: 'not found' };
  return { user: publicUser(u) };
});

// ---------- services catalog (browse) ----------

fastify.get('/v1/services', { preHandler: fastify.auth }, async (req) => {
  const { category } = req.query || {};
  const { rows } = await pool.query(
    `SELECT s.id, s.title, s.description, s.base_price, s.is_active,
            c.slug AS category, p.business_name AS provider_name, s.provider_id
       FROM services s
       LEFT JOIN categories c ON c.id = s.category_id
       JOIN providers p ON p.id = s.provider_id AND p.status = 'approved'
      WHERE s.is_active AND ($1::text IS NULL OR c.slug = $1)
      ORDER BY s.created_at DESC`,
    [category || null]);
  return { services: rows };
});

// ---------- bookings ----------

const BOOKING_SELECT = `
  SELECT b.id, b.customer_id, b.provider_id, b.service_id, b.status,
         b.scheduled_at, b.address, b.notes, b.price, b.created_at,
         s.title AS service_title, p.business_name AS provider_name,
         cu.full_name AS customer_name
    FROM bookings b
    LEFT JOIN services s ON s.id = b.service_id
    JOIN providers p ON p.id = b.provider_id
    JOIN users cu ON cu.id = b.customer_id`;

fastify.post('/v1/bookings', { preHandler: fastify.auth }, async (req, reply) => {
  if (req.user.role !== 'customer') return reply.code(403).send({ error: 'customers only' });
  const { service_id, scheduled_at, address, notes } = req.body || {};
  const { rows: [svc] } = await pool.query(
    'SELECT id, provider_id, base_price FROM services WHERE id=$1 AND is_active', [service_id]);
  if (!svc) return reply.code(404).send({ error: 'service not found' });
  const { rows: [b] } = await pool.query(
    `INSERT INTO bookings(customer_id,provider_id,service_id,scheduled_at,address,notes,price)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [req.user.sub, svc.provider_id, service_id, scheduled_at || null, address || '', notes || '', svc.base_price]);
  const { rows: [full] } = await pool.query(`${BOOKING_SELECT} WHERE b.id=$1`, [b.id]);
  return reply.code(201).send({ booking: full });
});

fastify.get('/v1/bookings', { preHandler: fastify.auth }, async (req) => {
  const { role, sub } = req.user;
  let rows;
  if (role === 'customer') {
    ({ rows } = await pool.query(`${BOOKING_SELECT} WHERE b.customer_id=$1 ORDER BY b.created_at DESC`, [sub]));
  } else if (role === 'provider') {
    ({ rows } = await pool.query(
      `${BOOKING_SELECT} JOIN providers pp ON pp.id=b.provider_id AND pp.user_id=$1
       ORDER BY b.created_at DESC`, [sub]));
  } else {
    ({ rows } = await pool.query(`${BOOKING_SELECT} ORDER BY b.created_at DESC`));
  }
  return { bookings: rows };
});

// Single-booking read: owning customer, assigned provider, or admin.
// Mirrors the bookings SELECT RLS policy (customer_id=uid OR provider.user_id=uid).
async function loadBookingAuthorized(id, user) {
  const { rows: [b] } = await pool.query(
    `${BOOKING_SELECT} LEFT JOIN providers bp ON bp.id=b.provider_id
     WHERE b.id=$1 AND ($2='admin' OR b.customer_id=$3 OR bp.user_id=$3)`,
    [id, user.role, user.sub]);
  return b;
}

fastify.get('/v1/bookings/:id', { preHandler: fastify.auth }, async (req, reply) => {
  const b = await loadBookingAuthorized(req.params.id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' }); // 404 over 403: no existence leak
  return { booking: b };
});

const PROVIDER_TRANSITIONS = { accepted: ['pending'], declined: ['pending'], in_progress: ['accepted'], completed: ['in_progress'] };
const CUSTOMER_TRANSITIONS = { cancelled: ['pending', 'accepted'] };

fastify.patch('/v1/bookings/:id/status', { preHandler: fastify.auth }, async (req, reply) => {
  const target = (req.body || {}).status;
  const transitions = req.user.role === 'provider' ? PROVIDER_TRANSITIONS
    : req.user.role === 'customer' ? CUSTOMER_TRANSITIONS : null;
  if (!transitions || !transitions[target]) return reply.code(400).send({ error: 'unsupported transition' });
  const b = await loadBookingAuthorized(req.params.id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' });
  if (!transitions[target].includes(b.status))
    return reply.code(409).send({ error: `cannot move ${b.status} -> ${target}` });
  await pool.query('UPDATE bookings SET status=$1, updated_at=now() WHERE id=$2', [target, b.id]);
  return { booking: { ...b, status: target } };
});

// ---------- boot ----------

async function main() {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is required');
  await migrate();
  await seed();
  await fastify.listen({ port: PORT, host: '0.0.0.0' });
}

main().catch((e) => { fastify.log.error(e); process.exit(1); });
