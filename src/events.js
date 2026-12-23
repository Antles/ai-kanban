// Server-Sent Events fan-out so the board (or an agent) can watch changes live.
export class EventHub {
  constructor() {
    this.clients = new Set();
    this.waiters = new Set();
  }

  // signal: ends the stream when it aborts. alive(): is what it was opened with still good? sees(team): whether whoever opened
  // it may hear of that team's projects now.
  subscribe(req, res, project, { signal, alive = () => true, sees = () => true } = {}) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    // Out of the list first: whatever is published before the connection is really gone must not be written to it.
    const forget = () => {
      clearInterval(ping);
      this.clients.delete(client);
    };
    const end = () => {
      forget();
      res.end();
    };
    const client = { res, end, sees, project: project ? project.toUpperCase() : null };
    const ping = setInterval(() => (alive() ? res.write(': ping\n\n') : end()), 25000);
    this.clients.add(client);
    req.on('close', forget);
    if (signal?.aborted) end();
    else signal?.addEventListener('abort', end, { once: true });
  }

  // Resolves with the matching event as soon as one publishes, or null on timeout, close, or when signal
  // aborts (whoever was waiting has gone).
  waitForChange(project, timeoutMs, signal) {
    const target = project ? project.toUpperCase() : null;
    if (!timeoutMs || timeoutMs <= 0 || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = {
        project: target,
        done: (event) => {
          clearTimeout(waiter.timer);
          signal?.removeEventListener('abort', onAbort);
          this.waiters.delete(waiter);
          resolve(event);
        },
      };
      const onAbort = () => waiter.done(null);
      signal?.addEventListener('abort', onAbort, { once: true });
      waiter.timer = setTimeout(() => waiter.done(null), timeoutMs);
      this.waiters.add(waiter);
    });
  }

  // team: the one the event is about, or its project belongs to. Events of neither are for everyone.
  publish(event, team = null) {
    const stamped = { ...event, at: new Date().toISOString() };
    const payload = `event: change\ndata: ${JSON.stringify(stamped)}\n\n`;
    for (const client of this.clients) {
      if (event.project ? (!client.project || client.project === event.project) && client.sees(team) : team === null || (!client.project && client.sees(team))) client.res.write(payload);
    }
    for (const waiter of [...this.waiters]) {
      if (!waiter.project || !event.project || waiter.project === event.project) waiter.done(stamped);
    }
  }

  closeAll() {
    for (const client of [...this.clients]) client.end();
    for (const waiter of [...this.waiters]) waiter.done(null);
  }
}
