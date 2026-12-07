# Uploads volume + metadata recovery

Booking photos live in two places that must be restored **together**:

- `booking_photos` rows (PostgreSQL) — metadata: `filename` is the path under the volume
- `servicehub-uploads` named volume — the binaries, mounted at `/var/lib/servicehub-uploads` in the api container

Restoring only one side produces either orphans (files without rows — flagged by the audit) or missing files (rows without files — also flagged by the audit).

## Backup (same maintenance window)

```bash
docker run --rm -v servicehub-uploads:/data -v "$PWD":/out alpine \
  tar czf /out/uploads-volume.tgz -C /data .
docker exec servicehub-db pg_dump -U servicehub -d servicehub \
  -t booking_photos > booking_photos.sql
```

## Restore

1. Restore `booking_photos` rows first (or a full DB restore that includes them):

   ```bash
   cat booking_photos.sql | docker exec -i servicehub-db psql -U servicehub -d servicehub
   ```

2. Extract the volume backup into the named volume:

   ```bash
   docker run --rm -v servicehub-uploads:/data -v "$PWD":/out alpine \
     sh -c 'tar xzf /out/uploads-volume.tgz -C /data'
   ```

3. Recreate the api container and reconcile:

   ```bash
   docker exec servicehub-api node scripts/photo-orphan-audit.js --grace 3600
   ```

   `referenced` should equal `files_total`; `missing_files` > 0 means rows
   were restored without their binaries (re-extract the volume);
   `orphans` > 0 means files exist without rows (review, then remove
   deliberately — the audit never deletes).
