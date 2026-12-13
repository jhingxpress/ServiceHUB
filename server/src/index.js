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
      `INSERT INTO bookings(customer_id,provider_id,service_id,scheduled_at,scheduled_date,scheduled_time,
         address,notes,price,client_key)
       VALUES($1,$2,$3,$4::timestamptz,$4::timestamptz::date,$4::timestamptz::time,$5,$6,$7,$8)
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

// One transition implementation for both PATCH routes. The legality check
// lives inside the UPDATE's WHERE — the row lock a concurrent winner holds
// makes the loser re-evaluate status=ANY() against the NEW status, match 0
// rows, and roll back before its notification insert ever runs. Exactly one
// request can commit a given transition.
async function applyBookingTransition(id, target, user) {
  const transitions = user.role === 'provider' ? PROVIDER_TRANSITIONS
    : user.role === 'customer' ? CUSTOMER_TRANSITIONS : null;
  if (!transitions || !transitions[target]) return { code: 400, error: 'unsupported transition' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query(
      `UPDATE bookings SET status=$1, updated_at=now()
        WHERE id=$2 AND status = ANY($3::text[])
          AND ($4='admin' OR customer_id=$5 OR provider_id=$5)
        RETURNING *`,
      [target, id, transitions[target], user.role, user.sub]);
    if (!b) {
      await client.query('ROLLBACK');
      // 404 vs 409 without leaking existence: re-check under the same
      // authorization rule as GET /v1/bookings/:id.
      const cur = await loadBookingAuthorized(id, user);
      if (!cur) return { code: 404, error: 'booking not found' };
      return { code: 409, error: `cannot move ${cur.status} -> ${target}` };
    }
    const { rows: [view] } = await client.query(
      `${BOOKING_SELECT} WHERE b.id=$1`, [b.id]);
    const recipient = user.role === 'provider' ? b.customer_id : b.provider_id;
    await client.query(
      `INSERT INTO notifications(user_id,booking_id,type,title,body)
       VALUES($1,$2,'booking_status',$3,$4)`,
      [recipient, b.id, `Booking ${target.replace(/_/g, ' ')}`,
       `${view?.service_title || 'Booking'} moved to ${target.replace(/_/g, ' ')}`]);
    await client.query('COMMIT');
    return { code: 200, booking: b, view };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

fastify.patch('/v1/bookings/:id/status', { preHandler: fastify.auth }, async (req, reply) => {
  const r = await applyBookingTransition(req.params.id, (req.body || {}).status, req.user);
  if (r.error) return reply.code(r.code).send({ error: r.error });
  return { booking: r.view };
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
// Re-point a stored /v1/photos URL at a different photo row (same bytes,
// canonical attachment) — preserves scheme/host/path prefix and swaps
// the capability key to the target row's.
const canonicalPhotoUrl = (rawUrl, photo) => {
  try {
    const u = new URL(rawUrl);
    u.pathname = u.pathname.replace(
      /\/v1\/photos\/[0-9a-f-]{36}/i, `/v1/photos/${photo.id}`);
    if (photo.access_key) u.searchParams.set('k', photo.access_key);
    return u.toString();
  } catch { return rawUrl; }
};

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
      `SELECT count(*)::int AS n FROM booking_photos
        WHERE booking_id=$1 AND kind='booking'`, [b.id]);
    if (c.n >= MAX_PHOTOS_PER_BOOKING) {
      await client.query('ROLLBACK');
      return reply.code(409).send({ error: 'photo limit reached (8 per booking)' });
    }
    const { rows: [ins] } = await client.query(
      `INSERT INTO booking_photos(booking_id,filename,content_type,size,sha256,uploaded_by)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (booking_id,sha256,kind) DO NOTHING RETURNING *`,
      [b.id, rel, ct, buf.length, sha, req.user.sub]);
    if (!ins) {
      const { rows: [dup] } = await client.query(
        `SELECT * FROM booking_photos
          WHERE booking_id=$1 AND sha256=$2 AND kind='booking'`, [b.id, sha]);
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
    `SELECT * FROM booking_photos WHERE booking_id=$1 AND kind='booking'
      ORDER BY created_at`, [b.id]);
  return { photos: rows.map(photoRow) };
});

// Pre-booking upload for the original Expo flow: the app uploads the photo
// first (Supabase storage semantics) and references the URL in
// booking.photo_urls. The row starts with booking_id NULL and is claimed by
// the bookings INSERT handlers when the URL appears there.
fastify.post('/v1/uploads', { preHandler: fastify.auth }, async (req, reply) => {
  const ct = (req.headers['content-type'] || '').split(';')[0];
  const ext = PHOTO_TYPES[ct];
  if (!ext) return reply.code(415).send({ error: 'unsupported image type — jpeg, png or webp' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'empty file' });
  if (buf.length > MAX_PHOTO_BYTES) return reply.code(413).send({ error: 'photo over 5 MB' });
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  // Retried upload after a lost response: return the existing row instead
  // of writing the bytes twice — but only an UNLINKED one. A row already
  // claimed onto a booking stays bound to it; minting a fresh unlinked row
  // keeps every upload claimable (same image sent to a new conversation).
  const { rows: [dup] } = await pool.query(
    'SELECT * FROM booking_photos WHERE uploaded_by=$1 AND sha256=$2 AND booking_id IS NULL ORDER BY created_at LIMIT 1',
    [req.user.sub, sha]);
  if (dup) {
    // Rows created by the booking-scoped endpoint have no access_key — mint
    // one so the returned capability URL is actually fetchable.
    let key = dup.access_key;
    if (!key) {
      key = crypto.randomBytes(24).toString('hex');
      await pool.query('UPDATE booking_photos SET access_key=$1 WHERE id=$2', [key, dup.id]);
    }
    return reply.code(200).send({ photo: { ...photoRow(dup), access_key: key } });
  }
  const key = crypto.randomBytes(24).toString('hex');
  const rel = `unlinked/${crypto.randomUUID()}${ext}`;
  const { rows: [ins] } = await pool.query(
    `INSERT INTO booking_photos(booking_id,filename,content_type,size,sha256,uploaded_by,access_key)
     VALUES(NULL,$1,$2,$3,$4,$5,$6)
     ON CONFLICT (uploaded_by,sha256) WHERE booking_id IS NULL DO NOTHING
     RETURNING *`, [rel, ct, buf.length, sha, req.user.sub, key]);
  if (!ins) {
    const { rows: [d2] } = await pool.query(
      'SELECT * FROM booking_photos WHERE uploaded_by=$1 AND sha256=$2 AND booking_id IS NULL ORDER BY created_at LIMIT 1',
      [req.user.sub, sha]);
    return reply.code(200).send({ photo: { ...photoRow(d2), access_key: d2.access_key } });
  }
  try {
    await fsp.mkdir(path.join(UPLOAD_DIR, 'unlinked'), { recursive: true });
    await fsp.writeFile(path.join(UPLOAD_DIR, rel), buf);
  } catch (e) {
    await pool.query('DELETE FROM booking_photos WHERE id=$1', [ins.id]).catch(() => {});
    throw e;
  }
  return reply.code(201).send({ photo: { ...photoRow(ins), access_key: key } });
});

// Binary fetch. Two credentials:
//  - ?k=<access_key> — a per-photo capability secret minted at upload time,
//    used by <img> tags that cannot send Authorization (parity with the
//    original public 'booking-photos' bucket, but per-photo revocable).
//  - Bearer token — must be the booking's customer/assigned provider, an
//    admin, or the uploader of a not-yet-linked photo; strangers get 404.
fastify.get('/v1/photos/:pid', async (req, reply) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.pid)) return reply.code(404).send({ error: 'photo not found' });
  const { rows: [p] } = await pool.query(
    `SELECT bp.*, b.customer_id, b.provider_id,
            EXISTS (SELECT 1 FROM messages m
                     WHERE m.image_url LIKE '%/v1/photos/' || bp.id || '%') AS in_chat
       FROM booking_photos bp LEFT JOIN bookings b ON b.id = bp.booking_id
      WHERE bp.id=$1`, [req.params.pid]);
  if (!p) return reply.code(404).send({ error: 'photo not found' });
  const h = req.headers.authorization || '';
  let user = null;
  if (h.startsWith('Bearer ')) { try { user = jwt.verify(h.slice(7), JWT_SECRET); } catch { /* invalid */ } }
  // Chat media requires authenticated participant access — the ?k=
  // capability is only honored for photos that never became an
  // attachment (pre-booking uploads, photo_urls-bound photos).
  const byKey = !p.in_chat && p.kind !== 'chat'
    && req.query.k && p.access_key && req.query.k === p.access_key;
  let byUser = user && (user.role === 'admin' || p.uploaded_by === user.sub
    || (p.booking_id && (p.customer_id === user.sub || p.provider_id === user.sub)));
  if (!byUser && user && p.in_chat) {
    // Unlinked duplicate uploads referenced by a message still resolve
    // to the conversation's participants (migration 011 binds them;
    // this covers anything not yet migrated).
    const { rows: [part] } = await pool.query(
      `SELECT 1 FROM messages m JOIN bookings b2 ON b2.id = m.booking_id
        WHERE m.image_url LIKE '%/v1/photos/' || $1 || '%'
          AND (b2.customer_id = $2 OR b2.provider_id = $2) LIMIT 1`,
      [p.id, user.sub]);
    byUser = !!part;
  }
  if (!byKey && !byUser) return reply.code(404).send({ error: 'photo not found' });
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
  receiver_id: m.receiver_id, content: m.content, message_type: m.message_type,
  image_url: m.image_url, is_read: m.is_read, created_at: m.created_at });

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
  provider_views: 'user_id', messages: 'sender_id', reviews: 'customer_id' };

// Client-written notification types collapse onto the API-emitted classes so
// the app's own createNotification() call dedupes against the same-transaction
// notification the booking/message endpoints already wrote.
const NOTIF_CLASS = (t) => t === 'booking_submitted' ? 'booking_created'
  : /^booking_/.test(t || '') && t !== 'booking_created' ? 'booking_status' : t;

fastify.post('/v1/rest/:table', { preHandler: fastify.auth }, async (req, reply) => {
  const { table } = req.params;
  const body = req.body || {};
  if (table === 'bookings') {
    if (req.user.role !== 'customer') return reply.code(403).send({ error: 'customers only' });
    const client = await pool.connect();
    // Same "did I book the same thing?" comparison the insert uses — applied
    // to a client_key replay so a reused key with changed details is a 409.
    const sameBooking = (bookingId) => client.query(
      `SELECT (b.provider_id IS NOT DISTINCT FROM $2)
          AND (b.service_id IS NOT DISTINCT FROM $3)
          AND COALESCE(b.address,'') = $4
          AND COALESCE(b.notes,'') = $5
          AND (b.scheduled_at IS NOT DISTINCT FROM
             COALESCE($6::timestamptz, ($7::date + $8::time)::timestamptz)) AS same
         FROM bookings b WHERE b.id=$1`,
      [bookingId, body.provider_id || null, body.service_id || null,
       body.address || body.location || '', body.notes || '',
       body.scheduled_at || null, body.scheduled_date || null, body.scheduled_time || null]);
    const replayOrConflict = async (client, existing) => {
      const { rows: [{ same }] } = await sameBooking(existing.id);
      await client.query('COMMIT');
      if (same) return reply.code(200).send({ rows: [existing] });
      return reply.code(409).send({ error: 'client_key reused with different booking' });
    };
    try {
      await client.query('BEGIN');
      const clientKey = typeof body.client_key === 'string' && body.client_key
        ? body.client_key.slice(0, 128) : null;
      if (clientKey) {
        // Explicit idempotency key (POST /v1/bookings contract): serialize on
        // the key, replay the original row on a lost-response retry, 409 when
        // the same key carries different details.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [`booking-key:${req.user.sub}:${clientKey}`]);
        const { rows: [existing] } = await client.query(
          'SELECT * FROM bookings WHERE customer_id=$1 AND client_key=$2',
          [req.user.sub, clientKey]);
        if (existing) return await replayOrConflict(client, existing);
      } else {
        // Keyless legacy clients (older app builds, Lite): natural-key dedupe
        // — serialize on the booking's natural key, then return the existing
        // pending row instead of duplicating booking + notification.
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          [`booking:${req.user.sub}:${body.provider_id}:${body.service_id || ''}:` +
           `${body.scheduled_at || ''}:${body.scheduled_date || ''}:${body.scheduled_time || ''}:` +
           `${body.address || body.location || ''}`]);
        const { rows: [dup] } = await client.query(
          `SELECT * FROM bookings WHERE customer_id=$1 AND provider_id=$2 AND status='pending'
             AND created_at > now() - interval '2 minutes'
             AND COALESCE(service_id::text,'') = COALESCE($3::text,'')
             AND scheduled_at IS NOT DISTINCT FROM
               COALESCE($4::timestamptz, ($5::date + $6::time)::timestamptz)
             AND address = $7
           ORDER BY created_at DESC LIMIT 1`,
          [req.user.sub, body.provider_id, body.service_id || null,
           body.scheduled_at || null, body.scheduled_date || null,
           body.scheduled_time || null, body.address || body.location || '']);
        if (dup) { await client.query('COMMIT'); return reply.code(200).send({ rows: [dup] }); }
      }
      const { rows: [b] } = await client.query(
        `INSERT INTO bookings(customer_id,provider_id,service_id,scheduled_at,scheduled_date,
           scheduled_time,address,location,latitude,longitude,booking_city,booking_province,
           photo_urls,notes,total_amount,price,status,client_key)
         VALUES($1,$2,$3,
           COALESCE($4::timestamptz, ($5::date + $6::time)::timestamptz),
           COALESCE($5::date, $4::timestamptz::date),
           COALESCE($6::time, $4::timestamptz::time),
           $7,$8,$9,$10,$11,$12,$13,$14,$15,$16,COALESCE($17,'pending'),$18)
         ON CONFLICT (customer_id, client_key) WHERE client_key IS NOT NULL DO NOTHING
         RETURNING *`,
        [req.user.sub, body.provider_id, body.service_id || null, body.scheduled_at || null,
         body.scheduled_date || null, body.scheduled_time || null,
         body.address || body.location || '', body.location || null,
         body.latitude || null, body.longitude || null,
         body.booking_city || null, body.booking_province || null,
         body.photo_urls || null, body.notes || '', body.total_amount || null,
         body.price || body.total_amount || null, body.status, clientKey]);
      if (!b) {
        // Lost the insert race to a request that committed between our lock
        // check and the insert — treat it exactly like a replay.
        const { rows: [existing] } = await client.query(
          'SELECT * FROM bookings WHERE customer_id=$1 AND client_key=$2',
          [req.user.sub, clientKey]);
        return await replayOrConflict(client, existing);
      }
      // Claim pre-booking uploads whose capability URLs appear in photo_urls
      // (the original app stores getPublicUrl output verbatim there).
      const photoIds = (Array.isArray(body.photo_urls) ? body.photo_urls : [])
        .map((u) => (typeof u === 'string' ? u.match(/\/v1\/photos\/([0-9a-f-]{36})/i)?.[1] : null))
        .filter(Boolean);
      for (const pid of photoIds) {
        await client.query(
          `UPDATE booking_photos SET booking_id=$1, kind='booking'
            WHERE id=$2 AND uploaded_by=$3 AND booking_id IS NULL`,
          [b.id, pid, req.user.sub]);
      }
      // Same-transaction provider notification — identical to POST /v1/bookings:
      // a rejected insert or rolled-back retry can never emit a notice.
      await client.query(
        `INSERT INTO notifications(user_id,booking_id,type,title,body)
         VALUES($1,$2,'booking_created',$3,$4)`,
        [body.provider_id, b.id, 'New booking request',
         `${req.user.name || 'A customer'} booked a service`]);
      await client.query('COMMIT');
      return reply.code(201).send({ rows: [b] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  }
  if (table === 'notifications') {
    // The original app notifies recipients client-side (createNotification).
    // Recipient targeting: the requester and user_id must share the booking in
    // data.booking_id. Inserts dedupe (both directions) against notifications
    // the API writes transactionally — a double-write can never double-notify.
    const bid = body.booking_id || body.data?.booking_id || null;
    if (!body.user_id || typeof bid !== 'string' || !/^[0-9a-f-]{36}$/i.test(bid))
      return reply.code(403).send({ error: 'booking context required' });
    const { rows: [party] } = await pool.query(
      `SELECT 1 FROM bookings WHERE id=$1 AND (customer_id=$2 OR provider_id=$2)
         AND (customer_id=$3 OR provider_id=$3)`, [bid, req.user.sub, body.user_id]);
    if (!party) return reply.code(403).send({ error: 'recipient is not a booking party' });
    const cls = NOTIF_CLASS(body.type);
    const { rows: [r] } = await pool.query(
      `INSERT INTO notifications(user_id,booking_id,type,title,body,data,is_read)
       SELECT $1,$2,$3,$4,$5,$6,false
       WHERE NOT EXISTS (
         SELECT 1 FROM notifications
          WHERE user_id=$1 AND booking_id=$2 AND (type=$7 OR type=$8)
            AND created_at > now() - interval '5 minutes')
       RETURNING *`,
      [body.user_id, bid, body.type || 'general', body.title || '', body.body || '',
       JSON.stringify(body.data || {}), cls, body.type || 'general']);
    return reply.code(r ? 201 : 200).send({ rows: r ? [r] : [] });
  }
  if (table === 'messages') {
    // Sender is forced below; receiver must be the other booking party, and
    // the chat_message notification rides in the same transaction. Same
    // chat-open gate as POST /v1/bookings/:id/messages — a thread is closed
    // until a provider is engaged (pending/rejected bookings can't chat).
    // Same client_key contract as the dedicated endpoint: a retried send
    // after a lost response replays the original row, a reused key with a
    // changed payload is a 409, and the notification can never double-send.
    const b = await loadChatBooking(body.booking_id, req.user, reply);
    if (!b) return;
    const receiver = req.user.sub === b.customer_id ? b.provider_id : b.customer_id;
    const content = body.content || '';
    const msgType = body.message_type || 'text';
    let imageUrl = body.image_url || null;
    const clientKey = typeof body.client_key === 'string' && body.client_key
      ? body.client_key.slice(0, 128) : null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Resolve the /v1/photos attachment reference BEFORE inserting so
      // the stored row and any same-key retry compare against the same
      // canonical (booking-linked) URL. Rules:
      //   - must be the sender's own upload, unlinked or bound to THIS
      //     booking (someone else's or an elsewhere-bound photo -> 403).
      //   - unlinked + identical bytes already bound here -> store the
      //     existing bound row's reference (the durable attachment).
      //   - unlinked, no same-sha bound -> bind it after the insert.
      let bindPhotoId = null;
      let twinOf = null;
      const imgRef = typeof imageUrl === 'string'
        ? imageUrl.match(/\/v1\/photos\/([0-9a-f-]{36})/i) : null;
      if (imgRef) {
        const { rows: [ph] } = await client.query(
          'SELECT id, booking_id, uploaded_by, sha256, kind FROM booking_photos WHERE id=$1',
          [imgRef[1]]);
        if (!ph || ph.uploaded_by !== req.user.sub
            || (ph.booking_id !== null && ph.booking_id !== b.id)) {
          await client.query('ROLLBACK');
          return reply.code(403).send({ error: 'attachment is not yours or is used elsewhere' });
        }
        const chatCanon = async () => {
          const { rows: [canon] } = await client.query(
            `SELECT id, access_key FROM booking_photos
              WHERE booking_id=$1 AND sha256=$2 AND kind='chat'
              ORDER BY created_at LIMIT 1`, [b.id, ph.sha256]);
          return canon || null;
        };
        if (ph.booking_id === null) {
          // Unlinked upload: reuse the chat attachment a same-bytes send
          // already bound here, else bind this row as kind='chat' after
          // the insert. A same-sha 'booking' row must NOT be reused — a
          // message reference would kill its ?k= capability.
          const canon = await chatCanon();
          if (canon) imageUrl = canonicalPhotoUrl(imageUrl, canon);
          else bindPhotoId = ph.id;
        } else if (ph.kind !== 'chat') {
          // A declared booking photo referenced as a chat attachment
          // (same-key retry of a pre-migration ref, or a client echoing
          // photo_urls): keep the access classes on separate rows —
          // resolve to the chat twin, minted after the insert if absent.
          const canon = await chatCanon();
          if (canon) imageUrl = canonicalPhotoUrl(imageUrl, canon);
          else twinOf = ph.id;
        }
      }
      const { rows: [m] } = await client.query(
        `INSERT INTO messages(booking_id,sender_id,receiver_id,content,message_type,image_url,client_key)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (booking_id,sender_id,client_key) WHERE client_key IS NOT NULL DO NOTHING
         RETURNING *`,
        [b.id, req.user.sub, receiver, content, msgType, imageUrl, clientKey]);
      if (!m) {
        // Lost the insert race or the response — replay the committed row.
        const { rows: [existing] } = await client.query(
          'SELECT * FROM messages WHERE booking_id=$1 AND sender_id=$2 AND client_key=$3',
          [b.id, req.user.sub, clientKey]);
        await client.query('COMMIT');
        if (!existing) return reply.code(409).send({ error: 'client_key already in use' });
        if ((existing.content || '') !== content || existing.message_type !== msgType
            || (existing.image_url || null) !== imageUrl)
          return reply.code(409).send({ error: 'client_key reused with different content' });
        return reply.code(200).send({ rows: [existing] });
      }
      if (bindPhotoId || twinOf) {
        // Ensure a kind='chat' row for these bytes exists on this booking:
        // bind the unlinked upload (bindPhotoId) or mint a twin of the
        // declared booking photo (twinOf) sharing the same file. The
        // booking row stays kind='booking' so its ?k= capability keeps
        // working; the message always lands on a chat-access row.
        // SAVEPOINT: a concurrent send winning the (booking_id, sha256,
        // 'chat') race would otherwise abort the transaction — recover
        // instead of continuing a dead txn.
        await client.query('SAVEPOINT claim_photo');
        try {
          if (bindPhotoId) {
            const { rowCount } = await client.query(
              `UPDATE booking_photos SET booking_id=$1, kind='chat'
                WHERE id=$2 AND booking_id IS NULL`, [b.id, bindPhotoId]);
            if (rowCount !== 1) {
              // Another txn bound it first — fine only if it landed here
              // as a chat attachment (the ref already points at it).
              const { rows: [ph2] } = await client.query(
                'SELECT booking_id, kind FROM booking_photos WHERE id=$1',
                [bindPhotoId]);
              if (!ph2 || ph2.booking_id !== b.id) {
                await client.query('ROLLBACK');
                return reply.code(403).send({ error: 'attachment is not yours or is used elsewhere' });
              }
              if (ph2.kind !== 'chat') twinOf = bindPhotoId;
            }
          }
          if (twinOf) {
            const { rows: [twin] } = await client.query(
              `INSERT INTO booking_photos
                 (booking_id, filename, content_type, size, sha256, uploaded_by,
                  access_key, kind)
               SELECT booking_id, filename, content_type, size, sha256, uploaded_by,
                      encode(gen_random_bytes(24), 'hex'), 'chat'
                 FROM booking_photos WHERE id=$1
               RETURNING id, access_key`, [twinOf]);
            imageUrl = canonicalPhotoUrl(imageUrl, twin);
            await client.query('UPDATE messages SET image_url=$1 WHERE id=$2',
              [imageUrl, m.id]);
            m.image_url = imageUrl;
          }
        } catch (e) {
          if (e.code !== '23505') throw e;
          await client.query('ROLLBACK TO SAVEPOINT claim_photo');
          // A concurrent send won the kind='chat' race — the canonical
          // row exists now; re-point the message we just inserted at it.
          const { rows: [canon2] } = await client.query(
            `SELECT bp.id, bp.access_key FROM booking_photos bp
              WHERE bp.booking_id=$1 AND bp.kind='chat'
                AND bp.sha256=(SELECT sha256 FROM booking_photos WHERE id=$2)
              LIMIT 1`,
            [b.id, bindPhotoId || twinOf]);
          if (!canon2) {
            await client.query('ROLLBACK');
            return reply.code(403).send({ error: 'attachment is not yours or is used elsewhere' });
          }
          imageUrl = canonicalPhotoUrl(imageUrl, canon2);
          await client.query('UPDATE messages SET image_url=$1 WHERE id=$2',
            [imageUrl, m.id]);
          m.image_url = imageUrl;
        }
      }
      await client.query(
        `INSERT INTO notifications(user_id,booking_id,type,title,body)
         VALUES($1,$2,'chat_message',$3,$4)`,
        [receiver, b.id, `Message from ${req.user.name || 'the other party'}`,
         String(body.content || 'photo').slice(0, 120)]);
      await client.query('COMMIT');
      return reply.code(201).send({ rows: [m] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  }
  const col = INSERT_OWNER_COL[table];
  if (!col) return reply.code(403).send({ error: 'writes not allowed' });
  // saved_locations: keep app/VPS column pairs in sync on write, and derive
  // BOTH owner columns (user_id, customer_id) from the session — never trust
  // client-supplied values.
  if (table === 'saved_locations') {
    if (body.name !== undefined && body.label === undefined) body.label = body.name;
    if (body.label !== undefined && body.name === undefined) body.name = body.label;
    if (body.is_default !== undefined && body.is_primary === undefined) body.is_primary = body.is_default;
    if (body.is_primary !== undefined && body.is_default === undefined) body.is_default = body.is_primary;
    body.customer_id = req.user.sub;
    const makesDefault = body.is_default === true || body.is_primary === true;
    const entries = Object.entries(body).filter(([k]) => k !== 'id' && k !== col);
    entries.push([col, req.user.sub]);
    const cols = entries.map(([k]) => `"${k}"`).join(',');
    const vals = entries.map(([, v]) => v);
    const ph = entries.map((_, i) => `$${i + 1}`).join(',');
    if (makesDefault) {
      // Same atomic contract as the PATCH switch: lock the owner, clear
      // existing defaults, insert the new default — one transaction.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
                           [req.user.sub]);
        await client.query(
          `UPDATE saved_locations SET is_default=false, is_primary=false
             WHERE user_id=$1 AND COALESCE(is_default, is_primary, false)`,
          [req.user.sub]);
        const { rows: [r] } = await client.query(
          `INSERT INTO saved_locations(${cols}) VALUES(${ph}) RETURNING *`, vals);
        await client.query('COMMIT');
        return reply.code(201).send({ rows: [r] });
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    }
    const { rows: [r] } = await pool.query(
      `INSERT INTO saved_locations(${cols}) VALUES(${ph}) RETURNING *`, vals);
    return reply.code(201).send({ rows: [r] });
  }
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
  const { id, filters } = req.body || {};
  let { patch } = req.body || {};
  if (table === 'notifications') {
    // The Expo app clears chat notifications via update({is_read:true}) with
    // eq filters — allow is_read flips on the caller's own rows only.
    if (Object.keys(patch || {}).some((k) => k !== 'is_read'))
      return reply.code(403).send({ error: 'unsupported patch' });
    // Fail closed: any filter column/operator outside the supported set is
    // rejected BEFORE writing — never silently dropped into an unscoped
    // update. Equality only. user_id/is_read are the exact eq filters the
    // app's mark-read calls send (ChatRoomScreen, NotificationCenterScreen,
    // notificationStore).
    const NOTIF_FILTER_COLS = (c) => c === 'type' || c === 'user_id'
      || c === 'is_read' || /booking_id$/.test(c || '');
    if ((filters || []).some(
      (f) => !NOTIF_FILTER_COLS(f.col) || (f.op && f.op !== 'eq')))
      return reply.code(403).send({ error: 'unsupported filter' });
    let where = 'user_id=$1';
    const params = [req.user.sub];
    if (id) { params.push(id); where += ` AND id=$${params.length}`; }
    for (const f of filters || []) {
      if (f.col === 'type' || f.col === 'user_id' || f.col === 'is_read') {
        params.push(f.val);
        where += ` AND "${f.col}"=$${params.length}`;
      } else {
        params.push(f.val);
        where += ` AND (data->>'booking_id'=$${params.length} OR booking_id::text=$${params.length})`;
      }
    }
    const { rowCount } = await pool.query(
      `UPDATE notifications SET is_read=true WHERE ${where} AND NOT is_read`, params);
    return { rows: [], marked: rowCount };
  }
  if (table === 'saved_locations') {
    // The original SavedLocationsScreen updates own rows by eq filters
    // (id, customer_id, is_default). Allow the app columns only.
    const ALLOWED = new Set(['name', 'address', 'latitude', 'longitude',
                             'is_default', 'label', 'is_primary']);
    if (Object.keys(patch || {}).some((k) => !ALLOWED.has(k)))
      return reply.code(403).send({ error: 'unsupported patch' });
    // Fail closed: only the equality filters the app sends are honored —
    // anything else is rejected before writing, never dropped into an
    // unscoped update of every owned row.
    const FILTER_COLS = new Set(['id', 'customer_id', 'is_default', 'is_primary']);
    if ((filters || []).some(
      (f) => !FILTER_COLS.has(f.col) || (f.op && f.op !== 'eq')))
      return reply.code(403).send({ error: 'unsupported filter' });
    // Keep the app/VPS column pairs in sync whichever name the caller uses.
    patch = { ...patch };
    if ('is_default' in patch) patch.is_primary = patch.is_default;
    if ('is_primary' in patch) patch.is_default = patch.is_primary;
    if ('name' in patch) patch.label = patch.name;
    if ('label' in patch) patch.name = patch.label;
    const sets = Object.keys(patch || {}).map(
      (k, i) => `"${k}"=$${i + 2}`).join(',');
    if (!sets) return reply.code(400).send({ error: 'empty patch' });
    const params = [req.user.sub, ...Object.values(patch)];
    let where = 'user_id=$1';
    for (const f of filters || []) {
      params.push(f.val);
      where += ` AND "${f.col}"=$${params.length}`;
    }
    // The facade lifts eq('id',…) out of filters into a top-level `id`.
    if (id) { params.push(id); where += ` AND id=$${params.length}`; }
    const makesDefault = patch.is_default === true || patch.is_primary === true;
    if (makesDefault) {
      // A default-setting write must target exactly one row — top-level id
      // or an id eq filter. Without it the UPDATE would mark every owned
      // row default at once.
      const idScoped = !!id
        || (filters || []).some((f) => f.col === 'id');
      if (!idScoped)
        return reply.code(400).send(
          { error: 'default switch requires a single id-scoped target' });
      // Atomic single-default switch: lock this owner, verify the target
      // exists first (a failed switch preserves the previous default),
      // clear all own defaults, then apply the patch — one transaction.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
                           [req.user.sub]);
        await client.query(
          `UPDATE saved_locations SET is_default=false, is_primary=false
             WHERE user_id=$1 AND COALESCE(is_default, is_primary, false)`,
          [req.user.sub]);
        // The UPDATE's WHERE already enforces ownership — 0 rows means the
        // target doesn't exist; ROLLBACK restores the cleared default.
        const { rows } = await client.query(
          `UPDATE saved_locations SET ${sets} WHERE ${where} RETURNING *`,
          params);
        if (!rows.length) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'saved location not found' });
        }
        await client.query('COMMIT');
        return { rows };
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    }
    const { rows } = await pool.query(
      `UPDATE saved_locations SET ${sets} WHERE ${where} RETURNING *`, params);
    return { rows };
  }
  if (table !== 'bookings' || !id) return reply.code(403).send({ error: 'updates not allowed' });
  // Same atomic transition machine as PATCH /v1/bookings/:id/status — the
  // conditional UPDATE serializes racers; only the winner's notification
  // commits.
  const tr = await applyBookingTransition(id, patch.status, req.user);
  if (tr.error) return reply.code(tr.code).send({ error: tr.error });
  return { rows: [tr.booking] };
});

// Deletes: saved_locations own rows only (SavedLocationsScreen.delete()).
fastify.delete('/v1/rest/:table', { preHandler: fastify.auth }, async (req, reply) => {
  const { table } = req.params;
  const { id, filters } = req.body || {};
  if (table !== 'saved_locations' || !id)
    return reply.code(403).send({ error: 'deletes not allowed' });
  // Same fail-closed rule as PATCH: every predicate must be an eq on a
  // column the write path supports, and every one is enforced in the
  // WHERE — an extra condition that doesn't match must leave the row.
  const DEL_FILTER_COLS = new Set(['id', 'customer_id', 'is_default',
                                   'is_primary']);
  if ((filters || []).some(
    (f) => !DEL_FILTER_COLS.has(f.col) || (f.op && f.op !== 'eq')))
    return reply.code(403).send({ error: 'unsupported filter' });
  let where = 'id=$1 AND user_id=$2';
  const params = [id, req.user.sub];
  for (const f of filters || []) {
    params.push(f.val);
    where += ` AND "${f.col}"=$${params.length}`;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM saved_locations WHERE ${where}`, params);
  return { deleted: rowCount };
});

// RPCs the original screens call, implemented on the API; everything else
// returns an empty result so screens render defaults instead of crashing.
fastify.post('/v1/rpc/:fn', { preHandler: fastify.auth }, async (req, reply) => {
  if (req.params.fn === 'mark_messages_read') {
    const bid = (req.body || {}).p_booking_id;
    const b = await loadBookingAuthorized(bid, req.user);
    if (!b) return reply.code(404).send({ error: 'booking not found' });
    const { rowCount } = await pool.query(
      'UPDATE messages SET is_read=true WHERE booking_id=$1 AND receiver_id=$2 AND NOT is_read',
      [b.id, req.user.sub]);
    await pool.query(
      `UPDATE notifications SET is_read=true
       WHERE user_id=$1 AND type='chat_message' AND booking_id=$2 AND NOT is_read`,
      [req.user.sub, b.id]);
    return { marked: rowCount };
  }
  if (req.params.fn === 'get_provider_conversations') {
    const pid = (req.body || {}).p_provider_id;
    if (pid !== req.user.sub) return reply.code(403).send({ error: 'forbidden' });
    const { rows } = await pool.query(
      `SELECT b.id AS booking_id, b.customer_id,
              u.full_name AS customer_name, NULL AS customer_avatar,
              lm.content AS last_message, lm.message_type AS last_message_type,
              lm.created_at AS last_message_at,
              COALESCE(ur.cnt, 0)::int AS unread_count,
              s.name AS service_name
       FROM bookings b
       JOIN users u ON u.id = b.customer_id
       LEFT JOIN services s ON s.id = b.service_id
       LEFT JOIN LATERAL (
         SELECT m.content, m.message_type, m.created_at
         FROM messages m WHERE m.booking_id = b.id
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1
       ) lm ON true
       LEFT JOIN LATERAL (
         SELECT count(*) AS cnt FROM messages x
         WHERE x.booking_id = b.id AND x.receiver_id = $1 AND NOT x.is_read
       ) ur ON true
       WHERE b.provider_id = $1
         AND (b.status IN ('accepted','on_the_way','arrived','in_progress','completed')
              OR EXISTS (SELECT 1 FROM messages m2 WHERE m2.booking_id = b.id))
       ORDER BY lm.created_at DESC NULLS LAST, b.created_at DESC`,
      [pid]);
    return rows;
  }
  return {};
});

// ---------- boot ----------

async function main() {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is required');
  await migrate();
  await seed();
  await fastify.listen({ port: PORT, host: '0.0.0.0' });
}

main().catch((e) => { fastify.log.error(e); process.exit(1); });
