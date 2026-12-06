// Web stub for react-native-reanimated (~570KB source / 156 modules).
// react-native-gesture-handler statically imports reanimated for its
// reanimated-integrated components (GestureDetector, ReanimatedSwipeable,
// ReanimatedDrawerLayout), which drags the entire library into the entry
// chunk even though the web app never renders those components — plain
// gesture handlers, Pressables, and native-stack navigation don't use
// reanimated on web.
//
// Every export resolves to a no-op function so module-eval references
// (defaultAnimated values, mappers, Easing objects) can't crash. If a
// reanimated-driven component is ever mounted on web it degrades to
// static rendering rather than throwing at import time.
const anyFn = () => () => undefined;
const value = () => ({ value: undefined, get: () => undefined, set: () => {}, modify: () => {} });

const proxy = new Proxy(function () {}, {
  get: (_t, key) => {
    if (key === 'default' || key === '__esModule') return proxy;
    if (key === 'Easing') return proxy;
    return anyFn;
  },
  apply: () => value(),
  construct: () => ({}),
});

module.exports = proxy;
