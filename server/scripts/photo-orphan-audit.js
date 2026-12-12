#!/usr/bin/env node
// photo-orphan-audit — DRY-RUN ONLY. Reports files under UPLOAD_DIR that have
// no matching booking_photos.filename row, so an operator can review and
// remove them deliberately. This script NEVER deletes anything.
//
// Usage (inside the api container, or anywhere DATABASE_URL + UPLOAD_DIR are set):
//   node scripts/photo-orphan-audit.js [--grace <seconds>] [--json]
//
// Default grace: 3600s (1h), far longer than any single upload request.
// Runbook for restoring files + metadata together: docs/UPLOADS_RECOVERY.md
const { Pool } = require('pg');
const { photoAudit } = require('../src/photo-audit');

const UPLOAD_DIR = process.env.UPLOAD_DIR || '/var/lib/servicehub-uploads';
const args = process.argv.slice(2);
const grace = Number(args[args.indexOf('--grace') + 1] || 3600);
const asJson = args.includes('--json');

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { rows } = await pool.query('SELECT filename FROM booking_photos');
    const report = photoAudit({
      uploadDir: UPLOAD_DIR,
      referenced: new Set(rows.map((r) => r.filename)),
      graceSeconds: grace,
    });
    if (asJson) { console.log(JSON.stringify(report, null, 2)); }
    else {
      console.log(`photo-orphan-audit DRY-RUN (no files deleted)  dir=${UPLOAD_DIR} grace=${grace}s`);
      console.log(`files=${report.files_total} referenced=${report.referenced} orphans=${report.orphans} protected_recent=${report.orphans_protected} missing_files=${report.referenced_missing_file}`);
      for (const o of report.orphan_list) console.log(`  orphan   ${o.file}  ${o.bytes}B  mtime=${o.mtime}`);
      for (const p of report.protected_list) console.log(`  recent   ${p.file}  ${p.bytes}B  mtime=${p.mtime}`);
      for (const m of report.missing_list) console.log(`  MISSING  ${m}  (metadata row exists, file absent)`);
    }
  } finally { await pool.end(); }
})().catch((e) => { console.error(`audit failed: ${e.message}`); process.exit(1); });
