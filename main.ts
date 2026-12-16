// Entrypoint for the Pump.fun 6H Paper Sprint (Dec 15) entry.
//
// The harness speaks agent-fun/replay/v2: a hello line with caps, fees and
// capital, then one batch per slot carrying events, marks, fills and the
// account, and this bot answers each batch with its orders for that slot.
// The vendored SDK shim owns the wire; strategy.ts owns the decisions.

import { runBot } from './vendor/makefun-bot.ts';
import { decide } from './strategy.ts';

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
