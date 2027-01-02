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
const {
	humanSize,
	resultSize,
	globToRegExp,
	isExcludedRel,
	parseGlobs,
	buildMultipartParts,
	redactSecrets,
	encryptSecret,
	decryptSecret,
	parseReleaseTarget,
	makeAdapter,
	GiteaAdapter,
	GithubAdapter,
	classifyTags,
	suggestVersions,
	nextDateTag,
	dateStamp,
	validateTagName,
	swapVersionInName,
	uploadNameFor,
	checksumsFileName,
	buildChecksumsText,
	scanWorkspace,
	DOC_EXTS,
	fileExt,
	ReleaseGit,
} = require('../main').__internals;
Module._load = load;

// 所有提交、远端与配置都留在临时目录里，不碰用户真实环境。
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-release-')));
test.after(() => fs.rmSync(work, { recursive: true, force: true }));
Object.assign(process.env, {
	HOME: work,
	GIT_CONFIG_GLOBAL: path.join(work, 'global'),
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_TERMINAL_PROMPT: '0',
	LC_ALL: 'C',
});
fs.writeFileSync(
	path.join(work, 'global'),
	'[init]\n\tdefaultBranch = main\n[user]\n\tname = Example\n\temail = tester@example.invalid\n'
);

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
const gitRun = (dir) => (args) => {
	try {
		return { ok: true, out: execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }), err: '', code: 0 };
	} catch (e) {
		return { ok: false, out: '', err: String((e.stderr || '') || (e.message || e)), code: e.status };
	}
};
const write = (dir, name, data = 'hello') => {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), data);
};

/* ---------------- 纯函数：大小与命名 ---------------- */

test('humanSize / resultSize 输出人类可读大小', () => {
	assert.equal(humanSize(0), '0 B');
	assert.equal(humanSize(1023), '1023 B');
	assert.equal(humanSize(1024), '1.0 KB');
	assert.equal(humanSize(23.9 * 1024 * 1024), '23.9 MB');
	assert.equal(humanSize(84.8 * 1024 * 1024), '84.8 MB');
	assert.equal(humanSize(2.5 * 1024 * 1024 * 1024), '2.50 GB');
	assert.equal(resultSize(23.9 * 1024 * 1024), '23.9M');
	assert.equal(resultSize(4.84 * 1024 * 1024), '4.8M');
	assert.equal(resultSize(150 * 1024 * 1024), '150M');
});

test('uploadNameFor：上传名统一带版本号，已含版本号不重复', () => {
	assert.equal(uploadNameFor('论文.docx', 'v0.4.3', true), '论文-v0.4.3.docx');
	assert.equal(uploadNameFor('论文-v0.4.3.docx', 'v0.4.3', true), '论文-v0.4.3.docx');
	assert.equal(uploadNameFor('论文.docx', 'v0.4.3', false), '论文.docx');
	assert.equal(uploadNameFor('论文.docx', '', true), '论文.docx');
	assert.equal(uploadNameFor('LICENSE', 'v1.2.0', true), 'LICENSE-v1.2.0');
	assert.equal(uploadNameFor('审稿意见.v2.pdf', 'v0.2.0', true), '审稿意见.v2-v0.2.0.pdf');
});

test('swapVersionInName：旧版本号换新版本号，带不带 v 都试', () => {
	assert.equal(swapVersionInName('论文-v0.4.2.docx', 'v0.4.2', 'v0.4.3'), '论文-v0.4.3.docx');
	assert.equal(swapVersionInName('论文-0.4.2.docx', 'v0.4.2', 'v0.4.3'), '论文-0.4.3.docx');
	assert.equal(swapVersionInName('report.docx', 'v0.4.2', 'v0.4.3'), 'report.docx');
	assert.equal(swapVersionInName('thesis-20260101-1200.pdf', 'thesis-20260101-1200', 'thesis-20260102-0900'), 'thesis-20260102-0900.pdf');
	assert.equal(swapVersionInName('a.docx', '', 'v1'), 'a.docx');
});

test('checksums 文件名与内容（sha256sum -c 兼容）', () => {
	assert.equal(checksumsFileName('博士论文', 'v0.4.3'), '博士论文-checksums-v0.4.3.sha256');
	const text = buildChecksumsText([
		{ uploadName: 'b.pdf', sha256: 'aa02' },
		{ uploadName: 'a.docx', sha256: 'bb01' },
	]);
	assert.equal(text, 'bb01  a.docx\naa02  b.pdf\n');
});

test('globToRegExp / isExcludedRel / parseGlobs', () => {
	const rules = parseGlobs('~$*, *.pre.md');
	assert.equal(rules.length, 2);
	assert.ok(isExcludedRel('~$论文.docx', rules));
	assert.ok(isExcludedRel('导出/章节.pre.md', rules));
	assert.ok(!isExcludedRel('章节.md', rules));
	assert.ok(isExcludedRel('a/b/temp.log', parseGlobs('*.log')));
	assert.ok(!isExcludedRel('a/b/temp.log.bak', parseGlobs('*.log')));
	const star = globToRegExp('a*');
	assert.ok(star.test('abc'));
	assert.ok(star.test('x/abc')); // 匹配文件名（含目录路径的末段）
	assert.ok(!star.test('xa'));
	assert.ok(!star.test('ba'));
	assert.ok(globToRegExp('a*b').test('a-b'));
	assert.ok(globToRegExp('pre*.md').test('导出/pre-report.md'));
	assert.ok(!globToRegExp('pre*.md').test('导出/章节.pre.md')); // 前缀不匹配
	assert.ok(!globToRegExp('a/*').test('a/b/c')); // * 不跨目录段
});

test('fileExt 与 DOC_EXTS', () => {
	assert.equal(fileExt('a/b/论文.PDF'), 'pdf');
	assert.equal(fileExt('noext'), '');
	assert.equal(fileExt('.hidden'), '');
	for (const ext of ['pdf', 'docx', 'pptx', 'xlsx', 'md', 'zip', 'png']) assert.ok(DOC_EXTS.has(ext));
});

/* ---------------- 纯函数：multipart 与脱敏 ---------------- */

test('buildMultipartParts：边界帧完整，长度可预算', () => {
	const { boundary, head, tail } = buildMultipartParts('论文 v1.pdf');
	assert.ok(head.includes(`--${boundary}`));
	assert.ok(head.includes('name="attachment"'));
	assert.ok(head.includes('论文 v1.pdf'));
	const size = 12345;
	const total = Buffer.concat([head, Buffer.alloc(size), tail]).length;
	assert.equal(total, head.length + size + tail.length);
	const quoted = buildMultipartParts('we"ird\r\nname');
	assert.equal((quoted.head.toString().match(/"/g) || []).length, 4); // 只有 name= 与 filename= 的固定引号
	assert.ok(quoted.head.includes('we_ird__name'));
});

test('redactSecrets：错误文本中的令牌被抹掉', () => {
	const out = redactSecrets('POST https://git.example.org/api/v1 failed: token sk-abc123 invalid (Authorization: token sk-abc123)', [
		'sk-abc123',
	]);
	assert.ok(!out.includes('sk-abc123'));
	assert.ok(out.includes('***'));
	assert.equal(redactSecrets('plain', []), 'plain');
	assert.equal(redactSecrets(null, ['x']), '');
});

/* ---------------- 令牌加密：测试环境无 electron → 只回退会话 ---------------- */

test('encryptSecret/decryptSecret 在无 safeStorage 环境返回空', () => {
	assert.equal(encryptSecret('secret-token'), '');
	assert.equal(decryptSecret('aGVsbG8='), '');
	assert.equal(decryptSecret(''), '');
});

/* ---------------- 平台识别与适配层 ---------------- */

test('parseReleaseTarget：GitHub / Gitea（含子路径与端口）/ SSH 覆盖 / 非法地址', () => {
	const gh = parseReleaseTarget('https://github.com/EdgerHao/obsidian-submodule-manager.git', {});
	assert.equal(gh.kind, 'github');
	assert.equal(gh.apiBase, 'https://api.github.com');
	assert.equal(gh.owner, 'EdgerHao');
	assert.equal(gh.repo, 'obsidian-submodule-manager');

	const ghSsh = parseReleaseTarget('git@github.com:EdgerHao/repo.git', {});
	assert.equal(ghSsh.kind, 'github');

	const sub = parseReleaseTarget('https://git.example.org:3000/git/team/course.git', {});
	assert.equal(sub.kind, 'gitea');
	assert.equal(sub.siteRoot, 'https://git.example.org:3000/git');
	assert.equal(sub.apiBase, 'https://git.example.org:3000/git/api/v1');
	assert.equal(sub.owner, 'team');
	assert.equal(sub.repo, 'course');

	const flat = parseReleaseTarget('https://gitea.example.org/o/r.git', {});
	assert.equal(flat.siteRoot, 'https://gitea.example.org');
	assert.equal(flat.apiBase, 'https://gitea.example.org/api/v1');

	const ssh = parseReleaseTarget('ssh://git@git.example.org:2222/team/course.git', {
		'git.example.org': 'https://git.example.org:3000/git',
	});
	assert.equal(ssh.apiBase, 'https://git.example.org:3000/git/api/v1');
	assert.equal(ssh.derived, false);

	// 站点根优先级：显式修正 > 远端自动推导 > 设置默认值
	const byDefault = parseReleaseTarget('ssh://git@git.example.org:2222/team/course.git', {}, 'http://100.111.110.31:3000');
	assert.equal(byDefault.siteRoot, 'http://100.111.110.31:3000');
	assert.equal(byDefault.apiBase, 'http://100.111.110.31:3000/api/v1');
	const derivedWins = parseReleaseTarget('https://git.example.org:3000/git/team/course.git', {}, 'http://other.example.org');
	assert.equal(derivedWins.siteRoot, 'https://git.example.org:3000/git'); // http(s) 推导优先于默认
	const overrideWins = parseReleaseTarget('https://git.example.org:3000/git/team/course.git', { 'git.example.org:3000': 'https://fixed.example.org' }, 'http://other.example.org');
	assert.equal(overrideWins.siteRoot, 'https://fixed.example.org'); // 显式修正最高
	const sshNoFallback = parseReleaseTarget('ssh://git@git.example.org:2222/team/course.git', {});
	assert.equal(sshNoFallback.siteRoot, ''); // 无默认值时不产出 ssh:// 形态的伪站点根

	assert.equal(parseReleaseTarget('', {}), null);
	assert.equal(parseReleaseTarget('/local/path', {}), null);
	assert.equal(parseReleaseTarget('./.git/sm-sources/sm-abc.git', {}), null);
});

test('适配层：repoApi 与 compareUrl 构造、errText 脱敏', () => {
	const g = makeAdapter({ kind: 'gitea', apiBase: 'https://g.example.org/api/v1', webBase: 'https://g.example.org', owner: 'o', repo: 'r' }, 'tok123');
	assert.ok(g instanceof GiteaAdapter);
	assert.equal(g.repoApi('/releases'), 'https://g.example.org/api/v1/repos/o/r/releases');
	assert.equal(g.compareUrl('v0.4.2', 'v0.4.3'), 'https://g.example.org/o/r/compare/v0.4.2...v0.4.3');

	const h = makeAdapter({ kind: 'github', apiBase: 'https://api.github.com', webBase: 'https://github.com', owner: 'o', repo: 'r' }, 'ghp_xxx');
	assert.ok(h instanceof GithubAdapter);
	assert.equal(h.repoApi('/releases/tags/v1'), 'https://api.github.com/repos/o/r/releases/tags/v1');
	assert.equal(h.compareUrl('v1', 'v2'), 'https://github.com/o/r/compare/v1...v2');

	const err = g.errText({ json: { message: 'Bad credentials for tok123' }, text: '', err: '' });
	assert.ok(!err.includes('tok123'));
	assert.ok(err.includes('***'));
	assert.equal(g.headers({}).Authorization, 'token tok123');
	assert.ok(g.headers({})['User-Agent']);
});

/* ---------------- 版本（tag）逻辑 ---------------- */

test('classifyTags：识别语义版本 / 日期型 / 其他，并排序', () => {
	const c = classifyTags(['v0.4.2', '0.3.0', 'thesis-20260101-1200', 'jiafang-v0.1.0', 'v0.4.10', 'v0.4.2-clean']);
	assert.deepEqual(c.semver.map((s) => s.tag), ['0.3.0', 'v0.4.2', 'v0.4.2-clean', 'v0.4.10']);
	assert.equal(c.semver[1].v, true);
	assert.equal(c.semver[0].v, false);
	assert.deepEqual(c.dates.map((d) => d.tag), ['thesis-20260101-1200']);
	assert.deepEqual(c.others, ['jiafang-v0.1.0']);
});

test('suggestVersions：语义版本按同系列给 patch/minor/major，v 跟随仓库习惯', () => {
	const sug = suggestVersions(['v0.4.1', 'v0.4.2', 'v0.3.0'], new Date(2026, 0, 1, 9, 5), 'semver');
	assert.deepEqual(
		sug.suggestions.map((s) => s.value),
		['v0.4.3', 'v0.5.0', 'v1.0.0']
	);
	const bare = suggestVersions(['0.4.2'], new Date(2026, 0, 1, 9, 5), 'semver');
	assert.deepEqual(
		bare.suggestions.map((s) => s.value),
		['0.4.3', '0.5.0', '1.0.0']
	);
	const dateOnly = suggestVersions(['thesis-20260101-1200'], new Date(2026, 0, 1, 9, 5), 'date');
	assert.deepEqual(
		dateOnly.suggestions.map((s) => s.value),
		['thesis-20260101-0905']
	);
});

test('dateStamp / nextDateTag：撞名加 -rN', () => {
	assert.equal(dateStamp(new Date(2026, 0, 1, 9, 5)), '20260101-0905');
	assert.equal(nextDateTag(['a-20251231-2359'], 'a', new Date(2026, 0, 1, 9, 5)), 'a-20260101-0905');
	assert.equal(nextDateTag(['a-20260101-0905'], 'a', new Date(2026, 0, 1, 9, 5)), 'a-20260101-0905-r2');
	assert.equal(nextDateTag(['a-20260101-0905', 'a-20260101-0905-r2'], 'a', new Date(2026, 0, 1, 9, 5)), 'a-20260101-0905-r3');
});

test('validateTagName：git refname 合法性', () => {
	for (const ok of ['v0.4.3', '0.1.0', 'thesis-20260101-1200', 'kerogen-article-ch4-20261106-v0.2', 'a/b.c', 'release-1']) {
		assert.equal(validateTagName(ok), ok);
	}
	const bad = ['', ' ', 'a b', 'a..b', '-x', 'x.', 'x/', 'a@{b', 'x.lock', '@', 'a^', 'a~1', 'a:b', 'a?b', 'a*b', 'a[b', '/x', '.x'];
	for (const b of bad) assert.throws(() => validateTagName(b), undefined, `应拒绝：${JSON.stringify(b)}`);
});

/* ---------------- 工作区扫描（真实 git fixture） ---------------- */

test('scanWorkspace：跟踪 / 已修改 / 已暂存 / 未跟踪 / 已忽略 全部可见', async () => {
	const repo = path.join(work, 'scan');
	fs.mkdirSync(repo, { recursive: true });
	git(repo, 'init', '-b', 'main');
	write(repo, '.gitignore', 'secret/\n*.log\n');
	write(repo, 'a.md', 'v1');
	write(repo, 'docs/b.txt', 'b');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-m', 'init');
	write(repo, 'a.md', 'v2'); // 已修改
	write(repo, 'new.pdf', 'new'); // 未跟踪
	write(repo, 'secret/x.bin', 'x'); // 已忽略
	write(repo, 'debug.log', 'log'); // 已忽略
	write(repo, 'staged.docx', 's');
	git(repo, 'add', 'staged.docx'); // 已暂存
	const rows = await scanWorkspace(repo, gitRun(repo));
	const byPath = new Map(rows.map((r) => [r.path, r.status]));
	assert.equal(byPath.get('a.md'), 'modified');
	assert.equal(byPath.get('docs/b.txt'), 'clean');
	assert.equal(byPath.get('new.pdf'), 'untracked');
	assert.equal(byPath.get('secret/x.bin'), 'ignored');
	assert.equal(byPath.get('debug.log'), 'ignored');
	assert.equal(byPath.get('staged.docx'), 'staged');
	assert.ok(!rows.some((r) => r.path.includes('.git/')));
});

/* ---------------- ReleaseGit（真实 git fixture + 本地 bare 远端） ---------------- */

test('ReleaseGit：state / tag 生命周期 / 推送 / 提交列表', async () => {
	const repo = path.join(work, 'relgit');
	fs.mkdirSync(repo, { recursive: true });
	git(repo, 'init', '-b', 'main');
	write(repo, 'doc.md', 'v1');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-m', 'init');
	const rg = new ReleaseGit(gitRun(repo));

	const st1 = await rg.state();
	assert.equal(st1.branch, 'main');
	assert.equal(st1.sha.length, 40);
	assert.equal(st1.dirty, 0);
	assert.equal(st1.remoteName, '');
	assert.equal(st1.unpushedNote, '分支未设置上游');

	// 轻量 tag：创建 → 重复创建跳过 → 指向不同提交时报错
	await rg.createTag('v0.1.0', '', st1.sha);
	assert.ok((await rg.tagList('')).local.has('v0.1.0'));
	const again = await rg.createTag('v0.1.0', '', st1.sha);
	assert.equal(again.skipped, true);
	write(repo, 'doc.md', 'v2');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-m', 'change');
	const st2 = await rg.state();
	await assert.rejects(() => rg.createTag('v0.1.0', '', st2.sha), /指向不同提交/);

	// 附注 tag：对象类型为 tag，附注信息可读
	await rg.createTag('ann-v1', '附注说明', st2.sha);
	assert.equal(git(repo, 'for-each-ref', 'refs/tags/ann-v1', '--format=%(objecttype)'), 'tag');
	assert.ok(git(repo, 'tag', '-l', '--format=%(contents)', 'ann-v1').includes('附注说明'));

	// 推 tag 到本地 bare 远端并核对
	const bare = path.join(work, 'remote.git');
	fs.mkdirSync(bare, { recursive: true });
	git(bare, 'init', '--bare');
	git(repo, 'remote', 'add', 'origin', bare);
	git(repo, 'push', '-u', 'origin', 'main');
	await rg.pushTag('origin', 'v0.1.0');
	await rg.pushTag('origin', 'ann-v1');
	const remote = (await rg.tagList('origin')).remote;
	assert.ok(remote.has('v0.1.0'));
	assert.ok(remote.has('ann-v1'));

	// state：推送后 0 未推送；新提交后 1；取消跟踪后提示
	let st = await rg.state();
	assert.equal(st.unpushed, 0);
	assert.equal(st.remoteName, 'origin');
	write(repo, 'doc.md', 'v3');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-m', 'more');
	st = await rg.state();
	assert.equal(st.unpushed, 1);
	git(repo, 'branch', '--unset-upstream');
	st = await rg.state();
	assert.equal(st.unpushedNote, '分支未设置上游');
	git(repo, 'push', '-u', 'origin', 'main');

	// 提交列表：旧 tag..HEAD 与无旧 tag 两条路径
	const lines = await rg.commitsSince('v0.1.0');
	assert.equal(lines.length, 2);
	assert.ok(lines[0].includes('more'));
	const recent = await rg.commitsSince('');
	assert.equal(recent.length, 3);

	// 删除 tag：本地 + 远端
	await rg.deleteTagLocal('ann-v1');
	assert.ok(!(await rg.tagList('')).local.has('ann-v1'));
	assert.equal(await rg.deleteTagRemote('origin', 'ann-v1'), true);
	assert.ok(!(await rg.tagList('origin')).remote.has('ann-v1'));
});
