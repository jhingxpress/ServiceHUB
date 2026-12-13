-- Original-app parity slice:
-- 1) booking_photos.booking_id nullable so the Expo booking flow can upload
--    a photo BEFORE the booking row exists (Supabase storage semantics:
--    upload first, then reference the URL in booking.photo_urls).
-- 2) access_key: per-photo capability secret so <img src> tags (which cannot
--    send Authorization headers) can fetch published photos — parity with the
--    original public 'booking-photos' bucket, but revocable per photo.
-- 3) per-uploader dedupe for pre-booking uploads: a retried upload after a
--    lost response returns the same row instead of duplicating.
ALTER TABLE booking_photos ALTER COLUMN booking_id DROP NOT NULL;
ALTER TABLE booking_photos ADD COLUMN IF NOT EXISTS access_key text;
CREATE UNIQUE INDEX IF NOT EXISTS ux_bp_upload_dedupe
  ON booking_photos(uploaded_by, sha256) WHERE booking_id IS NULL;
