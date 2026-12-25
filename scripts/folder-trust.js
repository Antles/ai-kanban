// Whether an agent CLI would stop at "Trust this folder?" when it opens in a folder, from what the CLI itself has saved. It only reads:
// trusting is saved too, and lets that folder's settings run code, so the answer is the user's.
//
// Seen with Codex 0.177.3, Claude Code 2.1.358 and Antigravity 1.5.19. Whenever it can't tell, it says nothing. The window then notices a
// question once it is there (findQuestion in agents.js).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { withoutKeys } from '../src/keys.js';

const real = (dir) => {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
};
const git = (cwd, ...args) => new Promise((resolve) => execFile('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', ...args], { env: withoutKeys(), timeout: 10_000 }, (err, out) => resolve(err ? null : out.trim())));

// {top, main}: the top of the checkout that a folder is in, and of the repo that a worktree belongs to. null outside git.
async function repoOf(cwd) {
  const [top, common] = await Promise.all([git(cwd, '--show-toplevel'), git(cwd, '--git-common-dir')]);
  return top && { top: real(top), main: path.basename(common ?? '') === '.git' ? real(path.dirname(common)) : real(top) };
}

// What a CLI saved: null when it has never run here, and '' when it has, without saving anything.
function saved(dir, file) {
  if (!fs.existsSync(dir)) return null;
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

const upwards = (dir) => (path.dirname(dir) === dir ? [dir] : [dir, ...upwards(path.dirname(dir))]);

// What Codex's config.toml says about a folder: "trusted", "untrusted", null, or "unclear" when it is written in a way that isn't read here.
export function codexTrust(toml, dir) {
  const keys = [JSON.stringify(dir), `'${dir}'`];
  let [here, unclear] = [false, false];
  for (const line of toml.split('\n').map((l) => l.trim())) {
    if (line.startsWith('#')) continue;
    if (line.startsWith('[')) here = keys.some((k) => line.startsWith(`[projects.${k}]`));
    const level = here && /^trust_level\s*=\s*["'](\w+)["']/.exec(line)?.[1];
    if (level) return level;
    if (!line.startsWith('[') && keys.some((k) => line.includes(k))) unclear = true;
  }
  return unclear ? 'unclear' : null;
}

const CHECKS = {
  // The folder itself, one above it, or the repo that a worktree belongs to.
  async claude({ cwd, home, env }) {
    const dir = env.CLAUDE_CONFIG_DIR;
    const text = saved(dir || path.join(home, '.claude'), path.join(dir || home, '.claude.json'));
    if (text === null) return null;
    const { projects = {} } = JSON.parse(text || '{}');
    const main = (await repoOf(cwd))?.main;
    return [...upwards(cwd), ...(main ? upwards(main) : [])].some((d) => projects[d]?.hasTrustDialogAccepted) ? null : { question: 'Trust this folder?', at: cwd };
  },
  // The folder, the top of its checkout, or the repo that a worktree belongs to, but none above. It doesn't ask in a folder that has neither git nor settings.
  async codex({ cwd, home, env }) {
    const dir = env.CODEX_HOME || path.join(home, '.codex');
    const toml = saved(dir, path.join(dir, 'config.toml'));
    if (toml === null) return null;
    const repo = await repoOf(cwd);
    if (!repo && !fs.existsSync(path.join(cwd, '.codex'))) return null;
    const level = [...new Set([cwd, repo?.top, repo?.main])].filter(Boolean).map((d) => codexTrust(toml, d)).find(Boolean);
    if (level === 'untrusted') return { question: 'Open restricted?', fix: `Codex asks this at every start, because its config.toml says that ${repo?.main ?? cwd} is not trusted. Use another agent there, or change that yourself` };
    return level ? null : { question: 'Trust this folder?', at: repo?.main ?? cwd };
  },
  // Only this very folder.
  async agy({ cwd, home }) {
    const dir = path.join(home, '.gemini', 'antigravity-cli');
    const text = saved(dir, path.join(dir, 'settings.json'));
    if (text === null) return null;
    const { trustedWorkspaces = [] } = JSON.parse(text || '{}');
    return trustedWorkspaces.some((d) => real(d) === cwd) ? null : { question: 'Do you trust the contents of this project?', at: cwd };
  },
};
export const TRUST_CHECKS = Object.keys(CHECKS);

export const answerIt = (bin, dir) => `run ${bin} in ${dir} and answer the question yourself`;

// {question, fix} when this agent would stop at one in that folder, or null. agent: {trust, bin, env?}, from the registry or a window's rotation.
export async function trustQuestion(agent, cwd, { env = process.env } = {}) {
  const all = { ...env, ...agent.env };
  if (!CHECKS[agent.trust] || !all.HOME) return null;
  try {
    const asked = await CHECKS[agent.trust]({ cwd: real(cwd), home: all.HOME, env: all });
    return asked && { question: asked.question, fix: asked.fix ?? answerIt(agent.bin, asked.at) };
  } catch {
    return null;
  }
}
