import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  PanResponderGestureState,
  View,
  StyleSheet,
} from 'react-native';
import { Card } from './Card';
import type { Card as CardType } from '../../engine/types';
import {
  ARC_HEIGHT,
  DRAG_LIFT,
  SELECTED_LIFT,
  handCardMetrics,
  handFanLayout,
  useLayout,
  type Layout,
} from '../utils/responsive';

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_ROTATION = 20;
const DRAG_DELAY_MS = 120;
const TAP_MAX_MS = 500;

// ─── Layout helpers ───────────────────────────────────────────────────────────
// Card size and fan geometry are resolved per render from the viewport, so each
// helper takes the current metrics rather than reading module constants.

interface FanMetrics {
  cardWidth: number;
  cardHeight: number;
  spacing: number;
  startX: number;
  padTop: number;
  arcHeight: number;
  selectedLift: number;
  dragLift: number;
}

function computeFan(layout: Layout, cardCount: number): FanMetrics {
  const { width: cardWidth, height: cardHeight } = handCardMetrics(layout, cardCount);
  const { spacing, startX } = handFanLayout(layout, cardCount, cardWidth, cardHeight);
  const selectedLift = layout.s(SELECTED_LIFT);
  const dragLift = layout.s(DRAG_LIFT);
  return {
    cardWidth,
    cardHeight,
    spacing,
    startX,
    // Headroom above the fan so a lifted or dragged card is never clipped
    padTop: selectedLift + dragLift + layout.s(8),
    arcHeight: layout.s(ARC_HEIGHT),
    selectedLift,
    dragLift,
  };
}

function getT(index: number, n: number): number {
  return n <= 1 ? 0 : (index / (n - 1)) * 2 - 1;
}

function getArcY(index: number, n: number, fan: FanMetrics): number {
  const t = getT(index, n);
  return fan.padTop + fan.arcHeight * (1 - t * t);
}

function getRotation(index: number, n: number): number {
  return getT(index, n) * MAX_ROTATION;
}

// ─── Shift computation ────────────────────────────────────────────────────────

function targetShift(
  cardIdx: number,
  dragIdx: number,
  hoverIdx: number,
  spacing: number
): number {
  const r = cardIdx > dragIdx ? cardIdx - 1 : cardIdx;
  const finalPos = r >= hoverIdx ? r + 1 : r;
  return (finalPos - cardIdx) * spacing;
}

// ─── Hit-test helpers ─────────────────────────────────────────────────────────

function cardAtLocalX(localX: number, n: number, fan: FanMetrics): number {
  // Walk from the top of the stack down so the visually frontmost card wins
  for (let i = n - 1; i >= 0; i--) {
    const x = fan.startX + i * fan.spacing;
    if (localX >= x && localX <= x + fan.cardWidth) return i;
  }
  if (localX < fan.startX) return 0;
  return Math.max(0, n - 1);
}

function localXToHoverIdx(localX: number, n: number, fan: FanMetrics): number {
  if (fan.spacing === 0 || n <= 1) return 0;
  const raw = Math.round((localX - fan.startX - fan.cardWidth / 2) / fan.spacing);
  return Math.max(0, Math.min(n - 1, raw));
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface HandProps {
  cards: CardType[];
  validPlays: CardType[][];
  onCardSelect?: (card: CardType) => void;
  onClearSelection?: () => void;
  selectedCards?: CardType[];
  faceDown?: boolean;
  isMyTurn?: boolean;
  // When provided, only render the first visibleCardCount cards.
  // Used during the deal animation to reveal cards one by one.
  visibleCardCount?: number;
  backDesignId?: string;
  faceDesignId?: string;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function Hand({
  cards,
  validPlays,
  onCardSelect,
  onClearSelection,
  selectedCards = [],
  faceDown = false,
  isMyTurn = true,
  visibleCardCount,
  backDesignId,
  faceDesignId,
}: HandProps) {
  const layout = useLayout();

  // ── Deal mode vs normal mode ──────────────────────────────────────────────
  // dealMode: visibleCardCount is defined — slice cards and disable drag
  const isDealMode = visibleCardCount !== undefined;

  // ── Local card order (user can reorder; persists cosmetically) ───────────
  const [localCards, setLocalCards] = useState<CardType[]>(cards);

  useEffect(() => {
    setLocalCards((prev) => {
      const kept = prev.filter((c) =>
        cards.some((nc) => nc.rank === c.rank && nc.suit === c.suit)
      );
      const added = cards.filter(
        (nc) => !prev.some((c) => c.rank === nc.rank && c.suit === nc.suit)
      );
      return [...kept, ...added];
    });
  }, [cards]);

  // In deal mode use the sliced array; in normal mode use localCards.
  const renderCards = isDealMode
    ? cards.slice(0, visibleCardCount)
    : localCards;

  const n = renderCards.length;
  const fan = computeFan(layout, n);
  const containerHeight = fan.padTop + fan.arcHeight + fan.cardHeight + layout.s(12);

  // ── Slide-in animation for newly dealt cards ───────────────────────────────
  // Tracks the index of the most recently revealed card so we can animate it.
  const [newCardIdx, setNewCardIdx] = useState<number | null>(null);
  const prevVisibleCountRef = useRef(0);
  // One animated value reused for each new card that arrives.
  const newCardSlideAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!isDealMode) {
      prevVisibleCountRef.current = 0;
      return;
    }
    const count = visibleCardCount ?? 0;
    if (count > prevVisibleCountRef.current) {
      const idx = count - 1;
      setNewCardIdx(idx);
      newCardSlideAnim.setValue(50);
      Animated.timing(newCardSlideAnim, {
        toValue: 0,
        duration: 200,
        useNativeDriver: false,
        easing: Easing.out(Easing.quad),
      }).start(() => setNewCardIdx(null));
    }
    prevVisibleCountRef.current = count;
  }, [visibleCardCount, isDealMode]);

  // ── Drag visual state ─────────────────────────────────────────────────────
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);

  const dragCardX = useRef(new Animated.Value(0)).current;
  const dragCardY = useRef(new Animated.Value(0)).current;
  const dragScale = useRef(new Animated.Value(1)).current;

  const shiftAnims = useRef<Animated.Value[]>([]);
  // Grow shift anims array to cover all currently-rendered cards
  while (shiftAnims.current.length < renderCards.length) {
    shiftAnims.current.push(new Animated.Value(0));
  }

  // ── Stable refs ────────────────────────────────────────────────────────────
  const localCardsRef = useRef(renderCards);
  localCardsRef.current = renderCards;
  // Pan handlers run outside the render pass, so they read geometry from here
  const fanRef = useRef(fan);
  fanRef.current = fan;
  const isMyTurnRef = useRef(isMyTurn);
  isMyTurnRef.current = isMyTurn;
  const faceDownRef = useRef(faceDown);
  faceDownRef.current = faceDown;
  const onCardSelectRef = useRef(onCardSelect);
  onCardSelectRef.current = onCardSelect;
  const onClearSelectionRef = useRef(onClearSelection);
  onClearSelectionRef.current = onClearSelection;
  const selectedCardsRef = useRef(selectedCards);
  selectedCardsRef.current = selectedCards;
  const isDealModeRef = useRef(isDealMode);
  isDealModeRef.current = isDealMode;
  const containerPageXRef = useRef(0);
  const hoverIdxRef = useRef<number | null>(null);
  const lastKnownX = useRef<number>(0);

  const dragStateRef = useRef<{
    cardIndex: number;
    pressTime: number;
    isDragging: boolean;
    origCardX: number;
    origCardY: number;
  } | null>(null);

  // ── Pan handler functions ──────────────────────────────────────────────────

  const panHandlersRef = useRef({
    onGrant: (_gs: PanResponderGestureState) => {},
    onMove: (_gs: PanResponderGestureState) => {},
    onRelease: (_gestureState: PanResponderGestureState) => {},
    onTerminate: () => {},
  });

  function doAnimateShifts(dragIdx: number, hoverI: number, spacing: number): void {
    const count = localCardsRef.current.length;
    for (let i = 0; i < count; i++) {
      if (i === dragIdx) continue;
      const anim = shiftAnims.current[i];
      if (!anim) continue;
      Animated.spring(anim, {
        toValue: targetShift(i, dragIdx, hoverI, spacing),
        useNativeDriver: false,
        speed: 25,
        bounciness: 0,
      }).start();
    }
  }

  function doResetShifts(): void {
    shiftAnims.current.forEach((anim) => {
      Animated.spring(anim, {
        toValue: 0,
        useNativeDriver: false,
        speed: 25,
        bounciness: 0,
      }).start();
    });
  }

  panHandlersRef.current = {
    onGrant(gestureState) {
      // Block all interaction during deal
      if (isDealModeRef.current) return;
      const count = localCardsRef.current.length;
      if (count <= 1 || faceDownRef.current) return;

      const f = fanRef.current;
      const localX = gestureState.x0 - containerPageXRef.current;
      const touchedIdx = cardAtLocalX(localX, count, f);

      dragStateRef.current = {
        cardIndex: touchedIdx,
        pressTime: Date.now(),
        isDragging: false,
        origCardX: f.startX + touchedIdx * f.spacing,
        origCardY: getArcY(touchedIdx, count, f),
      };
    },

    onMove(gestureState) {
      if (isDealModeRef.current) return;
      const ds = dragStateRef.current;
      if (!ds) return;
      const f = fanRef.current;

      if (!ds.isDragging) {
        if (Date.now() - ds.pressTime < DRAG_DELAY_MS) return;

        ds.isDragging = true;

        if (selectedCardsRef.current.length > 0) {
          onClearSelectionRef.current?.();
        }

        dragCardX.setValue(ds.origCardX + gestureState.dx);
        dragCardY.setValue(ds.origCardY + gestureState.dy - f.dragLift);
        Animated.spring(dragScale, {
          toValue: 1.1,
          useNativeDriver: false,
          speed: 30,
          bounciness: 2,
        }).start();

        setDraggingIdx(ds.cardIndex);

        const localX = gestureState.moveX - containerPageXRef.current;
        const newHover = localXToHoverIdx(localX, localCardsRef.current.length, f);
        hoverIdxRef.current = newHover;
        doAnimateShifts(ds.cardIndex, newHover, f.spacing);
        return;
      }

      dragCardX.setValue(ds.origCardX + gestureState.dx);
      dragCardY.setValue(ds.origCardY + gestureState.dy - f.dragLift);

      if (gestureState.moveX !== 0) lastKnownX.current = gestureState.moveX;

      const localX =
        (gestureState.moveX !== 0 ? gestureState.moveX : lastKnownX.current) -
        containerPageXRef.current;
      const newHover = localXToHoverIdx(localX, localCardsRef.current.length, f);
      if (newHover !== hoverIdxRef.current) {
        hoverIdxRef.current = newHover;
        doAnimateShifts(ds.cardIndex, newHover, f.spacing);
      }
    },

    onRelease(gestureState) {
      if (isDealModeRef.current) return;
      const ds = dragStateRef.current;
      dragStateRef.current = null;
      if (!ds) return;

      if (!ds.isDragging) {
        const elapsed = Date.now() - ds.pressTime;
        if (
          elapsed < TAP_MAX_MS &&
          !faceDownRef.current &&
          isMyTurnRef.current &&
          onCardSelectRef.current
        ) {
          const card = localCardsRef.current[ds.cardIndex];
          if (card) onCardSelectRef.current(card);
        }
        return;
      }

      // Recalculate drop index from release position using closest-card-centre distance
      const fromIdx = ds.cardIndex;
      const count = localCardsRef.current.length;
      const f = fanRef.current;
      const releaseX = gestureState.moveX !== 0 ? gestureState.moveX : lastKnownX.current;
      const releaseLocalX = releaseX - containerPageXRef.current;
      let toIdx = 0;
      let minDist = Infinity;
      for (let i = 0; i < count; i++) {
        const centre = f.startX + i * f.spacing + f.cardWidth / 2;
        const dist = Math.abs(releaseLocalX - centre);
        if (dist < minDist) { minDist = dist; toIdx = i; }
      }
      const next = [...localCardsRef.current];
      const [removed] = next.splice(fromIdx, 1);
      if (removed !== undefined) next.splice(toIdx, 0, removed);

      // Reset drag animation values immediately before re-rendering
      dragCardX.setValue(0);
      dragCardY.setValue(0);
      doResetShifts();
      Animated.spring(dragScale, { toValue: 1, useNativeDriver: false, speed: 30 }).start();
      hoverIdxRef.current = null;
      setDraggingIdx(null);
      setLocalCards(next);
    },

    onTerminate() {
      dragStateRef.current = null;
      // Reset all animation values instantly so the card never stays hovering
      dragCardX.setValue(0);
      dragCardY.setValue(0);
      dragScale.setValue(1);
      shiftAnims.current.forEach((a) => a.setValue(0));
      hoverIdxRef.current = null;
      setDraggingIdx(null);
    },
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: (_, gs) => panHandlersRef.current.onGrant(gs),
      onPanResponderMove: (_, gs) => panHandlersRef.current.onMove(gs),
      onPanResponderRelease: (_, gs) => panHandlersRef.current.onRelease(gs),
      onPanResponderTerminate: () => panHandlersRef.current.onTerminate(),
      onPanResponderTerminationRequest: () => false,
    })
  ).current;

  const containerRef = useRef<View>(null);

  // ── Render ─────────────────────────────────────────────────────────────────

  function inValidPlay(card: CardType): boolean {
    return validPlays.some((combo) =>
      combo.some((c) => c.rank === card.rank && c.suit === card.suit)
    );
  }

  function isSelected(card: CardType): boolean {
    return selectedCards.some((c) => c.rank === card.rank && c.suit === card.suit);
  }

  const draggingCard = draggingIdx !== null ? renderCards[draggingIdx] : null;

  return (
    <View
      ref={containerRef}
      style={[styles.container, { width: layout.width, height: containerHeight }]}
      onLayout={() => {
        containerRef.current?.measure((_, __, ___, ____, pageX) => {
          containerPageXRef.current = pageX;
        });
      }}
      onTouchEnd={(e) => {
        const ds = dragStateRef.current;
        if (ds?.isDragging) {
          panHandlersRef.current.onRelease({
            moveX: e.nativeEvent.pageX,
            moveY: e.nativeEvent.pageY,
          } as PanResponderGestureState);
        }
      }}
      {...panResponder.panHandlers}
    >
      {renderCards.map((card, index) => {
        const isDragging = index === draggingIdx;
        const rot = getRotation(index, n);
        const yPos =
          getArcY(index, n, fan) -
          (!isDragging && isSelected(card) ? fan.selectedLift : 0);
        const xPos = fan.startX + index * fan.spacing;
        const shiftAnim = shiftAnims.current[index] ?? new Animated.Value(0);

        // Apply slide-in translateX for the most recently dealt card
        const isNewCard = index === newCardIdx;

        if (isDragging) {
          return (
            <View
              key={`${card.rank}-${card.suit}-${index}`}
              style={[
                styles.wrapper,
                {
                  left: xPos,
                  top: yPos,
                  zIndex: index,
                  opacity: 0.25,
                  transform: [{ rotate: `${rot}deg` }],
                },
              ]}
            >
              <Card
                card={card}
                faceDown={faceDown}
                isDisabled
                width={fan.cardWidth}
                height={fan.cardHeight}
                backDesignId={backDesignId}
                faceDesignId={faceDesignId}
              />
            </View>
          );
        }

        return (
          <Animated.View
            key={`${card.rank}-${card.suit}-${index}`}
            style={[
              styles.wrapper,
              {
                left: xPos,
                top: yPos,
                zIndex: index,
                transform: [
                  { translateX: isNewCard ? newCardSlideAnim : shiftAnim },
                  { rotate: `${rot}deg` },
                ],
              },
            ]}
          >
            <Card
              card={card}
              faceDown={faceDown}
              isSelected={isSelected(card)}
              isValid={!faceDown && inValidPlay(card) && !isDealMode}
              isDisabled={!isMyTurn || isDealMode}
              width={fan.cardWidth}
              height={fan.cardHeight}
              backDesignId={backDesignId}
              faceDesignId={faceDesignId}
            />
          </Animated.View>
        );
      })}

      {/* Dragged card — floats above all other cards */}
      {draggingCard && (
        <Animated.View
          style={[
            styles.wrapper,
            styles.dragging,
            {
              left: dragCardX,
              top: dragCardY,
              zIndex: 999,
              transform: [{ scale: dragScale }],
            },
          ]}
        >
          <Card
            card={draggingCard}
            faceDown={faceDown}
            isDisabled={false}
            width={fan.cardWidth}
            height={fan.cardHeight}
            backDesignId={backDesignId}
            faceDesignId={faceDesignId}
          />
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
  },
  wrapper: {
    position: 'absolute',
  },
  dragging: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.45,
    shadowRadius: 12,
    elevation: 12,
  },
});
