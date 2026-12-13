-- Repair saved_locations rows whose owner/app column pairs diverged:
-- rows written before session-derived customer_id, or through paths that
-- set only one column family. user_id is authoritative (server force-sets
-- it); the app's family follows it.
UPDATE saved_locations SET customer_id = user_id
  WHERE customer_id IS DISTINCT FROM user_id;
UPDATE saved_locations SET name = label
  WHERE name IS NULL AND label IS NOT NULL;
UPDATE saved_locations SET label = name
  WHERE name IS NOT NULL AND label IS DISTINCT FROM name;
UPDATE saved_locations SET is_primary = is_default
  WHERE is_primary IS DISTINCT FROM is_default;
