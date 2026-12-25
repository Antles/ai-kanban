// The merge queue and submodules: git deletes the folder of one when a file or a link takes its place, with everything in it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, tempRepo } from './helpers.js';
import { runnerKit, workDir } from './runner-helpers.js';

let s;
const { project, run, get, work, review } = runnerKit(() => s);
const lib = tempRepo();
const outer = tempRepo(); // has lib in it, as inner
const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-elsewhere-'));
before(async () => {
  s = await startServer();
  lib.commit({ '.gitignore': '*.log\n', 'lib.js': '1\n', 'dir/a.js': '1\n' }, 'lib');
  lib.git('tag', 'v1');
  add(outer, lib, 'inner');
  outer.commit({ 'outer.js': '1\n' }, 'outer');
});
after(async () => {
  await s.close();
  for (const dir of [workDir, lib.dir, outer.dir, elsewhere]) fs.rmSync(dir, { recursive: true, force: true });
});
const LOCAL = ['-c', 'protocol.file.allow=always'];
const add = (into, from, name) => into.git(...LOCAL, 'submodule', '--quiet', 'add', from.dir, name);
const T = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const file = 'now a file\n';

// What people do in the repo. Each gets the submodule first.
const write = (f) => (sub, { at }) => fs.writeFileSync(at(sub, f), 'mine\n');
const drop = (f) => (sub, { at }) => fs.rmSync(at(sub, f), { recursive: true });
const away = (f) => (sub, { at }) => fs.renameSync(at(sub, f), path.join(elsewhere, `${sub}/${f}`.replaceAll('/', '-')));
const inIt = (...args) => (sub, { git }) => git('-C', sub, ...args);
const all = (...steps) => (sub, here) => steps.forEach((step) => step(sub, here));
const branch = (inner = '') => (sub, { git }) => {
  const dir = path.join(sub, inner);
  git('-C', dir, 'checkout', '-q', '-b', 'mine');
  git('-C', dir, ...T, 'commit', '-q', '--allow-empty', '-m', 'mine');
  git('-C', dir, 'checkout', '-q', 'main');
};
const push = (inner = '') => (sub, { git }) => git('-C', path.join(sub, inner), 'push', '-q', 'origin', `mine:${sub.replaceAll('/', '-')}`);
const empty = (sub, { at }) => fs.readdirSync(at(sub)).forEach((f) => fs.rmSync(at(sub, f), { recursive: true }));

// {sub, git: whose folder its .git is in, files: what the task commits, begin: what a person has in it, says: what the board says then,
// fix: what it says they can do, end: how they put that right, after: what still holds then}. Without says, it lands at once.
function landing(name, key, cases) {
  test(name, async () => {
    const repo = await project(key, { merge_queue: true });
    const at = (...f) => path.join(repo.dir, ...f);
    const here = { at, git: repo.git };
    // On a disk that takes both for one name.
    const mine = cases.filter((c) => !c.oneCase || fs.existsSync(at('.GIT')));
    for (const { sub, git, nested } of mine) {
      const from = nested ? outer : lib;
      if (git === 'inside') repo.git('clone', '-q', from.dir, sub);
      add(repo, from, sub);
      if (nested) repo.git('-C', sub, ...LOCAL, 'submodule', '--quiet', 'update', '--init');
      assert.equal(fs.statSync(at(sub, '.git')).isDirectory(), git === 'inside', sub);
      // git runs in step here. The server closes a connection that was quiet for 5 seconds, and has to get round to that before the next call.
      await new Promise((r) => setTimeout(r));
    }
    repo.git('commit', '-q', '-m', 'submodules');

    for (const { sub, files, begin, says, fix = 'In ', end, after: then } of mine) {
      const { key: task } = await work(repo, key, files);
      await run(key);
      await review(task, 'accept');
      begin?.(sub, here);
      const there = fs.readdirSync(at(sub));
      if (says) {
        const log = (await run(key)).join('\n');
        const { status, merge } = await get(task);
        assert.ok(status === 'review' && merge.problem === `main is checked out in ${fs.realpathSync(repo.dir)}, and ${says}`, `${sub}: ${status} ${JSON.stringify(merge)}\n${log}`);
        assert.ok(merge.fix.includes(fix), merge.fix);
        assert.match(log, /waits: .*\. The merge is tried again by itself/);
        assert.deepEqual(fs.readdirSync(at(sub)), there, `${sub} is as it was`);
        end(sub, here);
        s.app.kanban.q("UPDATE runner_jobs SET not_before = NULL WHERE status = 'queued'").run();
      }
      const log = (await run(key)).join('\n');
      const { status, merge } = await get(task);
      assert.equal(status, 'done', `${sub}: ${JSON.stringify(merge)}\n${log}`);
      for (const [f, content] of Object.entries(files).filter(([, c]) => c)) {
        if (typeof content === 'string') assert.equal(fs.readFileSync(at(f), 'utf8'), content);
        else assert.equal(fs.readlinkSync(at(f)), content.link);
      }
      then?.(sub, here);
    }
  });
}
const alone = (sub, what) => `the merge would delete the folder of the submodule ${sub} there, with work in it that is nowhere else: ${what}`;

landing('a submodule is not deleted while an ignored file is in it', 'IGNORED', [
  { sub: 'one', git: 'around', files: { one: file }, begin: write('x.log'), says: alone('one', 'one/x.log'), end: drop('x.log') },
  // And work of theirs in another file at the same time.
  {
    sub: 'two',
    git: 'around',
    files: { two: { link: 'ok.txt' }, 'a.txt': 'theirs\n' },
    begin: (sub, here) => {
      write('x.log')(sub, here);
      write('a.txt')('.', here);
    },
    says: `there is work in a.txt that isn't committed, and ${alone('two', 'two/x.log')}`,
    fix: 'Commit it, or move it away. In two: move the files away, or move everything, with its .git, somewhere else and leave the folder empty.',
    end: (sub, here) => {
      drop('x.log')(sub, here);
      here.git('checkout', '-q', '--', 'a.txt');
    },
  },
  // A folder above it becomes a file.
  { sub: 'deep/er/sub', git: 'around', files: { 'deep/er/sub': null, deep: file }, begin: write('x.log'), says: alone('deep/er/sub', 'deep/er/sub/x.log'), end: drop('x.log') },
]);

landing('a submodule with its own .git folder is not deleted while no remote has its commits', 'COMMITS', [
  { sub: 'ahead', git: 'inside', files: { ahead: file }, begin: branch(), says: alone('ahead', 'commits in ahead that no remote has'), fix: 'In ahead: push every commit to a branch, also those of a stash or a tag, or move everything', end: push() },
  {
    sub: 'shelved',
    git: 'inside',
    files: { shelved: { link: 'a.txt' } },
    begin: all(write('lib.js'), inIt(...T, 'stash', '-q')),
    says: alone('shelved', 'commits in shelved that no remote has'),
    end: inIt('push', '-q', 'origin', 'refs/stash:refs/heads/shelved'),
  },
  { sub: 'deep/sub', git: 'inside', files: { 'deep/sub': null, deep: { link: 'a.txt' } }, begin: branch(), says: alone('deep/sub', 'commits in deep/sub that no remote has'), end: empty },
  { sub: 'Case', git: 'inside', oneCase: true, files: { Case: null, case: file }, begin: branch(), says: alone('Case', 'commits in Case that no remote has'), end: push() },
]);

landing('what is in a submodule of a submodule is not deleted either', 'NESTED', [
  { sub: 'one', git: 'around', nested: true, files: { one: file }, begin: write('inner/x.log'), says: alone('one', 'one/inner/x.log'), end: drop('inner/x.log') },
  // The .git folder of the inner one is in that of the outer one, and goes with it.
  { sub: 'two', git: 'inside', nested: true, files: { two: file }, begin: branch('inner'), says: alone('two', 'commits in two/inner that no remote has'), end: push('inner') },
]);

landing('nor is what git was told to look away from, or what it cannot read', 'UNSEEN', [
  {
    sub: 'told',
    git: 'around',
    files: { told: file },
    begin: (sub, here) => {
      here.git('config', `submodule.${sub}.ignore`, 'all');
      write('lib.js')(sub, here);
    },
    says: alone('told', 'told/lib.js'),
    end: (sub, { git }) => git('-C', sub, 'checkout', '-q', '--', 'lib.js'),
  },
  {
    sub: 'assumed',
    git: 'around',
    files: { assumed: file },
    begin: (sub, here) => {
      here.git('-C', sub, 'update-index', '--assume-unchanged', 'lib.js');
      write('lib.js')(sub, here);
    },
    says: alone('assumed', 'assumed/lib.js'),
    end: (sub, { at }) => fs.writeFileSync(at(sub, 'lib.js'), '1\n'),
  },
  {
    sub: 'deep/unfetched',
    git: 'around',
    files: { 'deep/unfetched': null, deep: file },
    begin: (sub, here) => {
      here.git('submodule', '--quiet', 'deinit', '-f', sub);
      write('notes.md')(sub, here);
    },
    says: alone('deep/unfetched', 'deep/unfetched/notes.md'),
    end: drop('notes.md'),
  },
  // git would answer for the repo around it.
  {
    sub: 'broken',
    git: 'inside',
    files: { broken: file },
    begin: (sub, { at, git }) => {
      git('config', `submodule.${sub}.ignore`, 'all');
      fs.rmSync(at(sub, '.git', 'HEAD'));
    },
    says: alone('broken', "broken, which git can't read"),
    fix: 'In broken: move everything',
    end: empty,
  },
]);

// What a person moved away is missing for git, which calls that a change too.
landing('whoever does what the board says about a submodule is not held up by the same work again', 'TOLD', [
  { sub: 'changed', git: 'around', files: { changed: file }, begin: write('lib.js'), says: alone('changed', 'changed/lib.js'), fix: 'In changed: move the files away, or move everything', end: away('lib.js') },
  { sub: 'nested', git: 'around', nested: true, files: { nested: file }, begin: write('inner/lib.js'), says: alone('nested', 'nested/inner/lib.js'), end: away('inner/lib.js') },
  // A file where git has a folder.
  { sub: 'swapped', git: 'around', files: { swapped: file }, begin: all(drop('dir'), write('dir')), says: alone('swapped', 'swapped/dir'), end: away('dir') },
  // What is staged goes with the .git folder.
  {
    sub: 'staged',
    git: 'inside',
    files: { staged: { link: 'a.txt' } },
    begin: all(write('lib.js'), inIt('add', 'lib.js')),
    says: alone('staged', 'what is staged in staged, staged/lib.js'),
    fix: 'In staged: move the files away and unstage what is staged, or move everything',
    end: all(away('lib.js'), inIt('reset', '-q')),
  },
  {
    sub: 'only-staged',
    git: 'inside',
    files: { 'only-staged': file },
    begin: all(write('new.js'), inIt('add', 'new.js'), drop('new.js')),
    says: alone('only-staged', 'what is staged in only-staged'),
    fix: 'In only-staged: unstage what is staged, or move everything',
    end: inIt('reset', '-q'),
  },
  {
    sub: 'kept',
    git: 'around',
    files: { kept: file },
    begin: all(write('lib.js'), inIt('add', 'lib.js')),
    says: alone('kept', 'kept/lib.js'),
    fix: 'In kept: move the files away, or move everything',
    end: away('lib.js'),
    after: (sub, { git, at }) => assert.equal(git('--git-dir', at('.git/modules', sub), '--work-tree', at('.'), 'show', ':lib.js').trim(), 'mine'),
  },
  // Another commit than the one that the repo around it has.
  {
    sub: 'moved',
    git: 'inside',
    files: { moved: file },
    begin: inIt(...T, 'commit', '-q', '--allow-empty', '-m', 'mine'),
    says: `there is work in moved that isn't committed, and ${alone('moved', 'commits in moved that no remote has')}`,
    fix: 'Commit it, or move it away. In moved: push every commit',
    end: all(inIt('push', '-q', 'origin', 'main:moved'), inIt('checkout', '-q', 'HEAD~')),
  },
  { sub: 'inward', git: 'around', nested: true, files: { inward: file }, begin: inIt('-C', 'inner', ...T, 'commit', '-q', '--allow-empty', '-m', 'mine'), says: alone('inward', 'inward/inner'), end: away('inner') },
  // What is staged in the repo around it is work there, also when only files are missing in the submodule.
  {
    sub: 'unlisted',
    git: 'around',
    files: { unlisted: file },
    begin: (sub, here) => {
      drop('lib.js')(sub, here);
      here.git('rm', '-q', '--cached', sub);
    },
    says: `there is work in unlisted that isn't committed`,
    fix: 'Commit it',
    end: (sub, { git }) => git('reset', '-q', '--', sub),
  },
]);

// A submodule that git was told to look away from: what counts is the commit that is checked out in it.
const assume = (sub, { git }) => git('update-index', '--assume-unchanged', sub);
landing('a submodule that git was told to look away from waits only while another commit is checked out in it', 'ASSUMED', [
  { sub: 'same', git: 'around', files: { same: file }, begin: assume },
  { sub: 'absent', git: 'around', files: { absent: file }, begin: all((sub, { git }) => git('submodule', '--quiet', 'deinit', '-f', sub), assume) },
  { sub: 'inward', git: 'around', nested: true, files: { inward: file }, begin: (sub, { git }) => git('-C', sub, 'update-index', '--assume-unchanged', 'inner') },
  {
    sub: 'other',
    git: 'around',
    files: { other: file },
    begin: all(inIt(...T, 'commit', '-q', '--allow-empty', '-m', 'mine'), assume),
    says: `there is work in other that isn't committed`,
    fix: 'Commit it',
    end: inIt('checkout', '-q', 'HEAD~'),
  },
]);

const has = (...dir) => (sub, { git, at }) => assert.match(git('--git-dir', at(...dir), '--work-tree', at('.'), 'branch'), /mine/);
landing('a submodule goes when nothing is lost with it', 'NOTHING', [
  { sub: 'stays', git: 'around', files: { stays: file }, begin: branch(), after: has('.git/modules/stays') },
  { sub: 'pushed', git: 'inside', files: { pushed: file } },
  { sub: 'missing', git: 'around', files: { missing: file }, begin: all(drop('lib.js'), drop('dir')) },
  { sub: 'deleted', git: 'inside', files: { deleted: { link: 'a.txt' } }, begin: inIt('rm', '-q', 'lib.js') },
  { sub: 'deep/sub', git: 'inside', files: { 'deep/sub': null, deep: file } },
  { sub: 'nested', git: 'around', nested: true, files: { nested: { link: 'a.txt' } }, begin: branch('inner'), after: has('.git/modules/nested/modules/inner') },
  { sub: 'unfetched', git: 'around', files: { unfetched: file }, begin: (sub, { git }) => git('submodule', '--quiet', 'deinit', '-f', sub) },
  // Only removed: then git leaves the folder.
  { sub: 'removed', git: 'inside', files: { removed: null }, begin: branch(), after: has('removed/.git') },
]);
