// How a repo runs its own tests, read from the files it has: the command, and what a clean checkout needs first. Only the usual ways,
// one per kind of project in the top folder. For anything else an agent finds out (src/first-check.js). Reads files, and runs nothing.
//
// Python gets an environment of its own in the checkout, because the machine's own is often locked, and wouldn't have the packages.
const NODE_LOCKS = [
  ['pnpm-lock.yaml', { setup: 'pnpm install --frozen-lockfile', run: 'pnpm test' }],
  ['yarn.lock', { setup: 'yarn install --frozen-lockfile', run: 'yarn test' }],
  ['bun.lock', { setup: 'bun install --frozen-lockfile', run: 'bun run test' }],
  ['bun.lockb', { setup: 'bun install --frozen-lockfile', run: 'bun run test' }],
  ['package-lock.json', { setup: 'npm ci', run: 'npm test' }],
  ['npm-shrinkwrap.json', { setup: 'npm ci', run: 'npm test' }],
];

const json = (text) => {
  try {
    return JSON.parse(text ?? 'null') ?? {};
  } catch {
    return {};
  }
};

// repo: {files: [paths of the commit], read(path) → text or null}. Returns [{name, command, setup?}], maybe none.
export async function findChecks({ files, read }) {
  const all = new Set(files);
  const top = (name) => all.has(name);
  const any = (re) => files.some((f) => re.test(f));
  const found = [];
  const add = (name, command, setup) => found.push({ name, command, ...(setup && { setup }) });

  if (top('package.json')) {
    const pkg = json(await read('package.json'));
    const script = pkg.scripts?.test;
    if (typeof script === 'string' && testsSomething(script)) {
      const { setup, run } = NODE_LOCKS.find(([lock]) => top(lock))?.[1] ?? { setup: 'npm install --no-package-lock', run: 'npm test' };
      const needs = ['dependencies', 'devDependencies', 'optionalDependencies', 'workspaces'].some((k) => Object.keys(pkg[k] ?? {}).length);
      add('tests', run, needs ? setup : null);
    }
  } else if (top('deno.json') || top('deno.jsonc')) {
    if (any(/[._]test\.(ts|tsx|js|mjs)$/)) add('deno test', 'deno test');
  }

  if (top('go.mod') && any(/_test\.go$/)) add('go test', 'go test ./...');
  if (top('Cargo.toml') && (any(/^(.*\/)?tests\/.*\.rs$/) || (await holds(files, read, /\.rs$/, /#\[(\w+::)?test\]/)))) add('cargo test', 'cargo test');

  const python = any(/(^|\/)(test_[^/]+|[^/]+_test)\.py$/);
  if (top('manage.py') && (python || any(/(^|\/)tests\.py$/))) add('django tests', ...inPython(await pythonEnv(top, read), 'manage.py test'));
  else if (python) add('pytest', ...inPython(await pythonEnv(top, read, 'pytest'), '-m pytest'));

  if (top('Gemfile')) {
    if (any(/^spec\/.*_spec\.rb$/)) add('rspec', 'bundle exec rspec', 'bundle install');
    else if (top('Rakefile') && any(/^test\/.*_test\.rb$|^test\/.*test_[^/]*\.rb$/)) add('rake test', 'bundle exec rake test', 'bundle install');
  }
  if (any(/^(.*\/)?src\/test\/.*\.(java|kt|groovy|scala)$/)) {
    if (top('gradlew')) add('gradle test', 'sh ./gradlew test');
    else if (top('build.gradle') || top('build.gradle.kts')) add('gradle test', 'gradle test');
    else if (top('mvnw')) add('maven test', 'sh ./mvnw -B test');
    else if (top('pom.xml')) add('maven test', 'mvn -B test');
  }
  if (files.some((f) => /^[^/]+\.slnx?$/.test(f)) && any(/tests?\.(cs|fs)proj$/i)) add('dotnet test', 'dotnet test');
  if (top('composer.json') && (top('phpunit.xml') || top('phpunit.xml.dist'))) add('phpunit', 'vendor/bin/phpunit', 'composer install --no-interaction');
  if (top('mix.exs') && any(/^test\/.*_test\.exs$/)) add('mix test', 'mix test', 'mix deps.get');
  if (top('Package.swift') && any(/^Tests\/.*\.swift$/)) add('swift test', 'swift test');

  // A Makefile says itself what testing means, when nothing above does.
  if (!found.length) {
    const makefile = ['GNUmakefile', 'makefile', 'Makefile'].find(top);
    if (makefile && /^(test|check)\s*:(?!=)/m.test((await read(makefile)) ?? '')) add('make test', /^test\s*:(?!=)/m.test(await read(makefile)) ? 'make test' : 'make check');
  }
  return found;
}

// Whether a script can be about behaviour at all. What `npm init` writes isn't a test, nor is one that only says something, or only looks at
// how the code is written.
const NO_TEST = /^(echo|printf|true|:|exit|#|sleep)\b|^#|^:$|^$/;
const LOOKS_ONLY = /^(npx |yarn |pnpm |bunx |npm run |npm exec )?(-- )?(eslint|prettier|tsc|biome|standard|xo|stylelint|oxlint|tslint|lint|format|typecheck|type-check|check-types|markdownlint|build)\b/;
function testsSomething(script) {
  if (/no test specified/i.test(script)) return false;
  const parts = script.replace(/\s#.*$/, '').split(/&&|\|\||;|\n/).map((part) => part.trim().replace(/^(cross-env |\w+=\S*\s+)+/, ''));
  return parts.some((part) => !NO_TEST.test(part) && !LOOKS_ONLY.test(part));
}

async function holds(files, read, name, what) {
  for (const file of files.filter((f) => name.test(f)).slice(0, 200)) if (what.test((await read(file)) ?? '')) return true;
  return false;
}

async function pythonEnv(top, read, runner = '') {
  if (top('uv.lock')) return { python: 'uv run python', setup: 'uv sync --all-extras --all-groups' };
  if (top('poetry.lock')) return { python: 'poetry run python', setup: 'poetry install' };
  const lists = ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt', 'requirements-test.txt', 'test-requirements.txt'].filter(top);
  const packaged = top('setup.py') || /^\[(build-system|project)\]/m.test((top('pyproject.toml') && (await read('pyproject.toml'))) || '');
  const wants = [...lists.map((f) => `-r ${f}`), ...(packaged ? ['-e .'] : []), ...(runner ? [runner] : [])];
  if (!wants.length) return { python: 'python3', setup: '' };
  return { python: '.venv/bin/python', setup: `python3 -m venv .venv && .venv/bin/pip install -q ${wants.join(' ')}` };
}
const inPython = ({ python, setup }, args) => [`${python} ${args}`, setup];

// What a run printed when there was nothing to run, although it passed.
const NOTHING_RAN = [/^(?:# |ℹ )tests 0$/m, /\bcollected 0 items\b/, /\bRan 0 tests\b/, /^\s*No tests? (files? )?(found|executed)/im, /^\s*0 examples, 0 failures/m, /\bNo test is available\b/];
// What prints a line for each part of a project: nothing ran when every one of them says so.
const NONE_IN_PART = [[/^\s*(\d+) passing\b/gm], [/^running (\d+) tests?$/gm], [/\bExecuted (\d+) tests?\b/g, /\bTest run with (\d+) tests?\b/g]];
export const ranNothing = (output) =>
  NOTHING_RAN.some((re) => re.test(output)) ||
  NONE_IN_PART.some((kinds) => {
    const counts = kinds.flatMap((re) => [...output.matchAll(re)].map((m) => Number(m[1])));
    return counts.length > 0 && counts.every((n) => n === 0);
  }) ||
  (/\[no test files\]/.test(output) && !/^ok\s/m.test(output));
