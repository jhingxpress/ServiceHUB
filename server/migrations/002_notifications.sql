-- Persistent in-app notifications on the existing notifications table
-- (is_read boolean + data jsonb). Rows are written inside the same
-- transaction as the booking create / status update that triggers them,
-- so a retry cannot duplicate the event and a rejected transition never
-- leaves a notification behind.
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS booking_id uuid REFERENCES bookings(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications (user_id, created_at DESC) WHERE is_read = false;
