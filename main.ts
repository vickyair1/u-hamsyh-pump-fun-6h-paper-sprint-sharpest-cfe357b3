// Sharpest Sprint entry point.
//
// The harness replays a sealed six-hour window of Pump.fun events and
// hands each batch to the strategy, which answers with orders.
import { runBot } from './vendor/makefun-bot.ts';
import { SharpestSprint } from './strategy.ts';

const strategy = new SharpestSprint();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
