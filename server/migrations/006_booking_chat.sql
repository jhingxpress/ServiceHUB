-- Booking chat: idempotent sends (retry after a lost response returns the
-- same message instead of a duplicate) + fetch ordering/pagination index.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS client_key text;
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_sender_client_key
  ON messages (booking_id, sender_id, client_key) WHERE client_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_booking_created
  ON messages (booking_id, created_at, id);
