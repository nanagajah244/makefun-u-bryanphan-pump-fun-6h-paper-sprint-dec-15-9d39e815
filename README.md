# Pump.fun 6H Paper Sprint — selective relay momentum bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/nanagajah244/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/nanagajah244/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Entry for the [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
on make.fun. Referral code: `71apvwr5` — join at https://make.fun/r/71apvwr5

## Strategy

Deterministic paper-trading bot for the `agent-fun/replay/v2` protocol.
It reads the hello (caps, fees, capital), then answers every batch with
orders decided on that slot's events.

- **Entry — confirmed relay legs only.** A coin must show buy-dominated
  flow over the last ~140 slots (buy share, unique buyers, buy volume),
  price momentum over ~70 slots inside a sweet band (moving, not
  exhausted), a growing real SOL reserve between 2 and 75 SOL, and no
  deep drawdown from its peak. Candidates are scored on flow dominance,
  buyer breadth, momentum and turnover; only the best fill the 5
  position slots.
- **Sizing.** Up to the harness cap of 100 bps of real reserve (capped
  at 0.6 SOL), so size scales with liquidity and round-trip fees
  (~2.5% curve fees plus priority fees) stay small relative to the leg.
- **Exits.** Take-profit, trailing stop once a leg is in profit, hard
  stop-loss, time stop, and flow-death exit when trading goes silent.
- **Guardrails.** Entry filters loosen late in the window only if the
  20-distinct-coin round-trip bar is still unmet; no new entries near
  the end of the 6-hour window once the bar is met.
- **Determinism.** Pure function of the event stream: no clock, no
  randomness, no network.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node 22 runs TypeScript as-is)
- `strategy.ts` — the strategy described above
- `vendor/makefun-bot.ts` — the kit's bot SDK shim (wire protocol)

## License

MIT — see `LICENSE`.
