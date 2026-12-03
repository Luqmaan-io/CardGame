import { useMemo } from 'react';
import { PixelRatio, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * One source of truth for sizing across phones and tablets.
 *
 * Everything derives from the *shortest* side of the viewport, not the width,
 * so a device keeps the same visual weight in portrait and landscape. Call
 * useLayout() in a component and size from the returned tokens rather than
 * hardcoding pixels — hardcoded values are what made the table and hand
 * collide on small phones and look lost on tablets.
 */

// Shortest-side breakpoints, in dp. These are the conventional React Native
// cut-offs: 600dp is where Android calls a device a tablet, 840dp a large one.
export const BREAKPOINTS = {
  compact: 360,   // iPhone SE and similar
  regular: 400,   // most modern phones
  tablet: 600,    // small tablets, large phones in landscape
  tabletLarge: 840,
} as const;

export type DeviceSize = 'compact' | 'regular' | 'large' | 'tablet' | 'tabletLarge';

/** Reference device the design was drawn against (iPhone 13/14 width). */
const BASE_SHORT_SIDE = 390;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Round to the nearest device pixel so borders and text stay crisp. */
function snap(value: number): number {
  return PixelRatio.roundToNearestPixel(value);
}

export interface Layout {
  width: number;
  height: number;
  shortSide: number;
  longSide: number;
  isLandscape: boolean;
  isTablet: boolean;
  /** True only for genuinely cramped screens (iPhone SE and below). */
  isCompact: boolean;
  size: DeviceSize;

  /** Space actually available once system insets are removed. */
  safeWidth: number;
  safeHeight: number;
  insets: { top: number; bottom: number; left: number; right: number };

  /** Multiplier for lengths. 1 on a reference phone, up to 1.5 on a tablet. */
  scale: number;
  /** Gentler multiplier for type — text scales less aggressively than boxes. */
  fontScale: number;

  /** Scale a design-reference length to this device. */
  s: (n: number) => number;
  /**
   * Damped scale for chrome — padding, lifts, control bars. These should grow
   * a little on a tablet but not by the full 1.5x, or the controls eat the
   * height the table needs.
   */
  sd: (n: number) => number;
  /** Scale a design-reference font size, with a readable floor. */
  f: (n: number) => number;

  spacing: {
    xs: number; sm: number; md: number; lg: number; xl: number; xxl: number;
  };
  /** Horizontal page gutter. */
  gutter: number;
  radius: { sm: number; md: number; lg: number; pill: number };
  /** Minimum tappable size — 44pt per Apple HIG, 48dp per Material. */
  touchTarget: number;
  /** Type ramp, already scaled. */
  font: {
    caption: number; small: number; body: number; bodyLarge: number;
    title: number; heading: number; display: number;
  };
}

/**
 * Smallest font we will ever render. The original screens used 9-11px labels,
 * which are unreadable on a phone and fail accessibility guidance.
 */
const MIN_FONT_SIZE = 11;

export function useLayout(): Layout {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  return useMemo(() => {
    const shortSide = Math.min(width, height);
    const longSide = Math.max(width, height);
    const isLandscape = width > height;
    const isTablet = shortSide >= BREAKPOINTS.tablet;

    const size: DeviceSize =
      shortSide >= BREAKPOINTS.tabletLarge ? 'tabletLarge'
      : shortSide >= BREAKPOINTS.tablet ? 'tablet'
      : shortSide >= BREAKPOINTS.regular ? 'large'
      : shortSide >= BREAKPOINTS.compact ? 'regular'
      : 'compact';

    // Lengths track the short side but are capped so a tablet shows a
    // comfortably larger UI rather than a cartoonishly zoomed phone one.
    const scale = clamp(shortSide / BASE_SHORT_SIDE, 0.84, 1.5);
    // Type grows about half as fast as boxes do.
    const fontScale = clamp(1 + (scale - 1) * 0.55, 0.9, 1.3);

    const s = (n: number) => snap(n * scale);
    const dampedScale = Math.min(scale, 1.2);
    const sd = (n: number) => snap(n * dampedScale);
    const f = (n: number) => Math.max(MIN_FONT_SIZE, Math.round(n * fontScale));

    return {
      width,
      height,
      shortSide,
      longSide,
      isLandscape,
      isTablet,
      isCompact: shortSide < BREAKPOINTS.compact,
      size,

      safeWidth: width - insets.left - insets.right,
      safeHeight: height - insets.top - insets.bottom,
      insets: {
        top: insets.top,
        bottom: insets.bottom,
        left: insets.left,
        right: insets.right,
      },

      scale,
      fontScale,
      s,
      sd,
      f,

      spacing: {
        xs: s(4),
        sm: s(8),
        md: s(12),
        lg: s(16),
        xl: s(24),
        xxl: s(32),
      },
      gutter: isTablet ? s(28) : s(16),
      radius: { sm: s(8), md: s(12), lg: s(18), pill: 999 },
      touchTarget: Math.max(44, s(44)),

      font: {
        caption: f(12),
        small: f(13),
        body: f(15),
        bodyLarge: f(17),
        title: f(21),
        heading: f(27),
        display: f(40),
      },
    };
  }, [width, height, insets.top, insets.bottom, insets.left, insets.right]);
}

// ─── Card sizing ──────────────────────────────────────────────────────────────

/** Playing-card aspect ratio (poker size, 2.5 x 3.5in). */
export const CARD_ASPECT = 1.4;

export interface CardMetrics {
  width: number;
  height: number;
}

/**
 * Base size for a card in the player's hand, before any crowding adjustment.
 * Tablets get noticeably larger cards; tiny phones get smaller ones.
 */
export function baseHandCardWidth(layout: Layout): number {
  return snap(clamp(layout.shortSide * 0.215, 58, 128));
}

/**
 * How wide each hand card should be given how many are held.
 *
 * A hand is a fan: cards overlap, and only a sliver of each is visible. Rather
 * than let that sliver shrink towards zero as the hand grows (which made large
 * hands untappable), shrink the cards themselves until the sliver stays at
 * MIN_VISIBLE_RATIO of a card width.
 */
export function handCardMetrics(layout: Layout, cardCount: number): CardMetrics {
  const base = baseHandCardWidth(layout);
  const available = layout.safeWidth - layout.gutter * 2;
  const MIN_VISIBLE_RATIO = 0.3;

  let width = base;
  if (cardCount > 1) {
    const spanAtBase = base * (1 + (cardCount - 1) * MIN_VISIBLE_RATIO);
    if (spanAtBase > available) {
      const fitted = available / (1 + (cardCount - 1) * MIN_VISIBLE_RATIO);
      // Never shrink below 60% of base — past that cards stop being readable
      // and the fan is allowed to overlap more tightly instead.
      width = clamp(fitted, base * 0.6, base);
    }
  }

  width = snap(width);
  return { width, height: snap(width * CARD_ASPECT) };
}

/** Maximum tilt applied to the outermost cards in the fan, in degrees. */
export const MAX_FAN_ROTATION = 20;

/**
 * Width a card actually sweeps once it is rotated about its centre.
 * The outer cards in the fan are tilted, so their corners reach further than
 * the card's own width — ignoring this clipped the end cards off screen.
 */
function rotatedExtent(cardWidth: number, cardHeight: number): number {
  const rad = (MAX_FAN_ROTATION * Math.PI) / 180;
  return cardWidth * Math.cos(rad) + cardHeight * Math.sin(rad);
}

/** Horizontal step between hand cards, and where the fan starts. */
export function handFanLayout(
  layout: Layout,
  cardCount: number,
  cardWidth: number,
  cardHeight: number
): { spacing: number; startX: number } {
  if (cardCount <= 1) {
    return { spacing: 0, startX: (layout.width - cardWidth) / 2 };
  }
  // Budget for the tilt of the two end cards so nothing hangs off the edge
  const tiltAllowance = rotatedExtent(cardWidth, cardHeight) - cardWidth;
  const available = layout.safeWidth - layout.gutter * 2 - tiltAllowance;
  const maxSpacing = cardWidth * 0.62;
  const spacing = Math.max(
    cardWidth * 0.22,
    Math.min(maxSpacing, (available - cardWidth) / (cardCount - 1))
  );
  const span = (cardCount - 1) * spacing;
  return { spacing, startX: (layout.width - cardWidth) / 2 - span / 2 };
}

/**
 * Total height the hand component occupies, including the arc rise and the
 * room a selected or dragged card needs to lift into.
 */
export function handHeight(layout: Layout, cardHeight: number): number {
  return cardHeight + layout.sd(ARC_HEIGHT + SELECTED_LIFT + DRAG_LIFT + 16);
}

export const ARC_HEIGHT = 16;
export const SELECTED_LIFT = 22;
export const DRAG_LIFT = 15;

/** Draw and discard pile cards, sized relative to the table. */
export function pileCardMetrics(tableSize: number): CardMetrics {
  // The piles read best at a little over a tenth of the table's diameter.
  const width = snap(clamp(tableSize * 0.115, 44, 104));
  return { width, height: snap(width * CARD_ASPECT) };
}
