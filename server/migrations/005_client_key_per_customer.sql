-- Scope booking idempotency keys to the submitting customer. The previous
-- global unique index made one customer's key block every other customer's
-- submission; two different customers must each get their own booking (and
-- their own provider notification) even if the same key string is reused.
DROP INDEX IF EXISTS ux_bookings_client_key;
CREATE UNIQUE INDEX IF NOT EXISTS ux_bookings_customer_client_key
  ON bookings (customer_id, client_key) WHERE client_key IS NOT NULL;
