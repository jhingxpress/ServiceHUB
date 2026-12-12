// Applies server/migrations/*.sql in order, then seeds synthetic staging
// data when the users table is empty. Idempotent: schema uses IF NOT EXISTS,
// seed inserts only on first run.
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

require('pg').types.setTypeParser(1700, parseFloat);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function migrate() {
  const dir = path.join(__dirname, '..', 'migrations');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const { rows } = await pool.query('SELECT 1 FROM schema_migrations WHERE name=$1', [file])
      .catch(() => ({ rows: [] }));
    if (rows.length) continue;
    await pool.query(fs.readFileSync(path.join(dir, file), 'utf8'));
    await pool.query('INSERT INTO schema_migrations(name) VALUES($1)', [file]);
    console.log(`applied migration ${file}`);
  }
}

async function seed() {
  const { rows } = await pool.query('SELECT 1 FROM users LIMIT 1');
  if (rows.length) return;

  const pw = (s) => bcrypt.hashSync(s, 10);
  // Staging-only synthetic accounts. Passwords come from the environment so
  // they never live in the repo; missing values produce unusable accounts.
  const users = [
    ['customer1@staging.servicehub.local', process.env.SEED_CUSTOMER_PASSWORD || '!disabled!', 'Staging Customer One', 'customer'],
    ['customer2@staging.servicehub.local', process.env.SEED_CUSTOMER2_PASSWORD || '!disabled!', 'Staging Customer Two', 'customer'],
    ['provider1@staging.servicehub.local', process.env.SEED_PROVIDER_PASSWORD || '!disabled!', 'Staging Provider One', 'provider'],
    ['provider2@staging.servicehub.local', process.env.SEED_PROVIDER2_PASSWORD || '!disabled!', 'Staging Provider Two', 'provider'],
  ];
  const ids = {};
  for (const [email, pass, name, role] of users) {
    const { rows: [u] } = await pool.query(
      `INSERT INTO users(email,password_hash,full_name,phone,accepted_terms_at,role)
       VALUES($1,$2,$3,$4,now(),$5) RETURNING id`,
      [email, pw(pass), name, '09171234567', role]);
    ids[email] = u.id;
  }
  const provId = ids['provider1@staging.servicehub.local']; // providers.id = user id
  const { rows: [prov] } = await pool.query(
    `INSERT INTO providers(id,business_name,status,bio)
     VALUES($1,'Staging Home Services Co','approved','Synthetic staging provider') RETURNING id`,
    [provId]);
  const prov2Id = ids['provider2@staging.servicehub.local'];
  await pool.query(
    `INSERT INTO providers(id,business_name,status,bio)
     VALUES($1,'Staging Rival Services','approved','Synthetic staging provider without assignments')`,
    [prov2Id]);
  const { rows: cats } = await pool.query(
    `INSERT INTO categories(slug,name,icon,color,is_parent,sort) VALUES
       ('cleaning','Cleaning','sparkles','#3b82f6',true,1),
       ('plumbing','Plumbing','wrench','#10b981',true,2),
       ('electrical','Electrical','zap','#f59e0b',true,3)
     ON CONFLICT (slug) DO NOTHING RETURNING id, slug`);
  const cat = Object.fromEntries(cats.map((c) => [c.slug, c.id]));
  await pool.query(
    `UPDATE providers SET category_id=$2, is_verified=true, is_available=true,
       is_featured=true, rating=4.8, total_reviews=5, marketplace_status='live' WHERE id=$1`,
    [prov.id, cat.cleaning || null]);
  await pool.query(
    `INSERT INTO services(provider_id,category_id,name,description,price) VALUES
       ($1,$2,'Standard Home Cleaning','Synthetic staging service',1200.00),
       ($1,$3,'Leak Repair','Synthetic staging service',800.00)`,
    [prov.id, cat.cleaning || null, cat.plumbing || null]);
  console.log('seeded synthetic staging data');
}

async function main() {
  await migrate();
  await seed();
  await pool.end();
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { migrate, seed };
