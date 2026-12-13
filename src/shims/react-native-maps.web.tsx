import React, { forwardRef, useImperativeHandle } from 'react';
import { View, Text, StyleSheet, ViewStyle, StyleProp } from 'react-native';

export const PROVIDER_GOOGLE = 'google';
export const PROVIDER_DEFAULT = null;

export interface Region {
  latitude: number;
  longitude: number;
  latitudeDelta: number;
  longitudeDelta: number;
}

export interface MapView {
  animateToRegion: (region: Region, duration?: number | { duration?: number }) => void;
}

interface MapViewProps {
  provider?: string | null;
  initialRegion?: Region;
  region?: Region;
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}

// react-native-maps ships no web build; the preview falls back to a
// static placeholder. The Leaflet-based MapboxMap remains fully usable.
const MapView = forwardRef<MapView, MapViewProps>(function MapView(
  { style, children },
  ref
) {
  useImperativeHandle(ref, () => ({
    animateToRegion: () => {},
  }));
  return (
    <View style={[styles.map, style]}>
      <Text style={styles.label}>Map preview is not available on web.</Text>
      {children}
    </View>
  );
});

export default MapView;

export function Marker(_props: { coordinate?: unknown; onPress?: () => void; children?: React.ReactNode }) {
  return null;
}

export function Callout(_props: { tooltip?: boolean; children?: React.ReactNode }) {
  return null;
}

export function Polyline(_props: { coordinates?: unknown[] }) {
  return null;
}

export function Circle(_props: { center?: unknown }) {
  return null;
}

const styles = StyleSheet.create({
  map: {
    flex: 1,
    backgroundColor: '#e8eef2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    color: '#5a6b78',
    fontSize: 14,
  },
});
