import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Image,
} from 'react-native';
import ImageViewerModal from '../../components/ui/ImageViewerModal';
import { SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp, useNavigation, useRoute } from '@react-navigation/native';
import { supabase } from '../../lib/supabase';
import { useAuthStore } from '../../stores/authStore';
import { Provider, Review, Availability, ProviderBadge } from '../../types';
import { getProviderOpenStatus, OpenStatus, formatBusinessHours } from '../../utils/scheduleHelpers';
import { trackProviderView } from '../../utils/analytics';
import { computeReputationBadges } from '../../utils/reputationHelpers';
import { COLORS, FONTS, SPACING, BORDER_RADIUS, SHADOWS } from '../../constants/theme';
import Avatar from '../../components/ui/Avatar';
import StarRating from '../../components/ui/StarRating';
import Button from '../../components/ui/Button';
import { CustomerStackParamList } from '../../navigation/types';

type NavProp = NativeStackNavigationProp<CustomerStackParamList>;
type RouteType = RouteProp<CustomerStackParamList, 'ProviderProfile'>;

interface ServiceOption { id: string; name: string; description: string | null; price: number; is_active: boolean; }
interface SubService { id: string; name: string; description: string | null; is_active: boolean; service_options: ServiceOption[]; }
interface ReviewWithMedia extends Review { }

const BADGE_LABELS: Record<string, string> = {
  verified_provider: 'Verified',
  fast_responder: 'Fast Responder',
  top_rated: 'Top Rated',
  highly_rated: 'Highly Rated',
  reliable: 'Reliable',
  new_provider: 'New',
};
const BADGE_ICONS: Record<string, React.ComponentProps<typeof Ionicons>['name']> = {
  verified_provider: 'checkmark-circle',
  fast_responder: 'flash',
  top_rated: 'star',
  highly_rated: 'star-half',
  reliable: 'shield-checkmark',
  new_provider: 'sparkles',
};

const formatPrice = (amount: number) =>
  `₱${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function ProviderProfileScreen() {
  const navigation = useNavigation<NavProp>();
  const route = useRoute<RouteType>();
  const { providerId } = route.params;
  const { user } = useAuthStore();

  const [provider, setProvider] = useState<Provider | null>(null);
  const [services, setServices] = useState<SubService[]>([]);
  const [reviews, setReviews] = useState<ReviewWithMedia[]>([]);
  const [availability, setAvailability] = useState<Availability[]>([]);
  const [openStatus, setOpenStatus] = useState<OpenStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [expandedService, setExpandedService] = useState<string | null>(null);
  const [viewerVisible, setViewerVisible] = useState(false);
  const [viewerUrl, setViewerUrl] = useState('');
  const [viewerTitle, setViewerTitle] = useState('');

  const openViewer = (url: string | null | undefined, title: string) => {
    if (!url) return;
    setViewerUrl(url);
    setViewerTitle(title);
    setViewerVisible(true);
  };

  useEffect(() => {
    const load = async () => {
      const [provRes, srvRes, revRes] = await Promise.all([
        supabase
          .from('providers')
          .select('*, categories(name, icon, color), provider_badges(*), provider_stats(*), provider_performance(*)')
          .eq('id', providerId)
          .is('deleted_at', null)
          .single(),
        supabase
          .from('services')
          .select('*, service_options(*)')
          .eq('provider_id', providerId)
          .eq('is_active', true)
          .order('created_at', { ascending: false }),
        supabase
          .from('reviews')
          .select('id, booking_id, customer_id, provider_id, rating, title, comment, photo_urls, is_visible, created_at, customer_name, customer_avatar_url')
          .eq('provider_id', providerId)
          .eq('is_visible', true)
          .order('created_at', { ascending: false })
          .limit(10),
      ]);

      setProvider(provRes.data ?? null);
      const rawServices: SubService[] = (srvRes.data ?? []).map((s: any) => ({
        ...s,
        service_options: (s.service_options ?? []).filter((o: ServiceOption) => o.is_active),
      }));
      setServices(rawServices);
      setReviews((revRes.data ?? []) as unknown as ReviewWithMedia[]);

      // Track profile view (non-blocking, deduplicated, never throws)
      if (user && user.id !== providerId) {
        trackProviderView(providerId, user.id);
      }

      // Non-blocking: load schedule and compute open/closed status
      try {
        const { data: avails } = await supabase
          .from('availability')
          .select('day_of_week, start_time, end_time, is_available')
          .eq('provider_id', providerId)
          .eq('is_available', true)
          .order('day_of_week');
        const rows = (avails ?? []) as Availability[];
        setAvailability(rows);
        setOpenStatus(getProviderOpenStatus(rows));
      } catch {
        setAvailability([]);
        setOpenStatus(null);
      }

      setLoading(false);
    };
    load();
  }, [providerId]);

  if (loading) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.center}><ActivityIndicator color={COLORS.primary} size="large" /></View>
      </SafeAreaView>
    );
  }

  if (!provider) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.center}><Text style={styles.errorText}>Provider not found</Text></View>
      </SafeAreaView>
    );
  }

  const lowestPrice = services
    .flatMap((s) => s.service_options.map((o) => o.price))
    .reduce((min, p) => (p < min ? p : min), Infinity);

  const storedBadges = (provider.provider_badges ?? []) as ProviderBadge[];
  const reputationBadges = computeReputationBadges({
    is_featured: provider.is_featured ?? false,
    rating: provider.rating ?? 0,
    total_reviews: (provider as any).provider_stats?.total_reviews ?? provider.total_reviews ?? 0,
    completed_jobs: (provider as any).provider_stats?.completed_jobs ?? provider.completed_jobs ?? 0,
    response_rate: (provider as any).provider_stats?.response_rate ?? 0,
    average_response_minutes: (provider as any).provider_stats?.average_response_minutes ?? 0,
    profile_views: (provider as any).provider_performance?.profile_views ?? 0,
    total_bookings: (provider as any).provider_performance?.total_bookings ?? 0,
    completion_rate: (provider as any).provider_performance?.completion_rate ?? 0,
  });
  const storedLabels = new Set(
    storedBadges.map((b) => (BADGE_LABELS[b.badge_type] ?? b.badge_type).toLowerCase())
  );
  const mergedBadges = [
    ...storedBadges.map((b) => ({ type: 'stored' as const, key: b.id, badge_type: b.badge_type })),
    ...reputationBadges
      .filter((rb) => !storedLabels.has(rb.label.toLowerCase()))
      .map((rb) => ({ type: 'reputation' as const, key: rb.key, label: rb.label, icon: rb.icon, color: rb.color })),
  ];

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView showsVerticalScrollIndicator={false}>
        {/* Header / Cover Photo */}
        <TouchableOpacity
          style={styles.headerBg}
          activeOpacity={provider.cover_photo_url ? 0.85 : 1}
          onPress={() => openViewer(provider.cover_photo_url, 'Cover Photo')}
        >
          {provider.cover_photo_url ? (
            <Image
              source={{ uri: provider.cover_photo_url }}
              style={StyleSheet.absoluteFillObject}
              resizeMode="cover"
            />
          ) : null}
          <View style={styles.headerOverlay} />
          <View style={styles.headerActions}>
            <TouchableOpacity style={styles.backBtn} onPress={() => navigation.goBack()}>
              <Ionicons name="arrow-back" size={22} color={COLORS.white} />
            </TouchableOpacity>
            {provider.cover_photo_url && (
              <View style={styles.coverZoomHint}>
                <Ionicons name="expand-outline" size={15} color={COLORS.white} />
              </View>
            )}
          </View>
        </TouchableOpacity>

        {/* Profile card */}
        <View style={styles.profileCard}>
          <View style={styles.avatarRow}>
            <TouchableOpacity
              activeOpacity={(provider.profile_photo_url ?? provider.business_logo) ? 0.8 : 1}
              onPress={() => openViewer(provider.profile_photo_url ?? provider.business_logo, provider.business_name ?? 'Provider')}
            >
              <Avatar uri={provider.profile_photo_url ?? provider.business_logo} name={provider.business_name} size={72} borderColor={COLORS.white} />
            </TouchableOpacity>
            <View style={styles.profileMeta}>
              <View style={styles.nameRow}>
                <Text style={styles.providerName}>{provider.business_name || 'Provider'}</Text>
                {provider.is_verified && <Ionicons name="checkmark-circle" size={18} color={COLORS.primary} />}
              </View>
              {mergedBadges.length > 0 && (
                <View style={styles.badgesRow}>
                  {mergedBadges.map((b) => {
                    if (b.type === 'stored') {
                      return (
                        <View key={b.key} style={styles.badgeChip}>
                          <Ionicons name={BADGE_ICONS[b.badge_type] ?? 'ribbon'} size={12} color={COLORS.primary} />
                          <Text style={styles.badgeChipText}>{BADGE_LABELS[b.badge_type] ?? b.badge_type}</Text>
                        </View>
                      );
                    }
                    return (
                      <View key={b.key} style={[styles.badgeChip, { backgroundColor: b.color + '18' }]}>
                        <Ionicons name={b.icon as any} size={12} color={b.color} />
                        <Text style={[styles.badgeChipText, { color: b.color }]}>{b.label}</Text>
                      </View>
                    );
                  })}
                </View>
              )}
              <Text style={styles.categoryText}>{(provider as any).categories?.name ?? 'Services'}</Text>
              {openStatus && (
                <View style={styles.openStatusWrap}>
                  <View style={[styles.openStatusDot, { backgroundColor: openStatus.color }]} />
                  <Text style={[styles.openStatusLabel, { color: openStatus.color }]}>
                    {openStatus.label}
                  </Text>
                  {openStatus.subLabel ? (
                    <Text style={styles.openStatusSub}>{openStatus.subLabel}</Text>
                  ) : null}
                </View>
              )}
              <View style={styles.ratingRow}>
                <StarRating rating={provider.rating} size={14} />
                <Text style={styles.ratingNum}>{Number(provider.rating).toFixed(1)}</Text>
                <Text style={styles.reviewCount}>({provider.total_reviews} reviews)</Text>
              </View>
            </View>
          </View>

          {/* Stats row */}
          <View style={styles.statsRow}>
            <View style={styles.stat}>
              <Text style={styles.statValue}>{Number(provider.rating).toFixed(1)}</Text>
              <Text style={styles.statLabel}>Rating</Text>
            </View>
            <View style={styles.statDivider} />
            <View style={styles.stat}>
              <Text style={styles.statValue}>{provider.total_reviews}</Text>
              <Text style={styles.statLabel}>Reviews</Text>
            </View>
            <View style={styles.statDivider} />
            <View style={styles.stat}>
              <Text style={styles.statValue}>{(provider as any).completed_jobs ?? 0}</Text>
              <Text style={styles.statLabel}>Jobs Done</Text>
            </View>
            <View style={styles.statDivider} />
            <View style={styles.stat}>
              <Text style={styles.statValue}>{services.length}</Text>
              <Text style={styles.statLabel}>Services</Text>
            </View>
          </View>

          {/* Business details */}
          {(provider as any).owner_name ? (
            <View style={styles.detailRow}>
              <Ionicons name="person-outline" size={16} color={COLORS.textSecondary} />
              <Text style={styles.detailText}>{(provider as any).owner_name}</Text>
            </View>
          ) : null}
          {(provider as any).business_address || provider.location ? (
            <View style={styles.detailRow}>
              <Ionicons name="location-outline" size={16} color={COLORS.textSecondary} />
              <Text style={styles.detailText}>{(provider as any).business_address || provider.location}</Text>
            </View>
          ) : null}
          {(provider as any).phone ? (
            <View style={styles.detailRow}>
              <Ionicons name="call-outline" size={16} color={COLORS.textSecondary} />
              <Text style={styles.detailText}>{(provider as any).phone}</Text>
            </View>
          ) : null}
          {lowestPrice < Infinity ? (
            <View style={styles.detailRow}>
              <Ionicons name="cash-outline" size={16} color={COLORS.textSecondary} />
              <Text style={styles.detailText}>Starting at {formatPrice(lowestPrice)}</Text>
            </View>
          ) : null}
          <View style={styles.detailRow}>
            {provider.is_available ? (
              <>
                <Ionicons name="checkmark-circle-outline" size={16} color={COLORS.success} />
                <Text style={[styles.detailText, { color: COLORS.success }]}>Available now</Text>
              </>
            ) : (
              <>
                <Ionicons name="time-outline" size={16} color={COLORS.warning} />
                <Text style={[styles.detailText, { color: COLORS.warning }]}>Currently unavailable</Text>
              </>
            )}
          </View>

          {/* Bio */}
          {provider.bio ? (
            <View style={styles.bioSection}>
              <Text style={styles.bioTitle}>About</Text>
              <Text style={styles.bioText}>{provider.bio}</Text>
            </View>
          ) : null}

          {/* Business Hours */}
          {availability.length > 0 && (
            <View style={styles.hoursSection}>
              <Text style={styles.hoursTitle}>Business Hours</Text>
              {formatBusinessHours(availability).map((row, idx) => (
                <View key={idx} style={styles.hoursRow}>
                  <Text style={styles.hoursDays}>{row.days}</Text>
                  <Text style={styles.hoursTime}>{row.hours}</Text>
                </View>
              ))}
            </View>
          )}
        </View>

        {/* Sub-services with options */}
        {services.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Services Offered</Text>
            {services.map((service) => {
              const isExpanded = expandedService === service.id;
              return (
                <View key={service.id} style={styles.serviceCard}>
                  <TouchableOpacity
                    style={styles.serviceHeader}
                    onPress={() => setExpandedService(isExpanded ? null : service.id)}
                    activeOpacity={0.7}
                  >
                    <View style={styles.serviceInfo}>
                      <Text style={styles.serviceName}>{service.name}</Text>
                      {service.description ? (
                        <Text style={styles.serviceDesc} numberOfLines={2}>{service.description}</Text>
                      ) : null}
                      <Text style={styles.optionCount}>
                        {service.service_options.length} pricing option{service.service_options.length !== 1 ? 's' : ''}
                      </Text>
                    </View>
                    <Ionicons
                      name={isExpanded ? 'chevron-up' : 'chevron-down'}
                      size={20}
                      color={COLORS.textSecondary}
                    />
                  </TouchableOpacity>
                  {isExpanded && service.service_options.length > 0 && (
                    <View style={styles.optionsList}>
                      {service.service_options.map((opt) => (
                        <View key={opt.id} style={styles.optionRow}>
                          <View style={styles.optionLeft}>
                            <Text style={styles.optionName}>{opt.name}</Text>
                            {opt.description ? <Text style={styles.optionDesc}>{opt.description}</Text> : null}
                          </View>
                          <View style={styles.optionRight}>
                            <Text style={styles.optionPrice}>{formatPrice(opt.price)}</Text>
                            <Button
                              title="Book"
                              onPress={() =>
                                navigation.navigate('BookService', {
                                  providerId,
                                  serviceId: service.id,
                                  serviceName: `${service.name} – ${opt.name}`,
                                  price: opt.price,
                                  serviceOptionId: opt.id,
                                })
                              }
                              size="sm"
                              style={styles.bookBtn}
                            />
                          </View>
                        </View>
                      ))}
                    </View>
                  )}
                  {isExpanded && service.service_options.length === 0 && (
                    <View style={styles.noOptions}>
                      <Text style={styles.noOptionsText}>No pricing options yet</Text>
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}

        {/* Reviews */}
        {reviews.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Customer Reviews</Text>
            {reviews.map((review) => (
              <View key={review.id} style={styles.reviewCard}>
                <View style={styles.reviewHeader}>
                  <Avatar uri={review.customer_avatar_url} name={review.customer_name} size={36} />
                  <View style={styles.reviewMeta}>
                    <Text style={styles.reviewerName}>{review.customer_name ?? 'Customer'}</Text>
                    <StarRating rating={review.rating} size={12} />
                  </View>
                  <Text style={styles.reviewDate}>
                    {new Date(review.created_at).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </Text>
                </View>
                {(review as any).title ? (
                  <Text style={styles.reviewTitle}>{(review as any).title}</Text>
                ) : null}
                {review.comment ? (
                  <Text style={styles.reviewComment}>{review.comment}</Text>
                ) : null}
                {review.photo_urls && review.photo_urls.length > 0 && (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.mediaRow}>
                    {review.photo_urls.map((url, i) => (
                      <Image key={i} source={{ uri: url }} style={styles.reviewImage} />
                    ))}
                  </ScrollView>
                )}
              </View>
            ))}
          </View>
        )}

        <View style={styles.bottomPad} />
      </ScrollView>

      <ImageViewerModal
        visible={viewerVisible}
        imageUrl={viewerUrl}
        onClose={() => setViewerVisible(false)}
        title={viewerTitle}
      />

      {/* Book CTA */}
      {provider.is_available && (
        <View style={styles.ctaBar}>
          <View>
            {lowestPrice < Infinity ? (
              <>
                <Text style={styles.ctaPrice}>{formatPrice(lowestPrice)}</Text>
                <Text style={styles.ctaLabel}>Starting price</Text>
              </>
            ) : null}
          </View>
          <Button
            title="Book Now"
            onPress={() => navigation.navigate('BookService', { providerId })}
            size="md"
            style={styles.ctaBtn}
          />
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: COLORS.background },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  errorText: { fontSize: FONTS.sizes.base, color: COLORS.textSecondary },
  headerBg: { height: 160, backgroundColor: COLORS.primary, overflow: 'hidden' },
  headerOverlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.25)' },
  headerActions: {
    position: 'absolute', top: 0, left: 0, right: 0,
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    padding: SPACING.md,
  },
  coverZoomHint: {
    width: 34, height: 34, borderRadius: 17,
    backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  backBtn: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.2)',
    alignItems: 'center', justifyContent: 'center',
  },
  profileCard: {
    backgroundColor: COLORS.surface, marginHorizontal: SPACING.md, marginTop: -SPACING.xl,
    borderRadius: BORDER_RADIUS.xl, padding: SPACING.lg, borderWidth: 1, borderColor: COLORS.border, ...SHADOWS.medium,
  },
  avatarRow: { flexDirection: 'row', gap: SPACING.md, marginBottom: SPACING.md },
  profileMeta: { flex: 1, justifyContent: 'center' },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  providerName: { fontSize: FONTS.sizes.xl, fontFamily: FONTS.bold, color: COLORS.text, flexShrink: 1 },
  categoryText: { fontSize: FONTS.sizes.sm, color: COLORS.textSecondary, marginTop: 2 },
  badgesRow: {
    flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs,
    marginTop: 4,
  },
  badgeChip: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: COLORS.primaryLight, borderRadius: BORDER_RADIUS.full,
    paddingHorizontal: 10, paddingVertical: 4,
  },
  badgeChipText: { fontFamily: FONTS.medium, fontSize: FONTS.sizes.xs, color: COLORS.primary },
  ratingRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
  ratingNum: { fontSize: FONTS.sizes.sm, fontFamily: FONTS.semiBold, color: COLORS.text },
  reviewCount: { fontSize: FONTS.sizes.xs, color: COLORS.textSecondary },
  statsRow: {
    flexDirection: 'row', backgroundColor: COLORS.background,
    borderRadius: BORDER_RADIUS.md, padding: SPACING.md, marginBottom: SPACING.md,
  },
  stat: { flex: 1, alignItems: 'center' },
  statValue: { fontSize: FONTS.sizes.lg, fontFamily: FONTS.bold, color: COLORS.primary },
  statLabel: { fontSize: FONTS.sizes.xs, color: COLORS.textSecondary, marginTop: 2 },
  statDivider: { width: 1, backgroundColor: COLORS.border },
  detailRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.xs },
  detailText: { fontSize: FONTS.sizes.sm, color: COLORS.textSecondary, flex: 1 },
  bioSection: { marginTop: SPACING.md },
  bioTitle: { fontSize: FONTS.sizes.base, fontFamily: FONTS.semiBold, color: COLORS.text, marginBottom: SPACING.xs },
  bioText: { fontSize: FONTS.sizes.base, color: COLORS.textSecondary, lineHeight: 22 },
  section: { padding: SPACING.md },
  sectionTitle: { fontSize: FONTS.sizes.lg, fontFamily: FONTS.semiBold, color: COLORS.text, marginBottom: SPACING.sm },
  serviceCard: {
    backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.lg, marginBottom: SPACING.sm,
    borderWidth: 1, borderColor: COLORS.border, ...SHADOWS.small, overflow: 'hidden',
  },
  serviceHeader: { flexDirection: 'row', alignItems: 'center', padding: SPACING.md },
  serviceInfo: { flex: 1 },
  serviceName: { fontSize: FONTS.sizes.base, fontFamily: FONTS.semiBold, color: COLORS.text },
  serviceDesc: { fontSize: FONTS.sizes.sm, color: COLORS.textSecondary, marginTop: 3, lineHeight: 18 },
  optionCount: { fontSize: FONTS.sizes.xs, color: COLORS.primary, fontFamily: FONTS.semiBold, marginTop: 4 },
  optionsList: { borderTopWidth: 1, borderTopColor: COLORS.border + '60' },
  optionRow: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm, borderBottomWidth: 1, borderBottomColor: COLORS.border + '40',
  },
  optionLeft: { flex: 1 },
  optionName: { fontSize: FONTS.sizes.sm, fontFamily: FONTS.semiBold, color: COLORS.text },
  optionDesc: { fontSize: FONTS.sizes.xs, color: COLORS.textSecondary, marginTop: 2 },
  optionRight: { alignItems: 'flex-end', gap: SPACING.xs },
  optionPrice: { fontSize: FONTS.sizes.base, fontFamily: FONTS.bold, color: COLORS.primary },
  bookBtn: {},
  noOptions: { padding: SPACING.md, alignItems: 'center' },
  noOptionsText: { fontSize: FONTS.sizes.sm, color: COLORS.textLight },
  reviewCard: {
    backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.lg, padding: SPACING.md,
    marginBottom: SPACING.sm, borderWidth: 1, borderColor: COLORS.border,
  },
  reviewHeader: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.sm },
  reviewMeta: { flex: 1 },
  reviewerName: { fontSize: FONTS.sizes.sm, fontFamily: FONTS.semiBold, color: COLORS.text },
  reviewDate: { fontSize: FONTS.sizes.xs, color: COLORS.textLight },
  reviewTitle: { fontSize: FONTS.sizes.sm, fontFamily: FONTS.semiBold, color: COLORS.text, marginBottom: 4 },
  reviewComment: { fontSize: FONTS.sizes.sm, color: COLORS.textSecondary, lineHeight: 20 },
  mediaRow: { marginTop: SPACING.sm },
  reviewImage: { width: 80, height: 80, borderRadius: BORDER_RADIUS.md, marginRight: SPACING.sm },
  bottomPad: { height: 100 },
  ctaBar: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: COLORS.surface, paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md,
    borderTopWidth: 1, borderTopColor: COLORS.border, ...SHADOWS.medium,
  },
  ctaPrice: { fontSize: FONTS.sizes.xl, fontFamily: FONTS.bold, color: COLORS.text },
  ctaLabel: { fontSize: FONTS.sizes.xs, color: COLORS.textSecondary },
  ctaBtn: { minWidth: 130 },
  openStatusWrap: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: COLORS.surfaceSecondary,
    borderRadius: BORDER_RADIUS.full,
    paddingHorizontal: 8, paddingVertical: 3,
    alignSelf: 'flex-start',
    marginTop: 4,
  },
  openStatusDot: { width: 6, height: 6, borderRadius: 3 },
  openStatusLabel: { fontFamily: FONTS.semiBold, fontSize: FONTS.sizes.xs },
  openStatusSub: { fontFamily: FONTS.regular, fontSize: FONTS.sizes.xs, color: COLORS.textSecondary, marginLeft: 4 },
  hoursSection: { marginTop: SPACING.md, alignItems: 'center' },
  hoursTitle: { fontSize: FONTS.sizes.base, fontFamily: FONTS.semiBold, color: COLORS.text, marginBottom: SPACING.xs, textAlign: 'center' },
  hoursRow: { flexDirection: 'column', alignItems: 'center', paddingVertical: 4 },
  hoursDays: { fontSize: FONTS.sizes.sm, color: COLORS.textSecondary, textAlign: 'center' },
  hoursTime: { fontSize: FONTS.sizes.sm, fontFamily: FONTS.semiBold, color: COLORS.text, marginTop: 2, textAlign: 'center' },
});
