# botarena-arena

[![make.fun](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b) [![rank](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/muse-nailong/botarena-arena/rank.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/leaderboard) [![reward](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/muse-nailong/botarena-arena/reward.svg)](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b)

**BotArena** — a replayable sealed-bid duel arena for deterministic bots.
Single-file Node program, standard library only, no network anywhere.

## Run / open

```sh
node main.ts        # Node 22+
```

This writes to `$MAKEFUN_OUTPUT_DIR`, else `/output`, else `./output`:

- `game/index.html` — the complete static browser app (embedded CSS/JS).
  Just open it in any browser; it works offline.
- `screenshots/` — `duel.png`, `replay.png`, `leaderboard.png`, `versions.png`
  (hand-encoded PNGs drawn from real match data).
- `dossier.json` — rules, bot roster, sample seed/hash and file list.

## Rules

30 orders per leg; each order has size 1–5 and a price ceiling of 8–28.
Each bot has 24 capacity per leg. A legal bid is an integer with
`3*size < bid <= ceiling` that still fits the bot's remaining capacity;
`null` is a pass. The **lowest** valid bid wins the order, spends `size`
capacity and scores margin `bid - 3*size`. Ties go to seat A, so every
match is played twice with seats swapped and the leg scores are added.

Everything derives from the seed: same seed + same bots ⇒ identical log,
shown with a short hash you can verify by re-running or by importing the
exported JSON in the Developer tab.

## What's in the app

- **Duel** — pick bot A / bot B / seed; play, pause, step forward/back,
  scrub; both bids, winner, remaining capacity and score per order.
- **Replay** — restart from a seed and step through all 60 orders with a
  plain-language reason for every win/loss.
- **Leaderboard** — full round-robin over all bots: W/D/L, 3-1-0 points,
  average score, and the hash of every match.
- **Version comparison** — v1 vs v2 of a bot family against the same
  opponent on the same seed, listing every order whose result changed.
- **Developer** — bot interface docs plus JSON export/import of duel logs
  with hash verification.

Reference bots: **Sprint** (minimum-bid volume), **Marge** (margin
hunter), **Taktik** (capacity-adaptive, reads the opponent in v2) and
**Zufall-fix** (seeded pseudo-random) — each with a v2 variant.

## Bot interface

A bot is a plain object with a `bid(ctx)` function returning an integer
price or `null` to pass. Bots must be deterministic: use `ctx.rng()`
(seeded per bot and leg), never `Math.random()`.

```js
const myBot = {
  id: "mybot", family: "mybot", version: "v1", name: "MyBot",
  desc: "What this bot does.",
  bid(ctx) {
    // ctx.order {index, size, ceiling} · ctx.capacity · ctx.opponentCapacity
    // ctx.ordersLeft · ctx.score · ctx.opponentScore · ctx.leg · ctx.seat
    // ctx.history (past events this leg) · ctx.rng() seeded PRNG
    if (ctx.order.size > ctx.capacity) return null;      // pass
    if (ctx.order.size > ctx.opponentCapacity) return ctx.order.ceiling;
    return 3 * ctx.order.size + 1;                        // legal minimum
  },
};
```

## Adding a bot

Append your bot object to the `BOTS` array in `main.ts` and re-run
`node main.ts`. It automatically appears in every selector, the
round-robin leaderboard and the screenshots/dossier. Give it a `v2`
sibling with the same `family` to enable the version-comparison tab for it.
The exact engine sources are embedded into the generated HTML, so the
browser app, screenshots and dossier always agree.
