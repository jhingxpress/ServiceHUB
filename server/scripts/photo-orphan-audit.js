#!/usr/bin/env node
// photo-orphan-audit — DRY-RUN ONLY. Reports files under UPLOAD_DIR that have
// no matching booking_photos.filename row, so an operator can review and
// remove them deliberately. This script NEVER deletes anything.
//
// Usage (inside the api container, or anywhere DATABASE_URL + UPLOAD_DIR are set):
//   node scripts/photo-orphan-audit.js [--grace <seconds>] [--json]
//
// Classification:
//   referenced        file path is present in booking_photos.filename
//   orphan-protected  unreferenced, but mtime is NEWER than the grace window —
//                     could be an in-flight upload (row commits before the file
//                     write, and abandoned uploads leave the file behind only
//                     when the write partially completed); never flag it
//   orphan            unreferenced and older than the grace window
//   missing           booking_photos.filename row whose file is absent —
//                     reported for visibility (restore or repair), not cleanup
//
// Default grace: 3600s (1h), far longer than any single upload request.
// Runbook for restoring files + metadata together: docs/UPLOADS_RECOVERY.md
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const UPLOAD_DIR = process.env.UPLOAD_DIR || '/var/lib/servicehub-uploads';
const args = process.argv.slice(2);
const grace = Number(args[args.indexOf('--grace') + 1] || 3600);
const asJson = args.includes('--json');

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { rows } = await pool.query('SELECT filename FROM booking_photos');
    const referenced = new Set(rows.map((r) => r.filename));
    const cutoff = Date.now() - grace * 1000;
    const files = fs.existsSync(UPLOAD_DIR) ? [...walk(UPLOAD_DIR)] : [];
    const seen = new Set();
    const orphans = [], protected_ = [];
    let referencedCount = 0;
    for (const f of files) {
      const rel = path.relative(UPLOAD_DIR, f).split(path.sep).join('/');
      seen.add(rel);
      if (referenced.has(rel)) { referencedCount++; continue; }
      const st = fs.statSync(f);
      (st.mtimeMs < cutoff ? orphans : protected_).push({ file: rel, mtime: st.mtime.toISOString(), bytes: st.size });
    }
    const missing = [...referenced].filter((r) => !seen.has(r));
    const report = {
      mode: 'dry-run', upload_dir: UPLOAD_DIR, grace_seconds: grace,
      files_total: files.length, referenced: referencedCount,
      orphans_protected: protected_.length, orphans: orphans.length,
      referenced_missing_file: missing.length,
      orphan_list: orphans, protected_list: protected_, missing_list: missing,
    };
    if (asJson) { console.log(JSON.stringify(report, null, 2)); }
    else {
      console.log(`photo-orphan-audit DRY-RUN (no files deleted)  dir=${UPLOAD_DIR} grace=${grace}s`);
      console.log(`files=${files.length} referenced=${referencedCount} orphans=${orphans.length} protected_recent=${protected_.length} missing_files=${missing.length}`);
      for (const o of orphans) console.log(`  orphan   ${o.file}  ${o.bytes}B  mtime=${o.mtime}`);
      for (const p of protected_) console.log(`  recent   ${p.file}  ${p.bytes}B  mtime=${p.mtime}`);
      for (const m of missing) console.log(`  MISSING  ${m}  (metadata row exists, file absent)`);
    }
  } finally { await pool.end(); }
})().catch((e) => { console.error(`audit failed: ${e.message}`); process.exit(1); });
