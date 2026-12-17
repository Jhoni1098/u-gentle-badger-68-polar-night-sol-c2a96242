# Polar Night SOL Hourly Sprint Bot

[![Make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![Rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Jhoni1098/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![Reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Jhoni1098/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A paper-trading bot for the hourly Solana bars replay (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF). It starts 80% invested equally across the
universe so it does not miss the first leg of a rally, then steps aside
into cash fast when the portfolio draws down 1.5% from its entry peak or
index momentum turns decisively negative. It only re-enters when the
equal-weight index 6-hour momentum is clearly positive and at least 4 of
7 symbols are rising, and then it concentrates into the top 4 symbols by
6-hour momentum at 25% each, re-ranking every 18 bars. An 8-bar cooldown
after each exit stops it whipsawing back in on the first bounce.

On the kit dev window (a broad slide) the local grader reports net PnL
about -309 USDC on 10,000 USDC capital versus about -869 USDC for
buy-and-hold, with 50 trades, max drawdown about 5.4%, and no rejected
orders. Parameters were also checked on a mirrored copy of the dev
window so they are not fitted to a downtrend alone.

## Run

The entrypoint is `main.ts` (Node 22.18 or later, no dependencies). It
speaks the agent-fun/bars-replay/v1 line protocol on stdin and stdout:
the harness sends a hello line, then one batch line per hourly bar, and
the bot replies with one orders line per batch. The protocol shim is
vendored at `vendor/makefun-bars.ts`.

    node main.ts

Grade it locally with the competition kit:

    node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
