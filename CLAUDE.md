# CLAUDE.md
> Claude Code reads this file automatically at the start of every session.
> Keep it updated as the project evolves.

## What this project is
A multiplayer mobile card game app built with React Native (Expo) and a Node.js + Socket.io backend.
The game uses a standard 52-card deck with power cards (A, 2, 8, J, Q, K).
Full rules are in GAME_RULES.md — read that file before writing any game logic.

## Non-negotiable rules for all code
- TypeScript everywhere. No `any` types — define proper interfaces.
- The engine/ folder must have ZERO imports from app/ or server/. It is pure logic only.
- Every function in engine/ must have a corresponding Jest test.
- All game rule decisions must match GAME_RULES.md exactly. If something is ambiguous, ask before implementing.
- Never mutate GameState directly — always return a new state object.
- Use functional, immutable patterns in the engine.

## Current build status
[x] engine/types.ts
[x] engine/deck.ts
[x] engine/validation.ts
[x] engine/effects.ts
[x] engine/state.ts
[x] engine/ai.ts
[x] engine tests passing (209/209)
[x] server scaffolded
[x] app scaffolded (Expo Router: home, auth, game, results, profile, friends, leaderboard, challenges)
[x] local prototype working
[x] responsive layout for phones and tablets (see app/utils/responsive.ts)
[ ] multiplayer working

## Commands
- `npm test` — run Jest tests
- `npm run dev:server` — start the game server
- `npm run dev:app` — start the Expo app

## UI conventions
- Size from `app/utils/responsive.ts` (`useLayout()`), not hardcoded pixels. It
  provides breakpoints, length/type scales, spacing, radii, a 44pt minimum
  touch target and card metrics.
- Never set a `fontSize` below 12.
- Import `SafeAreaView` from `react-native-safe-area-context`, never from
  `react-native` — the latter is an iOS-only no-op.
- Content inside `RoundTable`'s Layer 1 is rendered in a 600-unit space that is
  then scaled to the screen. Anything textual there must go through `geo.u()`,
  or it shrinks with the table and becomes unreadable.

## Key decisions already made (do not revisit without asking the user)
- Players cannot win on a power card — they must draw immediately after playing one as their last card
- Queen cover card CAN continue into a combo
- Ace can declare any suit including the current one
- 2-stack penalty: drawing ends turn, no play from drawn cards
- 8s do NOT chain between players — responding 8 resets the skip to the next player only. The skipped player DOES get a turn in which their only legal play is an 8; if they don't play one they miss their go via `takeSkip()` (no card drawn)
- The consecutive-draw penalty falls on the drawing player's own next turn (`missNextTurn`), not on the next player in rotation
- Only 1st place scores a session point — 2nd, 3rd and 4th score nothing
- Combos wrap between King and Ace in the same suit (Q♠ K♠ A♠ is valid)
- King in 2-player does NOT act as a skip — direction still reverses
- Red Jack counters black Jack penalty only — no other effect when played normally

## Agent/subagent instructions
When spawning subagents, always pass:
1. The contents of GAME_RULES.md
2. The contents of engine/types.ts (once created)
3. The specific task scope — do not let subagents modify files outside their assigned scope