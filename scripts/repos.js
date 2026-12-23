// Which folder each project's code is in on this machine, for the runner and the loops: repos.json in this repo, e.g.
//   { "APP": "~/code/app", "WEB": "/srv/web" }
// or --repo APP=~/code/app for one run. A board never sees the folders, and it can only read the projects listed here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitReader } from '../src/git.js';

const DEFAULT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'repos.json');

const expand = (dir, from) => path.resolve(from, String(dir).replace(/^~(?=$|\/)/, os.homedir()));

// "APP=~/code/app" → ['APP', '~/code/app']
export function parseRepo(value) {
  const [, key, dir] = /^([a-z][a-z0-9]*)=(.+)$/i.exec(value ?? '') ?? [];
  if (!key) throw new Error(`--repo takes a project and its folder, e.g. --repo APP=~/code/app (not ${JSON.stringify(value ?? '')})`);
  return [key.toUpperCase(), dir];
}

// The top of the git checkout in dir, with symlinks resolved. Throws, saying what is wrong with it.
async function checkout(key, dir) {
  if (!fs.existsSync(dir)) throw new Error(`${key}: there is no ${dir}`);
  const real = fs.realpathSync(dir);
  const top = fs.realpathSync(await new GitReader(real).validate().catch((err) => {
    throw new Error(`${key}: ${err.message}`);
  }));
  if (top !== real) throw new Error(`${key}: ${dir} is inside the repo ${top}. List its top folder`);
  return real;
}

// {KEY: folder}. A folder given on the command line has to be right; one in the file that isn't is left out, with a word about it, so
// that one moved project doesn't stop the others.
export async function loadRepos({ file = '', flags = {}, log = () => {} } = {}) {
  const source = file ? path.resolve(file) : DEFAULT_FILE;
  let listed = {};
  if (file || fs.existsSync(source)) {
    try {
      listed = JSON.parse(fs.readFileSync(source, 'utf8'));
    } catch (err) {
      throw new Error(`Can't read ${source}: ${err.message}`);
    }
    if (!listed || typeof listed !== 'object' || Array.isArray(listed)) throw new Error(`${source} should be an object like { "APP": "~/code/app" }`);
  }
  const repos = {};
  for (const [name, dir] of Object.entries(listed)) {
    const key = name.toUpperCase();
    if (name.startsWith('_') || Object.hasOwn(flags, key)) continue;
    try {
      if (typeof dir !== 'string') throw new Error(`${key}: the folder should be text`);
      repos[key] = await checkout(key, expand(dir, path.dirname(source)));
    } catch (err) {
      log(`Skipping ${err.message} (${source})`);
    }
  }
  for (const [key, dir] of Object.entries(flags)) repos[key] = await checkout(key, expand(dir, process.cwd()));
  return repos;
}
