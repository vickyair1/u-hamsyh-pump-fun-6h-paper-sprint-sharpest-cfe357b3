// Entry point: hand every replay batch to the sprint strategy.
import { runBot } from './vendor/makefun-bot.ts';
import { SharpestSprint } from './strategy.ts';

const bot = new SharpestSprint();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
