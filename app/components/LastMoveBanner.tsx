import React from 'react';
import { View, Text } from 'react-native';
import Avatar from './Avatar';
import { THEME } from '../utils/theme';
import { useLayout } from '../utils/responsive';
import type { Card } from '../../engine/types';
import type { HistoryEntry } from './GameHistoryPanel';

// ─── MiniCard ─────────────────────────────────────────────────────────────────

const SUIT_SYMBOLS: Record<string, string> = {
  hearts: '♥', diamonds: '♦', clubs: '♣', spades: '♠',
};

function MiniCard({ card }: { card: Card }) {
  const isRed = card.suit === 'hearts' || card.suit === 'diamonds';
  return (
    <View style={{
      width: 32,
      height: 46,
      backgroundColor: THEME.cardFace,
      borderRadius: 4,
      borderWidth: 0.5,
      borderColor: THEME.cardBorder,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 1,
    }}>
      <Text style={{
        color: isRed ? THEME.cardRed : '#1A1A2E',
        fontSize: 12,
        fontWeight: '500',
        lineHeight: 13,
      }}>
        {card.rank}
      </Text>
      <Text style={{
        color: isRed ? THEME.cardRed : '#1A1A2E',
        fontSize: 13,
        lineHeight: 14,
      }}>
        {SUIT_SYMBOLS[card.suit] ?? ''}
      </Text>
    </View>
  );
}

// ─── LastMoveBanner ───────────────────────────────────────────────────────────

interface LastMoveBannerProps {
  entry: HistoryEntry | null;
}

const MAX_CARDS_SHOWN = 4;

export function LastMoveBanner({ entry }: LastMoveBannerProps) {
  const layout = useLayout();
  if (!entry) return null;

  const actionLabel =
    entry.action === 'play' ? 'played' :
    entry.action === 'draw' ? 'picked up' : 'was penalised';

  const cardCount = entry.cards.length;
  const shownCards = entry.action === 'play' ? entry.cards.slice(0, MAX_CARDS_SHOWN) : [];
  const overflow = entry.action === 'play' && cardCount > MAX_CARDS_SHOWN ? cardCount - MAX_CARDS_SHOWN : 0;

  return (
    <View style={{
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      backgroundColor: 'rgba(13, 27, 42, 0.88)',
      borderBottomWidth: 0.5,
      borderBottomColor: THEME.gold,
      // Clear the status bar, and the menu button that floats over the
      // top-left of the table — content used to run underneath both.
      paddingTop: layout.insets.top + layout.spacing.sm,
      paddingBottom: layout.spacing.sm,
      paddingLeft: layout.insets.left + layout.touchTarget + layout.gutter,
      paddingRight: layout.insets.right + layout.gutter,
      flexDirection: 'row',
      alignItems: 'center',
      gap: layout.spacing.sm,
      zIndex: 10,
    }}>
      <Avatar
        avatarId={entry.playerAvatarId}
        size={layout.s(30)}
        colourHex={entry.playerColour}
      />

      <Text
        style={{ color: entry.playerColour, fontSize: layout.font.small, fontWeight: '600' }}
        numberOfLines={1}
      >
        {entry.playerName}
      </Text>

      <Text style={{ color: THEME.textMuted, fontSize: layout.font.caption }}>
        {actionLabel}
      </Text>

      {/* Mini cards for play action */}
      {shownCards.map((card, i) => (
        <MiniCard key={`${card.rank}${card.suit}${i}`} card={card} />
      ))}

      {/* Overflow label */}
      {overflow > 0 && (
        <Text style={{ color: THEME.textSecondary, fontSize: 12, fontWeight: '600' }}>
          +{overflow} more
        </Text>
      )}

      {/* Card count for draw/penalty */}
      {entry.action !== 'play' && (
        <Text style={{ color: THEME.textPrimary, fontSize: 13, fontWeight: '500' }}>
          {cardCount} card{cardCount !== 1 ? 's' : ''}
        </Text>
      )}
    </View>
  );
}
