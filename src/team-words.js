// How a seat of a lead's team is said in one word, and which ways of paying cost nothing more (staffing.js).
export const PAYS_NOTHING_MORE = ['plan'];
// The usual roles, which need no mention, are plan, implement and review: three with final among them are others.
export const seatWords = (s) => `${s.agent}=${s.cli}${s.model ? `:${s.model}` : ''}${s.roles && (s.roles.length < 3 || s.roles.includes('final')) ? `(${[...s.roles].sort().join('+')})` : ''}`;
