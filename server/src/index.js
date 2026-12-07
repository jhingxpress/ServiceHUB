// ServiceHub API slice 1: auth (JWT access + rotating refresh), service
// browsing, booking creation, and role-scoped booking access. Replaces the
// Supabase Auth/PostgREST surface used by these flows; authorization rules
// below re-implement the equivalent RLS policies.
const fastify = require('fastify')({ logger: { level: 'info' } });
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { migrate, seed } = require('./migrate');

// numeric -> float (clients call .toFixed etc.; pg would return strings)
require('pg').types.setTypeParser(1700, parseFloat);

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = Number(process.env.PORT || 8080);
// Booking photo storage: dedicated private volume; served only through the
// authorized endpoints below — never nginx, never booking lists.
const UPLOAD_DIR = process.env.UPLOAD_DIR || '/var/lib/servicehub-uploads';
const PHOTO_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_PHOTOS_PER_BOOKING = 8;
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
    `SELECT s.id, s.name, s.description, s.price, s.is_active,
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
         s.name AS service_title, p.business_name AS provider_name,
         cu.full_name AS customer_name
    FROM bookings b
    LEFT JOIN services s ON s.id = b.service_id
    JOIN providers p ON p.id = b.provider_id
    JOIN users cu ON cu.id = b.customer_id`;

fastify.post('/v1/bookings', { preHandler: fastify.auth }, async (req, reply) => {
  if (req.user.role !== 'customer') return reply.code(403).send({ error: 'customers only' });
  const { service_id, scheduled_at, address, notes, client_key } = req.body || {};
  const { rows: [svc] } = await pool.query(
    'SELECT id, provider_id, price FROM services WHERE id=$1 AND is_active', [service_id]);
  if (!svc) return reply.code(404).send({ error: 'service not found' });
  const client = await pool.connect();
  let bookingId;
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query(
      `INSERT INTO bookings(customer_id,provider_id,service_id,scheduled_at,address,notes,price,client_key)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (customer_id, client_key) WHERE client_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [req.user.sub, svc.provider_id, service_id, scheduled_at || null, address || '', notes || '', svc.price,
       client_key || null]);
    if (!b) {
      // Idempotent replay: the first request committed; the client's
      // response was lost. Return the same booking only when the payload
      // matches — a key reused with different details is a conflict.
      const { rows: [existing] } = await client.query(
        'SELECT * FROM bookings WHERE client_key=$1 AND customer_id=$2',
        [client_key, req.user.sub]);
      await client.query('COMMIT');
      if (!existing) return reply.code(409).send({ error: 'client_key already in use' });
      const sameSchedule = !scheduled_at || !existing.scheduled_at
        || new Date(scheduled_at).toISOString() === new Date(existing.scheduled_at).toISOString();
      if (existing.service_id !== service_id || (existing.address || '') !== (address || '')
        || (existing.notes || '') !== (notes || '') || !sameSchedule)
        return reply.code(409).send({ error: 'client_key reused with different booking' });
      const { rows: [full] } = await pool.query(`${BOOKING_SELECT} WHERE b.id=$1`, [existing.id]);
      return reply.code(200).send({ booking: full });
    }
    bookingId = b.id;
    // Same-transaction notification to the assigned provider: a retried
    // request rolls back with the insert, never duplicates.
    await client.query(
      `INSERT INTO notifications(user_id,booking_id,type,title,body)
       VALUES($1,$2,'booking_created',$3,$4)`,
      [svc.provider_id, b.id, 'New booking request',
       `${req.user.name || 'A customer'} booked a service for ${scheduled_at || 'an unscheduled time'}`]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  const { rows: [full] } = await pool.query(`${BOOKING_SELECT} WHERE b.id=$1`, [bookingId]);
  return reply.code(201).send({ booking: full });
});

fastify.get('/v1/bookings', { preHandler: fastify.auth }, async (req) => {
  const { role, sub } = req.user;
  let rows;
  if (role === 'customer') {
    ({ rows } = await pool.query(`${BOOKING_SELECT} WHERE b.customer_id=$1 ORDER BY b.created_at DESC`, [sub]));
  } else if (role === 'provider') {
    // providers.id = user id; bookings.provider_id = that same id.
    ({ rows } = await pool.query(
      `${BOOKING_SELECT} WHERE b.provider_id=$1 ORDER BY b.created_at DESC`, [sub]));
  } else {
    ({ rows } = await pool.query(`${BOOKING_SELECT} ORDER BY b.created_at DESC`));
  }
  return { bookings: rows };
});

// Single-booking read: owning customer, assigned provider, or admin.
// Mirrors the bookings SELECT RLS policy (customer_id=uid OR provider.user_id=uid).
async function loadBookingAuthorized(id, user) {
  const { rows: [b] } = await pool.query(
    `${BOOKING_SELECT} WHERE b.id=$1 AND ($2='admin' OR b.customer_id=$3 OR b.provider_id=$3)`,
    [id, user.role, user.sub]);
  return b;
}

fastify.get('/v1/bookings/:id', { preHandler: fastify.auth }, async (req, reply) => {
  const b = await loadBookingAuthorized(req.params.id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' }); // 404 over 403: no existence leak
  return { booking: b };
});

const PROVIDER_TRANSITIONS = {
  accepted: ['pending'],
  rejected: ['pending'],
  on_the_way: ['accepted'],
  arrived: ['on_the_way'],
  in_progress: ['arrived'],
  completed: ['in_progress'],
};
const CUSTOMER_TRANSITIONS = { cancelled: ['pending', 'accepted', 'on_the_way', 'arrived'] };

fastify.patch('/v1/bookings/:id/status', { preHandler: fastify.auth }, async (req, reply) => {
  const target = (req.body || {}).status;
  const transitions = req.user.role === 'provider' ? PROVIDER_TRANSITIONS
    : req.user.role === 'customer' ? CUSTOMER_TRANSITIONS : null;
  if (!transitions || !transitions[target]) return reply.code(400).send({ error: 'unsupported transition' });
  const b = await loadBookingAuthorized(req.params.id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' });
  if (!transitions[target].includes(b.status))
    return reply.code(409).send({ error: `cannot move ${b.status} -> ${target}` });
  // Status change + recipient notification in one transaction: rejected
  // transitions and retries can never emit a misleading or duplicate notice.
  const recipient = req.user.role === 'provider' ? b.customer_id : b.provider_id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE bookings SET status=$1, updated_at=now() WHERE id=$2', [target, b.id]);
    await client.query(
      `INSERT INTO notifications(user_id,booking_id,type,title,body)
       VALUES($1,$2,'booking_status',$3,$4)`,
      [recipient, b.id, `Booking ${target.replace(/_/g, ' ')}`,
       `${b.service_title || 'Booking'} moved to ${target.replace(/_/g, ' ')}`]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  return { booking: { ...b, status: target } };
});

// ---------- notifications (recipient-scoped) ----------
fastify.get('/v1/notifications', { preHandler: fastify.auth }, async (req) => {
  const { rows } = await pool.query(
    `SELECT id, booking_id, type, title, body, is_read, created_at
       FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`,
    [req.user.sub]);
  const { rows: [u] } = await pool.query(
    'SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND is_read = false',
    [req.user.sub]);
  return { notifications: rows, unread: u.n };
});

fastify.post('/v1/notifications/read', { preHandler: fastify.auth }, async (req, reply) => {
  const { ids, all } = req.body || {};
  if (all === true) {
    await pool.query(
      'UPDATE notifications SET is_read=true WHERE user_id=$1 AND is_read = false',
      [req.user.sub]);
  } else if (Array.isArray(ids) && ids.length) {
    await pool.query(
      'UPDATE notifications SET is_read=true WHERE user_id=$1 AND id=ANY($2::uuid[]) AND is_read = false',
      [req.user.sub, ids]);
  } else {
    return reply.code(400).send({ error: 'ids or all:true required' });
  }
  const { rows: [u] } = await pool.query(
    'SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND is_read = false',
    [req.user.sub]);
  return { unread: u.n };
});

// ---------- booking photos ----------
// Raw image bodies (no multipart): Content-Type carries the media type.
for (const t of Object.keys(PHOTO_TYPES)) {
  fastify.addContentTypeParser(t, { parseAs: 'buffer', bodyLimit: MAX_PHOTO_BYTES }, (req, body, done) => done(null, body));
}
const photoRow = (r) => ({ id: r.id, filename: r.filename, content_type: r.content_type, size: r.size, created_at: r.created_at });

// Upload: authorized for the booking's customer or assigned provider.
// Dedupe by (booking_id, sha256): a lost-response retry returns the same row.
fastify.post('/v1/bookings/:id/photos', { preHandler: fastify.auth }, async (req, reply) => {
  const ct = (req.headers['content-type'] || '').split(';')[0];
  const ext = PHOTO_TYPES[ct];
  if (!ext) return reply.code(415).send({ error: 'unsupported image type — jpeg, png or webp' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'empty file' });
  if (buf.length > MAX_PHOTO_BYTES) return reply.code(413).send({ error: 'photo over 5 MB' });
  const b = await loadBookingAuthorized(req.params.id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' });
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const rel = `${b.id}/${crypto.randomUUID()}${ext}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [b.id]);
    const { rows: [c] } = await client.query(
      'SELECT count(*)::int AS n FROM booking_photos WHERE booking_id=$1', [b.id]);
    if (c.n >= MAX_PHOTOS_PER_BOOKING) {
      await client.query('ROLLBACK');
      return reply.code(409).send({ error: 'photo limit reached (8 per booking)' });
    }
    const { rows: [ins] } = await client.query(
      `INSERT INTO booking_photos(booking_id,filename,content_type,size,sha256,uploaded_by)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (booking_id,sha256) DO NOTHING RETURNING *`,
      [b.id, rel, ct, buf.length, sha, req.user.sub]);
    if (!ins) {
      const { rows: [dup] } = await client.query(
        'SELECT * FROM booking_photos WHERE booking_id=$1 AND sha256=$2', [b.id, sha]);
      await client.query('COMMIT');
      return reply.code(200).send({ photo: photoRow(dup) });
    }
    await client.query('COMMIT');
    // Row committed; persist the binary. On write failure drop the row so a
    // retry can never see metadata without a file.
    try {
      const dir = path.join(UPLOAD_DIR, b.id);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(UPLOAD_DIR, rel), buf);
    } catch (e) {
      await pool.query('DELETE FROM booking_photos WHERE id=$1', [ins.id]).catch(() => {});
      throw e;
    }
    return reply.code(201).send({ photo: photoRow(ins) });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
});

fastify.get('/v1/bookings/:id/photos', { preHandler: fastify.auth }, async (req, reply) => {
  const b = await loadBookingAuthorized(req.params.id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' });
  const { rows } = await pool.query(
    'SELECT * FROM booking_photos WHERE booking_id=$1 ORDER BY created_at', [b.id]);
  return { photos: rows.map(photoRow) };
});

// Binary fetch: same booking scope (customer or assigned provider only).
fastify.get('/v1/photos/:pid', { preHandler: fastify.auth }, async (req, reply) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.pid)) return reply.code(404).send({ error: 'photo not found' });
  const { rows: [p] } = await pool.query(
    `SELECT bp.*, b.customer_id, b.provider_id
       FROM booking_photos bp JOIN bookings b ON b.id = bp.booking_id
      WHERE bp.id=$1`, [req.params.pid]);
  if (!p || req.user.role !== 'admin' && p.customer_id !== req.user.sub && p.provider_id !== req.user.sub)
    return reply.code(404).send({ error: 'photo not found' });
  const file = path.join(UPLOAD_DIR, p.filename);
  if (!file.startsWith(path.resolve(UPLOAD_DIR)) || !fs.existsSync(file))
    return reply.code(404).send({ error: 'photo not found' });
  reply.type(p.content_type);
  return reply.send(fs.createReadStream(file));
});

// ---------- booking chat (text-only) ----------
// Mirrors the app's chat rules: threads live for bookings where a provider is
// engaged — accepted through completed (Expo's list also covers the
// on_the_way/arrived transitions between them). Unrelated users get 404 via
// loadBookingAuthorized — no existence leak.
const CHAT_STATUSES = new Set(['accepted', 'on_the_way', 'arrived', 'in_progress', 'completed']);
const msgRow = (m) => ({ id: m.id, booking_id: m.booking_id, sender_id: m.sender_id,
  receiver_id: m.receiver_id, content: m.content, is_read: m.is_read, created_at: m.created_at });

async function loadChatBooking(id, user, reply) {
  const b = await loadBookingAuthorized(id, user);
  if (!b) { reply.code(404).send({ error: 'booking not found' }); return null; }
  if (!CHAT_STATUSES.has(b.status)) {
    reply.code(403).send({ error: 'messaging closed for this booking' });
    return null;
  }
  return b;
}

// Recent history on open (?limit), older pages (?before=<msg id>), and new
// messages while visible (?after=<msg id>) — cursor-stable via (created_at,id).
fastify.get('/v1/bookings/:id/messages', { preHandler: fastify.auth }, async (req, reply) => {
  const b = await loadChatBooking(req.params.id, req.user, reply);
  if (!b) return;
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
  const { before, after } = req.query;
  let rows, has_more = false;
  if (after) {
    const { rows: [c] } = await pool.query(
      'SELECT created_at FROM messages WHERE id=$1 AND booking_id=$2', [after, b.id]);
    ({ rows } = c ? await pool.query(
      `SELECT * FROM messages WHERE booking_id=$1 AND (created_at,id) > ($2,$3::uuid)
       ORDER BY created_at, id LIMIT $4`, [b.id, c.created_at, after, limit]) : { rows: [] });
  } else if (before) {
    const { rows: [c] } = await pool.query(
      'SELECT created_at FROM messages WHERE id=$1 AND booking_id=$2', [before, b.id]);
    if (!c) return reply.code(400).send({ error: 'bad before cursor' });
    ({ rows } = await pool.query(
      `SELECT * FROM messages WHERE booking_id=$1 AND (created_at,id) < ($2,$3::uuid)
       ORDER BY created_at DESC, id DESC LIMIT $4`, [b.id, c.created_at, before, limit + 1]));
    has_more = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  } else {
    ({ rows } = await pool.query(
      `SELECT * FROM messages WHERE booking_id=$1
       ORDER BY created_at DESC, id DESC LIMIT $2`, [b.id, limit + 1]));
    has_more = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  }
  return { messages: rows.map(msgRow), has_more };
});

// Send: dedupe on (booking_id, sender_id, client_key) — a retried send after
// a lost response returns the same message; a reused key with different
// content is a conflict. The receiver's notification is in the same txn, so
// a replay can never double-notify.
fastify.post('/v1/bookings/:id/messages', { preHandler: fastify.auth }, async (req, reply) => {
  const b = await loadChatBooking(req.params.id, req.user, reply);
  if (!b) return;
  const { content, client_key } = req.body || {};
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text || text.length > 2000)
    return reply.code(400).send({ error: 'message must be 1-2000 characters' });
  const receiver = req.user.sub === b.customer_id ? b.provider_id : b.customer_id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [m] } = await client.query(
      `INSERT INTO messages(booking_id,sender_id,receiver_id,content,message_type,client_key)
       VALUES($1,$2,$3,$4,'text',$5)
       ON CONFLICT (booking_id,sender_id,client_key) WHERE client_key IS NOT NULL DO NOTHING
       RETURNING *`, [b.id, req.user.sub, receiver, text, client_key || null]);
    if (!m) {
      const { rows: [existing] } = await client.query(
        'SELECT * FROM messages WHERE booking_id=$1 AND sender_id=$2 AND client_key=$3',
        [b.id, req.user.sub, client_key]);
      await client.query('COMMIT');
      if (!existing) return reply.code(409).send({ error: 'client_key already in use' });
      if ((existing.content || '') !== text)
        return reply.code(409).send({ error: 'client_key reused with different content' });
      return reply.code(200).send({ message: msgRow(existing) });
    }
    await client.query(
      `INSERT INTO notifications(user_id,booking_id,type,title,body)
       VALUES($1,$2,'chat_message',$3,$4)`,
      [receiver, b.id, `Message from ${req.user.name || 'the other party'}`,
       text.slice(0, 120)]);
    await client.query('COMMIT');
    return reply.code(201).send({ message: msgRow(m) });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
});

// Mark the caller's incoming messages (and matching chat notifications) read.
fastify.post('/v1/bookings/:id/messages/read', { preHandler: fastify.auth }, async (req, reply) => {
  const b = await loadChatBooking(req.params.id, req.user, reply);
  if (!b) return;
  const { rowCount } = await pool.query(
    'UPDATE messages SET is_read=true WHERE booking_id=$1 AND receiver_id=$2 AND NOT is_read',
    [b.id, req.user.sub]);
  await pool.query(
    `UPDATE notifications SET is_read=true
     WHERE user_id=$1 AND type='chat_message' AND booking_id=$2 AND NOT is_read`,
    [req.user.sub, b.id]);
  return { marked: rowCount };
});

// ---------- generic REST surface (web facade backend) ----------
// The web build speaks to this through a supabase-js-compatible facade:
// list/insert/update here enforce the role-scoped row policies; filters,
// ordering and embeds are applied client-side by the facade.

const REST_TABLES = new Set([
  'users','categories','providers','services','service_images','service_options',
  'provider_views','favorite_providers','reviews','saved_locations','availability',
  'bookings','provider_checklist','provider_performance','provider_score',
  'featured_requests','featured_payments','messages','notifications',
]);

// Row-scope SQL per table ($1 = requester id, $2 = role). Public-catalog
// tables return all rows; owner-scoped tables restrict to the requester.
const ROW_SCOPE = {
  users:            'id=$1',
  bookings:         '(customer_id=$1 OR provider_id=$1)',
  messages:         '(sender_id=$1 OR receiver_id=$1)',
  notifications:    'user_id=$1',
  saved_locations:  'user_id=$1',
  favorite_providers:'customer_id=$1',
  reviews:          '(customer_id=$1 OR provider_id=$1 OR is_visible)',
  provider_views:   '(provider_id=$1 OR user_id=$1)',
  provider_checklist:'provider_id=$1',
  provider_performance:'provider_id=$1',
  provider_score:   'provider_id=$1',
  featured_requests:'provider_id=$1',
  featured_payments:'provider_id=$1',
};

fastify.get('/v1/rest/:table', { preHandler: fastify.auth }, async (req, reply) => {
  const { table } = req.params;
  if (!REST_TABLES.has(table)) return reply.code(404).send({ error: 'unknown table' });
  const scope = req.user.role === 'admin' ? 'true' : (ROW_SCOPE[table] || 'true');
  const params = scope.includes('$1') ? [req.user.sub] : [];
  try {
    const { rows } = await pool.query(`SELECT * FROM "${table}" WHERE ${scope}`, params);
    return { rows };
  } catch (e) {
    req.log.warn({ table, err: e.message }, 'rest query failed');
    return { rows: [] }; // empty relation over crash: unprovisioned feature renders empty
  }
});

// Inserts: owner columns are force-set to the requester; catalog writes denied.
const INSERT_OWNER_COL = { saved_locations: 'user_id', favorite_providers: 'customer_id',
  provider_views: 'user_id', notifications: 'user_id', messages: 'sender_id', reviews: 'customer_id' };

fastify.post('/v1/rest/:table', { preHandler: fastify.auth }, async (req, reply) => {
  const { table } = req.params;
  const body = req.body || {};
  if (table === 'bookings') {
    if (req.user.role !== 'customer') return reply.code(403).send({ error: 'customers only' });
    const { rows: [b] } = await pool.query(
      `INSERT INTO bookings(customer_id,provider_id,service_id,scheduled_at,scheduled_date,
         scheduled_time,address,location,latitude,longitude,booking_city,booking_province,
         photo_urls,notes,total_amount,price,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,COALESCE($17,'pending'))
       RETURNING *`,
      [req.user.sub, body.provider_id, body.service_id || null, body.scheduled_at || null,
       body.scheduled_date || null, body.scheduled_time || null,
       body.address || body.location || '', body.location || null,
       body.latitude || null, body.longitude || null,
       body.booking_city || null, body.booking_province || null,
       body.photo_urls || null, body.notes || '', body.total_amount || null,
       body.price || body.total_amount || null, body.status]);
    return reply.code(201).send({ rows: [b] });
  }
  const col = INSERT_OWNER_COL[table];
  if (!col) return reply.code(403).send({ error: 'writes not allowed' });
  const entries = Object.entries(body).filter(([k]) => k !== 'id' && k !== col);
  entries.push([col, req.user.sub]);
  const cols = entries.map(([k]) => `"${k}"`).join(',');
  const vals = entries.map(([, v]) => v);
  const ph = entries.map((_, i) => `$${i + 1}`).join(',');
  const { rows: [r] } = await pool.query(
    `INSERT INTO "${table}"(${cols}) VALUES(${ph}) RETURNING *`, vals);
  return reply.code(201).send({ rows: [r] });
});

// Updates: bookings status transitions only (same rules as the typed route).
fastify.patch('/v1/rest/:table', { preHandler: fastify.auth }, async (req, reply) => {
  const { table } = req.params;
  const { id, patch } = req.body || {};
  if (table !== 'bookings' || !id) return reply.code(403).send({ error: 'updates not allowed' });
  const target = patch.status;
  const transitions = req.user.role === 'provider' ? PROVIDER_TRANSITIONS
    : req.user.role === 'customer' ? CUSTOMER_TRANSITIONS : null;
  if (!transitions || !transitions[target]) return reply.code(400).send({ error: 'unsupported transition' });
  const b = await loadBookingAuthorized(id, req.user);
  if (!b) return reply.code(404).send({ error: 'booking not found' });
  if (!transitions[target].includes(b.status)) return reply.code(409).send({ error: `cannot move ${b.status} -> ${target}` });
  const { rows: [r] } = await pool.query(
    'UPDATE bookings SET status=$1, updated_at=now() WHERE id=$2 RETURNING *', [target, id]);
  return { rows: [r] };
});

// RPC stubs: feature-level functions land in later slices; return empty
// results so screens render defaults instead of crashing.
fastify.post('/v1/rpc/:fn', { preHandler: fastify.auth }, async () => ({}));

// ---------- boot ----------

async function main() {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is required');
  await migrate();
  await seed();
  await fastify.listen({ port: PORT, host: '0.0.0.0' });
}

main().catch((e) => { fastify.log.error(e); process.exit(1); });
