// Server-Sent Events fan-out so the board (or an agent) can watch changes live.
export class EventHub {
  constructor() {
    this.clients = new Set();
    this.waiters = new Set();
  }

  subscribe(req, res, project) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const client = { res, project: project ? project.toUpperCase() : null };
    this.clients.add(client);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      this.clients.delete(client);
    });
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

  publish(event) {
    const stamped = { ...event, at: new Date().toISOString() };
    const payload = `event: change\ndata: ${JSON.stringify(stamped)}\n\n`;
    for (const client of this.clients) {
      if (!client.project || !event.project || client.project === event.project) client.res.write(payload);
    }
    for (const waiter of [...this.waiters]) {
      if (!waiter.project || !event.project || waiter.project === event.project) waiter.done(stamped);
    }
  }

  closeAll() {
    for (const client of this.clients) client.res.end();
    this.clients.clear();
    for (const waiter of [...this.waiters]) waiter.done(null);
  }
}
