// photo-audit — dry-run orphan scan over the uploads volume. Shared by the
// maintenance endpoint (/v1/maintenance/photo-audit) and the CLI
// (server/scripts/photo-orphan-audit.js). Never deletes anything.
//
// Classification:
//   referenced        path present in booking_photos.filename
//   protected_recent  unreferenced but mtime within grace — could be an
//                     in-flight upload; never flagged
//   orphans           unreferenced and older than grace
//   missing_files     metadata rows whose file is absent (report only)
const fs = require('fs');
const path = require('path');

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

const cap = (arr, n = 100) => arr.slice(0, n);

function photoAudit({ uploadDir, referenced, graceSeconds = 3600 }) {
  const cutoff = Date.now() - graceSeconds * 1000;
  const files = fs.existsSync(uploadDir) ? [...walk(uploadDir)] : [];
  const seen = new Set();
  const orphans = [], protected_ = [];
  let referencedCount = 0;
  for (const f of files) {
    const rel = path.relative(uploadDir, f).split(path.sep).join('/');
    seen.add(rel);
    if (referenced.has(rel)) { referencedCount++; continue; }
    const st = fs.statSync(f);
    (st.mtimeMs < cutoff ? orphans : protected_)
      .push({ file: rel, mtime: st.mtime.toISOString(), bytes: st.size });
  }
  const missing = [...referenced].filter((r) => !seen.has(r));
  return {
    mode: 'dry-run', upload_dir: uploadDir, grace_seconds: graceSeconds,
    files_total: files.length, referenced: referencedCount,
    orphans_protected: protected_.length, orphans: orphans.length,
    referenced_missing_file: missing.length,
    orphan_list: cap(orphans), protected_list: cap(protected_),
    missing_list: cap(missing), lists_capped_at: 100,
  };
}

module.exports = { photoAudit };
