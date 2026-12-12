-- Booking-submission idempotency: a client that loses the response of a
-- committed POST /v1/bookings can retry with the same client_key and get
-- the same booking back instead of a duplicate (and duplicate provider
-- notification). NULL keys are exempt, so pre-existing rows and clients
-- that do not send a key are unaffected.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS client_key text;
CREATE UNIQUE INDEX IF NOT EXISTS ux_bookings_client_key
  ON bookings (client_key) WHERE client_key IS NOT NULL;
