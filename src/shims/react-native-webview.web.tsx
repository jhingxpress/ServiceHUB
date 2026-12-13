import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from 'react';
import { View, StyleSheet } from 'react-native';

export interface WebViewMessageEvent {
  nativeEvent: { data: string };
}

interface WebViewSource {
  html?: string;
  uri?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

interface WebViewProps {
  source?: WebViewSource;
  onMessage?: (event: WebViewMessageEvent) => void;
  onError?: (event: { nativeEvent: { description: string } }) => void;
  onLoad?: (event: unknown) => void;
  onLoadEnd?: (event: unknown) => void;
  style?: object;
  javaScriptEnabled?: boolean;
  domStorageEnabled?: boolean;
  originWhitelist?: string[];
  mixedContentMode?: string;
  injectedJavaScript?: string;
  incognito?: boolean;
}

// Interface merged with the WebView const below so call sites can keep
// typing refs as `useRef<WebView>` and calling `injectJavaScript`.
export interface WebView {
  injectJavaScript: (js: string) => void;
}

const MESSAGE_TAG = '__rnw_shim_message';

// Injected ahead of source.html so page scripts can call
// window.ReactNativeWebView.postMessage(...) exactly as they do natively.
const BRIDGE_PRELUDE = `<script>
window.ReactNativeWebView = {
  postMessage: function (data) {
    window.parent.postMessage({ tag: '${MESSAGE_TAG}', data: String(data) }, '*');
  }
};
<\/script>`;

function buildSrcDoc(source?: WebViewSource): string | undefined {
  if (!source?.html) return undefined;
  return BRIDGE_PRELUDE + source.html;
}

export const WebView = forwardRef<WebView, WebViewProps>(function WebView(
  { source, onMessage, onError, onLoad, onLoadEnd, style },
  ref
) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const srcDoc = useMemo(() => buildSrcDoc(source), [source]);

  useImperativeHandle(
    ref,
    () => ({
      injectJavaScript: (js: string) => {
        try {
          const win = iframeRef.current?.contentWindow;
          if (win) {
            // eslint-disable-next-line no-eval
            (win as unknown as { eval: (s: string) => unknown }).eval(js);
          }
        } catch (err) {
          onError?.({
            nativeEvent: {
              description: err instanceof Error ? err.message : 'injectJavaScript failed',
            },
          });
        }
      },
    }),
    [onError]
  );

  const handleWindowMessage = useCallback(
    (event: MessageEvent) => {
      const payload = event.data;
      if (payload && payload.tag === MESSAGE_TAG && typeof payload.data === 'string') {
        onMessage?.({ nativeEvent: { data: payload.data } });
      }
    },
    [onMessage]
  );

  useEffect(() => {
    window.addEventListener('message', handleWindowMessage);
    return () => window.removeEventListener('message', handleWindowMessage);
  }, [handleWindowMessage]);

  const flattenedStyle = (StyleSheet.flatten(style) || {}) as { backgroundColor?: string };

  return (
    <View style={[styles.container, style]}>
      <iframe
        ref={iframeRef}
        title="webview"
        src={source?.uri}
        srcDoc={srcDoc}
        onLoad={(e) => {
          onLoad?.(e);
          onLoadEnd?.(e);
        }}
        onError={() =>
          onError?.({ nativeEvent: { description: 'iframe failed to load' } })
        }
        style={{
          border: 'none',
          width: '100%',
          height: '100%',
          display: 'flex',
          backgroundColor: flattenedStyle.backgroundColor || 'transparent',
        }}
        // Allow the same capabilities a native WebView grants the app HTML.
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
      />
    </View>
  );
});

export default WebView;

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
