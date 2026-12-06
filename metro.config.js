const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const config = getDefaultConfig(__dirname);

// Web-only shims for packages with no web/default entry point.
const webShims = {
  'react-native-image-viewing': path.resolve(
    __dirname,
    'src/shims/react-native-image-viewing.web.tsx'
  ),
  'react-native-maps': path.resolve(__dirname, 'src/shims/react-native-maps.web.tsx'),
  'react-native-webview': path.resolve(
    __dirname,
    'src/shims/react-native-webview.web.tsx'
  ),
  'react-native-reanimated': path.resolve(
    __dirname,
    'src/shims/react-native-reanimated.web.js'
  ),
};

const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform === 'web' && webShims[moduleName]) {
    return { filePath: webShims[moduleName], type: 'sourceFile' };
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
