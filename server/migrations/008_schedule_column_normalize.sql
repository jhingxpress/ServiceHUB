-- Normalize the schedule columns: API/Lite-created bookings only wrote
-- scheduled_at, but the original Expo screens render scheduled_date and
-- scheduled_time (and crash on NULL). Backfill both directions.
UPDATE bookings SET scheduled_date = scheduled_at::date
 WHERE scheduled_date IS NULL AND scheduled_at IS NOT NULL;
UPDATE bookings SET scheduled_time = scheduled_at::time
 WHERE scheduled_time IS NULL AND scheduled_at IS NOT NULL;
UPDATE bookings SET scheduled_at = (scheduled_date + scheduled_time)::timestamptz
 WHERE scheduled_at IS NULL AND scheduled_date IS NOT NULL AND scheduled_time IS NOT NULL;
