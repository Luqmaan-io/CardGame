import React, { MutableRefObject, RefObject, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Animated,
  ViewStyle,
} from 'react-native';
import { CardBack } from './Card';
import { Hand } from './Hand';
import { DiscardPile } from './DiscardPile';
import { TurnTimer } from './TurnTimer';
import Avatar from './Avatar';
import { ChatButton } from './ChatButton';
import { THEME } from '../utils/theme';
import {
  handCardMetrics,
  handHeight,
  pileCardMetrics,
  useLayout,
  type Layout,
} from '../utils/responsive';
import type { GameState, Card as CardType } from '../../engine/types';

// ─── Table coordinate space ────────────────────────────────────────────────────
// All Layer 1 content is positioned in a fixed 600×600 unit space.
// The centre is always (300, 300). This is independent of screen size.
// Layer 2 (the perspective wrapper) scales and positions this onto the screen.

const TABLE_SIZE = 600
const TABLE_CENTRE = 300
const TABLE_RADIUS = 280   // felt radius within the 600×600 space

// ─── Types ────────────────────────────────────────────────────────────────────

export type ViewAngle = 'bottom' | 'top' | 'left' | 'right'

export interface FloatingReaction {
  id: string;
  playerId: string;
  reactionId: string;
  emoji: string;
  startTime: number;
}

const REACTIONS = [
  { id: 'fire', emoji: '🔥', label: 'Fire' },
  { id: 'cold', emoji: '❄️', label: 'Cold' },
  { id: 'eyes', emoji: '👀', label: 'Eyes' },
  { id: 'clap', emoji: '👏', label: 'Clap' },
];

interface RoundTableProps {
  gameState: GameState;
  myPlayerId: string;
  onCardSelect: (card: CardType) => void;
  onPlay: () => void;
  onDraw: () => void;
  selectedCards: CardType[];
  validPlays: CardType[][];
  isMyTurn: boolean;
  isDealing: boolean;
  dealtCardCounts?: Record<string, number>;
  deckCountOverride?: number | null;
  connectionState: string;
  isAIThinking: boolean;
  // On-cards state (managed by parent)
  onCardsActive: boolean;
  // Auto-draw countdown (managed by parent)
  autoDrawCountdown: number | null;
  onCancelAutoDraw: () => void;
  // Timer
  timerStartedAt: number | null;
  currentPlayerColourHex?: string;
  currentPlayerName?: string;
  // Player names (local AI mode)
  playerNames?: Record<string, string>;
  // Flashing (timeout animation)
  flashingPlayerId?: string | null;
  // Reconnection
  isReconnecting?: boolean;
  onReconnectTimeout?: () => void;
  // Refs for pixel-accurate animations
  drawPileRef?: RefObject<View>;
  discardPileRef?: RefObject<View>;
  humanHandRef?: RefObject<View>;
  opponentRefs?: MutableRefObject<Record<string, View | null>>;
  // Selection
  selectionDisabled?: boolean;
  // Message (derived by parent)
  message: string;
  messageColourHex?: string;
  // Pending pickup for button label
  hasPendingPickup: boolean;
  pendingPickupCount: number;
  // Timer duration (seconds; 0 = no limit)
  turnDuration?: number;
  // Reactions
  floatingReactions?: FloatingReaction[];
  onReact?: (reactionId: string) => void;
  // Chat
  chatMessages?: Record<string, string>;
  onSendChat?: (messageId: string, messageText: string) => void;
  // Multi-perspective foundation — defaults to 'bottom'
  viewAngle?: ViewAngle;
  /** True when the current player is under a pending 8 skip. */
  underSkip?: boolean;
  /** Accept the skip and miss this go. */
  onTakeSkip?: () => void;
}

// ─── Geometry helpers ─────────────────────────────────────────────────────────

// Human is always at 90° (bottom of table in y-down screen coordinates).
// Angles are spaced evenly; myIndex rotates the ring so human lands at 90°.
function getPlayerAngles(playerCount: number, myIndex: number): number[] {
  const baseAngles: Record<number, number[]> = {
    2: [90, 270],
    3: [90, 210, 330],
    4: [90, 180, 270, 0],
  }
  const base = baseAngles[playerCount] ?? Array.from(
    { length: playerCount },
    (_, i) => ((90 + i * (360 / playerCount)) % 360)
  )
  return Array.from({ length: playerCount }, (_, i) =>
    base[((i - myIndex + playerCount) % playerCount)] ?? 90
  )
}

// Convert a polar angle to table coordinates (600×600 space).
function getTablePos(angleDeg: number, radius: number): { x: number; y: number } {
  const rad = (angleDeg * Math.PI) / 180
  return {
    x: TABLE_CENTRE + radius * Math.cos(rad),
    y: TABLE_CENTRE + radius * Math.sin(rad),
  }
}

// Map viewAngle to the appropriate perspective transform array.
function getPerspectiveTransform(viewAngle: ViewAngle): ViewStyle['transform'] {
  switch (viewAngle) {
    case 'top':   return [{ perspective: 900 }, { rotateX: '-28deg' }]
    case 'left':  return [{ perspective: 900 }, { rotateY: '28deg' }]
    case 'right': return [{ perspective: 900 }, { rotateY: '-28deg' }]
    default:      return [{ perspective: 900 }, { rotateX: '28deg' }]
  }
}

// ─── DrawPileView ─────────────────────────────────────────────────────────────

function DrawPileView({
  count,
  onPress,
  cardWidth,
  cardHeight,
  badgeFontSize,
}: {
  count: number;
  onPress?: () => void;
  cardWidth: number;
  cardHeight: number;
  badgeFontSize: number;
}) {
  const stackStyle = {
    width: cardWidth,
    height: cardHeight,
    borderRadius: cardHeight * 0.07,
  };
  const badgeSize = badgeFontSize * 1.9;

  const inner = (
    <View style={drawStyles.outer}>
      {count > 2 && (
        <View
          style={[
            drawStyles.stackBehind,
            stackStyle,
            { bottom: -cardHeight * 0.05, left: -cardWidth * 0.06, transform: [{ rotate: '4deg' }] },
          ]}
        />
      )}
      {count > 1 && (
        <View
          style={[
            drawStyles.stackBehind,
            stackStyle,
            { bottom: -cardHeight * 0.025, left: -cardWidth * 0.03, transform: [{ rotate: '2deg' }] },
          ]}
        />
      )}
      <CardBack width={cardWidth} height={cardHeight} />
      <View
        style={[
          drawStyles.countBadge,
          {
            top: -badgeSize * 0.4,
            right: -badgeSize * 0.4,
            minWidth: badgeSize,
            height: badgeSize,
            borderRadius: badgeSize / 2,
          },
        ]}
      >
        <Text style={[drawStyles.countText, { fontSize: badgeFontSize }]}>{count}</Text>
      </View>
    </View>
  );

  if (onPress) {
    return (
      <TouchableOpacity onPress={onPress} activeOpacity={0.8}>
        {inner}
      </TouchableOpacity>
    );
  }
  return inner;
}

const drawStyles = StyleSheet.create({
  outer: {
    position: 'relative',
  },
  stackBehind: {
    position: 'absolute',
    backgroundColor: THEME.cardBack,
    borderWidth: 1,
    borderColor: THEME.goldDark,
  },
  countBadge: {
    position: 'absolute',
    backgroundColor: THEME.gold,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  countText: {
    color: THEME.appBackground,
    fontWeight: '800',
  },
});

// ─── OpponentSlot ─────────────────────────────────────────────────────────────

// ─── opponentHandFan ─────────────────────────────────────────────────────────
// Returns an array of { rotate, translateX, translateY } for each card in the fan.
// Cards fan outward left-to-right relative to the slot (before table rotation).
function opponentHandFan(
  count: number,
  arcRadius: number
): Array<{ rotate: string; translateX: number; translateY: number }> {
  const clampedCount = Math.min(count, 8);
  if (clampedCount === 0) return [];
  const totalSpread = Math.min(clampedCount * 7, 50); // degrees
  const step = clampedCount > 1 ? totalSpread / (clampedCount - 1) : 0;
  const startAngle = -totalSpread / 2;
  return Array.from({ length: clampedCount }, (_, i) => {
    const angle = startAngle + i * step;
    const rad = (angle * Math.PI) / 180;
    return {
      rotate: `${angle}deg`,
      translateX: arcRadius * Math.sin(rad),
      translateY: arcRadius * (1 - Math.cos(rad)),
    };
  });
}

interface OpponentSlotViewProps {
  playerId: string;
  hand: CardType[];
  name: string;
  isCurrentTurn: boolean;
  hasOnCardsDeclaration: boolean;
  colourHex: string;
  avatarId: string;
  backDesignId?: string;
  visibleCardCount?: number;
  isFlashing?: boolean;
  /**
   * Sizes in TABLE units. The seat is rendered inside the scaled table layer,
   * so these are pre-divided by the table scale to land at a readable size on
   * screen — see seatMetrics() in RoundTable.
   */
  metrics: SeatMetrics;
}

export interface SeatMetrics {
  width: number;
  avatarSize: number;
  nameFontSize: number;
  countFontSize: number;
  badgeHeight: number;
  cardWidth: number;
  cardHeight: number;
  fanRadius: number;
  gap: number;
}

function OpponentSlotView({
  hand,
  name,
  isCurrentTurn,
  hasOnCardsDeclaration,
  colourHex,
  avatarId,
  backDesignId = 'back_00',
  visibleCardCount,
  isFlashing = false,
  metrics,
}: OpponentSlotViewProps) {
  const liftAnim = useRef(new Animated.Value(0)).current;
  const loopRef = useRef<Animated.CompositeAnimation | null>(null);
  const flashAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (isFlashing) {
      flashAnim.setValue(0);
      const seq = Animated.sequence([
        Animated.timing(flashAnim, { toValue: 1, duration: 200, useNativeDriver: false }),
        Animated.timing(flashAnim, { toValue: 0, duration: 200, useNativeDriver: false }),
        Animated.timing(flashAnim, { toValue: 1, duration: 200, useNativeDriver: false }),
        Animated.timing(flashAnim, { toValue: 0, duration: 200, useNativeDriver: false }),
      ]);
      seq.start();
      return () => seq.stop();
    } else {
      flashAnim.setValue(0);
    }
  }, [isFlashing]);

  useEffect(() => {
    if (isCurrentTurn && hand.length > 0) {
      const loop = Animated.loop(
        Animated.sequence([
          Animated.delay(900),
          Animated.timing(liftAnim, { toValue: -metrics.cardHeight * 0.2, duration: 300, useNativeDriver: false }),
          Animated.timing(liftAnim, { toValue: 0, duration: 300, useNativeDriver: false }),
          Animated.delay(1400),
        ])
      );
      loopRef.current = loop;
      loop.start();
    } else {
      loopRef.current?.stop();
      liftAnim.setValue(0);
    }
    return () => { loopRef.current?.stop(); };
  }, [isCurrentTurn, hand.length]);

  const effectiveCount = visibleCardCount !== undefined ? visibleCardCount : hand.length;
  const fanCards = opponentHandFan(effectiveCount, metrics.fanRadius);

  const flashBorderColor = flashAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ['transparent', THEME.danger],
  });

  return (
    <View style={[oppStyles.slot, { width: metrics.width, gap: metrics.gap }]}>
      {/* Active turn: gold ring */}
      {isCurrentTurn && (
        <View style={[oppStyles.turnRing, { borderColor: THEME.gold }]} />
      )}

      <Avatar
        avatarId={avatarId}
        size={metrics.avatarSize}
        colourHex={colourHex}
        showRing={isCurrentTurn}
      />

      <Text
        style={[
          oppStyles.name,
          {
            color: colourHex,
            fontSize: metrics.nameFontSize,
            lineHeight: metrics.nameFontSize * 1.25,
            maxWidth: metrics.width,
          },
        ]}
        numberOfLines={1}
      >
        {name}
      </Text>

      {/* Face-down card fan */}
      <Animated.View
        style={[
          oppStyles.cardFan,
          {
            width: metrics.cardWidth * 2,
            height: metrics.cardHeight * 1.2,
            marginTop: metrics.gap,
          },
          isCurrentTurn && { transform: [{ translateY: liftAnim }] },
        ]}
      >
        {fanCards.map((f, i) => (
          <View
            key={i}
            style={{
              position: 'absolute',
              transform: [
                { translateX: f.translateX },
                { translateY: f.translateY },
                { rotate: f.rotate },
              ],
            }}
          >
            <CardBack
              width={metrics.cardWidth}
              height={metrics.cardHeight}
              backDesignId={backDesignId}
            />
          </View>
        ))}
      </Animated.View>

      {/* Gold alert ring when 3 or fewer cards remain */}
      {effectiveCount <= 3 && effectiveCount > 0 && (
        <View style={oppStyles.alertRing} />
      )}

      {/* Card count badge */}
      <Animated.View
        style={[
          oppStyles.countBadge,
          {
            backgroundColor: colourHex,
            height: metrics.badgeHeight,
            minWidth: metrics.badgeHeight,
            borderRadius: metrics.badgeHeight / 2,
            paddingHorizontal: metrics.badgeHeight * 0.3,
            marginTop: metrics.gap,
          },
          isFlashing && { borderColor: flashBorderColor, borderWidth: 1.5 },
        ]}
      >
        <Text style={[oppStyles.countText, { fontSize: metrics.countFontSize }]}>
          {effectiveCount}
        </Text>
      </Animated.View>

      {hasOnCardsDeclaration && (
        <Text style={[oppStyles.onCards, { fontSize: metrics.nameFontSize }]}>On cards!</Text>
      )}
    </View>
  );
}

const oppStyles = StyleSheet.create({
  slot: {
    alignItems: 'center',
  },
  turnRing: {
    position: 'absolute',
    top: -4,
    left: -4,
    right: -4,
    bottom: -4,
    borderRadius: 50,
    borderWidth: 2,
  },
  name: {
    fontWeight: '600',
    textAlign: 'center',
  },
  cardFan: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  alertRing: {
    position: 'absolute',
    top: -6,
    left: -6,
    right: -6,
    bottom: -6,
    borderRadius: 50,
    borderWidth: 1.5,
    borderColor: THEME.gold,
    opacity: 0.7,
  },
  countBadge: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  countText: {
    color: '#fff',
    fontWeight: '700',
  },
  onCards: {
    color: THEME.gold,
    fontWeight: '700',
  },
});

// ─── ReconnectionOverlay ──────────────────────────────────────────────────────

function ReconnectionOverlay({ onTimeout }: { onTimeout?: () => void }) {
  const [seconds, setSeconds] = useState(30);
  const [dotStep, setDotStep] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setDotStep((s) => (s + 1) % 3), 500);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (seconds <= 0) { onTimeout?.(); return; }
    const id = setTimeout(() => setSeconds((s) => s - 1), 1000);
    return () => clearTimeout(id);
  }, [seconds]);

  const dots = ['.', '..', '...'][dotStep] ?? '.';

  return (
    <View style={reconStyles.backdrop}>
      <View style={reconStyles.card}>
        <Text style={reconStyles.title}>Connection lost</Text>
        <Text style={reconStyles.subtitle}>Reconnecting{dots}</Text>
        <Text style={reconStyles.countdown}>You will be removed in {seconds}s</Text>
      </View>
    </View>
  );
}

const reconStyles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.75)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
  },
  card: {
    backgroundColor: THEME.cardBackground,
    borderRadius: 16,
    paddingHorizontal: 32,
    paddingVertical: 28,
    alignItems: 'center',
    gap: 10,
    minWidth: 240,
    borderWidth: 1,
    borderColor: THEME.gold,
  },
  title: { fontSize: 20, fontWeight: '800', color: THEME.textPrimary },
  subtitle: { fontSize: 15, color: THEME.textSecondary, fontWeight: '500' },
  countdown: { fontSize: 13, color: THEME.danger, fontWeight: '600', marginTop: 4 },
});

// ─── FloatingReactionView ─────────────────────────────────────────────────────

function FloatingReactionView({ emoji, startX, startY }: { emoji: string; startX: number; startY: number }) {
  const translateY = useRef(new Animated.Value(0)).current;
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(translateY, { toValue: -80, duration: 2000, useNativeDriver: true }),
      Animated.timing(opacity, { toValue: 0, duration: 2000, useNativeDriver: true }),
    ]).start();
  }, []);

  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: startX - 16,
        top: startY - 16,
        opacity,
        transform: [{ translateY }],
        zIndex: 30,
      }}
    >
      <Text style={{ fontSize: 28 }}>{emoji}</Text>
    </Animated.View>
  );
}

// ─── RoundTable ────────────────────────────────────────────────────────────────

const SUIT_SYMBOLS: Record<string, string> = {
  hearts: '♥', diamonds: '♦', clubs: '♣', spades: '♠',
};

// Slot placement radius — keeps slots on the visible table rim
const SLOT_RADIUS = TABLE_RADIUS * 0.88   // ≈ 246

// ─── Table geometry ───────────────────────────────────────────────────────────

interface TableGeometry {
  /** Table diameter in screen pixels. */
  screenSize: number;
  screenX: number;
  screenY: number;
  /** 600-unit table space -> screen pixels. */
  scale: number;
  /** Screen pixels -> table units. Use for anything that must stay legible. */
  u: (screenPx: number) => number;
  /** Height reserved for the hand fan. */
  handAreaHeight: number;
  /** Height reserved for the timer and action buttons. */
  actionZoneHeight: number;
  handCard: { width: number; height: number };
  pileCard: { width: number; height: number };
}

/**
 * Fit the table into the space actually left over once the hand, the action
 * zone and the system insets have taken their share.
 *
 * The old version sized the table from screen width alone (88%) and pinned it
 * 12% from the top, so on a short screen the hand overlapped the felt and on a
 * tablet the table floated in the middle of an empty board.
 */
function computeTableGeometry(layout: Layout, handCardCount: number): TableGeometry {
  const handCard = handCardMetrics(layout, handCardCount);
  const handAreaHeight = handHeight(layout, handCard.height);
  // Timer + buttons. Landscape is height-starved, so the zone tightens up.
  const actionZoneHeight = layout.isLandscape ? layout.sd(104) : layout.sd(124);

  const verticalBudget = Math.max(
    layout.s(180),
    layout.safeHeight - handAreaHeight - actionZoneHeight
  );

  // Tablets leave a margin so the table doesn't run edge to edge
  const widthFraction = layout.isTablet ? 0.78 : 0.96;
  const maxByWidth = layout.safeWidth * widthFraction;

  // The rotateX tilt pushes the near (bottom) edge of the felt below the
  // wrapper's own box, so the table occupies more height than its diameter.
  // Without this allowance the felt rendered on top of the hand.
  const PERSPECTIVE_ALLOWANCE = 1.2;

  const screenSize = Math.max(
    layout.safeWidth * 0.45,
    Math.min(maxByWidth, verticalBudget / PERSPECTIVE_ALLOWANCE)
  );

  const scale = screenSize / TABLE_SIZE;

  return {
    screenSize,
    screenX: layout.insets.left + (layout.safeWidth - screenSize) / 2,
    // Sit the table in its own budget, biased upward so the slack falls
    // between the felt and the hand rather than under the status bar.
    screenY:
      layout.insets.top +
      Math.max(0, (verticalBudget - screenSize * PERSPECTIVE_ALLOWANCE) * 0.4),
    scale,
    u: (screenPx: number) => screenPx / scale,
    handAreaHeight,
    actionZoneHeight,
    handCard,
    pileCard: pileCardMetrics(screenSize),
  };
}

/**
 * Seat sizes, in table units, that land at a readable size on screen.
 *
 * Seats live inside the scaled table layer, so a literal `fontSize: 10` here
 * would render at 10 * scale — about 6px on a phone. Everything textual is
 * therefore expressed via geo.u().
 */
function seatMetrics(layout: Layout, geo: TableGeometry): SeatMetrics {
  const u = geo.u;
  const avatar = layout.isTablet ? 48 : 38;
  const cardW = layout.isTablet ? 26 : 22;
  return {
    width: u(layout.isTablet ? 96 : 78),
    avatarSize: u(avatar),
    nameFontSize: u(layout.font.caption),
    countFontSize: u(layout.font.small),
    badgeHeight: u(layout.isTablet ? 26 : 22),
    cardWidth: u(cardW),
    cardHeight: u(cardW * 1.45),
    fanRadius: u(28),
    gap: u(3),
  };
}

export function RoundTable({
  gameState,
  myPlayerId,
  onCardSelect,
  onPlay,
  onDraw,
  selectedCards,
  validPlays,
  isMyTurn,
  isDealing,
  dealtCardCounts,
  deckCountOverride,
  isAIThinking,
  onCardsActive: _onCardsActive,
  autoDrawCountdown,
  onCancelAutoDraw,
  timerStartedAt,
  currentPlayerColourHex,
  currentPlayerName,
  playerNames = {},
  flashingPlayerId = null,
  isReconnecting = false,
  onReconnectTimeout,
  drawPileRef,
  discardPileRef,
  humanHandRef,
  opponentRefs,
  selectionDisabled = false,
  message,
  messageColourHex,
  hasPendingPickup,
  pendingPickupCount,
  turnDuration = 30,
  floatingReactions = [],
  onReact,
  chatMessages = {},
  onSendChat,
  viewAngle = 'bottom',
  underSkip = false,
  onTakeSkip,
}: RoundTableProps) {
  const layout = useLayout();

  // ── Reaction picker ──────────────────────────────────────────────────────────
  const [showReactionPicker, setShowReactionPicker] = useState(false);

  if (!gameState || !gameState.players) {
    return (
      <View style={tableStyles.root}>
        <View style={tableStyles.connecting}>
          <Text style={tableStyles.connectingText}>Connecting…</Text>
        </View>
      </View>
    );
  }

  const { players, discard, activeSuit } = gameState;
  const displayDeckCount = deckCountOverride != null ? deckCountOverride : gameState.deck.length;

  const myPlayer = players.find((p) => p.id === myPlayerId);
  const myIndex = players.findIndex((p) => p.id === myPlayerId);

  // ── Screen geometry — where the table wrapper sits on screen ─────────────────
  const geo = computeTableGeometry(layout, myPlayer?.hand.length ?? 7);
  const seat = seatMetrics(layout, geo);

  const tableScreenSize = geo.screenSize
  const tableScale = geo.scale
  const tableScreenX = geo.screenX
  const tableScreenY = geo.screenY
  const u = geo.u

  // Pile positions, derived from the current pile card size
  const pileW = u(geo.pileCard.width)
  const pileH = u(geo.pileCard.height)
  const pileGap = u(layout.s(16))
  const pilesTotalWidth = pileW * 2 + pileGap
  const DISCARD_X = TABLE_CENTRE - pilesTotalWidth / 2
  const DISCARD_Y = TABLE_CENTRE - pileH / 2
  const DRAW_X = DISCARD_X + pileW + pileGap
  const DRAW_Y = DISCARD_Y

  // Layer 1 is 600×600, scaled by tableScale.
  // Transform is around center (300, 300), so to visually align top-left
  // of the scaled content with the wrapper's (0,0), we shift:
  //   left = top = 300 * (tableScale - 1)
  const layer1Offset = 300 * (tableScale - 1)

  // The perspective transform — varies by viewAngle prop
  const perspectiveTransform = getPerspectiveTransform(viewAngle)

  // ── Player angles ────────────────────────────────────────────────────────────
  const playerAngles = getPlayerAngles(players.length, myIndex);
  const opponentList = players
    .map((p, i) => ({ player: p, angle: playerAngles[i] ?? 0, index: i }))
    .filter((item) => item.player.id !== myPlayerId);

  // ── Active suit symbol ────────────────────────────────────────────────────────
  const activeSuitSymbol = activeSuit ? SUIT_SYMBOLS[activeSuit] : null;
  const activeSuitIsRed = activeSuit ? ['hearts', 'diamonds'].includes(activeSuit) : false;

  // ── Pre-action visibility ─────────────────────────────────────────────────────
  const hasActed = gameState.currentPlayerHasActed;
  const showPreAction =
    isMyTurn && !hasActed && !isAIThinking && !isDealing &&
    gameState.phase !== 'declare-suit';

  // ── Draw pile opacity — dim when player has valid plays; full when forced to draw ──
  const hasValidPlays = validPlays.length > 0;
  const drawPileOpacity = isMyTurn && hasValidPlays ? 0.5 : 1;

  // ── tableToScreen: approximate screen coords for Layer 3 overlays ────────────
  // Ignores perspective distortion (acceptable for floating effects).
  const tableToScreen = (tx: number, ty: number) => ({
    x: tableScreenX + tx * tableScale,
    y: tableScreenY + ty * tableScale,
  })

  return (
    <View style={tableStyles.root}>

      {/* ═══════════════════════════════════════════════════════════════════════
          Layer 2 — Perspective wrapper
          Positioned on screen at tableScreenX/tableScreenY.
          Applies the tilt. Contains Layer 1 only.
          ═══════════════════════════════════════════════════════════════════════ */}
      <View
        style={{
          position: 'absolute',
          left: tableScreenX,
          top: tableScreenY,
          width: tableScreenSize,
          height: tableScreenSize,
          transform: perspectiveTransform,
          // Web: ensure transform rotates around center
          ...(typeof window !== 'undefined' ? { transformOrigin: 'center center' } : {}),
          overflow: 'visible',
        }}
        pointerEvents="box-none"
      >

        {/* ═══════════════════════════════════════════════════════════════════
            Layer 1 — Table content
            600×600 unit coordinate space. Scale applied here so all content
            uses fixed table coordinates regardless of screen size.
            ═══════════════════════════════════════════════════════════════════ */}
        <View
          style={{
            position: 'absolute',
            width: TABLE_SIZE,
            height: TABLE_SIZE,
            left: layer1Offset,
            top: layer1Offset,
            transform: [{ scale: tableScale }],
          }}
          pointerEvents="box-none"
        >

          {/* ── Outer rim — navy with gold border ────────────────────────── */}
          <View
            style={{
              position: 'absolute',
              width: TABLE_RADIUS * 2 + 24,
              height: TABLE_RADIUS * 2 + 24,
              borderRadius: TABLE_RADIUS + 12,
              backgroundColor: THEME.tableRim,
              borderWidth: 3,
              borderColor: THEME.gold,
              left: TABLE_CENTRE - TABLE_RADIUS - 12,
              top: TABLE_CENTRE - TABLE_RADIUS - 12,
              shadowColor: THEME.gold,
              shadowOffset: { width: 0, height: 4 },
              shadowOpacity: 0.25,
              shadowRadius: 12,
              elevation: 8,
              zIndex: 1,
            }}
          />

          {/* ── Felt surface — deep green ─────────────────────────────────── */}
          <View
            style={{
              position: 'absolute',
              width: TABLE_RADIUS * 2,
              height: TABLE_RADIUS * 2,
              borderRadius: TABLE_RADIUS,
              backgroundColor: THEME.tableFelt,
              left: TABLE_CENTRE - TABLE_RADIUS,
              top: TABLE_CENTRE - TABLE_RADIUS,
              zIndex: 2,
            }}
          />

          {/* ── Felt crosshatch texture at 6% opacity ────────────────────── */}
          <View
            style={{
              position: 'absolute',
              width: TABLE_RADIUS * 2,
              height: TABLE_RADIUS * 2,
              borderRadius: TABLE_RADIUS,
              overflow: 'hidden',
              left: TABLE_CENTRE - TABLE_RADIUS,
              top: TABLE_CENTRE - TABLE_RADIUS,
              opacity: 0.06,
              zIndex: 3,
            }}
            pointerEvents="none"
          >
            {Array.from({ length: 40 }).map((_, i) => (
              <View key={`h${i}`} style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: i * (TABLE_RADIUS * 2 / 40),
                height: 0.5,
                backgroundColor: '#ffffff',
              }} />
            ))}
            {Array.from({ length: 40 }).map((_, i) => (
              <View key={`v${i}`} style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: i * (TABLE_RADIUS * 2 / 40),
                width: 0.5,
                backgroundColor: '#ffffff',
              }} />
            ))}
          </View>

          {/* ── Scene zones — disabled, Three.js version coming ────────── */}
          {/* players.map((player, idx) => {
            const angle = playerAngles[idx] ?? 0;
            const pos = getTablePos(angle, TABLE_RADIUS * 0.55);
            const sceneId = (player as { sceneId?: string }).sceneId ?? 'midnight_rain';
            const isCurrentTurnPlayer = players[gameState.currentPlayerIndex]?.id === player.id;
            return (
              <View
                key={`scene-${player.id}`}
                style={{
                  position: 'absolute',
                  left: pos.x - 60,
                  top: pos.y - 90,
                  width: 120,
                  height: 180,
                  transform: [{ rotate: `${angle + 90}deg` }],
                  overflow: 'hidden',
                  borderRadius: 8,
                  opacity: 0.85,
                  zIndex: 4,
                }}
                pointerEvents="none"
              >
                <SceneRenderer
                  sceneId={sceneId}
                  playerAngle={angle}
                  sliceWidth={120}
                  sliceHeight={180}
                  isCurrentPlayer={isCurrentTurnPlayer}
                  timerPercent={timerPercent}
                />
              </View>
            );
          }) */}

          {/* ── Message — upper-left of felt, above piles ────────────────── */}
          {!!message && (
            <View
              style={{
                position: 'absolute',
                left: TABLE_CENTRE - TABLE_RADIUS * 0.75,
                top: TABLE_CENTRE - TABLE_RADIUS * 0.55,
                maxWidth: TABLE_RADIUS * 1.1,
                zIndex: 10,
              }}
              pointerEvents="none"
            >
              <View
                style={[
                  tableStyles.messageBox,
                  {
                    borderRadius: u(8),
                    paddingHorizontal: u(10),
                    paddingVertical: u(6),
                  },
                ]}
              >
                <Text
                  style={[
                    tableStyles.messageText,
                    { fontSize: u(layout.font.small), lineHeight: u(layout.font.small) * 1.3 },
                    messageColourHex ? { color: messageColourHex } : undefined,
                  ]}
                  numberOfLines={2}
                >
                  {message}
                </Text>
              </View>
            </View>
          )}

          {/* ── Discard pile — left of centre ────────────────────────────── */}
          <View
            ref={discardPileRef}
            style={{
              position: 'absolute',
              left: DISCARD_X,
              top: DISCARD_Y,
              zIndex: 5,
            }}
          >
            <DiscardPile
              discard={discard}
              activeSuit={activeSuit}
              cardWidth={pileW}
              cardHeight={pileH}
            />
          </View>

          {/* ── Draw pile — right of centre ──────────────────────────────── */}
          <View
            ref={drawPileRef}
            style={{
              position: 'absolute',
              left: DRAW_X,
              top: DRAW_Y,
              alignItems: 'center',
              zIndex: 5,
              opacity: drawPileOpacity,
            }}
          >
            <DrawPileView
              count={displayDeckCount}
              onPress={showPreAction && !selectedCards.length && !underSkip ? onDraw : undefined}
              cardWidth={pileW}
              cardHeight={pileH}
              badgeFontSize={u(layout.font.caption)}
            />
          </View>

          {/* ── Active suit indicator — between the two piles ────────────── */}
          {activeSuit && activeSuitSymbol && (
            <View
              style={{
                position: 'absolute',
                left: TABLE_CENTRE - u(20),
                top: DISCARD_Y - u(34),
                zIndex: 8,
              }}
              pointerEvents="none"
            >
              <View
                style={[
                  tableStyles.suitIndicator,
                  { borderRadius: u(14), paddingHorizontal: u(10), paddingVertical: u(4) },
                ]}
              >
                <Text
                  style={[
                    tableStyles.suitSymbol,
                    { fontSize: u(layout.font.bodyLarge) },
                    { color: activeSuitIsRed ? THEME.cardRed : THEME.textPrimary },
                  ]}
                >
                  {activeSuitSymbol}
                </Text>
              </View>
            </View>
          )}

          {/* ── Opponent slots around the rim ────────────────────────────── */}
          {opponentList.map(({ player, angle }) => {
            const pos = getTablePos(angle, SLOT_RADIUS);
            const isCurrentTurn = players[gameState.currentPlayerIndex]?.id === player.id;
            const vCount = dealtCardCounts ? (dealtCardCounts[player.id] ?? 0) : undefined;
            const name = playerNames[player.id] ?? player.id.slice(0, 8);

            return (
              <View
                key={player.id}
                ref={(r) => {
                  if (opponentRefs) opponentRefs.current[player.id] = r;
                }}
                style={{
                  position: 'absolute',
                  left: pos.x - seat.width / 2,
                  top: pos.y - seat.avatarSize * 1.4,
                  zIndex: 6,
                }}
              >
                <OpponentSlotView
                  playerId={player.id}
                  hand={player.hand}
                  name={name}
                  isCurrentTurn={isCurrentTurn}
                  hasOnCardsDeclaration={gameState.onCardsDeclarations.includes(player.id)}
                  colourHex={player.colourHex ?? THEME.info}
                  avatarId={(player as { avatarId?: string }).avatarId ?? 'avatar_01'}
                  backDesignId={(player as { cardBackId?: string }).cardBackId ?? 'back_00'}
                  visibleCardCount={vCount}
                  isFlashing={flashingPlayerId === player.id}
                  metrics={seat}
                />
                {chatMessages[player.id] && (
                  <View
                    style={[
                      tableStyles.chatBubble,
                      {
                        top: -u(34),
                        maxWidth: u(150),
                        borderRadius: u(10),
                        paddingHorizontal: u(8),
                        paddingVertical: u(5),
                      },
                    ]}
                  >
                    <Text
                      style={[tableStyles.chatBubbleText, { fontSize: u(layout.font.caption) }]}
                    >
                      {chatMessages[player.id]}
                    </Text>
                  </View>
                )}
              </View>
            );
          })}

          {/* ── Human avatar — bottom rim of table ───────────────────────── */}
          {myPlayer && (
            <View
              style={{
                position: 'absolute',
                left: TABLE_CENTRE - seat.width / 2,
                top: TABLE_CENTRE + SLOT_RADIUS * 0.92 - seat.avatarSize * 0.7,
                width: seat.width,
                alignItems: 'center',
                zIndex: 6,
              }}
              pointerEvents="none"
            >
              {chatMessages[myPlayer.id] && (
                <View
                  style={[
                    tableStyles.chatBubble,
                    {
                      top: -u(40),
                      maxWidth: u(150),
                      borderRadius: u(10),
                      paddingHorizontal: u(8),
                      paddingVertical: u(5),
                    },
                  ]}
                >
                  <Text style={[tableStyles.chatBubbleText, { fontSize: u(layout.font.caption) }]}>
                    {chatMessages[myPlayer.id]}
                  </Text>
                </View>
              )}
              <Avatar
                avatarId={(myPlayer as { avatarId?: string }).avatarId ?? 'avatar_01'}
                size={seat.avatarSize * 0.85}
                colourHex={myPlayer.colourHex ?? THEME.info}
                showRing={isMyTurn}
              />
              <Text
                style={[
                  tableStyles.youLabel,
                  { color: myPlayer.colourHex ?? THEME.info, fontSize: seat.nameFontSize },
                ]}
              >
                You
              </Text>
            </View>
          )}

        </View>
        {/* End Layer 1 */}

      </View>
      {/* End Layer 2 */}

      {/* ═════════���═════════════════════════════════════════════════════════════
          Layer 3 — Flat UI overlay
          All elements here use screen coordinates. Never affected by tilt.
          ═══════════════════════════════════════════════════════════════════════ */}

      {/* ── Human hand fan — above the action zone ──────────────────────────── */}
      <View
        ref={humanHandRef}
        style={[
          tableStyles.handArea,
          {
            height: geo.handAreaHeight,
            bottom: geo.actionZoneHeight + layout.insets.bottom,
          },
        ]}
      >
        {myPlayer && (
          <Hand
            cards={myPlayer.hand}
            validPlays={validPlays}
            selectedCards={selectedCards}
            onCardSelect={selectionDisabled ? undefined : onCardSelect}
            isMyTurn={isMyTurn && !isDealing}
            visibleCardCount={dealtCardCounts ? (dealtCardCounts[myPlayerId] ?? 0) : undefined}
            backDesignId={(myPlayer as { cardBackId?: string }).cardBackId}
            faceDesignId={(myPlayer as { cardFaceId?: string }).cardFaceId}
          />
        )}
      </View>

      {/* ── Bottom action zone (timer + buttons) ────────────────────────────── */}
      <View
        style={[
          tableStyles.actionZone,
          {
            minHeight: geo.actionZoneHeight,
            paddingBottom: layout.insets.bottom + layout.spacing.md,
            paddingHorizontal: layout.gutter,
          },
        ]}
      >
        <View
          style={{
            width: '100%',
            // Keep the controls a comfortable thumb-width on a tablet rather
            // than stretching one button across the whole screen
            maxWidth: layout.isTablet ? 620 : undefined,
            gap: layout.spacing.sm,
          }}
        >
        <TurnTimer
          timerStartedAt={timerStartedAt}
          turnDuration={turnDuration}
          currentPlayerColourHex={currentPlayerColourHex}
          isMyTurn={isMyTurn && !isDealing && !isAIThinking}
          currentPlayerName={currentPlayerName}
        />
        {showPreAction && (
          <View style={[tableStyles.actionBtnRow, { gap: layout.spacing.sm }]}>
            {selectedCards.length > 0 && (
              <TouchableOpacity
                style={[
                  tableStyles.playBtn,
                  { borderRadius: layout.radius.md, minHeight: layout.touchTarget },
                ]}
                onPress={onPlay}
                accessibilityRole="button"
                accessibilityLabel={`Play ${selectedCards.length} card${selectedCards.length > 1 ? 's' : ''}`}
              >
                <Text style={[tableStyles.playBtnText, { fontSize: layout.font.bodyLarge }]}>
                  Play{selectedCards.length > 1 ? ` (${selectedCards.length})` : ''}
                </Text>
              </TouchableOpacity>
            )}
            {/* Under an 8 the only legal play is another 8, so the pick-up
                button becomes "miss a turn" — drawing is not an option. */}
            {underSkip ? (
              <TouchableOpacity
                style={[
                  tableStyles.drawBtn,
                  {
                    borderRadius: layout.radius.md,
                    minHeight: layout.touchTarget,
                    flex: selectedCards.length > 0 ? 0.7 : 1,
                  },
                ]}
                onPress={onTakeSkip}
                disabled={!isMyTurn}
                accessibilityRole="button"
                accessibilityLabel="Miss a turn"
              >
                <Text style={[tableStyles.drawBtnText, { fontSize: layout.font.bodyLarge }]}>
                  Miss a turn
                </Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={[
                  tableStyles.drawBtn,
                  {
                    borderRadius: layout.radius.md,
                    minHeight: layout.touchTarget,
                    flex: selectedCards.length > 0 ? 0.7 : 1,
                  },
                ]}
                onPress={onDraw}
                disabled={!isMyTurn}
                accessibilityRole="button"
                accessibilityLabel={hasPendingPickup ? `Pick up ${pendingPickupCount} cards` : 'Pick up a card'}
              >
                <Text style={[tableStyles.drawBtnText, { fontSize: layout.font.bodyLarge }]}>
                  {hasPendingPickup ? `Pick up ${pendingPickupCount}` : 'Pick up'}
                </Text>
              </TouchableOpacity>
            )}
          </View>
        )}
        </View>
      </View>

      {/* ── Auto-draw countdown overlay ─────────────────────────────────────── */}
      {autoDrawCountdown !== null && gameState && (
        <View style={tableStyles.autoDrawOverlay}>
          <View style={tableStyles.autoDrawCard}>
            <Text style={tableStyles.autoDrawTitle}>No counter available</Text>
            <Text style={tableStyles.autoDrawSub}>
              Picking up {pendingPickupCount} card{pendingPickupCount !== 1 ? 's' : ''} in {autoDrawCountdown}…
            </Text>
            <TouchableOpacity style={tableStyles.autoDrawCancelBtn} onPress={onCancelAutoDraw}>
              <Text style={tableStyles.autoDrawCancelText}>Cancel — draw manually</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* ── Reconnection overlay ─────────────────────────────────────────────── */}
      {isReconnecting && (
        <ReconnectionOverlay onTimeout={onReconnectTimeout} />
      )}

      {/* ── Floating reactions — screen-space positions ──────────────────────── */}
      {floatingReactions.map((r) => {
        const playerIdx = players.findIndex((p) => p.id === r.playerId);
        const angle = playerAngles[playerIdx] ?? 90;
        const tablePos = getTablePos(angle, SLOT_RADIUS);
        const screenPos = tableToScreen(tablePos.x, tablePos.y);
        return (
          <FloatingReactionView
            key={r.id}
            emoji={r.emoji}
            startX={screenPos.x}
            startY={screenPos.y}
          />
        );
      })}

      {/* ── Chat button — near human player slot ────────────────────────────── */}
      {onSendChat && (() => {
        const humanTablePos = getTablePos(90, SLOT_RADIUS);
        const humanScreen = tableToScreen(humanTablePos.x, humanTablePos.y);
        const reactionOffset = onReact ? 44 : 0;
        return (
          <View
            style={{
              position: 'absolute',
              left: humanScreen.x + 44 + reactionOffset,
              top: humanScreen.y - 18,
              zIndex: 20,
            }}
          >
            <ChatButton onSendMessage={onSendChat} />
          </View>
        );
      })()}

      {/* ── Reaction button — near human player slot ─────────────────────────── */}
      {onReact && (() => {
        // Human is at angle=90° (bottom). Convert to screen coords.
        const humanTablePos = getTablePos(90, SLOT_RADIUS);
        const humanScreen = tableToScreen(humanTablePos.x, humanTablePos.y);
        return (
          <View
            style={{
              position: 'absolute',
              left: humanScreen.x + 44,
              top: humanScreen.y - 18,
              zIndex: 20,
            }}
          >
            {showReactionPicker ? (
              <View style={reactionStyles.picker}>
                {REACTIONS.map((rx) => (
                  <TouchableOpacity
                    key={rx.id}
                    style={reactionStyles.reactionOption}
                    onPress={() => {
                      onReact(rx.id);
                      setShowReactionPicker(false);
                    }}
                  >
                    <Text style={reactionStyles.reactionEmoji}>{rx.emoji}</Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={reactionStyles.reactionOption}
                  onPress={() => setShowReactionPicker(false)}
                >
                  <Text style={reactionStyles.reactionClose}>✕</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity
                style={reactionStyles.btn}
                onPress={() => setShowReactionPicker(true)}
              >
                <Text style={reactionStyles.btnText}>😊</Text>
              </TouchableOpacity>
            )}
          </View>
        );
      })()}

    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const tableStyles = StyleSheet.create({
  root: {
    flex: 1,
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: THEME.appBackground,
  },
  connecting: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  connectingText: {
    color: THEME.textSecondary,
    fontSize: 16,
    fontWeight: '500',
  },
  youLabel: {
    // fontSize comes from seat metrics — this label is inside the scaled table
    fontWeight: '700',
    marginTop: 2,
  },
  messageBox: {
    backgroundColor: 'rgba(13,27,42,0.82)',
    borderWidth: 0.5,
    borderColor: 'rgba(201,168,76,0.3)',
  },
  messageText: {
    color: THEME.textPrimary,
    fontWeight: '600',
    textAlign: 'center',
  },
  suitIndicator: {
    backgroundColor: 'rgba(201,168,76,0.2)',
    borderWidth: 1,
    borderColor: THEME.gold,
  },
  suitSymbol: {
    fontWeight: '700',
  },

  // Action zone overlay — transparent, sits at bottom
  actionZone: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    justifyContent: 'flex-end',
    alignItems: 'center',
    backgroundColor: 'transparent',
  },
  actionBtnRow: {
    flexDirection: 'row',
  },
  drawBtn: {
    flex: 1,
    backgroundColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: THEME.gold,
  },
  drawBtnText: {
    color: THEME.gold,
    fontWeight: '600',
  },
  playBtn: {
    flex: 1,
    backgroundColor: THEME.gold,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playBtnText: {
    color: THEME.appBackground,
    fontWeight: '700',
  },

  // Hand area — sits above action zone
  handArea: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    backgroundColor: 'transparent',
  },

  // Auto-draw overlay
  autoDrawOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.65)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 55,
  },
  autoDrawCard: {
    backgroundColor: THEME.cardBackground,
    borderRadius: 16,
    paddingHorizontal: 28,
    paddingVertical: 24,
    alignItems: 'center',
    gap: 10,
    minWidth: 240,
    borderWidth: 1,
    borderColor: THEME.gold,
  },
  autoDrawTitle: {
    color: THEME.textPrimary,
    fontSize: 16,
    fontWeight: '800',
  },
  autoDrawSub: {
    color: THEME.textSecondary,
    fontSize: 14,
    textAlign: 'center',
  },
  autoDrawCancelBtn: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: THEME.gold,
    paddingHorizontal: 16,
    paddingVertical: 10,
    marginTop: 4,
  },
  autoDrawCancelText: {
    color: THEME.gold,
    fontSize: 13,
    fontWeight: '600',
  },
  chatBubble: {
    position: 'absolute',
    backgroundColor: 'rgba(13, 27, 42, 0.92)',
    borderWidth: 0.5,
    borderColor: THEME.gold,
    zIndex: 20,
  },
  chatBubbleText: {
    color: THEME.textPrimary,
  },
});

const reactionStyles = StyleSheet.create({
  btn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(13,27,42,0.75)',
    borderWidth: 1,
    borderColor: 'rgba(201,168,76,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnText: {
    fontSize: 16,
  },
  picker: {
    flexDirection: 'row',
    backgroundColor: 'rgba(13,27,42,0.92)',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(201,168,76,0.3)',
    paddingHorizontal: 6,
    paddingVertical: 4,
    gap: 4,
    alignItems: 'center',
  },
  reactionOption: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reactionEmoji: {
    fontSize: 20,
  },
  reactionClose: {
    fontSize: 12,
    color: THEME.textMuted,
    fontWeight: '700',
  },
});
