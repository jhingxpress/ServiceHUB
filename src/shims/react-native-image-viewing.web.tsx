import React from 'react';
import { Modal, View, Image, TouchableOpacity, StyleSheet } from 'react-native';

interface ImageSource {
  uri: string;
}

interface ImageViewingProps {
  images: ImageSource[];
  imageIndex?: number;
  visible: boolean;
  onRequestClose?: () => void;
  HeaderComponent?: React.ComponentType<any>;
  swipeToCloseEnabled?: boolean;
  doubleTapToZoomEnabled?: boolean;
}

// Minimal web stand-in for react-native-image-viewing, which only ships
// .android.js/.ios.js entry points. Renders the selected image in a
// click-to-dismiss modal; zoom/swipe gestures are native-only.
export default function ImageViewing({
  images,
  imageIndex = 0,
  visible,
  onRequestClose,
  HeaderComponent,
}: ImageViewingProps) {
  if (!visible) return null;
  const image = images[imageIndex] ?? images[0];
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onRequestClose}>
      <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={onRequestClose}>
        {HeaderComponent ? <HeaderComponent /> : null}
        {image ? (
          <Image source={{ uri: image.uri }} style={styles.image} resizeMode="contain" />
        ) : null}
      </TouchableOpacity>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.95)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  image: {
    width: '90%',
    height: '85%',
  },
});
