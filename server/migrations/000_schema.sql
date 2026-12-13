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
  phone         text,
  accepted_terms_at timestamptz,           -- non-null = marketplace onboarding done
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
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug      text UNIQUE NOT NULL,
  name      text NOT NULL,
  icon      text,
  color     text,
  is_parent boolean NOT NULL DEFAULT true,
  parent_id uuid,
  sort      int NOT NULL DEFAULT 0
);

-- providers.id IS the user's id (matches the hosted schema, where
-- providers.id = auth.users.id and bookings.provider_id references it).
CREATE TABLE IF NOT EXISTS providers (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  business_name text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','suspended','rejected')),
  bio           text NOT NULL DEFAULT '',
  business_status text NOT NULL DEFAULT 'offline',
  is_verified   boolean NOT NULL DEFAULT false,
  is_featured   boolean NOT NULL DEFAULT false,
  is_available  boolean NOT NULL DEFAULT true,
  marketplace_status text NOT NULL DEFAULT 'live',
  rating        numeric(3,2) NOT NULL DEFAULT 0,
  total_reviews int NOT NULL DEFAULT 0,
  total_bookings int NOT NULL DEFAULT 0,
  category_id   uuid REFERENCES categories(id),
  profile_photo_url text,
  business_logo text,
  deleted_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS services (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id  uuid NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  category_id  uuid REFERENCES categories(id),
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  price        numeric(10,2) NOT NULL DEFAULT 0,
  is_active    boolean NOT NULL DEFAULT true,
  deleted_at   timestamptz,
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
               CHECK (status IN ('pending','accepted','rejected','on_the_way','arrived',
                                 'in_progress','completed','cancelled','disputed')),
  scheduled_at timestamptz,
  scheduled_date date,
  scheduled_time time,
  address      text NOT NULL DEFAULT '',
  location     text,
  latitude     numeric,
  longitude    numeric,
  booking_city text,
  booking_province text,
  photo_urls   text[],
  notes        text NOT NULL DEFAULT '',
  total_amount numeric(10,2),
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

-- Compatibility stubs for relations queried by the app outside slice 1.
-- Columns cover the filters/selects used in src/; all nullable except ids.
CREATE TABLE IF NOT EXISTS service_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service_id uuid, image_url text,
  sort_order int DEFAULT 0, created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS service_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service_id uuid, name text,
  price numeric(10,2), is_active boolean DEFAULT true, sort_order int DEFAULT 0,
  created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS provider_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, user_id uuid,
  created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS favorite_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid, provider_id uuid,
  created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, customer_id uuid,
  provider_id uuid, rating int, title text, comment text, photo_urls text[],
  is_visible boolean DEFAULT true, created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS saved_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, label text,
  address text, latitude numeric, longitude numeric, is_primary boolean DEFAULT false,
  created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS availability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, day_of_week int,
  start_time time, end_time time, is_available boolean DEFAULT true);
CREATE TABLE IF NOT EXISTS provider_checklist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, data jsonb DEFAULT '{}');
CREATE TABLE IF NOT EXISTS provider_performance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, data jsonb DEFAULT '{}');
CREATE TABLE IF NOT EXISTS provider_score (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, data jsonb DEFAULT '{}');
CREATE TABLE IF NOT EXISTS featured_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, status text,
  created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS featured_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid, amount numeric(10,2),
  paid_at timestamptz, created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, sender_id uuid,
  receiver_id uuid, content text, image_url text, message_type text DEFAULT 'text',
  is_read boolean DEFAULT false, created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type text, title text,
  body text, data jsonb, is_read boolean DEFAULT false, created_at timestamptz DEFAULT now());
