import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Image,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { RouteProp, useNavigation, useRoute, useFocusEffect } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { format } from 'date-fns/format';
import { isToday } from 'date-fns/isToday';
import { isYesterday } from 'date-fns/isYesterday';
import { parseISO } from 'date-fns/parseISO';
import * as ImagePicker from 'expo-image-picker';
import ImageView from 'react-native-image-viewing';
import { supabase, isApiBackend } from '../../lib/supabase';
import { validateImagePickerAsset } from '../../utils/fileValidation';
import { newClientKey } from '../../utils/clientKey';
import { uploadImageToStorage } from '../../utils/storageUpload';
import { useAuthStore } from '../../stores/authStore';
import { COLORS, FONTS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import Avatar from '../../components/ui/Avatar';
import MessageInput from '../../components/chat/MessageInput';
import { CustomerStackParamList } from '../../navigation/types';

interface Message {
  id: string;
  booking_id: string;
  sender_id: string;
  receiver_id: string;
  content: string | null;
  image_url: string | null;
  message_type: 'text' | 'image';
  is_read: boolean;
  created_at: string;
  sender?: { full_name: string | null; avatar_url: string | null };
}

type NavProp = NativeStackNavigationProp<CustomerStackParamList>;
type RouteType = RouteProp<CustomerStackParamList, 'ChatRoom'>;

function formatChatDate(date: Date): string {
  if (isToday(date)) return 'Today';
  if (isYesterday(date)) return 'Yesterday';
  return format(date, 'MMMM dd, yyyy');
}

export default function ChatRoomScreen() {
  const navigation = useNavigation<NavProp>();
  const route = useRoute<RouteType>();
  const { bookingId, otherUserId, otherUserName, otherUserAvatar } = route.params;
  const { user } = useAuthStore();
  const flatListRef = useRef<FlatList>(null);
  const channelRef = useRef<any>(null);
  // One idempotency key per intentional send (VPS backend only — hosted
  // Supabase's messages table has no client_key column). Bound to the
  // payload so a failed send that is retried verbatim replays the original
  // row instead of duplicating; cleared on success so a deliberate repeat
  // of the same text/image is a new message. Edited payloads re-mint.
  const textSendRef = useRef<{ key: string; sig: string } | null>(null);
  const imageSendRef = useRef<{ key: string; sig: string; url: string | null } | null>(null);

  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [loading, setLoading] = useState(true);

  const [viewerVisible, setViewerVisible] = useState(false);
  const [viewerIndex, setViewerIndex] = useState(0);
  const [viewerImages, setViewerImages] = useState<{ uri: string; headers?: Record<string, string> }[]>([]);
  const [signedImageUrls, setSignedImageUrls] = useState<Record<string, string>>({});
  // VPS chat media requires an authenticated participant — the ?k=
  // capability in stored URLs no longer fetches attachments on its own.
  const [apiToken, setApiToken] = useState<string | null>(null);
  useEffect(() => {
    if (!isApiBackend) return;
    let live = true;
    const pull = async () => {
      const { data } = await supabase.auth.getSession();
      if (live) setApiToken(data.session?.access_token ?? null);
    };
    pull();
    const t = setInterval(pull, 5 * 60 * 1000);
    return () => { live = false; clearInterval(t); };
  }, []);
  const chatImageSource = (url: string) =>
    isApiBackend && apiToken && url.includes('/v1/photos/')
      ? { uri: url, headers: { Authorization: `Bearer ${apiToken}` } }
      : { uri: url };

  const generateSignedUrls = useCallback(async (msgs: Message[]) => {
    const imageMsgs = msgs.filter((m) => m.message_type === 'image' && m.image_url);
    if (imageMsgs.length === 0) return;
    const newMap: Record<string, string> = {};
    await Promise.all(
      imageMsgs.map(async (msg) => {
        const url = msg.image_url!;
        const marker = '/object/public/chat-media/';
        const idx = url.indexOf(marker);
        const path = idx !== -1 ? url.slice(idx + marker.length) : null;
        console.log(`[ChatSigned] msg.id=${msg.id} path=${path}`);
        if (!path) return;
        try {
          const { data, error } = await supabase.storage
            .from('chat-media')
            .createSignedUrl(path, 86400);
          console.log(`[ChatSigned] signedUrl=${data?.signedUrl ?? 'null'} error=${error?.message ?? 'none'}`);
          if (data?.signedUrl) newMap[msg.id] = data.signedUrl;
          // If data?.signedUrl is falsy, msg.id is NOT added to newMap.
          // The spread { ...prev, ...newMap } will preserve any existing
          // entry for this message rather than overwriting it with nothing.
        } catch (err) {
          console.warn(`[ChatSigned] createSignedUrl threw for ${msg.id}:`, err);
          // Silently skip — existing signed URL in state is preserved.
        }
      })
    );
    setSignedImageUrls((prev) => ({ ...prev, ...newMap }));
  }, []);

  const markAsRead = useCallback(async () => {
    if (!user) return;
    const { error } = await supabase
      .rpc('mark_messages_read', {
        p_booking_id: bookingId,
        p_user_id: user.id,
      });
  }, [bookingId, user]);

  const markChatNotificationsRead = useCallback(async () => {
    if (!user) return;
    const { error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', user.id)
      .eq('type', 'chat_message')
      .eq('is_read', false)
      .filter('data->>booking_id', 'eq', bookingId);
    if (error) {
      // Notification read marker failed silently
    }
  }, [bookingId, user]);

  const fetchMessages = useCallback(async () => {
    const { data, error } = await supabase
      .from('messages')
      .select('id, booking_id, sender_id, receiver_id, content, image_url, message_type, is_read, created_at')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true });

    if (error) {
      // Failed to fetch messages
    }
    console.log('[ChatRoom] fetchMessages count:', data?.length ?? 0, 'error:', error?.message ?? 'none');
    const imageMessages = (data ?? []).filter((m: any) => m.message_type === 'image');
    imageMessages.forEach((m: any, i: number) => {
      console.log(`[ChatRoom] image msg[${i}]: id=${m.id} image_url=${m.image_url}`);
    });
    const fetched = (data ?? []) as Message[];
    setMessages(fetched);
    setLoading(false);
    setTimeout(() => flatListRef.current?.scrollToEnd({ animated: false }), 100);
    generateSignedUrls(fetched);
  }, [bookingId, generateSignedUrls]);

  useEffect(() => {
    fetchMessages();
    markAsRead();
    markChatNotificationsRead();

    const channel = supabase
      .channel(`chat-${bookingId}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'messages', filter: `booking_id=eq.${bookingId}` },
        (payload) => {
          const newMsg = payload.new as Message;
          setMessages((prev) => [...prev, newMsg]);
          if (newMsg.message_type === 'image' && newMsg.image_url) {
            generateSignedUrls([newMsg]);
          }
          setTimeout(() => flatListRef.current?.scrollToEnd({ animated: true }), 100);
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'messages', filter: `booking_id=eq.${bookingId}` },
        (payload) => {
          setMessages((prev) =>
            prev.map((msg) => (msg.id === payload.new.id ? payload.new as Message : msg))
          );
        }
      )
      .subscribe();

    channelRef.current = channel;

    return () => {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
      }
    };
  }, [bookingId, fetchMessages, markAsRead]);

  // Web (API facade) has no realtime channel — poll while the room is open.
  // Detect ANY unknown row, not just a new tail: a message committed with
  // an earlier created_at than the newest local row (e.g. written while our
  // own send's response was still in flight) must still surface — the
  // postgres_changes INSERT event would have delivered it on native.
  const messagesRef = useRef<Message[]>([]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => {
    if (!isApiBackend || !user) return;
    const t = setInterval(async () => {
      const { data } = await supabase
        .from('messages')
        .select('id, sender_id')
        .eq('booking_id', bookingId);
      const known = new Set(messagesRef.current.map((m) => m.id));
      const fresh = ((data ?? []) as Message[]).filter((r) => !known.has(r.id));
      if (fresh.length) {
        await fetchMessages();
        if (fresh.some((r) => r.sender_id !== user.id)) markAsRead();
      }
    }, 4000);
    return () => clearInterval(t);
  }, [bookingId, user, fetchMessages, markAsRead]);

  useFocusEffect(
    useCallback(() => {
      markAsRead();
      markChatNotificationsRead();
      generateSignedUrls(messages);
    }, [markAsRead, markChatNotificationsRead, generateSignedUrls, messages])
  );

  const handleSend = async () => {
    if (!text.trim() || !user) return;
    const content = text.trim();

    setText('');

    // Optimistic update — show immediately
    const optimisticMsg: Message = {
      id: `temp-${Date.now()}`,
      booking_id: bookingId,
      sender_id: user.id,
      receiver_id: otherUserId,
      content,
      image_url: null,
      message_type: 'text',
      is_read: false,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);
    setTimeout(() => flatListRef.current?.scrollToEnd({ animated: true }), 50);

    setSending(true);
    const payload: Record<string, unknown> = {
      booking_id: bookingId,
      sender_id: user.id,
      receiver_id: otherUserId,
      content,
      message_type: 'text',
    };
    if (isApiBackend) {
      const sig = JSON.stringify({ c: content });
      if (textSendRef.current?.sig !== sig)
        textSendRef.current = { key: newClientKey(), sig };
      payload.client_key = textSendRef.current!.key;
    }
    const { data, error } = await supabase
      .from('messages')
      .insert(payload)
      .select('id, booking_id, sender_id, receiver_id, content, image_url, message_type, is_read, created_at')
      .single();

    if (error) {
      setText(content);
      // Revert optimistic message; the key stays bound to this content, so
      // a retry replays the committed row instead of duplicating it.
      setMessages((prev) => prev.filter((m) => m.id !== optimisticMsg.id));
    } else if (data) {
      textSendRef.current = null;
      // Replace optimistic with real message
      setMessages((prev) => prev.map((m) => (m.id === optimisticMsg.id ? (data as Message) : m)));
    }
    setSending(false);
  };

  const openImageViewer = (imageUrl: string, allImageUrls: string[]) => {
    console.log('[ChatViewer] ===== OPEN VIEWER =====');
    console.log('[ChatViewer] tapped imageUrl:', imageUrl);
    console.log('[ChatViewer] allImageUrls count:', allImageUrls.length);
    allImageUrls.forEach((u, i) => console.log(`[ChatViewer] allImageUrls[${i}]:`, u));
    const idx = allImageUrls.indexOf(imageUrl);
    console.log('[ChatViewer] resolved index:', idx);
    const images = allImageUrls.map((uri) => chatImageSource(uri));

    // Pre-fetch dimensions — if getSize fails, the URL is the problem
    images.forEach((img, i) => {
      console.log(`[ChatViewer] calling Image.getSize for [${i}]:`, img.uri);
      const getSize = img.headers
        ? (u: string, ok: (w: number, h: number) => void, err: (e: unknown) => void) =>
            Image.getSizeWithHeaders(u, img.headers!, ok, err)
        : Image.getSize;
      getSize(
        img.uri,
        (width, height) => {
          console.log(`[ChatViewer] getSize OK [${i}]: ${width}x${height} uri=${img.uri}`);
        },
        (err) => {
          console.error(`[ChatViewer] getSize FAILED [${i}]: uri=${img.uri} error=`, err);
        }
      );
    });

    console.log('[ChatViewer] setting viewerImages:', JSON.stringify(images));
    console.log('[ChatViewer] setting viewerIndex:', idx >= 0 ? idx : 0);
    console.log('[ChatViewer] setting viewerVisible: true');
    setViewerImages(images);
    setViewerIndex(idx >= 0 ? idx : 0);
    setViewerVisible(true);
  };

  const pickImage = async (source: 'camera' | 'gallery') => {
    const permission =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert('Permission denied', 'We need access to send photos.');
      return;
    }

    const result =
      source === 'camera'
        ? await ImagePicker.launchCameraAsync({
            mediaTypes: ImagePicker.MediaTypeOptions.Images,
            allowsEditing: true,
            aspect: [4, 3],
            quality: 0.7,
          })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ImagePicker.MediaTypeOptions.Images,
            allowsEditing: true,
            aspect: [4, 3],
            quality: 0.7,
          });

    if (!result.canceled && result.assets?.[0]) {
      const asset = result.assets[0];
      const validation = validateImagePickerAsset(asset, 'chat-media');
      if (!validation.valid) {
        Alert.alert('Invalid Image', validation.error);
        return;
      }
      await uploadAndSendImage(asset.uri);
    }
  };

  const uploadAndSendImage = async (uri: string) => {
    if (!user) return;
    console.log('[ChatUpload] ===== START UPLOAD =====');
    console.log('[ChatUpload] local uri:', uri);
    setUploadingImage(true);

    const tempId = `temp-img-${Date.now()}`;
    const optimisticMsg: Message = {
      id: tempId,
      booking_id: bookingId,
      sender_id: user.id,
      receiver_id: otherUserId,
      content: null,
      image_url: uri,
      message_type: 'image',
      is_read: false,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);
    setTimeout(() => flatListRef.current?.scrollToEnd({ animated: true }), 50);

    try {
      const cleanUri = uri.split('?')[0];
      const rawExt = cleanUri.split('.').pop()?.toLowerCase() ?? 'jpg';
      const fileExt = ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(rawExt)
        ? rawExt
        : 'jpg';
      const mimeType = `image/${fileExt === 'jpg' ? 'jpeg' : fileExt}`;

      let publicUrl: string;
      let clientKey: string | null = null;
      if (isApiBackend) {
        // One idempotency key + one attachment per intentional send. The
        // uploaded capability URL is kept on the attempt ref, so a retry
        // after a lost response replays byte-identical instead of
        // re-uploading or conflicting on a fresh URL.
        const sig = JSON.stringify({ i: uri });
        if (imageSendRef.current?.sig !== sig)
          imageSendRef.current = { key: newClientKey(), sig, url: null };
        const att = imageSendRef.current!;
        clientKey = att.key;
        if (!att.url) {
          const filePath = `${bookingId}/${att.key}.${fileExt}`;
          console.log('[ChatUpload] filePath:', filePath, 'mimeType:', mimeType);
          const blob = await (await fetch(uri)).blob();
          const { error: upErr } = await supabase.storage
            .from('chat-media')
            .upload(filePath, blob, { contentType: mimeType });
          if (upErr) throw new Error(upErr.message);
          att.url = supabase.storage
            .from('chat-media')
            .getPublicUrl(filePath).data.publicUrl;
          if (!att.url) throw new Error('upload returned no URL');
        }
        publicUrl = att.url;
      } else {
        // Legacy hosted-Supabase build — direct storage upload, unchanged.
        const fileName = `${Date.now()}.${fileExt}`;
        const filePath = `${bookingId}/${fileName}`;
        publicUrl = await uploadImageToStorage(
          'chat-media',
          filePath,
          uri,
          mimeType
        );
      }
      console.log('[ChatUpload] publicUrl returned:', publicUrl);

      const imagePayload: Record<string, unknown> = {
        booking_id: bookingId,
        sender_id: user.id,
        receiver_id: otherUserId,
        content: null,
        image_url: publicUrl,
        message_type: 'image',
      };
      if (clientKey) imagePayload.client_key = clientKey;
      const { data: insertData, error: insertError } = await supabase
        .from('messages')
        .insert(imagePayload)
        .select('id, booking_id, sender_id, receiver_id, content, image_url, message_type, is_read, created_at')
        .single();

      console.log('[ChatUpload] insert error:', insertError?.message ?? 'none');
      console.log('[ChatUpload] insertData image_url:', (insertData as any)?.image_url);
      if (insertError) throw insertError;
      imageSendRef.current = null;

      setMessages((prev) =>
        prev.map((m) => (m.id === tempId ? { ...insertData, sender: m.sender } : m))
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Image upload failed';
      console.error('[ChatUpload] CAUGHT ERROR:', message);
      Alert.alert('Upload Failed', message);
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
    } finally {
      setUploadingImage(false);
    }
  };

  const handleAttachment = () => {
    Alert.alert(
      'Send Photo',
      undefined,
      [
        { text: 'Camera', onPress: () => pickImage('camera') },
        { text: 'Gallery', onPress: () => pickImage('gallery') },
        { text: 'Cancel', style: 'cancel' },
      ]
    );
  };

  const renderMessage = ({ item, index }: { item: Message; index: number }) => {
    const isOwn = item.sender_id === user?.id;
    const isImage = item.message_type === 'image';
    const resolvedImageUrl = item.image_url
      ? (signedImageUrls[item.id] ?? item.image_url)
      : null;
    const allResolvedImageUrls = messages
      .filter((m) => m.message_type === 'image' && m.image_url)
      .map((m) => signedImageUrls[m.id] ?? m.image_url!);

    const currDate = parseISO(item.created_at);
    const prevDate = index > 0 ? parseISO(messages[index - 1].created_at) : null;
    const showSeparator =
      !prevDate || format(currDate, 'yyyy-MM-dd') !== format(prevDate, 'yyyy-MM-dd');

    return (
      <>
        {showSeparator && (
          <View style={styles.dateSeparator}>
            <View style={styles.dateSeparatorLine} />
            <Text style={styles.dateSeparatorText}>{formatChatDate(currDate)}</Text>
            <View style={styles.dateSeparatorLine} />
          </View>
        )}
        <View style={[styles.msgRow, isOwn && styles.msgRowOwn]}>
        {!isOwn && (
          <Avatar
            uri={otherUserAvatar ?? null}
            name={otherUserName}
            size={28}
          />
        )}
        <View style={[styles.bubble, isOwn ? styles.bubbleOwn : styles.bubbleOther]}>
          {isImage && resolvedImageUrl ? (
            <TouchableOpacity
              activeOpacity={0.85}
              onPress={() => {
                console.log('[ChatViewer] Bubble tapped, resolvedImageUrl:', resolvedImageUrl);
                openImageViewer(resolvedImageUrl, allResolvedImageUrls);
              }}
            >
              <Image
                source={chatImageSource(resolvedImageUrl)}
                style={styles.chatImage}
                resizeMode="cover"
                onLoad={() => console.log('[ChatRoom][IMG] Thumbnail loaded:', resolvedImageUrl)}
                onError={(e) => console.error('[ChatRoom][IMG] Thumbnail error:', resolvedImageUrl, e.nativeEvent.error)}
              />
            </TouchableOpacity>
          ) : (
            <Text style={[styles.bubbleText, isOwn && styles.bubbleTextOwn]}>{item.content}</Text>
          )}
          <View style={styles.msgMeta}>
            <Text style={[styles.msgTime, isOwn && styles.msgTimeOwn]}>
              {format(new Date(item.created_at), 'HH:mm')}
            </Text>
          </View>
        </View>
      </View>
    </>
    );
  };

  return (
    <SafeAreaView style={styles.safe}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color={COLORS.text} />
        </TouchableOpacity>
        <View style={styles.headerInfo}>
          <Text style={styles.headerName}>{otherUserName}</Text>
          <Text style={styles.headerSub}>Booking conversation</Text>
        </View>
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={{ flex: 1 }}
        keyboardVerticalOffset={0}
      >
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator color={COLORS.primary} />
          </View>
        ) : (
          <FlatList
            ref={flatListRef}
            data={messages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            contentContainerStyle={styles.list}
            showsVerticalScrollIndicator={false}
            onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: true })}
            ListEmptyComponent={
              <View style={styles.emptyChat}>
                <Text style={styles.emptyChatText}>Send a message to start the conversation</Text>
              </View>
            }
          />
        )}

        {uploadingImage && (
          <View style={styles.uploadOverlay}>
            <ActivityIndicator color={COLORS.primary} />
            <Text style={styles.uploadText}>Sending photo…</Text>
          </View>
        )}
        <MessageInput
          value={text}
          onChangeText={setText}
          onSend={handleSend}
          onAttachment={handleAttachment}
          sending={sending || uploadingImage}
        />
      </KeyboardAvoidingView>
        <ImageView
          images={viewerImages}
          imageIndex={viewerIndex}
          visible={viewerVisible}
          onRequestClose={() => setViewerVisible(false)}
          swipeToCloseEnabled
          doubleTapToZoomEnabled
          HeaderComponent={({ imageIndex }) => (
            <View style={styles.imageViewerHeader}>
              <TouchableOpacity
                style={styles.imageViewerCloseBtn}
                onPress={() => setViewerVisible(false)}
              >
                <Ionicons name="close" size={24} color="#fff" />
              </TouchableOpacity>
              <Text style={styles.imageViewerCounter}>
                {imageIndex + 1} / {viewerImages.length}
              </Text>
            </View>
          )}
        />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: COLORS.background },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: SPACING.sm,
    paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm,
    backgroundColor: COLORS.surface, borderBottomWidth: 1, borderBottomColor: COLORS.border,
  },
  backBtn: {
    width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center',
  },
  headerInfo: { flex: 1 },
  headerName: { fontSize: FONTS.sizes.base, fontFamily: FONTS.semiBold, color: COLORS.text },
  headerSub: { fontSize: FONTS.sizes.xs, color: COLORS.textSecondary },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  list: { padding: SPACING.md, gap: SPACING.sm, flexGrow: 1 },
  emptyChat: { flex: 1, alignItems: 'center', justifyContent: 'center', marginTop: 60 },
  emptyChatText: { color: COLORS.textLight, fontSize: FONTS.sizes.sm },
  msgRow: { flexDirection: 'row', alignItems: 'flex-end', gap: SPACING.xs },
  msgRowOwn: { justifyContent: 'flex-end' },
  bubble: {
    maxWidth: '75%', borderRadius: BORDER_RADIUS.lg,
    padding: SPACING.sm, paddingHorizontal: SPACING.md,
  },
  bubbleOther: { backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderBottomLeftRadius: 4 },
  bubbleOwn: { backgroundColor: COLORS.primary, borderBottomRightRadius: 4 },
  bubbleText: { fontSize: FONTS.sizes.base, color: COLORS.text, lineHeight: 20 },
  bubbleTextOwn: { color: COLORS.white },
  msgMeta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 4, marginTop: 3 },
  msgTime: { fontSize: 10, color: COLORS.textLight },
  msgTimeOwn: { color: 'rgba(255,255,255,0.7)' },
  chatImage: {
    width: 200,
    height: 200,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: COLORS.background,
  },
  uploadOverlay: {
    position: 'absolute',
    bottom: 70,
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.xs,
    flexDirection: 'row',
    paddingVertical: SPACING.sm,
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    zIndex: 10,
  },
  uploadText: { fontSize: FONTS.sizes.sm, color: COLORS.textSecondary },
  dateSeparator: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.sm,
    marginVertical: SPACING.sm,
  },
  dateSeparatorLine: {
    flex: 1,
    height: 1,
    backgroundColor: COLORS.border,
    maxWidth: 60,
  },
  dateSeparatorText: {
    fontSize: FONTS.sizes.xs,
    color: COLORS.textLight,
    fontFamily: FONTS.medium,
    textAlign: 'center',
  },
  imageViewerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.md,
    paddingTop: SPACING.lg,
    paddingBottom: SPACING.sm,
    width: '100%',
  },
  imageViewerCloseBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageViewerCounter: {
    fontSize: FONTS.sizes.base,
    color: '#fff',
    fontFamily: FONTS.semiBold,
  },
});
