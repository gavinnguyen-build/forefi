This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

Use `bunx` instead of `npx` if the project uses bun (`bun.lock` present).

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md

---

# Forefi app conventions (read before touching a screen)

**The design is fixed.** `design/<Name>.dc.html` (repo root) is the source of truth for every screen: same copy, order, sizes, paddings, gaps, radii, colours, fonts. Translate it 1:1 (CSS px → RN dp). Do not restyle, rename, reorder, add sections or "improve". `design/canvas.json` lists the 36 artboards and their numbers.

## How to build a screen
1. Open the design file and read the whole `<x-dc>` body (and its `<script data-dc-script>` if interactive).
2. Compose from `src/ui/` first — they already match the canvas:
   - `theme.ts` `C` colours / `F` fonts (never hard-code a new colour; if the design uses a hex that is not in `C`, use that literal hex once, inline).
   - `kit.tsx`: `Txt` (Inter; `w="display"` = Fredoka 700 — the design's 700 **and** 800 Fredoka both map to it), `Screen`, `Header` (44 round back button + 24 Fredoka title), `RoundBtn`, `Btn`, `Chip`, `Pill`, `Tag`, `Tabs`, `Toggle`, `Avatar`, `AvatarStack`, `Fi`, `Logo`, `SkeletonCard`, `SkeletonRow`, `EmptyCard`, `hair`, `useTopPad`, `useBottomPad`, `goBack`.
   - `market.tsx`: `MarketIcon`, `Cover`, `Sparkline`, `LineChart`, `TintSide`, `SolidSide`. `trade.tsx`: `Sheet`, `Keypad`, `applyKey`, `SlideToConfirm`, `haptic`. `icons.tsx`: `Icon` (every icon on the canvas), `GoogleG`. `NavBar.tsx` is rendered by the tabs layout — tab screens must NOT render their own.
   - Where a kit component doesn't match the design exactly, write the element inline with the design's numbers rather than bending the component.
3. The artboards are 390×844 with `overflow: hidden`; real content scrolls. Keep headers/footers fixed as drawn and put the middle region in a `ScrollView`/`FlatList` with the same paddings. Top padding = `useTopPad()` (the design's 52), bottom = `useBottomPad()` (the design's 30/32).
4. Data: only through `src/lib/queries.ts` hooks and `src/lib/api.ts` (`api.*`). Types from `@forefi/shared-types` (`packages/shared-types/src/api.ts` — read it, it is the contract). **No mock or sample data in screens**: the names/numbers in the design are placeholders for real fields.
5. Formatting: `src/lib/format.ts` (`usd`, `usdCompact`, `cents`, `delta`, `shares`, `pct`, `ago`, `day`, `dayTime`, `relDay`, `left`, `toMicros`, `fromMicros`, `count`). Money is integer strings; do math with `BigInt`, never floats.
6. States: loading → skeletons in the style of `design/FeedEmpty.dc.html`; empty → `EmptyCard` (Fi + short line + one action); failure → a short line in the screen's voice with a retry, plus the three designed edge states in `design/Errors.dc.html` where they apply (need more money / price moved / not open in your region).
7. Voice: English, few words, exactly as on the canvas ("You get 161 shares. Win $161."). **Never** show chain, bridge, gas, token, venue, transaction, wallet-address or signature wording outside Settings → Advanced.
8. Navigation: `expo-router` (`router.push`, `Link`, `useLocalSearchParams`). Routes:

| Route file (`src/app/…`) | Artboard |
|---|---|
| `sign-in.tsx`, `email.tsx` | 01 Sign in (+ email code entry, same visual language) |
| `deposit.tsx` (`?onboarding=1` during get-started) | 02 Add money |
| `onboarding/one-tap.tsx` | 03 Turn on 1-tap |
| `onboarding/sharps.tsx` | 04 Pick sharps |
| `(tabs)/index.tsx` | 05 Feed · empty & loading, 06 Feed |
| `(tabs)/explore.tsx` | 07 Explore |
| `search.tsx` | 08 Search results |
| `event/[id]/index.tsx` | 09 Market · Yes/No, 10 Market · many answers |
| `event/[id]/chat.tsx` | 11 Market chat |
| `trade.tsx` (`?marketId&outcome&copiedFrom`) | 12 Buy (+ 35 edge states) |
| `order/[id].tsx` | 13 Order in progress |
| `(tabs)/portfolio.tsx` | 14 Portfolio |
| `sell.tsx` (`?marketId&outcome`) | 15 Sell |
| `settled/[id].tsx` | 16 You won / 17 You lost |
| `share.tsx` (`?settlementId` or `?user`) | 18 Share the win |
| `(tabs)/me.tsx` | 19 My profile |
| `user/[id].tsx` | 20 Someone's profile |
| `autocopy/[id].tsx` | 21 Auto-copy |
| `leaderboard.tsx` | 22 Leaderboard |
| `notifications.tsx` | 23 Notifications |
| `create/index.tsx`, `create/rules.tsx`, `create/money.tsx`, `create/review.tsx` | 24–27 Open a market |
| `resolve/[marketId].tsx` | 28 Resolve |
| `dispute/[marketId].tsx` | 29 Dispute |
| `liquidity/[marketId].tsx` | 30 Add liquidity |
| `wallet.tsx`, `withdraw.tsx`, `settings.tsx`, `coverage.tsx` | 31–34 |

9. Shared files (`src/ui/*`, `src/lib/*`, `src/app/_layout.tsx`, `src/app/(tabs)/_layout.tsx`) are owned by the lead. Don't edit them; put screen-group helpers in `src/features/<group>/`. If a shared file is wrong or missing something, say so in your report with the exact change.
10. Accessibility: every pressable has a role and label; touch targets ≥ 44.
11. Before you finish: `npx tsc --noEmit` in `apps/mobile` must be clean for your files.
