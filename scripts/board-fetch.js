// How the scripts talk to the board. It answers 429 to a token that asks too much in a minute, and says for how long to stay away. To
// an agent's worker or a runner that would look like a refusal, and it would drop what it was doing. So the waiting is done here.
const MAX_WAIT_S = 60;
const TRIES = 10;

export const rest = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

// A failed request that is worth sending again: the board wasn't reached, or a proxy or the board itself says to come back later.
export const boardIsAway = (err) => !err.status || [502, 503, 504].includes(err.status);

// As fetch(), for a request whose body can be sent again (a string).
export async function boardFetch(url, init = {}, { fetchFn = fetch, sleep = rest } = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetchFn(url, init);
    if (res.status !== 429 || attempt >= TRIES) return res;
    await sleep(Math.min(MAX_WAIT_S, Math.max(1, Number(res.headers?.get?.('retry-after')) || 5)) * 1000, init.signal);
    if (init.signal?.aborted) return res;
  }
}
