-- ServiceHub self-hosted schema, slice 1.
-- Mirrors the hosted-Supabase public schema surface used by the mobile/web
-- clients for the auth + services + bookings flows. Roles map to the app's
-- existing users.role column (customer | provider | admin).
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext UNIQUE NOT NULL,
  password_hash text NOT NULL,               -- bcrypt (GoTrue-compatible cost 10)
  full_name     text NOT NULL DEFAULT '',
  role          text NOT NULL CHECK (role IN ('customer','provider','admin')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','banned')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,           -- sha256 of the opaque token
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens(user_id);

CREATE TABLE IF NOT EXISTS categories (
  id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug  text UNIQUE NOT NULL,
  name  text NOT NULL,
  sort  int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS providers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  business_name text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','suspended','rejected')),
  bio           text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS services (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id  uuid NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  category_id  uuid REFERENCES categories(id),
  title        text NOT NULL,
  description  text NOT NULL DEFAULT '',
  base_price   numeric(10,2) NOT NULL DEFAULT 0,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS services_provider_idx ON services(provider_id);
CREATE INDEX IF NOT EXISTS services_category_idx ON services(category_id);

CREATE TABLE IF NOT EXISTS bookings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id  uuid NOT NULL REFERENCES users(id),
  provider_id  uuid NOT NULL REFERENCES providers(id),
  service_id   uuid REFERENCES services(id),
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','accepted','declined','in_progress','completed','cancelled')),
  scheduled_at timestamptz,
  address      text NOT NULL DEFAULT '',
  notes        text NOT NULL DEFAULT '',
  price        numeric(10,2),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bookings_customer_idx ON bookings(customer_id);
CREATE INDEX IF NOT EXISTS bookings_provider_idx ON bookings(provider_id);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
