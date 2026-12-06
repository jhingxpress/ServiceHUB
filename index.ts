import 'react-native-url-polyfill/auto';
// Registers Metro's async-require runtime (chunk fetch/eval) so
// React.lazy(() => import(...)) splits resolve on the web export.
// expo-router wires this itself; this app registers it manually.
import '@expo/metro-runtime';
import { registerRootComponent } from 'expo';
import App from './App';

registerRootComponent(App);
