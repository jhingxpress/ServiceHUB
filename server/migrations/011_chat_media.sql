-- Chat media durability: every photo referenced by a message's image_url
-- must be a booking-linked attachment participants can fetch with a
-- Bearer token (the ?k= capability stops granting access to chat media;
-- pre-booking/booking photos keep it).
--
-- 1) Messages written before canonical attachment resolution may point
--    at UNLINKED uploads (a re-upload of identical bytes minted a fresh
--    row while the original stayed bound). Where no same-sha photo is
--    bound to that booking yet, claim the referenced row — same rule as
--    claim-on-send.
UPDATE booking_photos bp
   SET booking_id = m.booking_id
  FROM messages m
 WHERE m.image_url LIKE '%/v1/photos/' || bp.id || '%'
   AND bp.booking_id IS NULL
   AND bp.uploaded_by = m.sender_id
   AND NOT EXISTS (SELECT 1 FROM booking_photos x
                    WHERE x.booking_id = m.booking_id AND x.sha256 = bp.sha256);

-- 2) Where identical bytes ARE already bound to that booking, the
--    referenced row can't be claimed ((booking_id, sha256) unique) —
--    re-point the message at the canonical bound attachment instead,
--    swapping both the photo id and the capability key in the stored URL.
UPDATE messages m
   SET image_url = regexp_replace(
                     regexp_replace(m.image_url,
                       '/v1/photos/' || bp.id, '/v1/photos/' || canon.id),
                     'k=[0-9a-f]+', 'k=' || canon.access_key)
  FROM booking_photos bp
  JOIN booking_photos canon
    ON canon.booking_id = m.booking_id AND canon.sha256 = bp.sha256
 WHERE m.image_url LIKE '%/v1/photos/' || bp.id || '%'
   AND bp.booking_id IS NULL
   AND bp.uploaded_by = m.sender_id;
