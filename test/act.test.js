'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');

/* ---------------- 轻量 Obsidian DOM / Modal / Notice 桩 ---------------- */

class MockElement {
	constructor(tag, opts = {}) {
		this.tag = tag;
		this.classes = new Set();
		this.children = [];
		this.dataset = {};
		this.style = {};
		this.attrs = {};
		this.listeners = new Map();
		this._text = '';
		this.value = '';
		this.disabled = false;
		this.onclick = null;
		if (opts.cls) String(opts.cls).split(/\s+/).filter(Boolean).forEach((c) => this.classes.add(c));
		if (opts.text !== undefined) this._text = String(opts.text);
		if (opts.value !== undefined) this.value = String(opts.value);
		if (opts.attr) Object.assign(this.attrs, opts.attr);
	}
	empty() { this.children = []; }
	focus() {}
	select() {}
	addClass(...names) { names.flatMap((n) => String(n).split(/\s+/)).filter(Boolean).forEach((c) => this.classes.add(c)); }
	removeClass(...names) { names.flatMap((n) => String(n).split(/\s+/)).filter(Boolean).forEach((c) => this.classes.delete(c)); }
	hasClass(name) { return this.classes.has(name); }
	setText(t) { this._text = String(t); }
	get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
	createEl(tag, opts = {}) {
		const el = new MockElement(tag, opts);
		this.children.push(el);
		// 与浏览器 DOM 一致：<select> 首个 <option> 自动成为当前选中值
		if (this.tag === 'select' && tag === 'option' && !this.value) {
			this.value = opts.value !== undefined ? String(opts.value) : String(opts.text || '');
		}
		return el;
	}
	createDiv(opts = {}) { return this.createEl('div', opts); }
	createSpan(opts = {}) { return this.createEl('span', opts); }
	addEventListener(evt, fn) {
		if (!this.listeners.has(evt)) this.listeners.set(evt, []);
		this.listeners.get(evt).push(fn);
	}
	dispatch(evt, payload = {}) {
		for (const fn of this.listeners.get(evt) || []) fn(payload);
	}
	querySelectorAll(sel) {
		const wantClasses = sel.split('.').filter(Boolean);
		const out = [];
		const walk = (node) => {
			for (const ch of node.children) {
				if (wantClasses.every((c) => ch.classes.has(c))) out.push(ch);
				walk(ch);
			}
		};
		walk(this);
		return out;
	}
	querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const notices = [];
const openModals = [];

class MockNotice {
	constructor(msg, timeout) {
		this.msg = msg;
		this.timeout = timeout;
		notices.push({ msg, timeout });
	}
}

class MockModal {
	constructor(app) {
		this.app = app;
		this.titleEl = new MockElement('div');
		this.contentEl = new MockElement('div');
		this.isOpen = false;
	}
	open() {
		this.isOpen = true;
		openModals.push(this);
		if (typeof this.onOpen === 'function') this.onOpen();
	}
	close() {
		if (!this.isOpen) return;
		this.isOpen = false;
		const idx = openModals.indexOf(this);
		if (idx >= 0) openModals.splice(idx, 1);
		if (typeof this.onClose === 'function') this.onClose();
	}
}

class MockItemView {
	constructor(leaf) {
		this.leaf = leaf;
		this.app = leaf.app;
		this.contentEl = new MockElement('div');
	}
}

class MockPlugin {
	constructor(app, manifest) {
		this.app = app;
		this.manifest = manifest;
	}
}

const origLoad = Module._load;
Module._load = function (name, ...rest) {
	if (name === 'obsidian') {
		return {
			Plugin: MockPlugin,
			ItemView: MockItemView,
			Notice: MockNotice,
			PluginSettingTab: class {},
			Setting: class {},
			Modal: MockModal,
			Menu: class { addItem() {} showAtMouseEvent() {} },
			MarkdownRenderer: { renderMarkdown: async () => {} },
		};
	}
	return origLoad.call(this, name, ...rest);
};

const {
	ActionModal,
	ConfirmModal,
	CommitModal,
	PointerModal,
	BranchPickModal,
	SetupGit,
	SubmoduleManagerView,
} = require('../main').__internals;
Module._load = origLoad;

/* ---------------- 隔离临时 Git 夹具 ---------------- */

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-act-')));
test.after(() => fs.rmSync(work, { recursive: true, force: true }));

Object.assign(process.env, {
	HOME: work,
	GIT_CONFIG_GLOBAL: path.join(work, 'global'),
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_TERMINAL_PROMPT: '0',
	LC_ALL: 'C',
	GIT_ALLOW_PROTOCOL: 'file:ssh',
});
fs.writeFileSync(
	path.join(work, 'global'),
	'[init]\n\tdefaultBranch = main\n[user]\n\tname = Example\n\temail = tester@example.invalid\n'
);

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
const gitAsync = (dir, args) => new Promise((resolve) => {
	const { execFile } = require('node:child_process');
	execFile('git', args, { cwd: dir, encoding: 'utf8' }, (err, stdout, stderr) => {
		resolve({
			ok: !err,
			code: err ? err.code : 0,
			out: (stdout || '').replace(/\r?\n$/, ''),
			err: (stderr || (err ? err.message : '')).trim(),
		});
	});
});

function mkdir(base, rel) {
	const dir = path.join(base, rel);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}
function write(dir, rel, content = 'hello') {
	const full = path.join(dir, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
	return full;
}

/** 创建带单个子仓库和 bare 远端的测试宝库 */
async function createVaultFixture(name, { pushSub = true, addUpstream = true } = {}) {
	const root = fs.mkdtempSync(path.join(work, `vault-${name}-`));
	const remoteSub = path.join(work, `remote-${name}-${path.basename(root)}.git`);
	git(work, 'init', '--bare', '-b', 'main', remoteSub);

	const g = new SetupGit('git', root);
	await g.initParent({ name: 'Example', email: 'tester@example.invalid' });

	const rel = 'sub';
	const dir = mkdir(root, rel);
	write(dir, 'note.md', 'v1');
	const sha1 = await g.convert(await g.preview(rel));

	// 配置子仓库远端并推送（可选）
	git(dir, 'remote', 'add', 'origin', remoteSub);
	if (pushSub) {
		git(dir, 'push', '-u', 'origin', 'main');
		if (!addUpstream) git(dir, 'branch', '--unset-upstream');
	}
	// 将父库里的本机来源改为远端地址，便于测试 updateptr / purge
	const mods = await g.modules(root, 'HEAD');
	git(root, 'config', '-f', '.gitmodules', `submodule.${mods[0].name}.url`, remoteSub);
	git(root, 'add', '.gitmodules');
	git(root, 'commit', '-m', 'use remote url');

	return { root, dir, rel, remoteSub, sha1, g };
}

/** 构造绑定真实 Git 与模拟 DOM 的 SubmoduleManagerView */
function createView(root, opts = {}) {
	let ogRefreshCount = 0;
	const ogPlugin = opts.withObsidianGit === false ? null : { refresh: () => { ogRefreshCount++; } };
	const app = {
		vault: { adapter: { basePath: root } },
		plugins: { plugins: ogPlugin ? { 'obsidian-git': ogPlugin } : {} },
		workspace: { getLeavesOfType: () => [] },
	};
	const settings = {
		gitPath: 'git',
		recursiveInit: true,
		autoPopOnRestore: true,
		autoRefreshOnGitEvents: true,
		openWith: { finder: true, orca: false },
		orcaCliPath: opts.orcaCliPath || '',
		customOpeners: '',
		release: { history: {} },
	};
	const plugin = {
		app,
		manifest: { id: 'submodule-manager' },
		settings,
		setupBusy: false,
		setup: () => new SetupGit('git', root),
		gitBinary: () => 'git',
		git: opts.gitOverride || ((args, cwd) => gitAsync(cwd || root, args)),
		detectRepoRoot: async () => root,
	};
	const view = new SubmoduleManagerView({ app }, plugin);
	view.repoRoot = root;
	view.rootModules = opts.rootModules || [{ name: 'sub', path: 'sub', url: opts.moduleUrl || 'https://example.invalid/team/sub.git' }];

	let refreshCount = 0;
	const origReadPanel = view.readPanel.bind(view);
	if (opts.fastRefresh !== false) {
		// 轻量刷新：真实执行 submodule status + branch + dirty + pinned，避免每个用例跑冗余探测
		view.readPanel = async function () {
			refreshCount++;
			this.loading = true;
			this.error = null;
			this.render();
			try {
				const st = await this.plugin.git(['submodule', 'status', '--recursive'], root);
				this.rows = st.ok ? require('../main').__internals.parseStatus(st.out) : [];
				for (const row of this.rows) {
					if (row.state === 'off') {
						row.offKind = 'remote';
						continue;
					}
					const abs = path.join(root, row.path);
					const b = await this.plugin.git(['-C', abs, 'rev-parse', '--abbrev-ref', 'HEAD'], root);
					row.branch = b.ok ? b.out : '?';
					const d = await this.plugin.git(['-C', abs, 'status', '--porcelain', '-uall'], root);
					row.dirty = d.ok ? d.out.split(/\r?\n/).filter(Boolean).length : 0;
					const f = await this.plugin.git(['-C', abs, 'ls-files'], root);
					row.files = f.ok ? f.out.split(/\r?\n/).filter(Boolean).length : 0;
					if (row.state === 'drift') {
						const p = await this.plugin.git(['ls-files', '-s', '--', row.path], root);
						row.pinned = p.ok ? (p.out.split(/\s+/)[1] || '') : '';
					}
				}
			} finally {
				this.loading = false;
				this.render();
			}
		};
	} else {
		view.readPanel = async function () {
			refreshCount++;
			return origReadPanel();
		};
	}

	return {
		view,
		getRefreshCount: () => refreshCount,
		getOgRefreshCount: () => ogRefreshCount,
	};
}

function findButtonByText(container, text) {
	const stack = [...container.children];
	while (stack.length) {
		const el = stack.shift();
		if (el.tag === 'button' && el._text === text) return el;
		stack.push(...el.children);
	}
	return null;
}

/** 断言面板已清除 acting 状态（横条消失、is-acting 类移除），可在 refresh 完成前即时验证 */
function assertActingCleared(view, label = '') {
	const prefix = label ? `[${label}] ` : '';
	assert.equal(view.acting, null, `${prefix}view.acting 应复位为 null`);
	assert.equal(view.contentEl.hasClass('is-acting'), false, `${prefix}不应残留 is-acting 类`);
	assert.equal(view.contentEl.querySelector('.sm-acting-bar'), null, `${prefix}不应残留 .sm-acting-bar 横条`);
}

/** 断言面板已完全恢复空闲状态：无横条、无 is-acting 类、loading=false、刷新按钮可用 */
function assertIdlePanel(view, label = '') {
	assertActingCleared(view, label);
	const prefix = label ? `[${label}] ` : '';
	assert.equal(view.loading, false, `${prefix}view.loading 应为 false`);
	const btnRefresh = view.contentEl.querySelector('.sm-refresh');
	assert.ok(btnRefresh, `${prefix}应渲染刷新按钮`);
	assert.equal(btnRefresh.disabled, false, `${prefix}刷新按钮应恢复可用`);
}

test.beforeEach(() => {
	openModals.length = 0;
	notices.length = 0;
});

const flush = () => new Promise((r) => setImmediate(r));
async function waitIdle(view) {
	for (let i = 0; i < 80 && (view.acting || view.loading || view.refreshing); i++) {
		await new Promise((r) => setTimeout(r, 15));
	}
	await flush();
}

/* ---------------- 1. Modal 基类与四个对话框生命周期 ---------------- */

test('ActionModal 四个弹窗：取消按钮 / 直接 close / 确认 / 防重入 / 同步抛错兜底', () => {
	const makeContent = () => new MockElement('div');

	// ConfirmModal：点取消 → onCancel 恰好一次，onOk 不触发
	let okCount = 0;
	let cancelCount = 0;
	const cm1 = new ConfirmModal({}, '标题', '内容', () => { okCount++; }, '确认', () => { cancelCount++; });
	cm1.contentEl = makeContent();
	cm1.open();
	findButtonByText(cm1.contentEl, '取消').onclick();
	assert.equal(okCount, 0);
	assert.equal(cancelCount, 1);
	cm1.close(); // 二次 close 不重复触发
	assert.equal(cancelCount, 1);

	// ConfirmModal：直接 close（模拟 Esc / 遮罩点击 / ×）→ onCancel 触发一次
	let escCancel = 0;
	const cm2 = new ConfirmModal({}, '标题', '内容', () => {}, '确认', () => { escCancel++; });
	cm2.contentEl = makeContent();
	cm2.open();
	cm2.close();
	assert.equal(escCancel, 1);

	// ConfirmModal：点确认 → 先标 settled 再 close，onCancel 不触发；重复点击被忽略
	let okCount2 = 0;
	let cancelCount2 = 0;
	const cm3 = new ConfirmModal({}, '标题', '内容', () => { okCount2++; }, '仍然更新', () => { cancelCount2++; });
	cm3.contentEl = makeContent();
	cm3.open();
	const okBtn = findButtonByText(cm3.contentEl, '仍然更新');
	okBtn.onclick();
	okBtn.onclick(); // 双击保护
	cm3.close();
	assert.equal(okCount2, 1);
	assert.equal(cancelCount2, 0);

	// ConfirmModal：onOk 同步抛错时仍调用 onCancel 兜底
	let cancelOnThrow = 0;
	const cm4 = new ConfirmModal({}, '标题', '内容', () => { throw new Error('boom'); }, '确认', () => { cancelOnThrow++; });
	cm4.contentEl = makeContent();
	cm4.open();
	assert.throws(() => findButtonByText(cm4.contentEl, '确认').onclick(), /boom/);
	assert.equal(cancelOnThrow, 1);

	// CommitModal：空备注禁点，输入后提交并屏蔽 onCancel
	let submittedMsg = '';
	let commitCancelled = 0;
	const commitModal = new CommitModal({}, 'sub', 2, (m) => { submittedMsg = m; }, () => { commitCancelled++; });
	commitModal.contentEl = makeContent();
	commitModal.open();
	const ta = commitModal.contentEl.querySelector('.sm-commit-msg');
	const submitBtn = findButtonByText(commitModal.contentEl, '提交');
	assert.equal(submitBtn.disabled, true);
	submitBtn.onclick();
	assert.equal(submittedMsg, '');
	ta.value = '  feat: test commit  ';
	ta.dispatch('input');
	assert.equal(submitBtn.disabled, false);
	submitBtn.onclick();
	submitBtn.onclick();
	assert.equal(submittedMsg, 'feat: test commit');
	assert.equal(commitCancelled, 0);
	commitModal.close();

	// PointerModal：允许留空提交（仅暂存），且取消走 onCancel
	let ptrMsg = 'unset';
	const ptrModal = new PointerModal({}, 'sub', 'a'.repeat(40), 'b'.repeat(40), 0, '默认说明', (m) => { ptrMsg = m; }, () => {});
	ptrModal.contentEl = makeContent();
	ptrModal.open();
	ptrModal.contentEl.querySelector('.sm-commit-msg').value = '   ';
	findButtonByText(ptrModal.contentEl, '确认更新').onclick();
	assert.equal(ptrMsg, '');
	ptrModal.close();

	// BranchPickModal：选择后提交并屏蔽 onCancel
	let picked = '';
	let branchCancelled = 0;
	const bpModal = new BranchPickModal({}, 'sub', ['main', 'dev'], (b) => { picked = b; }, () => { branchCancelled++; });
	bpModal.contentEl = makeContent();
	bpModal.open();
	findButtonByText(bpModal.contentEl, '切回分支').onclick();
	assert.equal(picked, 'main');
	assert.equal(branchCancelled, 0);
	bpModal.close();

	openModals.length = 0;
	notices.length = 0;
});

/* ---------------- 2. Issue #22 主场景：更新父库指针弹窗取消与确认 ---------------- */

test('updateptr：PointerModal 点取消 / Esc 关闭后，横条消失、按钮恢复、面板刷新', async () => {
	const { root, dir, rel } = await createVaultFixture('updateptr-cancel', { pushSub: true });
	// 产生新提交并推送，使父库指针漂移但无「未推送」警告（直接弹 PointerModal）
	write(dir, 'note.md', 'v2');
	git(dir, 'commit', '-am', 'v2');
	git(dir, 'push');

	const { view, getRefreshCount, getOgRefreshCount } = createView(root);
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);
	assert.equal(row.state, 'drift');

	const refreshesBefore = getRefreshCount();
	const ogBefore = getOgRefreshCount();

	// 方式 1：点「取消」按钮
	await view.act(row, 'updateptr');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof PointerModal);
	assert.ok(view.acting, '弹窗打开期间应维持 acting 防止并发');
	assert.ok(view.contentEl.querySelector('.sm-acting-bar'), '弹窗打开期间应显示横条');

	findButtonByText(openModals[0].contentEl, '取消').onclick();
	// 点取消后同步立即复位状态并重绘清掉横条，不等 refresh 完成
	assertActingCleared(view, 'updateptr 点取消即时态');
	await waitIdle(view);

	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'updateptr 点取消');
	assert.equal(getRefreshCount(), refreshesBefore + 1, '取消后应刷新面板');
	assert.equal(getOgRefreshCount(), ogBefore, '取消未改 git，不应多余触发 obsidian-git 刷新');

	// 方式 2：直接关闭弹窗（模拟按 Esc / 点 × / 点遮罩）
	await view.act(row, 'updateptr');
	assert.equal(openModals.length, 1);
	openModals[0].close();
	assertActingCleared(view, 'updateptr Esc/× 即时态');
	await waitIdle(view);

	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'updateptr Esc/× 关闭');
	assert.equal(getRefreshCount(), refreshesBefore + 2, 'Esc/× 关闭后应刷新面板');
});

test('updateptr 未推送二次确认：首弹窗取消 / 首弹窗确认→次弹窗取消 / 次弹窗确认失败均自动恢复', async () => {
	const { root, dir, rel } = await createVaultFixture('updateptr-unpushed', { pushSub: true });
	// 产生本地新提交但不推送 → 先弹 ConfirmModal（「子仓库提交尚未推送」）
	write(dir, 'note.md', 'v2-unpushed');
	git(dir, 'commit', '-am', 'v2 unpushed');

	const { view, getRefreshCount } = createView(root);
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);
	assert.equal(row.state, 'drift');

	// A. 首弹窗（ConfirmModal）点「取消」
	let refreshesBefore = getRefreshCount();
	await view.act(row, 'updateptr');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof ConfirmModal);
	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await waitIdle(view);
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, '未推送确认框点取消');
	assert.equal(getRefreshCount(), refreshesBefore + 1);

	// B. 首弹窗点「仍然更新」→ 进入 PointerModal → 点「取消」
	refreshesBefore = getRefreshCount();
	await view.act(row, 'updateptr');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof ConfirmModal);
	findButtonByText(openModals[0].contentEl, '仍然更新').onclick();
	await flush();
	assert.equal(openModals.length, 1, '确认警告后应无缝切到 PointerModal，不提前取消');
	assert.ok(openModals[0] instanceof PointerModal);
	assert.ok(view.acting && view.acting.op === 'updateptr', '切到次弹窗时 acting 保持有效');

	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await waitIdle(view);
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, '二次确认后 PointerModal 点取消');
	assert.equal(getRefreshCount(), refreshesBefore + 1);

	// C. 首弹窗确认 → PointerModal 确认，但 git add 失败（回调内提前 return）→ 仍必须恢复并刷新
	refreshesBefore = getRefreshCount();
	const origGit = view.plugin.git;
	view.plugin.git = async (args, cwd) => {
		if (args.includes('add')) return { ok: false, out: '', err: 'simulated add failure' };
		return origGit(args, cwd);
	};
	await view.act(row, 'updateptr');
	findButtonByText(openModals[0].contentEl, '仍然更新').onclick();
	await flush();
	findButtonByText(openModals[0].contentEl, '确认更新').onclick();
	await waitIdle(view);
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'PointerModal 暂存失败早退');
	assert.equal(getRefreshCount(), refreshesBefore + 1, '回调内失败早退也必须刷新恢复 UI');

	// D. 恢复正常 git，再次更新指针成功 → 父库指针实际前进到新提交，面板空闲且无漂移
	view.plugin.git = origGit;
	const newSha = git(dir, 'rev-parse', 'HEAD');
	await view.act(row, 'updateptr');
	assert.equal(openModals.length, 1);
	findButtonByText(openModals[0].contentEl, '仍然更新').onclick();
	await flush();
	assert.equal(openModals.length, 1);
	findButtonByText(openModals[0].contentEl, '确认更新').onclick();
	await waitIdle(view);
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'updateptr 成功完成');
	const pinnedAfter = git(root, 'ls-tree', 'HEAD', '--', rel);
	assert.ok(pinnedAfter.includes(newSha), '父库 HEAD 应已更新到子仓库最新提交');
	assert.equal(view.rows.find((r) => r.path === rel).state, 'ok', '刷新后状态应从 drift 变为 ok');
});

/* ---------------- 3. 其他弹窗取消与回调失败：commit / checkoutbranch / purge / orca ---------------- */

test('commit：CommitModal 取消、回调失败早退、校验早退均自动恢复', async () => {
	const { root, dir, rel } = await createVaultFixture('commit-modal', { pushSub: true });
	write(dir, 'note.md', 'dirty-1');

	const { view, getRefreshCount } = createView(root);
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);

	// 取消 CommitModal
	let before = getRefreshCount();
	await view.act(row, 'commit');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof CommitModal);
	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'CommitModal 取消');
	assert.equal(getRefreshCount(), before + 1);

	// 确认 CommitModal，但 git commit 失败（回调内早退）
	before = getRefreshCount();
	const origGit = view.plugin.git;
	view.plugin.git = async (args, cwd) => {
		if (args.includes('commit')) return { ok: false, out: '', err: 'missing user.name' };
		return origGit(args, cwd);
	};
	await view.act(row, 'commit');
	const ta = openModals[0].contentEl.querySelector('.sm-commit-msg');
	ta.value = 'test msg';
	ta.dispatch('input');
	findButtonByText(openModals[0].contentEl, '提交').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'CommitModal 提交失败早退');
	assert.equal(getRefreshCount(), before + 1);

	// 恢复后真实提交成功
	view.plugin.git = origGit;
	await view.act(row, 'commit');
	const ta2 = openModals[0].contentEl.querySelector('.sm-commit-msg');
	ta2.value = 'real commit';
	ta2.dispatch('input');
	findButtonByText(openModals[0].contentEl, '提交').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'CommitModal 成功提交');
	assert.equal(view.rows.find((r) => r.path === rel).dirty, 0);

	// 校验早退：没有可提交的改动
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'commit');
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'commit 无改动早退');
	assert.equal(getRefreshCount(), before + 1);
});

test('checkoutbranch：多分支弹窗取消、切分支失败早退、单分支自动切回不重复刷新', async () => {
	const { root, dir, rel } = await createVaultFixture('checkout-modal', { pushSub: true });
	// 先切 detached HEAD 再建两个本地分支，确保 reflog 里的旧分支名已不存在，从而走多分支弹窗
	git(dir, 'checkout', '--detach', 'HEAD');
	git(dir, 'branch', 'b1');
	git(dir, 'branch', 'b2');
	git(dir, 'branch', '-D', 'main');

	const { view, getRefreshCount, getOgRefreshCount } = createView(root);
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);
	assert.equal(row.branch, 'HEAD');

	// 多本地分支 → BranchPickModal 点取消
	let before = getRefreshCount();
	await view.act(row, 'checkoutbranch');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof BranchPickModal);
	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'BranchPickModal 取消');
	assert.equal(getRefreshCount(), before + 1);

	// 多分支弹窗选择非首个分支（b2）→ 真正切过去，且只刷新一次
	before = getRefreshCount();
	let ogBefore = getOgRefreshCount();
	await view.act(row, 'checkoutbranch');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof BranchPickModal);
	const sel = openModals[0].contentEl.querySelector('.sm-branch-select');
	sel.value = 'b2';
	findButtonByText(openModals[0].contentEl, '切回分支').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'BranchPickModal 选择 b2 成功');
	assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b2');
	assert.equal(getRefreshCount(), before + 1);
	assert.equal(getOgRefreshCount(), ogBefore + 1);

	// 切回 detached HEAD 再测单分支自动切回
	git(dir, 'checkout', '--detach', 'HEAD');
	await view.refresh();
	const detachedRow = view.rows.find((r) => r.path === rel);

	// 自动选中单分支但 git checkout 失败（doCheckout 内早退）
	before = getRefreshCount();
	const origGit = view.plugin.git;
	view.plugin.git = async (args, cwd) => {
		if (args.includes('for-each-ref') && args.some((a) => a.includes('refs/heads'))) {
			return { ok: true, out: 'b1', err: '' };
		}
		if (args.includes('checkout')) return { ok: false, out: '', err: 'checkout blocked' };
		return origGit(args, cwd);
	};
	await view.act(detachedRow, 'checkoutbranch');
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'doCheckout 失败早退');
	assert.equal(getRefreshCount(), before + 1);

	// 自动选中单分支且成功 → 只刷新一次、通知 obsidian-git 一次
	view.plugin.git = origGit;
	before = getRefreshCount();
	ogBefore = getOgRefreshCount();
	await view.act(detachedRow, 'checkoutbranch');
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'checkoutbranch 成功');
	assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b2');
	assert.equal(getRefreshCount(), before + 1, 'doCheckout 与 act 不应重复触发两次 refresh');
	assert.equal(getOgRefreshCount(), ogBefore + 1, 'obsidian-git 只应通知一次');

	// 无本地分支、多远端分支 → BranchPickModal 点取消
	git(dir, 'checkout', '--detach', 'HEAD');
	git(dir, 'branch', '-D', 'b1');
	git(dir, 'branch', '-D', 'b2');
	git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	git(dir, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
	await view.refresh();
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'checkoutbranch');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof BranchPickModal);
	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await waitIdle(view);
	assertIdlePanel(view, '远端多分支 BranchPickModal 取消');
	assert.equal(getRefreshCount(), before + 1);
});

test('purge：ConfirmModal 取消、回调 deinit 失败、安全检查早退均自动恢复', async () => {
	const { root, dir, rel, remoteSub } = await createVaultFixture('purge-modal', { pushSub: true });
	const { view, getRefreshCount } = createView(root, { moduleUrl: remoteSub });
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);

	// A. 通过安全检查弹出 ConfirmModal → 点取消
	let before = getRefreshCount();
	await view.act(row, 'purge');
	assert.equal(openModals.length, 1);
	assert.ok(openModals[0] instanceof ConfirmModal);
	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'purge 确认框取消');
	assert.equal(getRefreshCount(), before + 1);
	assert.ok(fs.existsSync(dir), '取消后工作区应保留完好');

	// B. 确认深度移除，但 deinit 失败早退
	before = getRefreshCount();
	const origGit = view.plugin.git;
	view.plugin.git = async (args, cwd) => {
		if (args.includes('deinit')) return { ok: false, out: '', err: 'deinit failed' };
		return origGit(args, cwd);
	};
	await view.act(row, 'purge');
	findButtonByText(openModals[0].contentEl, '确认深度移除').onclick();
	await waitIdle(view);
	assertIdlePanel(view, 'purge 回调 deinit 失败早退');
	assert.equal(getRefreshCount(), before + 1);

	// C. 安全检查早退（有未提交改动）
	view.plugin.git = origGit;
	write(dir, 'note.md', 'dirty-blocks-purge');
	await view.refresh();
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'purge');
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'purge 未提交早退');
	assert.equal(getRefreshCount(), before + 1);
});

test('openwith:orca：未注册目录确认框取消与确认均自动恢复面板', async () => {
	const { root, rel } = await createVaultFixture('orca-modal', { pushSub: true });
	// 构造一个临时假 orca 脚本：首次 open 返回 selector_not_found；收到 repo add 后记录标记并让下次 open 成功
	const stateFile = path.join(work, `orca-state-${path.basename(root)}.txt`);
	const fakeOrca = write(work, `fake-orca-${path.basename(root)}.sh`, [
		'#!/bin/sh',
		`STATE="${stateFile}"`,
		'if [ "$1" = "open" ]; then',
		'  if [ -f "$STATE" ]; then',
		'    echo \'{"ok":true,"result":{"label":"sub"}}\'',
		'    exit 0',
		'  fi',
		'  echo \'{"ok":false,"error":{"code":"selector_not_found","message":"not found"}}\'',
		'  exit 1',
		'fi',
		'if [ "$1" = "repo" ] && [ "$2" = "add" ]; then',
		'  echo registered > "$STATE"',
		'  echo \'{"ok":true}\'',
		'  exit 0',
		'fi',
		'exit 1',
	].join('\n'));
	fs.chmodSync(fakeOrca, 0o700);

	const { view, getRefreshCount } = createView(root, { orcaCliPath: fakeOrca });
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);

	// 点取消
	let before = getRefreshCount();
	let p1Done = false;
	const p1 = view.act(row, 'openwith:orca').finally(() => { p1Done = true; });
	for (let i = 0; i < 200 && !openModals.length && !p1Done; i++) await new Promise((r) => setTimeout(r, 15));
	assert.equal(openModals.length, 1, `应弹出 Orca 注册确认框，notices=${JSON.stringify(notices)} acting=${JSON.stringify(view.acting)}`);
	assert.ok(openModals[0] instanceof ConfirmModal);
	assert.ok(view.acting && view.acting.op === 'openwith:orca', '等待确认期间 acting 应保持有效');
	findButtonByText(openModals[0].contentEl, '取消').onclick();
	await p1;
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'Orca 确认框取消');
	assert.equal(getRefreshCount(), before + 1);
	assert.equal(fs.existsSync(stateFile), false, '取消后不应注册 repo');

	// 点「注册并打开」
	before = getRefreshCount();
	let p2Done = false;
	const p2 = view.act(row, 'openwith:orca').finally(() => { p2Done = true; });
	for (let i = 0; i < 200 && !openModals.length && !p2Done; i++) await new Promise((r) => setTimeout(r, 15));
	assert.equal(openModals.length, 1);
	findButtonByText(openModals[0].contentEl, '注册并打开').onclick();
	await p2;
	assert.equal(openModals.length, 0);
	assertIdlePanel(view, 'Orca 确认并打开');
	assert.equal(getRefreshCount(), before + 1);
	assert.equal(fs.existsSync(stateFile), true, '确认后应执行 repo add 并打开');
});

/* ---------------- 4. act() 内各类提前 return 与异常兜底 ---------------- */

test('act() 内校验早退与异常路径均立即清掉横条并恢复空闲', async () => {
	const { root, dir, rel } = await createVaultFixture('early-returns', { pushSub: true });
	const { view, getRefreshCount } = createView(root);
	await view.refresh();
	const row = view.rows.find((r) => r.path === rel);

	// 1. updateptr：父库指针已是最新
	let before = getRefreshCount();
	await view.act(row, 'updateptr');
	assertIdlePanel(view, 'updateptr 已是最新');
	assert.equal(getRefreshCount(), before + 1);

	// 2. updateptr：detached HEAD 拒绝
	write(dir, 'note.md', 'drift-1');
	git(dir, 'commit', '-am', 'drift 1');
	git(dir, 'checkout', '--detach', 'HEAD');
	await view.refresh();
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'updateptr');
	assertIdlePanel(view, 'updateptr detached HEAD');
	assert.equal(getRefreshCount(), before + 1);

	// 3. commit：detached HEAD 拒绝
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'commit');
	assertIdlePanel(view, 'commit detached HEAD');
	assert.equal(getRefreshCount(), before + 1);
	git(dir, 'checkout', 'main');

	// 4. align：有未提交改动拒绝
	write(dir, 'note.md', 'dirty-align');
	await view.refresh();
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'align');
	assertIdlePanel(view, 'align dirty 早退');
	assert.equal(getRefreshCount(), before + 1);

	// 5. hide：存在被忽略文件拒绝
	write(dir, '.gitignore', '*.tmp\n');
	git(dir, 'add', '.gitignore');
	git(dir, 'commit', '-m', 'ignore tmp');
	write(dir, 'secret.tmp', 'do not lose');
	await view.refresh();
	before = getRefreshCount();
	await view.act(view.rows.find((r) => r.path === rel), 'hide');
	assertIdlePanel(view, 'hide 有忽略文件早退');
	assert.equal(getRefreshCount(), before + 1);

	// 6. open：目录不存在早退
	before = getRefreshCount();
	await view.act({ ...row, path: 'nonexistent-sub', state: 'ok' }, 'open');
	assertIdlePanel(view, 'open 目录不存在早退');
	assert.equal(getRefreshCount(), before + 1);

	// 7. 异常抛出：仍必须复位 acting、清横条、刷新，再把异常抛出去
	before = getRefreshCount();
	const origGit = view.plugin.git;
	view.plugin.git = async () => { throw new Error('unexpected crash'); };
	await assert.rejects(() => view.act(view.rows.find((r) => r.path === rel), 'pull'), /unexpected crash/);
	view.plugin.git = origGit;
	assertIdlePanel(view, '异常抛出兜底');
	assert.equal(getRefreshCount(), before + 1);

	// 8. 弹窗 open() 同步抛错：handOff 尚未置位，finally 兜底复位并刷新
	write(dir, 'note.md', 'dirty-for-open-throw');
	await view.refresh();
	const commitRow = view.rows.find((r) => r.path === rel);
	before = getRefreshCount();
	const origCommitOpen = CommitModal.prototype.open;
	CommitModal.prototype.open = function () { throw new Error('modal open failed'); };
	try {
		await assert.rejects(() => view.act(commitRow, 'commit'), /modal open failed/);
	} finally {
		CommitModal.prototype.open = origCommitOpen;
	}
	assertIdlePanel(view, 'modal.open 同步抛错兜底');
	assert.equal(getRefreshCount(), before + 1);

	// 9. 二次弹窗交接时次弹窗 open() 同步抛错：ConfirmModal.confirm 兜底调用 onCancel 复位
	write(dir, 'note.md', 'drift-for-step2-throw');
	git(dir, 'commit', '-am', 'drift for step2 throw');
	await view.refresh();
	const driftRow = view.rows.find((r) => r.path === rel);
	before = getRefreshCount();
	const origPointerOpen = PointerModal.prototype.open;
	PointerModal.prototype.open = function () { throw new Error('pointer modal open failed'); };
	try {
		await view.act(driftRow, 'updateptr');
		assert.equal(openModals.length, 1);
		assert.ok(openModals[0] instanceof ConfirmModal);
		assert.throws(() => findButtonByText(openModals[0].contentEl, '仍然更新').onclick(), /pointer modal open failed/);
	} finally {
		PointerModal.prototype.open = origPointerOpen;
	}
	await waitIdle(view);
	assertIdlePanel(view, '二次弹窗打开失败兜底');
	assert.equal(getRefreshCount(), before + 1);
});
