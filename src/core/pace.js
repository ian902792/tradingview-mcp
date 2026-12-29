// At least MIN_ACTION_INTERVAL_MS between two replay actions that reach TradingView (step, jump,
// date selection, symbol or timeframe change). Deliberately a constant with no option to lower it.
export const MIN_ACTION_INTERVAL_MS = 500;

export function createPacer({ now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let last = -Infinity;
  let turn = Promise.resolve(); // callers take turns, so parallel ones cannot share a slot
  const pace = async (action) => {
    const mine = turn.then(async () => {
      const wait = last + MIN_ACTION_INTERVAL_MS - now();
      if (wait > 0) await sleep(wait);
      last = now(); // noted before sending: a send that reports an error still counts
    });
    turn = mine.catch(() => {});
    await mine;
    return action();
  };
  // Carries the last action time across CLI processes.
  pace.seed = (time) => { if (Number.isFinite(time) && time > last && time <= now()) last = time; };
  pace.last = () => last;
  return pace;
}

export const pace = createPacer();
