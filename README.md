# makefun-pump-dec17-1113

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/X3070968507/makefun-pump-dec17-1113/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/X3070968507/makefun-pump-dec17-1113/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic Pump.fun paper-trading bot for the make.fun 6-hour replay
(`agent-fun/replay/v2`, ranked by net PnL). It buys only into broad, young,
buy-dominated flow on bonding curves that already hold several SOL of real
reserves, refuses to chase a price that ran during the harness latency
window (zero buy slippage tolerance), sizes each stake at the harness cap,
and exits on a trailing give-back, hard take-profit, stop-loss, flow
reversal, inactivity, or timeout. A small paced coverage sleeve with relaxed
thresholds secures the 20 round-trip guardrail in quiet windows. No clock,
no randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout: it reads `hello`,
then one `batch` per slot, and replies with one order list per batch.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
