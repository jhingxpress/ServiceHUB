-- Persistent in-app notifications. Rows are written inside the same
-- transaction as the booking create / status update that triggers them,
-- so a retry cannot duplicate the event and a rejected transition never
-- leaves a notification behind.
CREATE TABLE IF NOT EXISTS notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, -- recipient
  booking_id uuid REFERENCES bookings(id) ON DELETE CASCADE,
  type       text NOT NULL,                                        -- booking_created | booking_status
  title      text NOT NULL,
  body       text,
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;
