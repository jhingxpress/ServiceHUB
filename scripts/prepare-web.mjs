// Post-process `expo export --platform web` output: the static login page
// (public/index.html) must not eagerly fetch the app bundle, so the
// auto-appended <script src="..."> tag is removed and the hashed bundle
// path is recorded on window.__BUNDLE_SRC__ for on-demand injection.
// Run after `expo export`: node scripts/prepare-web.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const htmlPath = 'dist/index.html';
const html = readFileSync(htmlPath, 'utf8');

const match = html.match(/<script[^>]+src="([^"]+)"[^>]*>\s*<\/script>/);
if (!match) {
  throw new Error('prepare-web: no bundle <script src> found in dist/index.html');
}
const src = match[1];
// Release marker: the deploy verify step curls the public URL and greps for
// this exact SHA, so a stale container fails the workflow.
const rev = process.env.GITHUB_SHA || '';

const stripped = html.replace(match[0], '');
const injected = stripped.replace(
  '</head>',
  `    <script>window.__BUNDLE_SRC__=${JSON.stringify(src)};window.__SH_REV__=${JSON.stringify(rev)};</script>\n  </head>`
);

if (injected === stripped) {
  throw new Error('prepare-web: could not inject __BUNDLE_SRC__ (missing </head>)');
}

writeFileSync(htmlPath, injected);
console.log(`prepare-web: deferred app bundle -> ${src}`);
