-- App-parity columns for saved_locations: the original app reads/writes
-- customer_id, name, is_default; the VPS schema originally created
-- user_id, label, is_primary. Add the app's columns and backfill so both
-- names address the same rows.
ALTER TABLE saved_locations
  ADD COLUMN IF NOT EXISTS customer_id uuid,
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS is_default boolean DEFAULT false;

UPDATE saved_locations SET customer_id = user_id WHERE customer_id IS NULL;
UPDATE saved_locations SET name = label WHERE name IS NULL;
UPDATE saved_locations SET is_default = is_primary;
