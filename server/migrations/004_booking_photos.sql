-- Booking photo metadata. Binary files live on the dedicated
-- servicehub-uploads volume (UPLOAD_DIR); rows here carry the metadata.
-- (booking_id, sha256) unique key makes a lost-response upload retry
-- return the existing attachment instead of a duplicate.
CREATE TABLE IF NOT EXISTS booking_photos (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id   uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  filename     text NOT NULL,
  content_type text NOT NULL,
  size         int NOT NULL,
  sha256       text NOT NULL,
  uploaded_by  uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_booking_photos_dedupe
  ON booking_photos (booking_id, sha256);
