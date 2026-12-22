# Clean Hourly Solana Paper Bot Benchmark (Dec 22) — conservative causal bot

[![make.fun competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998) [![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/jehan771/solana-clean-1222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard) [![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/jehan771/solana-clean-1222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

Deterministic TypeScript paper-trading bot for the `solana-bars-1h` replay
template (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 10,000 USDC paper
capital, 1-bar latency, 10 bps fee + 5 bps slippage + pool impact, 25% max
weight per symbol). Causal only: decisions use bars already seen and fill at
the next bar's open. No clock, environment, or randomness.

## Strategy (conservative / clean profile)

The same three-sleeve family as its sibling entries, deliberately smaller
and stricter — total exposure is capped at 70% of equity:

1. **Ignition rider** — a bar up ≥+1.6% closing ≥1.5% below its 12-bar high
   is bought at 18% of equity (max 2 concurrent), sold after 2 bars.
2. **Deep washout rebound** — a symbol ≥4% below its 8-bar high with a
   ≥+0.3% rebound bar is bought at 7% (10.5% if ≥6% down), up to two 5%
   adds on deeper washouts, max 2 positions. Exits: +2.2% take-profit,
   0.8% trail once +1.5% in profit, −4.5% cut, 30-bar maximum hold.
3. **Regime sleeve** — only on a strong confirmed uptrend (SOL +4% in 12h
   or +3.5% in 24h, above its 12-bar mean): strongest 12h symbols at 11%
   each (max 3), 2% trail, −3.5% cut, exit if SOL's 12h change falls to
   −1%, 24-bar cooldown after exits.
4. **Guardrail probe** — a 2.5% one-bar probe in the strongest of
   SOL/WETH/JITOSOL/RAY whenever filled trades fall behind a pace of
   ~9 by bar 64, escalating late in the window if still short of the
   ≥8-trade guardrail.

Per-symbol cap 24.5%, 2% cash reserve; sell proceeds never fund same-bar
buys; buy orders carry a 400 bps max-slippage bound, sells 1000 bps.

## Development results (honest, multi-split)

Local harness-faithful simulator (next-open fills, fee, slippage,
constant-product impact vs pool depth, weight cap, end flatten) on the
kit's 136-bar dev window, cold-starting each split. The dev window trends
down, so buy-and-hold is deeply negative there and easy to beat; that does
not imply beating it in a rising final window.

| Split | Bot PnL | Trades | Max DD | Buy-and-hold |
|---|---|---|---|---|
| Full 136h | +1.68% | 15 | 1.05% | −8.69% |
| First half (68h) | +1.68% | 15 | — | −6.60% |
| Second half (68h) | −0.05% | 12 | — | −2.47% |
| First 72h | +1.68% | 15 | — | −6.86% |
| Last 72h | −0.08% | 12 | — | −3.12% |
| 24h blocks | +0.09 / −0.01 / −0.01 / −0.01 / −0.02% | | | −8.71 / +4.87 / −1.51 / −0.43 / −3.63% |

Rolling 72h windows (starts every 8h): +1.68, +1.32, +1.51, −0.05, −0.09,
−0.02, −0.06, −0.03, −0.08% (median −0.03%, worst −0.09%, min trades 12)
vs buy-and-hold median −3.21%. This is the lowest-variance profile of the
three siblings: it gives up upside (synthetic +0.15%/h drift world rolling
median +1.52% vs buy-and-hold +7.66%; sign-mirrored world −0.99%) in
exchange for shallow drawdowns in down/chop windows (−0.09% median in a
−0.15%/h drift world). A simple dip-buy v1 scored +0.62% full / −0.08%
rolling median in the same simulator.

Two local wire-protocol replays of `main.ts` over the full dev window
produced byte-identical action logs (sha256 prefix `fb7c687ba5b39afa`) and
the same +1.68% PnL as the simulator.

## Layout

- `main.ts` — the bot (entry point, run with `node main.ts`).
- `vendor/makefun-bars.ts` — unmodified official SDK shim from the kit.
- `LICENSE` — MIT.
