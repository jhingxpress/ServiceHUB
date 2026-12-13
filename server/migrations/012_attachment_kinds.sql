-- Separate access classes for bound attachments: 'booking' rows are the
-- declared booking photos (capability ?k= keeps working, photo_urls
-- semantics unchanged), 'chat' rows are conversation attachments
-- (participant Bearer only). A booking photo and a chat attachment with
-- identical bytes are DIFFERENT rows on the same booking, so sharing a
-- picture into the chat can never flip the booking photo's access class.
ALTER TABLE booking_photos ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'booking';

-- 1) Bound rows referenced by a message are pure chat attachments when
--    they came from an unlinked upload (filename 'unlinked/…' — the
--    claim path's only source) and aren't declared in that booking's
--    photo_urls. Rows uploaded through the booking-scoped endpoint keep
--    kind='booking' — they are booking photos, shared case below.
UPDATE booking_photos bp SET kind='chat'
 WHERE bp.booking_id IS NOT NULL
   AND bp.filename LIKE 'unlinked/%'
   AND EXISTS (SELECT 1 FROM messages m
                WHERE m.image_url LIKE '%/v1/photos/' || bp.id || '%')
   AND NOT EXISTS (
     SELECT 1 FROM unnest(
              COALESCE((SELECT b.photo_urls FROM bookings b
                         WHERE b.id = bp.booking_id), '{}'::text[])) u
      WHERE u LIKE '%/v1/photos/' || bp.id || '%');

-- 2) The dedupe key gains the kind so a booking copy and a chat copy of
--    the same bytes may coexist on one booking.
DROP INDEX IF EXISTS ux_booking_photos_dedupe;
CREATE UNIQUE INDEX ux_booking_photos_dedupe
  ON booking_photos (booking_id, sha256, kind);

-- 3) Shared rows — still declared in photo_urls AND referenced by a
--    message — get a chat-kind twin pointing at the same file, then the
--    messages re-point at the twin (id + capability key swapped). The
--    booking row keeps its own access class; the stored chat ref
--    resolves to a participant-only row.
INSERT INTO booking_photos
  (booking_id, filename, content_type, size, sha256, uploaded_by, access_key, kind)
SELECT bp.booking_id, bp.filename, bp.content_type, bp.size,
       bp.sha256, bp.uploaded_by, encode(gen_random_bytes(24), 'hex'), 'chat'
  FROM booking_photos bp
 WHERE bp.kind = 'booking' AND bp.booking_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM messages m
                WHERE m.image_url LIKE '%/v1/photos/' || bp.id || '%')
ON CONFLICT (booking_id, sha256, kind) DO NOTHING;

UPDATE messages m
   SET image_url = regexp_replace(
                     regexp_replace(m.image_url,
                       '/v1/photos/' || bp.id, '/v1/photos/' || twin.id),
                     'k=[0-9a-f]+', 'k=' || twin.access_key)
  FROM booking_photos bp, booking_photos twin
 WHERE bp.kind = 'booking' AND twin.kind = 'chat'
   AND twin.booking_id = bp.booking_id AND twin.sha256 = bp.sha256
   AND m.booking_id = bp.booking_id
   AND m.image_url LIKE '%/v1/photos/' || bp.id || '%';
