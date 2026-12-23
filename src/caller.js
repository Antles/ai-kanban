import { AsyncLocalStorage } from 'node:async_hooks';

// Who is making the current request, for the parts of the service that record it (the activity log) without every
// method having to pass it on, and for what they may see (access.js). On a personal board there is no caller: names are
// whatever the request says.
//   {kind: 'person', key, user, session}   a signed-in person
//   {kind: 'agent', key, name, user, ...}  an agent's token; user is its owner
//   {kind: 'runner', key, name, user, ...} a runner's token, the same
const requests = new AsyncLocalStorage();

// request: {team, caller, ticket, rule}. team: whether this is a team board. rule: the route's row in access.js.
export const withRequest = (request, fn) => requests.run(request, fn);
// One /mcp request can call several tools, each with a rule of its own.
export const withRule = (rule, fn) => requests.run({ ...requests.getStore(), rule }, fn);
// For work a request sets off but doesn't wait for: it is the board's own, and outlives the request.
export const detached = (fn) => requests.exit(fn);
export const currentRequest = () => requests.getStore() ?? null;
export const currentCaller = () => requests.getStore()?.caller ?? null;
// Whether the current request's credential ended while it was being answered.
export const wasCutOff = () => requests.getStore()?.ticket?.signal.aborted ?? false;

// The requests being answered right now, by the credential they came with (null on a personal board), so that a
// credential that ends takes the ones already waiting with it: long polls and live updates.
export class OpenRequests {
  #tickets = new Set();

  // Open until the response is done, or the client has gone. alive(): is what it came with still good?
  begin(key, res, alive) {
    const controller = new AbortController();
    const ticket = { key, alive, controller, signal: controller.signal };
    this.#tickets.add(ticket);
    res.on('close', () => this.#tickets.delete(ticket));
    return ticket;
  }

  // Spares the request that is doing the ending: someone signing out still gets an answer.
  end(which) {
    for (const ticket of [...this.#tickets]) if (ticket !== requests.getStore()?.ticket && which(ticket.key)) ticket.controller.abort();
  }

  // For when the whole board was replaced. Requests that began after that are fine, and stay.
  endStale() {
    for (const ticket of [...this.#tickets]) if (!ticket.alive()) ticket.controller.abort();
  }
}
