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

// A board from before the lead would take it for an ordinary loop without a word: that builds whatever is in To Do. call(method, path) asks
// it. Returns what to tell the person, or null when it knows the lead.
export async function tooOldForLead(call, url) {
  const { info, paths = {} } = await call('GET', '/api/openapi.json');
  if (paths['/api/projects/{key}/lead']) return null;
  return (
    `The board at ${url} runs an older AI Kanban${info?.version ? ` (${info.version})` : ''}, which doesn't know the lead. Nothing was started. Update the board first: ` +
    'with Docker, `docker compose up -d --build` in a folder with this version. Without Docker, stop it and start it from this version. It makes a backup before it upgrades itself.'
  );
}

// As fetch(), for a request whose body can be sent again (a string).
export async function boardFetch(url, init = {}, { fetchFn = fetch, sleep = rest } = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetchFn(url, init);
    if (res.status !== 429 || attempt >= TRIES) return res;
    await sleep(Math.min(MAX_WAIT_S, Math.max(1, Number(res.headers?.get?.('retry-after')) || 5)) * 1000, init.signal);
    if (init.signal?.aborted) return res;
  }
}
