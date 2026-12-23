// The API key of a personal board that has one. The page sends it once and gets a cookie that scripts can't read. Live
// updates and images carry that cookie by themselves, so the key is never in an address, nor kept in this browser.
export async function sendKey(key) {
  const res = await fetch('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: key }) });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, error: res.ok ? null : (data?.error ?? `${res.status} ${res.statusText}`) };
}

// Pages from before 1.0 kept the key in the browser's storage. Trade that one in, so nobody has to type it again.
export async function tradeSavedKey() {
  try {
    const saved = localStorage.getItem('kanban.apiKey');
    if (saved === null) return;
    // When the board is restarting it can't answer: keep the key for the next try.
    if (!saved || (await sendKey(saved)).status < 500) localStorage.removeItem('kanban.apiKey');
  } catch {
    /* no storage, or no connection */
  }
}
