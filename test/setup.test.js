'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...rest) {
	if (name === 'obsidian') return new Proxy({}, { get: () => class {} });
	return load.call(this, name, ...rest);
};
const { SetupGit, parseStatus, validRemote, displayRemote, redactGit } = require('../main').__internals;
Module._load = load;

// All commits, remotes, keys and settings remain inside the temporary fixture.
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-')));
test.after(() => fs.rmSync(work, { recursive: true, force: true }));
Object.assign(process.env, {
	HOME: work, GIT_CONFIG_GLOBAL: path.join(work, 'global'), GIT_CONFIG_NOSYSTEM: '1',
	GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_ALLOW_PROTOCOL: 'file:ssh',
});
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
const who = { name: 'Example', email: 'tester@example.invalid' };
function folder(base, p) {
	const dir = path.join(base, p);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}
function write(dir, name, data = 'hello') { fs.writeFileSync(path.join(dir, name), data); }
async function fixture() {
	const root = fs.mkdtempSync(path.join(work, 'vault-'));
	const g = new SetupGit('git', root);
	await g.initParent(who);
	return { root, g };
}

test('Git missing / nested vault / new vault with files: no implicit import', async () => {
	const dir = folder(work, 'example');
	write(dir, 'private.md');
	assert.equal((await new SetupGit('bad-git', dir).location()).kind, 'missing');
	const g = new SetupGit('git', dir);
	assert.equal((await g.location()).kind, 'plain');
	await g.initParent(who);
	assert.equal(git(dir, 'ls-tree', '-r', 'HEAD'), '');
	const sub = new SetupGit('git', folder(dir, 'vault'));
	assert.equal((await sub.location()).kind, 'outer');
	await assert.rejects(sub.initParent(who), /上层/);
	assert.equal(fs.existsSync(path.join(sub.base, '.git')), false);
});

test('convert tracked files, retain unstaged edits, exclusions and unrelated index, restore from deinit', async () => {
	const { root, g } = await fixture();
	const rel = '4-成果/课程 A';
	const dir = folder(root, rel);
	write(dir, '图.png', Buffer.from([1, 0, 255]));
	write(dir, '说明.md', '![](图.png)');
	write(root, '.gitignore', '*.local\n');
	write(dir, 'keep.local', 'private');
	git(root, 'add', '.');
	git(root, 'commit', '-m', 'initial files');
	write(dir, '说明.md', 'edited ![](图.png)');
	write(root, 'other'); git(root, 'add', 'other');
	const plan = await g.preview(rel);
	assert.equal(plan.tracked.length, 2);
	assert.deepEqual(plan.ignored, ['keep.local']);
	assert.equal(fs.existsSync(path.join(dir, '.git')), false);
	const sha = await g.convert(plan);
	assert.ok(git(root, 'ls-tree', 'HEAD', '--', rel).startsWith('160000 commit ' + sha));
	assert.equal(git(root, 'diff', '--cached', '--name-only'), 'other');
	assert.deepEqual(fs.readFileSync(path.join(dir, '图.png')), Buffer.from([1, 0, 255]));
	assert.equal(git(dir, 'show', 'HEAD:说明.md'), 'edited ![](图.png)');
	assert.equal(git(dir, 'status', '--porcelain'), '');
	assert.equal(fs.readFileSync(path.join(dir, 'keep.local'), 'utf8'), 'private');
	assert.ok((await g.preview(rel)).registered);
	const row = parseStatus((await g.run(root, ['submodule', 'status', '--recursive'])).out)[0];
	assert.equal(row.path, rel);
	assert.equal(row.state, 'ok');
	assert.equal((await g.modules(root, 'HEAD'))[0].sha, sha);
	fs.renameSync(path.join(dir, 'keep.local'), path.join(root, 'saved.local'));
	git(root, 'submodule', 'deinit', '--', rel);
	git(root, 'submodule', 'update', '--init', '--', rel);
	assert.equal(git(dir, 'rev-parse', 'HEAD'), sha);
});

test('multiple modules, empty child, existing independent repo and out-of-scope paths', async () => {
	const { root, g } = await fixture();
	const a = folder(root, 'A');
	const b = folder(root, 'B');
	fs.symlinkSync(work, path.join(root, 'link'), 'dir');
	for (const p of ['', '../x', '.git', 'link']) await assert.rejects(g.preview(p));
	await g.convert(await g.preview('A'));
	const before = git(a, 'rev-parse', 'HEAD');
	git(b, 'init', '-b', 'dev');
	write(b, 'readme.md'); git(b, 'add', '.');
	git(b, '-c', 'user.name=Example', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'existing');
	git(b, 'remote', 'add', 'origin', 'https://example.org/owner/repo.git');
	const old = git(b, 'rev-parse', 'HEAD');
	await g.convert(await g.preview('B'));
	assert.equal(git(b, 'remote', 'get-url', 'origin'), 'https://example.org/owner/repo.git');
	assert.equal(git(b, 'rev-parse', 'HEAD'), old);
	assert.equal(git(a, 'rev-parse', 'HEAD'), before);
	assert.equal((await g.modules(root, 'HEAD')).length, 2);
	folder(a, 'sub');
	await assert.rejects(g.preview('A/sub'), /重叠/);
});

test('changed preview, nested Git and staged target are rejected', async () => {
	const { root, g } = await fixture();
	const dir = folder(root, 'project');
	write(dir, 'a');
	const plan = await g.preview('project');
	write(dir, 'b');
	await assert.rejects(g.convert(plan), /重新预览/);
	git(root, 'add', 'project');
	await assert.rejects(g.preview('project'), /暂存/);
	git(root, 'commit', '-m', 'before');
	git(folder(dir, 'nested'), 'init');
	await assert.rejects(g.preview('project'), /嵌套/);
});

test('addresses and error messages do not expose embedded credentials', () => {
	for (const u of ['https://github.com/team/course.git', 'git@example.org:team/course.git',
		'ssh://git@example.org:2222/team/course.git', 'https://example.org:3000/git/team/course.git']) validRemote(u);
	for (const u of ['https://user:example@host/team/repo', 'https://example.org/user/repo?token=example',
		'https://github.com/team/repo/tree/branch', 'file:///tmp/example', 'ext::bad', '-bad', 'ssh://-bad/u/r']) {
		assert.throws(() => validRemote(u));
		assert.notEqual(displayRemote(u), u);
	}
	assert.doesNotMatch(redactGit('https://user:example@host/u/r'), /example/);
});


const url = 'ssh://git@example.invalid:2222/team/course.git';
const parentUrl = 'git@example.invalid:team/vault.git';
function localTransport() {
	// Replace SSH with local Git plumbing; the fixture never contacts a host.
	const shim = path.join(work, 'transport');
	write(work, 'transport', [
		'#!/bin/sh',
		'for a; do last=$a; done',
		'case "$last" in',
		'  *course.git*) repo=course.git ;;',
		'  *vault.git*) repo=vault.git ;;',
		'  *) exit 1 ;;',
		'esac',
		'case "$last" in',
		'  git-upload-pack*) exec git-upload-pack "$HOME/$repo" ;;',
		'  git-receive-pack*) exec git-receive-pack "$HOME/$repo" ;;',
		'  *) exit 1 ;;',
		'esac\n',
	].join('\n'));
	fs.chmodSync(shim, 0o700);
	process.env.GIT_SSH = shim;
	process.env.GIT_SSH_VARIANT = 'ssh';
	git(work, 'init', '--bare', '-b', 'draft', 'course.git');
	git(work, 'init', '--bare', '-b', 'book', 'vault.git');
}

test('local-only → save → publish selected branch → verify → share URL → push parent → fresh recursive clone', async () => {
	localTransport();
	const { root, g } = await fixture();
	git(root, 'branch', '-m', 'book');
	const rel = '4-成果/课程 A';
	const dir = folder(root, rel);
	write(dir, 'article.md', 'chapter 1');
	const original = await g.convert(await g.preview(rel));
	git(dir, 'branch', '-m', 'draft');
	const plan = async () => g.inspect(dir, url, 'draft', await g.remoteState(dir));
	const initial = await plan();
	assert.equal(initial.count, '1');
	assert.equal(git(dir, 'remote'), '');
	await g.saveConnection(initial);
	assert.equal(git(work, 'ls-remote', url), '');
	assert.equal((await g.publish(await plan())).pending, false);
	assert.equal(git(dir, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/draft');
	assert.equal(git(root, 'remote'), '');
	assert.equal(git(work, 'ls-remote', parentUrl), '');
	assert.equal(await g.checkSource(dir, url, original), true);
	write(dir, 'article.md', 'chapter 2');
	git(dir, 'commit', '-am', 'second');
	const follow = await plan();
	assert.equal(follow.count, '1');
	assert.deepEqual(follow.files, ['article.md']);
	assert.equal((await g.publish(follow)).pending, false);
	assert.equal(await g.checkSource(dir, url, original), true);
	assert.equal(await g.checkSource(dir, url, 'a'.repeat(40)), false);
	const sha = git(dir, 'rev-parse', 'HEAD');
	const expected = await g.head(root);
	await assert.rejects(g.updateSource(root, rel, parentUrl, sha, expected), /来源/);
	assert.equal(await g.head(root), expected);
	await g.updateSource(root, rel, url, sha, expected);
	const saved = (await g.modules(root, 'HEAD'))[0];
	assert.equal(saved.url, url);
	assert.equal(saved.sha, sha);
	assert.equal(git(root, 'config', 'submodule.' + saved.name + '.url'), url);
	const pub = await g.inspect(root, parentUrl, 'book', await g.remoteState(root));
	assert.equal((await g.publish(pub)).pending, false);
	const fresh = path.join(work, 'fresh');
	git(work, 'clone', '--recurse-submodules', parentUrl, fresh);
	assert.equal(git(path.join(fresh, rel), 'rev-parse', 'HEAD'), sha);
	assert.equal(fs.readFileSync(path.join(fresh, rel, 'article.md'), 'utf8'), 'chapter 2');
});

test('unrelated remote history and conflicting push URLs never overwrite origin', async () => {
	const { root, g } = await fixture();
	git(root, 'branch', '-m', 'draft');
	git(root, 'remote', 'add', 'origin', parentUrl);
	const preview = await g.inspect(root, url, 'draft', await g.remoteState(root));
	assert.ok(preview.conflict);
	await assert.rejects(g.publish(preview));
	assert.equal(git(root, 'remote', 'get-url', 'origin'), parentUrl);
	git(root, 'remote', 'set-url', '--push', 'origin', url);
	await assert.rejects(g.inspect(root, url, 'draft', await g.remoteState(root)), /地址不同/);
});

test('permission denied and unknown outcomes are recoverable without leaking stderr secrets', async () => {
	const { root, g } = await fixture();
	const branch = git(root, 'branch', '--show-current');
	const run = g.run.bind(g);
	let offline = false;
	g.run = async (cwd, args, ...rest) => {
		if (args[0] === 'push') return { ok: false, err: 'permission denied https://u:private@host' };
		if (args[0] === 'ls-remote' && args.includes('--refs')) return offline ? { ok: false, err: 'network error' } : { ok: true, out: '' };
		return run(cwd, args, ...rest);
	};
	const preview = await g.inspect(root, url, branch, await g.remoteState(root));
	const result = await g.publish(preview);
	assert.equal(result.pending, true);
	assert.match(result.message, /权限/);
	assert.doesNotMatch(result.message, /private/);
	const retry = await g.inspect(root, url, branch, await g.remoteState(root));
	const online = g.run;
	g.run = async (cwd, args, ...rest) => {
		if (args[0] === 'push') offline = true;
		return online(cwd, args, ...rest);
	};
	assert.match((await g.publish(retry)).message, /复查/);
	assert.equal(await g.head(root), retry.sha);
});


test('an existing unborn vault keeps its staged notes out of the initial commit', async () => {
	const dir = folder(work, 'unborn');
	git(dir, 'init');
	write(dir, 'notes.md');
	git(dir, 'add', 'notes.md');
	await new SetupGit('git', dir).initParent(who);
	assert.equal(git(dir, 'ls-tree', '-r', 'HEAD'), '');
	assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'notes.md');
});

test('failed parent commit restores prior module metadata and allows retry', async () => {
	const { root, g } = await fixture();
	folder(root, 'A');
	await g.convert(await g.preview('A'));
	const modules = git(root, 'show', 'HEAD:.gitmodules');
	const child = folder(root, 'B');
	write(child, 'draft.md', 'draft');
	write(child, '.env', 'local');
	write(root, 'unrelated.md');
	git(root, 'add', 'unrelated.md');
	const run = g.run.bind(g);
	g.run = async (cwd, args, ...rest) => cwd === root && args[0] === 'commit'
		? { ok: false, err: 'simulated hook failure' } : run(cwd, args, ...rest);
	await assert.rejects(g.convert(await g.preview('B')), /父库关联未完成/);
	assert.equal(fs.readFileSync(path.join(root, '.gitmodules'), 'utf8').trimEnd(), modules);
	assert.equal(git(root, 'diff', '--cached', '--name-only'), 'unrelated.md');
	assert.equal(git(child, 'ls-files'), 'draft.md');
	assert.equal(fs.readFileSync(path.join(child, '.env'), 'utf8'), 'local');
	g.run = run;
	await g.convert(await g.preview('B'));
	assert.equal((await g.modules(root, 'HEAD')).length, 2);
	assert.equal(git(root, 'diff', '--cached', '--name-only'), 'unrelated.md');
});

test('an unexpected URL rewrite is stopped before any network call', async () => {
	const { root, g } = await fixture();
	git(root, 'config', 'url.ssh://git@example.invalid/.insteadOf', 'https://github.com/');
	await assert.rejects(g.refs(root, 'https://github.com/team/course.git'), /重写/);
});

test('local-only child has an independent copy of new pointer versions', async () => {
	const { root, g } = await fixture();
	const dir = folder(root, 'project');
	write(dir, 'draft.md', 'before');
	const first = await g.convert(await g.preview('project'));
	const [{ url: source }] = await g.modules(root, 'HEAD');
	const copy = path.resolve(root, source);
	write(dir, 'draft.md', 'after');
	git(dir, 'commit', '-am', 'update');
	const next = await g.head(dir);
	await g.keepLocalVersion('project', source, next);
	assert.equal(git(copy, 'show', first + ':draft.md'), 'before');
	assert.equal(git(copy, 'show', next + ':draft.md'), 'after');
});

test('same name edits invalidate a preview and an interrupted import can be retried', async () => {
	const { root, g } = await fixture();
	const dir = folder(root, 'chapter');
	write(dir, 'a.md', 'first');
	const before = await g.preview('chapter');
	write(dir, 'a.md', 'second');
	await assert.rejects(g.convert(before), /重新预览/);
	const run = g.run.bind(g);
	g.run = async (cwd, args, ...rest) => cwd === dir && args[0] === 'commit'
		? { ok: false, err: 'interrupted' } : run(cwd, args, ...rest);
	await assert.rejects(g.convert(await g.preview('chapter')), /interrupted/);
	assert.equal(git(dir, 'ls-files'), '');
	g.run = run;
	await g.convert(await g.preview('chapter'));
	assert.equal(git(dir, 'show', 'HEAD:a.md'), 'second');
});
