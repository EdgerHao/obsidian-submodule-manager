'use strict';

/*
 * Submodule Manager — 在 Obsidian 侧边栏管理 git 子仓库
 *
 * 纯本地插件：通过 child_process 调用 git，不依赖任何外部脚本 / Python / 绝对路径。
 * 仓库根从当前库路径自动探测（git rev-parse --show-toplevel 向上查找），
 * 因此任何人把这个插件装到"本身是 git 仓库且含 .gitmodules"的库里即可使用。
 *
 * 与 obsidian-git 插件的联动（可选，两者互不依赖）：
 *   - 监听其广播的 workspace 事件 obsidian-git:head-change / refs-changed / refreshed，
 *     在它 pull / commit 之后自动刷新本面板；
 *   - 本插件完成子仓库操作后，若 obsidian-git 在运行则尝试触发其刷新（guarded 调用）。
 */

const { Plugin, ItemView, Notice, PluginSettingTab, Setting } = require('obsidian');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const VIEW_TYPE = 'submodule-manager-view';
const STASH_TAG = 'ob-hide';

const DEFAULT_SETTINGS = {
	gitPath: 'git',
	recursiveInit: true,      // 初始化/恢复时递归初始化嵌套子仓库
	autoPopOnRestore: true,   // 恢复时自动还原隐藏前 stash 的改动
	autoRefreshOnGitEvents: true, // 监听 obsidian-git 事件自动刷新
};

/* ---------------- git 执行封装 ---------------- */

function runGit(bin, args, cwd) {
	return new Promise((resolve) => {
		execFile(
			bin,
			args,
			{ cwd, maxBuffer: 50 * 1024 * 1024, windowsHide: true, encoding: 'utf8', timeout: 0 },
			(err, stdout, stderr) => {
				resolve({
					ok: !err,
					out: (stdout || '').trim(),
					err: ((stderr || '') || (err ? String(err.message || err) : '')).trim(),
				});
			}
		);
	});
}

function countLines(text) {
	if (!text) return 0;
	return text.split('\n').filter((l) => l.trim().length > 0).length;
}

function shortSha(sha) {
	return sha ? sha.slice(0, 7) : '-';
}

/* 解析 `git submodule status --recursive` 输出
 * 行格式:  <flag><40位sha> <path> (<describe>)
 * flag: ' '=挂载且同步  '-'=未初始化/已摘除  '+'=指针漂移  'U'=合并冲突
 */
function parseStatus(out) {
	const rows = [];
	for (const rawLine of out.split('\n')) {
		const line = rawLine.replace(/\r$/, '');
		if (!line.trim()) continue;
		const m = line.match(/^([-+U ])([0-9a-f]{7,40}) (.+)$/);
		if (!m) continue;
		let p = m[3];
		let describe = '';
		const dm = p.match(/^(.*) \(([^()]*)\)$/);
		if (dm) {
			p = dm[1];
			describe = dm[2];
		}
		const flag = m[1];
		rows.push({
			flag,
			sha: m[2],
			path: p.trim(),
			describe,
			state: flag === '-' ? 'off' : flag === ' ' ? 'ok' : 'drift',
			branch: '',
			files: 0,
			dirty: 0,
			pinned: '',
		});
	}
	return rows;
}

function shortName(p) {
	const parts = p.split('/');
	return parts[parts.length - 1] || p;
}

/* ---------------- 设置页 ---------------- */

class SMSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('git 可执行文件路径')
			.setDesc('留空则使用 PATH 中的 git。与 obsidian-git 插件使用的 git 保持一致即可。')
			.addText((t) =>
				t.setValue(this.plugin.settings.gitPath).onChange(async (v) => {
					this.plugin.settings.gitPath = v.trim();
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('初始化时递归嵌套子仓库')
			.setDesc('对含嵌套子仓库（子仓库里再挂子仓库）的路径，初始化时一并递归拉取。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.recursiveInit).onChange(async (v) => {
					this.plugin.settings.recursiveInit = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('恢复时自动还原隐藏前的暂存')
			.setDesc('隐藏时有未提交改动会先自动 stash（标记 ob-hide）；恢复挂载后自动 stash pop 还原。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.autoPopOnRestore).onChange(async (v) => {
					this.plugin.settings.autoPopOnRestore = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName('obsidian-git 操作后自动刷新')
			.setDesc('监听 Git (obsidian-git) 插件的 head-change / refs-changed 事件，它 pull/commit 后本面板自动刷新。未安装该插件时无副作用。')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.autoRefreshOnGitEvents).onChange(async (v) => {
					this.plugin.settings.autoRefreshOnGitEvents = v;
					await this.plugin.saveSettings();
				})
			);
	}
}

/* ---------------- 侧边栏视图 ---------------- */

class SubmoduleManagerView extends ItemView {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.rows = [];
		this.repoRoot = null;
		this.error = null;
		this.loading = false;
		this.acting = null; // { op, path }
		this._debounceTimer = null;
	}

	getViewType() {
		return VIEW_TYPE;
	}
	getDisplayText() {
		return '子仓库管理';
	}
	getIcon() {
		return 'git-branch';
	}

	async onOpen() {
		this.contentEl.empty();
		this.contentEl.addClass('submodule-manager');
		await this.refresh();
	}

	/* obsidian-git 事件触发：防抖 + 忙碌时跳过 */
	softRefresh() {
		if (this.loading || this.acting) return;
		if (this._debounceTimer) clearTimeout(this._debounceTimer);
		this._debounceTimer = setTimeout(() => {
			this._debounceTimer = null;
			if (!this.loading && !this.acting) this.refresh();
		}, 1500);
	}

	async refresh() {
		this.loading = true;
		this.error = null;
		this.render();
		try {
			const root = await this.plugin.detectRepoRoot();
			this.repoRoot = root;
			if (!root) {
				this.error = '当前库不是 git 仓库（未找到 .git），无法管理子仓库。';
			} else if (!fs.existsSync(path.join(root, '.gitmodules'))) {
				this.error = `仓库根目录没有 .gitmodules（无子仓库）：${root}`;
			} else {
				const r = await this.plugin.git(['submodule', 'status', '--recursive']);
				if (!r.ok) {
					this.error = 'git submodule status 失败：' + (r.err || '').slice(0, 300);
				} else {
					this.rows = parseStatus(r.out);
					// 逐行补充明细（避免并发 git 风暴）
					for (const row of this.rows) {
						if (row.state === 'off') continue;
						const abs = path.join(root, row.path);
						const b = await this.plugin.git(['-C', abs, 'rev-parse', '--abbrev-ref', 'HEAD'], root);
						row.branch = b.ok ? b.out : '?';
						const d = await this.plugin.git(['-C', abs, 'status', '--porcelain', '-uall'], root);
						row.dirty = d.ok ? countLines(d.out) : 0;
						const f = await this.plugin.git(['-C', abs, 'ls-files'], root);
						row.files = f.ok ? countLines(f.out) : 0;
						if (row.state === 'drift') {
							const p = await this.plugin.git(['ls-files', '-s', '--', row.path], root);
							const cols = p.ok ? p.out.split(/\s+/) : [];
							row.pinned = cols[1] || '';
						}
					}
				}
			}
		} catch (e) {
			this.error = '刷新失败：' + String(e && e.message ? e.message : e);
		} finally {
			this.loading = false;
			this.render();
		}
	}

	render() {
		const el = this.contentEl;
		el.empty();
		if (this.loading) el.addClass('is-loading');
		else el.removeClass('is-loading');
		if (this.acting) el.addClass('is-acting');
		else el.removeClass('is-acting');

		/* 头部 */
		const header = el.createDiv({ cls: 'sm-header' });
		header.createDiv({ cls: 'sm-title', text: '子仓库管理' });
		const btnRefresh = header.createEl('button', { cls: 'clickable-icon sm-refresh' });
		btnRefresh.innerHTML = '&#8635;';
		btnRefresh.title = '刷新';
		btnRefresh.onclick = () => this.refresh();

		if (this.error) {
			el.createDiv({ cls: 'sm-empty', text: this.error });
			return;
		}
		if (this.repoRoot) {
			el.createDiv({ cls: 'sm-sub', text: this.repoRoot });
		}

		/* 汇总 + 工具条 */
		const mounted = this.rows.filter((r) => r.state !== 'off');
		const off = this.rows.filter((r) => r.state === 'off');
		const drift = this.rows.filter((r) => r.state === 'drift');
		el.createDiv({
			cls: 'sm-summary',
			text: `共 ${this.rows.length} 个：挂载 ${mounted.length} · 未初始化/已摘除 ${off.length} · 指针漂移 ${drift.length}`,
		});

		const toolbar = el.createDiv({ cls: 'sm-toolbar' });
		if (off.length > 1) {
			const bAll = toolbar.createEl('button', { text: '全部初始化', cls: 'mod-cta' });
			bAll.title = '依次初始化并拉取所有未初始化的子仓库';
			bAll.onclick = () => this.actAll(off, 'init');
		}

		if (this.acting) {
			el.createDiv({
				cls: 'sm-acting-bar',
				text: `正在执行：${this.actLabel(this.acting.op)} → ${this.acting.path}`,
			});
		}

		/* 行 */
		const list = el.createDiv({ cls: 'sm-list' });
		if (!this.rows.length && !this.loading) {
			list.createDiv({ cls: 'sm-empty', text: '没有读取到子仓库。' });
		}
		for (const r of this.rows) this.renderRow(list, r);
	}

	metaText(r) {
		const bits = [r.path];
		if (r.state !== 'off') {
			const branchLabel = r.branch === 'HEAD' ? (r.describe ? ' detached @ ' + r.describe : 'detached') : r.branch;
			bits.push(branchLabel || '-');
			bits.push(`${r.files} 文件`);
			bits.push(`${r.dirty} 未提交`);
			if (r.state === 'drift' && r.pinned) {
				bits.push(`本地 ${shortSha(r.sha)} ≠ 父库 ${shortSha(r.pinned)}`);
			}
		} else {
			bits.push(`父库记录 ${shortSha(r.sha)}，尚未拉取`);
		}
		return bits.join(' · ');
	}

	renderRow(container, r) {
		const row = container.createDiv({ cls: 'sm-row' + (r.state === 'off' ? ' is-off' : '') });
		const top = row.createDiv({ cls: 'sm-row-top' });
		top.createDiv({ cls: 'sm-name', text: shortName(r.path) });
		const chips = top.createDiv({ cls: 'sm-chips' });
		if (r.state === 'ok') chips.createSpan({ cls: 'sm-chip is-ok', text: '已挂载' });
		if (r.state === 'off') chips.createSpan({ cls: 'sm-chip is-off', text: '未初始化' });
		if (r.state === 'drift')
			chips.createSpan({
				cls: 'sm-chip is-drift',
				text: '指针漂移',
				attr: { title: '子模块 HEAD 与父库 index 记录的提交不一致（通常是子仓库新提交后未回写父库指针）' },
			});
		if (r.dirty > 0) chips.createSpan({ cls: 'sm-chip is-dirty', text: `未提交 ${r.dirty}` });

		row.createDiv({ cls: 'sm-meta', text: this.metaText(r) });

		const actions = row.createDiv({ cls: 'sm-actions' });
		if (r.state === 'off') {
			const b = actions.createEl('button', { text: '初始化并拉取', cls: 'mod-cta' });
			b.onclick = () => this.act(r, 'init');
		} else {
			const bPull = actions.createEl('button', { text: '拉取更新' });
			bPull.title = 'git pull --ff-only（在子仓库当前分支上快进）';
			bPull.onclick = () => this.act(r, 'pull');
			if (r.state === 'drift') {
				const bAlign = actions.createEl('button', { text: '对齐父库指针' });
				bAlign.title = '把子仓库工作区切回父库记录的提交（本地提交仍保留在分支上）';
				bAlign.onclick = () => this.act(r, 'align');
			}
			const bHide = actions.createEl('button', { text: '隐藏' });
			bHide.title = 'stash 未提交改动后 git submodule deinit，释放磁盘并停止索引';
			bHide.onclick = () => this.act(r, 'hide');
			const bOpen = actions.createEl('button', { text: '打开' });
			bOpen.title = '在系统文件管理器中打开该目录';
			bOpen.onclick = () => this.act(r, 'open');
		}
	}

	actLabel(op) {
		return { init: '初始化并拉取', pull: '拉取更新', align: '对齐父库指针', hide: '隐藏', open: '打开文件夹' }[op] || op;
	}

	noticeErr(prefix, r) {
		new Notice(`${prefix}失败：${(r.err || '未知错误').slice(0, 400)}`, 8000);
	}

	async actAll(rows, op) {
		for (const r of rows) {
			if (r.state === 'off') await this.act(r, op, true);
		}
		await this.refresh();
	}

	async act(r, op, silent = false) {
		if (this.acting) return;
		const root = this.repoRoot || (await this.plugin.detectRepoRoot());
		if (!root) {
			new Notice('未找到 git 仓库根，无法操作。');
			return;
		}
		const abs = path.join(root, r.path);
		const git = (args, cwd) => this.plugin.git(args, cwd || root);

		this.acting = { op, path: r.path };
		this.render();
		if (!silent) new Notice(`正在${this.actLabel(op)}：${shortName(r.path)}`);

		try {
			if (op === 'init') {
				// 恢复与初始化同一条命令：git submodule update --init [--recursive] -- <path>
				const args = ['submodule', 'update', '--init'];
				if (this.plugin.settings.recursiveInit) args.push('--recursive');
				args.push('--', r.path);
				const res = await git(args);
				if (!res.ok) return this.noticeErr('初始化', res);
				new Notice(`已初始化：${shortName(r.path)}`);

				// 恢复 stash（若隐藏前自动暂存过）
				if (this.plugin.settings.autoPopOnRestore) {
					const st = await git(['-C', abs, 'stash', 'list', '--format=%s']);
					if (st.ok && st.out.split('\n').some((l) => l.includes(STASH_TAG))) {
						const pop = await git(['-C', abs, 'stash', 'pop']);
						new Notice(
							pop.ok ? `已还原隐藏前暂存的改动：${shortName(r.path)}` : `暂存还原失败（改动仍在 stash 中，未丢失）：${pop.err.slice(0, 200)}`,
							6000
						);
					}
				}
			} else if (op === 'pull') {
				const res = await git(['-C', abs, 'pull', '--ff-only']);
				if (!res.ok) return this.noticeErr('拉取', res);
				new Notice(res.out.includes('Already up to date') ? `已是最新：${shortName(r.path)}` : `已拉取：${shortName(r.path)}`);
			} else if (op === 'align') {
				if (r.dirty > 0) {
					new Notice(`${shortName(r.path)} 有 ${r.dirty} 条未提交改动，请先提交或处理后再对齐（已中止，避免丢失）。`, 6000);
					return;
				}
				const res = await git(['submodule', 'update', '--', r.path]);
				if (!res.ok) return this.noticeErr('对齐', res);
				new Notice(`已对齐父库指针：${shortName(r.path)}`);
			} else if (op === 'hide') {
				if (r.dirty > 0) {
					const today = new Date().toISOString().slice(0, 10);
					const st = await git(['-C', abs, 'stash', 'push', '-u', '-m', `${STASH_TAG} ${today}`]);
					if (!st.ok) return this.noticeErr('暂存', st);
				}
				const res = await git(['submodule', 'deinit', '-f', '--', r.path]);
				if (!res.ok) return this.noticeErr('隐藏', res);
				try {
					if (fs.existsSync(abs) && fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
				} catch (e) { /* 空目录清理失败可忽略 */ }
				new Notice(`已隐藏：${shortName(r.path)}（重新初始化即可恢复）`);
			} else if (op === 'open') {
				if (!fs.existsSync(abs)) {
					new Notice('目录不存在（未初始化），先初始化再打开。');
					return;
				}
				const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
				spawn(cmd, [abs], { detached: true, stdio: 'ignore' }).unref();
			}
		} finally {
			this.acting = null;
		}

		await this.refresh();
		// 通知 obsidian-git（若在运行）尽快刷新其状态栏/源代码面板
		try {
			const og = this.app.plugins && this.app.plugins.plugins && this.app.plugins.plugins['obsidian-git'];
			if (og && typeof og.refresh === 'function') og.refresh();
		} catch (e) { /* 联动失败不影响主流程 */ }
	}
}

/* ---------------- 插件主体 ---------------- */

module.exports = class SubmoduleManagerPlugin extends Plugin {
	async onload() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) || {});
		this._repoRoot = null;

		this.registerView(VIEW_TYPE, (leaf) => new SubmoduleManagerView(leaf, this));

		this.addRibbonIcon('git-branch', '子仓库管理', () => this.activateView());

		this.addCommand({
			id: 'open-submodule-manager',
			name: '打开子仓库管理面板',
			callback: () => this.activateView(),
		});

		this.addSettingTab(new SMSettingTab(this.app, this));

		// 与 obsidian-git 联动：它广播的 workspace 事件到达时刷新视图
		const handler = () => {
			for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
				const v = leaf.view;
				if (v instanceof SubmoduleManagerView) v.softRefresh();
			}
		};
		this.registerEvent(this.app.workspace.on('obsidian-git:head-change', handler));
		this.registerEvent(this.app.workspace.on('obsidian-git:refs-changed', handler));
		this.registerEvent(this.app.workspace.on('obsidian-git:refreshed', handler));

		await this.saveSettings();
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async onunload() {
		// Obsidian 自动清理视图叶子，无需手动处理
	}

	async detectRepoRoot() {
		const vaultBase = this.app.vault.adapter.basePath;
		const r = await runGit(this.gitBinary(), ['rev-parse', '--show-toplevel'], vaultBase);
		if (r.ok && r.out) {
			this._repoRoot = r.out;
			return r.out;
		}
		return null;
	}

	gitBinary() {
		return this.settings.gitPath && this.settings.gitPath.trim() ? this.settings.gitPath.trim() : 'git';
	}

	git(args, cwd) {
		return runGit(this.gitBinary(), args, cwd || this._repoRoot || undefined);
	}

	async activateView() {
		const { workspace } = this.app;
		let [leaf] = workspace.getLeavesOfType(VIEW_TYPE);
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) {
				new Notice('无法创建侧边栏面板。');
				return;
			}
			await leaf.setViewState({ type: VIEW_TYPE, active: true });
		}
		workspace.revealLeaf(leaf);
	}
};
