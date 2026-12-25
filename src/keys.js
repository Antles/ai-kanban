// The Director key and the runner key, under either name. Only the board and the runner have a use for them, so no other program that they
// or the loop start gets them from the environment.
const BOARD_KEYS = /^(KANBAN_)?(DIRECTOR|RUNNER)_KEY$/;
export const withoutKeys = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([name]) => !BOARD_KEYS.test(name)));
