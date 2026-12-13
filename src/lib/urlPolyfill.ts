// Native needs the URL polyfill for Supabase/auth URL handling.
// On web, Metro resolves ./urlPolyfill to urlPolyfill.web.ts (a no-op) —
// the browser's URL implementation is already complete, and the polyfill's
// buffer/whatwg-url/assert chain added ~230KB to the web entry chunk.
import 'react-native-url-polyfill/auto';
