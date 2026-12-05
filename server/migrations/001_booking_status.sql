-- Booking status check must cover the app's full state machine
-- (rejected/on_the_way/arrived/disputed were missing from 000_schema).
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_status_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_status_check
  CHECK (status IN ('pending','accepted','rejected','on_the_way','arrived',
                    'in_progress','completed','cancelled','disputed'));
