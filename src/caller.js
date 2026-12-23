import { AsyncLocalStorage } from 'node:async_hooks';

// Who is making the current request, for the parts of the service that record it (the activity log) without every
// method having to pass it on. On a personal board it is empty: names are whatever the caller says.
//   {kind: 'person', user, session}
const callers = new AsyncLocalStorage();

export const withCaller = (caller, fn) => callers.run(caller, fn);
export const currentCaller = () => callers.getStore() ?? null;
