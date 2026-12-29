'use strict';

/*
 * Submodule Manager — 在 Obsidian 侧边栏管理 git 子仓库
 *
 * 纯本地插件：通过 child_process 调用 git，不依赖任何外部脚本 / Python / 绝对路径。
 * 可在宝库根初始化本机仓库、原地关联成果目录并引导首次推送。
 *
 * 与 obsidian-git 插件的联动（可选，两者互不依赖）：
 *   - 监听其广播的 workspace 事件 obsidian-git:head-change / refs-changed / refreshed，
 *     在它 pull / commit 之后自动刷新本面板；
 *   - 本插件完成子仓库操作后，若 obsidian-git 在运行则尝试触发其刷新（guarded 调用）。
 */

const { Plugin, ItemView, Notice, PluginSettingTab, Setting, Modal, Menu } = require('obsidian');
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
	openWith: {
		finder: true,  // 系统文件管理器（原「打开」行为）
		vscode: true,  // VS Code（探测到 /Applications 才显示）
		cursor: true,  // Cursor（同上）
		warp: false,   // Warp 终端（可选，非 Git 工具，默认关）
		orca: true,    // Orca（CLI 适配器）
	},
	orcaCliPath: '',          // orca 可执行文件路径；留空按常见安装位置探测
	customOpeners: '',        // 自定义打开命令，每行：显示名|可执行文件|参数1|参数2|…（{path} 占位）
};

/* 「打开」按钮支持的外部应用定义。
 * macApp 应用走 `open -a <应用名> <目录>`（LaunchServices，不依赖 GUI 进程 PATH）；
 * probe 用于探测是否安装（缺失时菜单自动隐藏）；orca 走专用 CLI 适配器。 */
const OPEN_APPS = {
	finder: { label: '文件管理器' },
	vscode: { label: 'VS Code', macApp: 'Visual Studio Code', probe: '/Applications/Visual Studio Code.app' },
	cursor: { label: 'Cursor', macApp: 'Cursor', probe: '/Applications/Cursor.app' },
	warp: { label: 'Warp', macApp: 'Warp', probe: '/Applications/Warp.app' },
	orca: { label: 'Orca' },
};

/* ---------------- git 执行封装 ---------------- */

function runGit(bin, args, cwd, options = {}) {
	return new Promise((resolve) => {
		execFile(
			bin,
			args,
			{ cwd, maxBuffer: 50 * 1024 * 1024, windowsHide: true, encoding: 'utf8', timeout: 0, ...options },
			(err, stdout, stderr) => {
				resolve({
					ok: !err,
					code: err ? err.code : 0,
					out: (stdout || '').replace(/\r?\n$/, ''),
					err: redactGit(stderr || (err ? err.message : '')).trim(),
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
			webUrl: '',
		});
	}
	return rows;
}

function shortName(p) {
	const parts = p.split('/');
	return parts[parts.length - 1] || p;
}

/* 把各种 git remote URL 规范化为可在浏览器打开的仓库网页地址。
 * 支持：git@host:user/repo.git、ssh://git@host[:port]/user/repo.git、
 *       git://host/...、https://user:token@host/... 等；
 * 本地路径 / file:// / 无法识别为网页地址时返回 ''（不渲染链接）。 */
function normalizeRepoUrl(raw) {
	if (!raw) return '';
	let s = String(raw).trim();
	if (!s || /[?#]/.test(s)) return '';
	if (/^file:\/\//i.test(s)) return '';
	// 本地绝对/相对路径（含 Windows 盘符），不是远程仓库
	if (/^(\/|~|\.\.?\/|[A-Za-z]:[\\/])/.test(s)) return '';

	let host = '';
	let pathPart = '';
	let scheme = 'https';

	// scp-like: [user@]host:path（排除 URL 协议形式）
	const scp = s.match(/^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/);
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && scp) {
		host = scp[1];
		pathPart = scp[2];
	} else {
		try {
			const u = new URL(s);
			if (u.protocol === 'ssh:' || u.protocol === 'git:') scheme = 'https';
			else if (u.protocol === 'http:') scheme = 'http';
			else if (u.protocol === 'https:') scheme = 'https';
			else return '';
			host = u.host;
			pathPart = u.pathname;
		} catch (e) {
			return '';
		}
	}

	pathPart = pathPart.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
	if (!host || !pathPart) return '';
	return `${scheme}://${host}/${pathPart}`;
}

/* 在系统默认浏览器打开外部链接（Obsidian 桌面端优先 Electron shell） */
function openInBrowser(url) {
	if (!url) return;
	try {
		const electron = require('electron');
		if (electron && electron.shell && typeof electron.shell.openExternal === 'function') {
			electron.shell.openExternal(url);
			return;
		}
	} catch (e) { /* 回退 window.open */ }
	try {
		window.open(url, '_blank');
	} catch (e) { /* 打开失败静默 */ }
}

/* 通用外部命令执行器（execFile 参数数组，不经过 shell；与 runGit 同构但可设超时） */
function runProcess(bin, args, timeoutMs) {
	return new Promise((resolve) => {
		execFile(
			bin,
			args,
			{ timeout: timeoutMs || 15000, maxBuffer: 10 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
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

/* 解析自定义打开命令（customOpeners 设置）。
 * 每行一条，竖线分段：显示名|可执行文件|参数1|参数2|…
 * 参数里的 {path} 由调用方替换为子仓库绝对路径；整个命令用参数数组 spawn，
 * 不经过 shell，因此路径含中文/空格无需引号转义。 */
function parseCustomOpeners(text) {
	const out = [];
	if (!text) return out;
	for (const rawLine of String(text).split('\n')) {
		const t = rawLine.trim();
		if (!t || t.startsWith('#')) continue;
		const parts = t.split('|').map((s) => s.trim()).filter((s) => s.length > 0);
		if (parts.length < 2) continue; // 至少要有 显示名|可执行文件
		out.push({ name: parts[0], cmd: parts[1], args: parts.slice(2), index: out.length });
	}
	return out;
}

/* 解析根仓库 .gitmodules，建立 name ↔ path 映射
 * （.git/modules 的目录名用的是 section name，可能与 path 不同：
 *   如 name=phd-ch2 而 path=4-成果/博士论文/第二章-…）
 */
function parseDotGitmodules(text) {
	const clean = text.replace(/^﻿/, '');
	const list = [];
	let cur = null;
	for (const raw of clean.split('\n')) {
		const line = raw.replace(/\r$/, '').trim();
		const sm = line.match(/^\[submodule "(.+)"\]$/);
		if (sm) {
			cur = { name: sm[1], path: '', url: '' };
			list.push(cur);
			continue;
		}
		if (!cur) continue;
		const kv = line.match(/^(path|url)\s*=\s*(.*)$/);
		if (kv) cur[kv[1]] = kv[2].trim();
	}
	return list.filter((m) => m.path);
}

/* 递归收集 .git/modules 下所有子仓库 git 数据目录（含嵌套层级） */
function findGitDirs(modulesRoot) {
	const out = [];
	const SKIP = new Set(['objects', 'refs', 'logs', 'hooks', 'info', 'branches']);
	const walk = (dir) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (e) {
			return;
		}
		for (const ent of entries) {
			if (!ent.isDirectory() || SKIP.has(ent.name)) continue;
			const sub = path.join(dir, ent.name);
			if (fs.existsSync(path.join(sub, 'HEAD')) && fs.existsSync(path.join(sub, 'config'))) {
				out.push(sub);
				walk(path.join(sub, 'modules')); // 嵌套子仓库的 gitdir 挂在其 modules/ 下
				continue;
			}
			walk(sub);
		}
	};
	walk(modulesRoot);
	return out;
}

/* 定位某个子仓库路径对应的 git 数据目录（.git/modules 下）。
 * 三级策略：
 *  ① 挂载态：gitdir config 里的 core.worktree 是权威指向；
 *  ② deinit 会删掉 core.worktree → 退回 .git/modules/<name>（name 来自根 .gitmodules）；
 *  ③ 嵌套子仓库：从父 gitdir 的对象库读 HEAD:.gitmodules blob，取得子级 name 逐级下钻。 */
function gitdirForPath(repoRoot, smPath, rootModules, gitBin) {
	const bin = gitBin || 'git';
	// ①
	const abs = path.resolve(repoRoot, smPath);
	for (const gd of findGitDirs(path.join(repoRoot, '.git', 'modules'))) {
		try {
			const cfg = fs.readFileSync(path.join(gd, 'config'), 'utf8');
			const m = cfg.match(/worktree\s*=\s*(.+)/);
			if (!m) continue;
			if (path.resolve(gd, m[1].trim()) === abs) return gd;
		} catch (e) {
			/* 忽略无法解析的 config */
		}
	}
	// ②
	const mods = rootModules || [];
	const top = mods
		.filter((m) => smPath === m.path || smPath.startsWith(m.path + '/'))
		.sort((a, b) => b.path.length - a.path.length)[0];
	if (!top) return null;
	let gd = path.join(repoRoot, '.git', 'modules', ...top.name.split('/'));
	if (!fs.existsSync(path.join(gd, 'HEAD'))) return null;
	if (smPath === top.path) return gd;
	// ③
	let rest = smPath.slice(top.path.length + 1);
	while (rest) {
		let blob = '';
		try {
			blob = require('child_process')
				.execFileSync(bin, ['--git-dir', gd, 'show', 'HEAD:.gitmodules'], { encoding: 'utf8' })
				.toString();
		} catch (e) {
			return null; // 父仓库对象库里没有 .gitmodules，无法继续下钻
		}
		const child = parseDotGitmodules(blob).find((m) => rest === m.path || rest.startsWith(m.path + '/'));
		if (!child) return null;
		gd = path.join(gd, 'modules', ...child.name.split('/'));
		if (!fs.existsSync(path.join(gd, 'HEAD'))) return null;
		rest = rest === child.path ? '' : rest.slice(child.path.length + 1);
	}
	return gd;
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

		/* ---- 外部打开方式（「打开」按钮菜单）---- */
		containerEl.createEl('h4', { text: '外部打开方式' });

		const owToggle = (key, name, desc) => {
			new Setting(containerEl)
				.setName(name)
				.setDesc(desc)
				.addToggle((t) =>
					t.setValue(!!(this.plugin.settings.openWith || {})[key]).onChange(async (v) => {
						this.plugin.settings.openWith[key] = v;
						await this.plugin.saveSettings();
					})
				);
		};
		owToggle('finder', '菜单显示「文件管理器」', '原「打开」按钮行为：macOS 访达 / Windows 资源管理器 / Linux xdg-open。');
		owToggle('vscode', 'VS Code', 'macOS 通过 open -a "Visual Studio Code" 打开子仓库目录；未检测到应用安装时菜单自动隐藏。');
		owToggle('cursor', 'Cursor', 'macOS 通过 open -a Cursor 打开子仓库目录；未检测到应用安装时菜单自动隐藏。');
		owToggle('warp', 'Warp 终端（可选）', '终端应用而非 Git 工具，open -a Warp 在该目录开新终端；默认关闭。');
		owToggle('orca', 'Orca（CLI 适配器）', '已注册的项目直接新窗口打开；未注册时先确认再 orca repo add 注册并打开。未找到 orca CLI 时菜单自动隐藏。');

		new Setting(containerEl)
			.setName('orca 可执行文件路径')
			.setDesc('留空按 /usr/local/bin/orca、/opt/homebrew/bin/orca 顺序探测。')
			.addText((t) =>
				t.setPlaceholder('/usr/local/bin/orca')
					.setValue(this.plugin.settings.orcaCliPath || '')
					.onChange(async (v) => {
						this.plugin.settings.orcaCliPath = v.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('自定义打开命令')
			.setDesc(
				'每行一条，竖线分段：显示名|可执行文件|参数1|参数2|…，参数里的 {path} 会替换为子仓库绝对路径。' +
					'整个命令用参数数组直接 spawn（不经过 shell），中文/空格路径无需引号转义；可执行文件请填绝对路径（Obsidian 的 PATH 很精简，别依赖 code、orca 等裸命令）。' +
					'以 # 开头的行忽略。示例：Code CLI|/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code|{path}'
			)
			.addTextArea((t) => {
				t.setPlaceholder('# 显示名|可执行文件|参数…\nFork|/Applications/Fork.app/Contents/MacOS/Fork|{path}');
				t.setValue(this.plugin.settings.customOpeners || '');
				t.onChange(async (v) => {
					this.plugin.settings.customOpeners = v;
					await this.plugin.saveSettings();
				});
				t.inputEl.rows = 4;
				t.inputEl.style.width = '100%';
			});
	}
}

/* ---------------- 确认对话框（Obsidian 原生 Modal） ---------------- */

class ConfirmModal extends Modal {
	constructor(app, title, body, onOk, okLabel) {
		super(app);
		this.titleText = title;
		this.bodyText = body;
		this.onOk = onOk;
		this.okLabel = okLabel || '确认';
	}

	onOpen() {
		this.titleEl.setText(this.titleText);
		this.contentEl.addClass('sm-confirm');
		const p = this.contentEl.createEl('p', { text: this.bodyText });
		p.style.whiteSpace = 'pre-wrap';
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '取消' }).onclick = () => this.close();
		btns
			.createEl('button', { text: this.okLabel, cls: 'mod-warning' })
			.onclick = () => {
				this.close();
				this.onOk();
			};
	}
}

/* ---------------- 提交备注输入框（必填，空备注禁止提交） ---------------- */

class CommitModal extends Modal {
	constructor(app, name, dirty, onSubmit) {
		super(app);
		this.name = name;         // 子仓库短名（标题用）
		this.dirty = dirty;       // 未提交改动条数
		this.onSubmit = onSubmit; // (message) => void
	}

	onOpen() {
		this.titleEl.setText(`提交子仓库：${this.name}`);
		this.contentEl.addClass('sm-commit');
		this.contentEl.createEl('p', {
			text: `将执行 git add -A（含未跟踪与已删除文件）后提交这 ${this.dirty} 条改动。请输入 commit 备注（必填）：`,
		});
		const ta = this.contentEl.createEl('textarea', { cls: 'sm-commit-msg' });
		ta.placeholder = '输入 commit 备注…（Ctrl/⌘ + Enter 直接提交）';
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '取消' }).onclick = () => this.close();
		const btnOk = btns.createEl('button', { text: '提交', cls: 'mod-cta' });
		btnOk.disabled = true;
		btnOk.onclick = () => {
			const msg = ta.value.trim();
			if (!msg) return;
			this.close();
			this.onSubmit(msg);
		};
		ta.addEventListener('input', () => {
			btnOk.disabled = !ta.value.trim();
		});
		ta.addEventListener('keydown', (evt) => {
			if ((evt.ctrlKey || evt.metaKey) && evt.key === 'Enter' && ta.value.trim()) btnOk.onclick();
		});
		setTimeout(() => ta.focus(), 50);
	}
}

/* ---------------- 父库指针更新弹窗（说明可留空=只暂存） ---------------- */

class PointerModal extends Modal {
	constructor(app, name, oldSha, newSha, dirty, initial, onSubmit) {
		super(app);
		this.name = name;         // 子仓库短名
		this.oldSha = oldSha;     // 父库记录的旧指针
		this.newSha = newSha;     // 子仓库当前 HEAD
		this.dirty = dirty;       // 子仓库未提交改动条数（仅提示）
		this.initial = initial;   // 默认父库 commit 说明
		this.onSubmit = onSubmit; // (message | '') => void
	}

	onOpen() {
		this.titleEl.setText(`更新父库指针：${this.name}`);
		this.contentEl.addClass('sm-commit');
		this.contentEl.createEl('p', {
			text: `父库记录的指针将从 ${shortSha(this.oldSha)} 前进到子仓库当前提交 ${shortSha(this.newSha)}。`,
		});
		if (this.dirty > 0) {
			this.contentEl.createEl('p', {
				cls: 'sm-pointer-warn',
				text: `注意：该子仓库还有 ${this.dirty} 条未提交改动，不会被包含在本次指针更新中。`,
			});
		}
		this.contentEl.createEl('p', {
			text: '填写提交说明 = 在父库暂存该指针并提交（仅包含这个子仓库指针）；留空 = 只在父库暂存（git add），不创建父库 commit。',
		});
		const ta = this.contentEl.createEl('textarea', { cls: 'sm-commit-msg' });
		ta.value = this.initial;
		ta.placeholder = '输入父库 commit 说明（留空则只暂存，Ctrl/⌘ + Enter 直接确认）';
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '取消' }).onclick = () => this.close();
		const btnOk = btns.createEl('button', { text: '确认更新', cls: 'mod-cta' });
		btnOk.onclick = () => {
			const msg = ta.value.trim();
			this.close();
			this.onSubmit(msg);
		};
		ta.addEventListener('keydown', (evt) => {
			if ((evt.ctrlKey || evt.metaKey) && evt.key === 'Enter') btnOk.onclick();
		});
		setTimeout(() => {
			ta.focus();
			ta.select();
		}, 50);
	}
}

/* ---------------- 分支选择弹窗（detached HEAD 恢复时多分支挑选） ---------------- */

class BranchPickModal extends Modal {
	constructor(app, name, branches, onPick) {
		super(app);
		this.name = name;         // 子仓库短名
		this.branches = branches; // 可选分支名列表
		this.onPick = onPick;     // (branch) => void
	}

	onOpen() {
		this.titleEl.setText(`切回分支：${this.name}`);
		this.contentEl.addClass('sm-commit');
		this.contentEl.createEl('p', {
			text: '该子仓库处于 detached HEAD（分离头指针），请选择要切回的分支：',
		});
		const sel = this.contentEl.createEl('select', { cls: 'sm-branch-select' });
		for (const b of this.branches) sel.createEl('option', { text: b, value: b });
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '取消' }).onclick = () => this.close();
		btns.createEl('button', { text: '切回分支', cls: 'mod-cta' }).onclick = () => {
			const v = sel.value;
			if (!v) return;
			this.close();
			this.onPick(v);
		};
	}
}

/* ---------------- 建仓与远端向导：Git 操作 ---------------- */

function redactGit(s) {
	return String(s || '').replace(/((?:https?|ssh):\/\/)[^\s/]*@/gi, '$1***@')
		.replace(/([?&](?:token|access_token|password)=)[^&\s]+/gi, '$1***')
		.replace(/\b(?:github_pat_|gh[pousr]_)[\w-]+/g, '***')
		.replace(/(authorization:\s*(?:basic|bearer)\s+)\S+/gi, '$1***');
}
function ensure(ok, msg) {
	if (!ok) throw new Error(msg);
}
const splitZero = (s) => s.split('\0').filter(Boolean);
const splitLines = (s) => s.split(/\r?\n/).filter(Boolean);
const setupIgnore = ['.DS_Store', '.env', '.env.*', '*.pem', '*.key', '.obsidian/', '.trash/'];
const isLocalSource = (url) => /^\.\/\.git\/sm-sources\/sm-[a-f0-9]+\.git$/.test(url);
const statMaybe = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

function validateFolder(base, rel) {
	const parts = rel.split('/');
	ensure(rel && !/^[/-]|[\\:\x00-\x1f"]/.test(rel) && rel.trim() === rel &&
		parts.every((s) => s && s !== '.' && s !== '..' && !/^\.git$/i.test(s)),
		'请选择宝库内的普通子目录，不能选择根目录、Git 数据目录或越界路径。');
	let dir = base;
	for (const p of parts) {
		dir = path.join(dir, p);
		ensure(statMaybe(dir)?.isDirectory(), '请选择真实目录，不支持符号链接。');
	}
	ensure(!path.relative(fs.realpathSync(base), fs.realpathSync(dir)).startsWith('..'), '目录超出宝库范围。');
	return dir;
}

async function checkTree(dir, top = true) {
	for (const file of await fs.promises.readdir(dir, { withFileTypes: true })) {
		if (file.name.toLowerCase() === '.git') {
			ensure(top, '目录内已有嵌套仓库，请选择其他文件夹。');
		} else if (file.isDirectory()) await checkTree(path.join(dir, file.name), false);
	}
}

function addExcludes(dir, ignored = []) {
	const info = path.join(dir, '.git', 'info');
	fs.mkdirSync(info, { recursive: true });
	const dest = path.join(info, 'exclude');
	ensure(statMaybe(info).isDirectory() && (!statMaybe(dest) || statMaybe(dest).isFile()), '忽略规则路径异常。');
	const extra = ignored.map((file) => '/' + file.replace(/[\\*?[\] ]/g, '\\$&'));
	fs.appendFileSync(dest, '\n# Submodule Manager\n' + [...setupIgnore, ...extra].join('\n') + '\n');
}

function gitFailure(r) {
	const msg = r.err || '';
	if (/authentication|permission denied|could not read (username|password)|403|401|access denied/i.test(msg))
		return '认证失败或没有权限。请重新授权，检查账号、凭据和写入权限。';
	if (/non-fast-forward|fetch first|protected branch|remote rejected|pre-receive/i.test(msg))
		return '远端拒绝了推送。请查看远端提交或分支保护规则，或另选空仓库。';
	if (/certificate|ssl|timed out|resolve host|connect to|unreachable|network|host key/i.test(msg))
		return '无法连接。请核对地址、内网或 VPN、证书及 SSH 主机指纹。';
	return '操作未完成。请检查仓库地址、账号权限及网络连接后重试。';
}

class SetupGit {
	constructor(bin, base) {
		this.bin = bin;
		this.base = fs.realpathSync(base);
	}
	run(dir, args, env = {}, timeout = 0) {
		return runGit(this.bin, ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], dir,
			{ env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env }, timeout });
	}
	async read(dir, args, env) {
		const r = await this.run(dir, args, env);
		ensure(r.ok, 'Git ' + args[0] + ' 失败。' + redactGit(r.err).slice(0, 300));
		return r.out;
	}
	async optional(dir, args) {
		const r = await this.run(dir, args);
		ensure(r.ok || r.code === 1, '无法读取 ' + args[0] + '，请检查仓库。');
		return r.ok ? r.out : '';
	}
	async location() {
		if (!(await this.run(this.base, ['--version'])).ok)
			return { kind: 'missing', message: '未能运行 Git。请安装 Git 或检查可执行文件路径。' };
		const r = await this.run(this.base, ['rev-parse', '--show-toplevel']);
		if (!r.ok) {
			if (/not a git repository/i.test(r.err) && !statMaybe(path.join(this.base, '.git')))
				return { kind: 'plain', message: '当前宝库还没有启用 Git，可以先在本机建立版本记录。' };
			throw new Error('Git 无法读取当前宝库。请检查目录权限和已有 Git 配置。');
		}
		const root = fs.realpathSync(r.out);
		if (root !== this.base) return { kind: 'outer', message: '已停止操作。宝库位于上层仓库中，请打开实际仓库根目录或使用独立宝库。\n' + root };
		return { kind: 'repo', root };
	}
	async root(dir) {
		const actual = await this.read(dir, ['rev-parse', '--show-toplevel']);
		ensure(fs.realpathSync(actual) === fs.realpathSync(dir), '仓库位置已变，请刷新后重试。');
	}
	head(dir) {
		return this.optional(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	}
	async identity(dir) {
		const name = await this.optional(dir, ['config', '--get', 'user.name']);
		const email = await this.optional(dir, ['config', '--get', 'user.email']);
		return name && email ? { name, email } : null;
	}
	async setIdentity(dir, who) {
		if (await this.identity(dir)) return;
		ensure(who && who.name.trim() && who.email.includes('@') && !/[\r\n<>]/.test(who.name + who.email),
			'请填写提交姓名和邮箱。');
		await this.read(dir, ['config', '--local', 'user.name', who.name.trim()]);
		await this.read(dir, ['config', '--local', 'user.email', who.email.trim()]);
	}
	async initParent(who, msg) {
		const state = await this.location();
		ensure(['plain', 'repo'].includes(state.kind), state.message);
		if (state.kind === 'plain') {
			await this.read(this.base, ['init']);
			addExcludes(this.base);
		}
		await this.root(this.base);
		await this.setIdentity(this.base, who);
		if (!(await this.head(this.base)))
			await this.read(this.base, ['commit', '--only', '--allow-empty', '-m', msg || '初始化宝库']);
	}

	async cleanParent(dir, rel) {
		await this.root(dir);
		const parentHead = await this.head(dir);
		ensure(parentHead, '请先创建父库首次提交。');
		ensure(await this.optional(dir, ['symbolic-ref', '-q', 'HEAD']), '父库未在工作分支上，请先切回分支。');
		const gd = await this.read(dir, ['rev-parse', '--absolute-git-dir']);
		ensure(!['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'index.lock']
			.some((file) => statMaybe(path.join(gd, file))) && !(await this.read(dir, ['ls-files', '-u'])),
			'父库有冲突或其他 Git 操作正在进行，请处理后重试。');
		const gm = statMaybe(path.join(dir, '.gitmodules'));
		ensure(!gm || gm.isFile(), '.gitmodules 必须是普通文件。');
		ensure(!(await this.read(dir, ['status', '--porcelain', '--ignored', '--', '.gitmodules'])),
			'.gitmodules 存在改动或被忽略。请先单独处理后再试。');
		ensure(!(await this.read(dir, ['diff', '--cached', '--name-only', '--', rel])),
			'此目录或子库指针已有暂存改动，请先提交或取消暂存。其他项目无需处理。');
		return { gd, parentHead };
	}

	async preview(rel) {
		const dir = validateFolder(this.base, rel);
		const { parentHead } = await this.cleanParent(this.base, rel);
		ensure(statMaybe(path.join(this.base, '.git')).isDirectory(), '本机来源需要独立宝库，暂不支持链接工作树。');
		for (const m of await this.modules(this.base, 'HEAD')) {
			if (m.rel === rel) return { registered: true, rel };
			ensure(!rel.startsWith(m.rel + '/') && !m.rel.startsWith(rel + '/'), '与现有子仓库重叠，请换一个目录。');
		}
		for (let p = path.dirname(dir); p !== this.base; p = path.dirname(p))
			ensure(!statMaybe(path.join(p, '.git')), '目录已在另一个仓库内。');
		const tracked = splitZero(await this.read(this.base, ['ls-files', '-z', '--', rel]));
		ensure(!tracked.includes(rel), '目标已被父库登记，请先处理已有的子模块记录。');
		const data = statMaybe(path.join(dir, '.git'));
		ensure(!statMaybe(path.join(dir, '.gitmodules')), '目录中已有 .gitmodules，请检查是否包含嵌套仓库。');
		if (data) {
			ensure(data.isDirectory() || data.isFile(), '不能复用链接的 Git 目录。');
			await this.root(dir);
			const gd = await this.read(dir, ['rev-parse', '--absolute-git-dir']);
			ensure(data.isDirectory() || path.dirname(gd) === path.join(this.base, '.git', 'modules'), '不支持外部 Git 目录或链接工作树。');
			const sha = await this.head(dir);
			ensure(await this.optional(dir, ['symbolic-ref', '-q', 'HEAD']), '已有仓库处于分离状态，请先切回分支。');
			if (sha) {
				ensure(!(await this.read(dir, ['status', '--porcelain'])), '已有独立仓库含未提交内容，请先提交或整理。');
				return { rel, parentHead, tracked, sha, existing: true,
					files: splitZero(await this.read(dir, ['ls-files', '-z'])),
					ignored: splitZero(await this.read(dir, ['ls-files', '-z', '-oi', '--exclude-standard'])) };
			}
			ensure(data.isDirectory() && !(await this.read(dir, ['ls-files'])), '请先在已有仓库完成首次提交。');
		}
		await checkTree(dir);
		const list = async (mode) => {
			const args = ['ls-files', '-z', mode, '--exclude-standard'];
			const out = data ? await this.read(dir, args) : await this.read(this.base, [...args, '--', rel]);
			return splitZero(out).map((f) => data ? f : f.slice(rel.length + 1));
		};
		const ignored = await list('-oi');
		const files = [];
		const versions = [];
		const candidates = new Set([...tracked.map((f) => f.slice(rel.length + 1)), ...await list('-o')]);
		for (const f of candidates) {
			const st = await fs.promises.lstat(path.join(dir, f)).catch((e) => {
				if (e.code !== 'ENOENT') throw e;
			});
			ensure(st && !st.isDirectory(), '原有跟踪文件已删除或变为目录，请先处理父库中的删除。');
			if (/(^|\/)(\.DS_Store|\.env(?:\..*)?|[^/]*\.(pem|key)|\.obsidian|\.trash)(\/|$)/i.test(f)) ignored.push(f);
			else {
				files.push(f);
				versions.push([st.size, st.mtimeMs, st.ctimeMs]);
			}
		}
		ensure(![...files, ...ignored].some((f) => /[\r\n]/.test(f)), '请先重命名带换行符的文件。');
		return { rel, parentHead, tracked, files, versions, ignored, existing: !!data };
	}

	// 只在独立索引构造父库提交，真实索引最后只同步选中路径。
	async record(parent, rel, name, url, sha, expected, msg, adding) {
		const { gd, parentHead } = await this.cleanParent(parent, rel);
		ensure(expected === parentHead, '父库版本已变，请重新预览。');
		const file = path.join(parent, '.gitmodules');
		const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
		const work = await fs.promises.mkdtemp(path.join(gd, 'sm-index-'));
		const temp = (...args) => this.read(parent, args, { GIT_INDEX_FILE: path.join(work, 'index') });
		let written, committed = false;
		try {
			await temp('read-tree', parentHead);
			if (adding && await temp('ls-files', '--', rel)) await temp('rm', '-r', '--cached', '--', rel);
			await temp('update-index', '--add', '--cacheinfo', '160000', sha, rel);
			const config = path.join(work, 'modules');
			if (before) fs.writeFileSync(config, before);
			const key = 'submodule.' + name;
			if (adding) await temp('config', '-f', config, key + '.path', rel);
			await temp('config', '-f', config, key + '.url', url);
			written = fs.readFileSync(config);
			if (before) ensure(fs.readFileSync(file).equals(before), '.gitmodules 已变动，请重试。');
			fs.writeFileSync(file, written, { flag: before ? 'w' : 'wx' });
			await temp('add', '--', '.gitmodules');
			if (adding) await temp('submodule', 'absorbgitdirs', '--', rel);
			ensure(await this.head(path.join(parent, rel)) === sha, '子仓库版本已改变。');
			ensure(await this.head(parent) === expected, '父库版本已变，请刷新。');
			await temp('commit', '-m', msg);
			committed = true;
			await this.read(parent, ['reset', '-q', 'HEAD', '--', '.gitmodules', rel]);
			await this.read(parent, ['config', '--local', key + '.url', isLocalSource(url) ? path.resolve(parent, url) : url]);
			await this.read(parent, ['config', '--local', key + '.active', 'true']);
			const saved = await this.read(parent, ['ls-tree', 'HEAD', '--', rel]);
			ensure(saved.startsWith('160000 commit ' + sha + '\t'), '请复查父库指针。');
		} catch (e) {
			if (committed) throw new Error('父库已提交，请刷新核对索引与本地子模块配置。' + e.message);
			if (written && fs.existsSync(file) && fs.readFileSync(file).equals(written) && await this.head(parent) === expected) {
				if (before) fs.writeFileSync(file, before);
				else fs.unlinkSync(file);
			}
			throw new Error('父库关联未完成，保留本地仓库。处理后可重新选择同一目录。' + e.message);
		} finally {
			await fs.promises.rm(work, { recursive: true, force: true });
		}
	}

	// 首次提交失败时丢弃向导的临时索引，保留文件，用户可以重新预览。
	async importFiles(dir, plan, msg) {
		const work = await fs.promises.mkdtemp(path.join(dir, '.git', 'sm-import-'));
		const env = { GIT_INDEX_FILE: path.join(work, 'index') };
		try {
			await this.read(dir, ['read-tree', '--empty'], env);
			for (let i = 0; i < plan.files.length; i += 50)
				await this.read(dir, ['add', '--', ...plan.files.slice(i, i + 50)], env);
			const staged = splitZero(await this.read(dir, ['ls-files', '-z'], env)).sort();
			ensure(JSON.stringify(staged) === JSON.stringify([...plan.files].sort()), '实际文件与预览不同，已停止提交。');
			ensure(!(await this.head(dir)) && !(await this.read(dir, ['ls-files'])), '子库已变化，请重新预览。');
			await this.read(dir, ['commit', '--allow-empty', '-m', msg || '导入 ' + shortName(plan.rel)], env);
			await this.read(dir, ['read-tree', 'HEAD']);
			return this.head(dir);
		} finally {
			await fs.promises.rm(work, { recursive: true, force: true });
		}
	}

	async keepLocalVersion(rel, source, sha) {
		ensure(isLocalSource(source), '本机来源异常，请先检查父库关联。');
		const child = validateFolder(this.base, rel);
		await this.root(child);
		const dest = path.resolve(this.base, source);
		ensure([path.join(this.base, '.git'), path.dirname(dest), dest].every((d) => statMaybe(d)?.isDirectory()),
			'未能确认本机副本目录。请先推送并更新父库共享地址。');
		ensure(await this.head(child) === sha, '子库已改变，请重新预览。');
		// 每个指针版本保留独立引用，避免更换分支后失去旧稿。
		await this.read(dest, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
			'fetch', '--no-tags', '--no-recurse-submodules', '--', child, sha + ':refs/sm-pins/' + sha]);
	}

	async convert(plan, who, msg, parentMsg) {
		const { rel } = plan;
		const dir = validateFolder(this.base, rel);
		ensure(!plan.registered && JSON.stringify(await this.preview(rel)) === JSON.stringify(plan),
			'目录或仓库状态有变化，请重新预览。');
		await this.setIdentity(this.base, who);
		let sha = plan.sha;
		if (!sha) {
			if (!plan.existing) await this.read(dir, ['init']);
			await this.root(dir);
			await this.setIdentity(dir, await this.identity(this.base));
			addExcludes(dir, plan.ignored);
			sha = await this.importFiles(dir, plan, msg);
		}
		const gd = await this.read(dir, ['rev-parse', '--absolute-git-dir']);
		const name = statMaybe(path.join(dir, '.git')).isFile() ? path.basename(gd) :
			'sm-' + require('crypto').randomBytes(10).toString('hex');
		ensure(/^sm-[0-9a-f]+$/.test(name), '已关联外部工作树，无法继续。');
		// 本机独立副本。即使复用现有仓库，也须单独确认共享 URL。
		const source = './.git/sm-sources/' + name + '.git';
		const dest = path.resolve(this.base, source);
		const sources = statMaybe(path.dirname(dest));
		ensure(!sources || sources.isDirectory(), '本机来源目录不能是符号链接。');
		if (!fs.existsSync(dest)) await this.read(this.base, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
			'clone', '--bare', '--no-hardlinks', '--', dir, dest]);
		else await this.keepLocalVersion(rel, source, sha);
		await this.read(this.base, ['--git-dir', dest, 'cat-file', '-e', sha + '^{commit}']);
		await this.record(this.base, rel, name, source, sha, plan.parentHead, parentMsg || '关联子仓库 ' + rel, true);
		await this.root(dir);
		ensure(await this.head(dir) === sha, '子库版本已改变，请检查指针。');
		return sha;
	}

	async modules(dir, rev) {
		const files = splitZero(await this.read(dir, ['ls-tree', '-rz', rev]));
		const links = files.filter((f) => f.startsWith('160000 '));
		if (!links.length) return [];
		const byPath = new Map();
		if (files.some((f) => f.endsWith('\t.gitmodules'))) {
			const list = await this.read(dir, ['config', '-z', '--blob', rev + ':.gitmodules', '--list']);
			const defs = new Map();
			for (const f of splitZero(list)) {
				const m = f.match(/^submodule\.(.+)\.(path|url)\n(.+)$/);
				if (!m) continue;
				if (!defs.has(m[1])) defs.set(m[1], { name: m[1] });
				defs.get(m[1])[m[2]] = m[3];
			}
			for (const d of defs.values()) byPath.set(d.path, d);
		}
		return links.map((line) => {
			const rel = line.slice(line.indexOf('\t') + 1);
			return { rel, sha: line.split('\t')[0].split(' ')[2], ...byPath.get(rel) };
		});
	}

	async remoteState(dir) {
		await this.root(dir);
		const branch = await this.optional(dir, ['symbolic-ref', '-q', '--short', 'HEAD']);
		const branches = splitLines(await this.read(dir, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads']));
		const names = splitLines(await this.read(dir, ['remote']));
		const tracking = branch && await this.optional(dir, ['config', '--get', 'branch.' + branch + '.remote']);
		const name = names.includes(tracking) ? tracking : names.includes('origin') ? 'origin' : names[0] || 'origin';
		ensure(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name), '请先检查远端名称。');
		if (!names.length) return { branch, branches, name, url: '', push: '' };
		const get = async (push) => {
			const r = await this.run(dir, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', name]);
			ensure(r.ok && splitLines(r.out).length === 1, '该远端有多条地址，无法确定唯一目标。请先整理远端配置。');
			return r.out;
		};
		const url = await get(false);
		const push = await get(true);
		const mirror = await this.optional(dir, ['config', '--bool', '--get', 'remote.' + name + '.mirror']);
		ensure(mirror !== 'true', '镜像远端可能修改多个分支，请另选普通仓库。');
		return { branch, branches, name, url, push };
	}

	async refs(dir, url) {
		validRemote(url);
		const target = await this.run(dir, ['ls-remote', '--get-url', '--', url]);
		ensure(target.ok && target.out === url, 'Git 会重写该地址。请直接使用实际克隆地址，再重新测试。');
		const r = await this.run(dir, ['ls-remote', '--refs', '--', url], {}, 60000);
		ensure(r.ok, gitFailure(r));
		return new Map(splitLines(r.out).map((line) => {
			const [sha, ref] = line.split('\t');
			return [ref, sha];
		}));
	}

	async inspect(dir, url, branch, state) {
		validRemote(url);
		ensure(state.branch && state.branches.includes(branch), '请先创建提交或切回分支。');
		ensure(!state.url || state.push === state.url, '读取和推送地址不同，已停止自动改绑。请先核对远端配置。');
		const ref = 'refs/heads/' + branch;
		const sha = await this.read(dir, ['rev-parse', '--verify', ref]);
		const refs = await this.refs(dir, url);
		const old = refs.get(ref);
		let conflict = '';
		if (refs.size && !old) conflict = '远端已有内容，但没有同名分支。请核对远端或另选空仓库。';
		if (old && old !== sha && !(await this.run(dir, ['merge-base', '--is-ancestor', old, sha])).ok)
			conflict = '远端包含本地没有的提交。请先检查 README 或历史分叉，当前不会合并或覆盖。';
		const range = old && !conflict ? old + '..' + sha : sha;
		const count = await this.read(dir, ['rev-list', '--count', range]);
		const files = splitZero(await this.read(dir, old && !conflict ?
			['diff', '--name-only', '-z', old, sha] : ['ls-tree', '--name-only', '-rz', sha]));
		const modules = await this.modules(dir, sha);
		return { state, url, branch, ref, sha, old, conflict, count, files, modules, dir };
	}

	async saveConnection(plan) {
		const { state, url, ref, dir, sha } = plan;
		validRemote(url);
		const now = await this.remoteState(dir);
		ensure(JSON.stringify(now) === JSON.stringify(state) && await this.read(dir, ['rev-parse', '--verify', ref]) === sha,
			'分支、提交或远端已变，请重新检查。');
		if (state.url !== url) {
			const pushUrl = await this.optional(dir, ['config', '--get', 'remote.' + state.name + '.pushurl']);
			ensure(!pushUrl, '存在独立的推送地址，不能自动改绑。');
			const cmd = state.url ? 'set-url' : 'add';
			const saved = await this.run(dir, ['remote', cmd, state.name, url]);
			ensure(saved.ok, '保存连接失败，请检查本地 Git 配置。');
		}
		const saved = await this.remoteState(dir);
		ensure(saved.name === state.name && saved.url === url && saved.push === url,
			'实际地址与选择的目标不同，请检查 Git 地址重写配置。未推送。');
	}

	async verify(plan) {
		const refs = await this.refs(plan.dir, plan.url);
		return refs.get(plan.ref) === plan.sha;
	}

	async publish(plan) {
		ensure(!plan.conflict, plan.conflict);
		const { dir, url, ref, old, sha, state } = plan;
		const refs = await this.refs(dir, url);
		ensure(refs.get(ref) === old && (old || !refs.size), '远端已改变，请重新测试连接。');
		await this.saveConnection(plan);
		ensure(await this.read(dir, ['rev-parse', '--verify', ref]) === sha, '本地提交已改变，请重新预览。');
		const res = await this.run(dir, ['push', '--no-follow-tags', '--recurse-submodules=no',
			'--set-upstream', state.name, ref + ':' + ref], {}, 180000);
		let verified;
		try { verified = await this.verify(plan); } catch (_) {
			return { pending: true, message: '暂时无法复查远端。请恢复网络后先核验，避免重复推送。' };
		}
		if (!verified) return { pending: true, message: res.ok ? '远端版本与预览不一致，请先复查。' : gitFailure(res) };
		ensure(res.ok || sha === old, '远端已有此版本，但跟踪配置待确认。请重新测试连接。');
		return { pending: false };
	}

	async checkSource(dir, url, sha) {
		const tips = [...(await this.refs(this.base, url))]
			.filter(([ref]) => ref.startsWith('refs/heads/') || ref.startsWith('refs/tags/'))
			.map(([, sha]) => sha);
		if (tips.includes(sha)) return true;
		// 仅在本机拥有远端分支历史时证明旧指针可达，未知不能当作成功。
		if (fs.existsSync(path.join(dir, '.git'))) {
			await this.root(dir);
			for (const tip of tips.slice(0, 30)) {
				if ((await this.run(dir, ['merge-base', '--is-ancestor', sha, tip])).ok) return true;
			}
		}
		return false;
	}

	async updateSource(parent, rel, url, sha, expected) {
		const dir = validateFolder(parent, rel);
		await this.root(dir);
		const m = (await this.modules(parent, expected)).find((v) => v.rel === rel);
		ensure(m && m.name && m.url && !/[\r\n]/.test(m.name), '未找到可更新的父库关联。');
		ensure(await this.head(dir) === sha, '子库版本已改变，请重新核验。');
		ensure(await this.checkSource(dir, url, sha), '共享来源未能验证该版本。请先检查地址和推送结果。');
		if (m.url !== url || m.sha !== sha)
			await this.record(parent, rel, m.name, url, sha, expected, '更新子仓库来源与版本 ' + rel, false);
	}
}

function validRemote(raw) {
	const bad = '请复制干净的 HTTPS 或 SSH 克隆地址，不能含密码、令牌、查询参数或文件页面路径。';
	ensure(raw && !/[\s\\?#%]|\/\.{1,2}(\/|$)/.test(raw), bad);
	const scp = raw.match(/^git@([a-z0-9_.-]+):(.+)$/i);
	ensure(scp || /^(https?|ssh):\/\/[^/]/i.test(raw), bad);
	let url;
	try { url = new URL(scp ? 'ssh://git@' + scp[1] + '/' + scp[2] : raw); } catch (_) { throw new Error(bad); }
	const ssh = url.protocol === 'ssh:';
	ensure((ssh || url.protocol === 'https:' || url.protocol === 'http:') &&
		!url.password && (!url.username || (ssh && url.username === 'git')) &&
		/^[a-z0-9_[\]:][a-z0-9_.:[\]-]*$/i.test(url.hostname) && !/^[-.]/.test(url.hostname), bad);
	const parts = url.pathname.replace(/^\/|\/$/g, '').split('/');
	ensure(parts.length >= 2 && parts.every((s) => /^[\p{L}\p{N}_.-]+$/u.test(s) && !s.startsWith('-')) &&
		!parts.slice(2).some((s) => /^(tree|blob|src|settings|issues|pull|pulls|commits?|releases|raw|wiki)$/i.test(s)) &&
		(url.hostname !== 'github.com' || parts.length === 2), bad);
	return url;
}

function displayRemote(url) {
	if (!url) return '未配置';
	if (isLocalSource(url)) return '仅本机';
	try { validRemote(url); return url; } catch (_) { return '本地或非标准地址（已隐藏）'; }
}


/* ---------------- 新手向导 ---------------- */

class SetupModal extends Modal {
	constructor(view, action, rel = '') {
		super(view.app);
		this.view = view;
		this.g = view.plugin.setup();
		this.action = action;
		this.rel = rel;
		this.site = '';
	}

	onOpen() {
		this.contentEl.addClass('sm-setup');
		this.page('正在检查仓库');
		this.perform(async () => {
			if (this.action === 'remote' || this.action === 'push') return this.remote(this.rel, this.action === 'push');
			const loc = await this.g.location();
			if (loc.kind === 'plain' || (loc.root && !(await this.g.head(loc.root)))) return this.parent(loc.kind);
			ensure(loc.root, loc.message);
			return this.action === 'check' ? this.check() : this.select(this.rel);
		});
	}

	onClose() {
		this.closed = true;
		this.contentEl.empty();
	}

	async perform(fn) {
		if (this.busy || this.closed) return;
		this.busy = true;
		this.contentEl.addClass('is-busy');
		this.report.setText('正在处理…');
		try {
			await fn();
			if (this.report.textContent === '正在处理…') this.report.setText('');
		} catch (e) {
			const msg = redactGit(e.message);
			if (this.closed) new Notice(msg, 9000);
			else {
				this.report.setText(msg);
				this.report.scrollIntoView({ block: 'nearest' });
			}
		} finally {
			this.busy = false;
			this.contentEl.removeClass('is-busy');
		}
	}

	async write(fn) {
		ensure(!this.closed, '向导已关闭。');
		const plugin = this.view.plugin;
		ensure(!plugin.setupBusy && !this.view.acting, '另一个 Git 操作还未结束。');
		plugin.setupBusy = true;
		try { return await fn(); }
		finally {
			plugin.setupBusy = false;
			await this.view.refresh();
		}
	}

	page(title, label = '') {
		this.titleEl.setText(title);
		this.contentEl.empty();
		this.box = this.contentEl.createDiv();
		if (label) this.box.createDiv({ cls: 'sm-step', text: label });
		this.report = this.contentEl.createDiv({ cls: 'sm-report', attr: { role: 'status' } });
		this.actions = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		this.button('关闭', () => this.close());
		this.contentEl.scrollTop = 0;
	}
	note(text, warn = false) {
		return this.box.createDiv({ cls: warn ? 'sm-tip is-alert' : 'sm-tip', text });
	}
	button(text, fn, primary = false, el = this.actions) {
		const b = el.createEl('button', { text, cls: primary ? 'mod-cta' : '' });
		b.onclick = () => this.perform(fn);
		return b;
	}
	field(label, value = '', hint = '') {
		const wrap = this.box.createEl('label', { cls: 'sm-field', text: label });
		const input = wrap.createEl('input', { type: 'text', attr: { placeholder: hint, autocomplete: 'off' } });
		input.value = value;
		return input;
	}
	options(label, values, current) {
		const wrap = this.box.createEl('label', { cls: 'sm-field', text: label });
		const select = wrap.createEl('select');
		for (const v of values) select.createEl('option', { text: v, value: v });
		select.value = current;
		return select;
	}
	list(label, items) {
		const d = this.box.createEl('details');
		d.createEl('summary', { text: label + ' · ' + items.length });
		d.ontoggle = () => {
			if (!d.open || d.children.length > 1) return;
			d.createEl('pre', { text: items.join('\n') || '无' });
		};
	}
	required(input) {
		ensure(input.value.trim(), '请填写' + input.parentElement.firstChild.textContent + '。');
		return input.value.trim();
	}

	async identity(dir = this.g.base) {
		if (await this.g.identity(dir)) return () => null;
		this.note('缺少 Git 提交身份。姓名和邮箱会写入提交记录，向导只设置本次涉及的仓库。');
		const name = this.field('提交姓名');
		const email = this.field('提交邮箱');
		return () => ({ name: this.required(name), email: this.required(email) });
	}

	async parent(kind) {
		this.page('为当前宝库启用 Git', '本机建仓 · 第 1 步');
		this.note(this.g.base + '\n只创建空的首次提交，不会加入笔记、上传文件或改动其他仓库。');
		if (kind === 'plain') this.list('写入本机 Git 忽略规则', setupIgnore);
		else this.note('沿用已有仓库及忽略设置，已有暂存内容不会进入空提交。');
		const who = await this.identity();
		const msg = this.field('首次提交说明', '初始化宝库');
		this.button('确认启用', async () => {
			await this.write(() => this.g.initParent(who(), this.required(msg)));
			this.page('父库已就绪', '仅保存在本机');
			this.note('现在可以选择一个项目目录作为子仓库。普通笔记尚未提交到父库。');
			this.button('配置父库远端', () => this.remote(''));
			this.button('添加第一个子仓库', () => this.select(this.rel), true);
		}, true);
	}

	async select(rel) {
		this.page('选择成果文件夹', '本机建仓 · 第 2 步');
		const folders = this.app.vault.getAllLoadedFiles().filter((f) => f.children && f.path !== '/')
			.map((f) => f.path).sort((a, b) => Number(b.startsWith('4-成果/')) - Number(a.startsWith('4-成果/')) || a.localeCompare(b));
		const filter = this.field('输入名称查找文件夹', '', '例如 4-成果/课程');
		const select = this.options('也可在文件列表右键选择「转为子仓库」', [], '');
		select.size = 6;
		const update = () => {
			select.empty();
			for (const p of folders.filter((p) => p.toLowerCase().includes(filter.value.toLowerCase())))
				select.createEl('option', { value: p, text: p });
			select.selectedIndex = 0;
		};
		filter.oninput = update;
		update();
		this.button('预览文件', () => this.preview(select.value), true);
		if (rel) await this.preview(rel);
	}

	async preview(rel) {
		const plan = await this.g.preview(rel);
		if (plan.registered) {
			await this.view.locate(rel);
			new Notice('已在面板定位到该子仓库。');
			this.close();
			return;
		}
		this.page('将「' + shortName(rel) + '」转为子仓库', rel);
		this.note('保留路径、文件和链接。本次只写本机。父库将单独提交 .gitmodules 和该目录指针，不带入其他暂存项。');
		this.note(plan.sha ? '复用已有历史、分支和远端。先在本机建立关联，再单独确认共享地址。' :
			'按当前文件创建独立历史，包括未暂存的编辑。原有历史仍在父库。' + (!plan.files.length ? '没有可加入的文件，将创建空提交。' : ''), true);
		this.list('子仓库文件', plan.files);
		this.list('保留在磁盘，未纳入子库', plan.ignored);
		this.list('父库将停止逐文件跟踪', plan.tracked);
		const who = await this.identity();
		const msg = !plan.sha && this.field('子库首次提交说明', '导入 ' + shortName(rel));
		const parentMsg = this.field('父库关联说明', '关联子仓库 ' + rel);
		this.button('返回', () => this.select());
		this.button('确认创建并关联', async () => {
			const sha = await this.write(() => this.g.convert(plan, who(), msg && this.required(msg), this.required(parentMsg)));
			await this.view.locate(rel);
			this.page('已关联「' + shortName(rel) + '」', '父库已记录 ' + shortSha(sha));
			this.note('仅本机 · 初始版本另存于父库 Git 数据目录。可以继续提交。换机前还需推送子库并确认共享地址。');
			this.button('仅本机', () => this.close());
			this.button('连接 GitHub / Gitea', () => this.remote(rel), true);
		}, true);
	}


	async remote(rel, quick = false, preset = '') {
		const dir = rel ? validateFolder(this.g.base, rel) : this.g.base;
		const state = await this.g.remoteState(dir);
		this.page(rel ? '只推送「' + shortName(rel) + '」' : '配置父库远端', rel || '宝库父库 · ' + dir);
		if (!state.branch || !state.branches.length) {
			if (!state.branch) {
				this.note('当前处于分离状态，请先切回工作分支。', true);
				const row = this.view.rows.find((r) => r.path === rel);
				if (row) this.button('切回分支', () => { this.close(); return this.view.act(row, 'checkoutbranch'); }, true);
			} else {
				this.note('当前分支还没有提交。');
				if (!rel) this.button('创建首次提交', () => this.parent('repo'), true);
			}
			return;
		}
		this.note((rel ? '只操作该子仓库。父库和其他项目不会一起上传。' : '只推父库。子库内容需分别上传，换机前请检查子库来源。') +
			'\n当前连接 ' + state.name + ' · ' + displayRemote(state.url));
		if (state.push !== state.url) this.note('另有独立推送地址 ' + displayRemote(state.push) + '，请先核对现有设置。', true);
		const address = preset || (displayRemote(state.url) === state.url ? state.url : '');
		const gh = !address || /github\.com[:/]/i.test(address);
		const provider = this.options('平台', ['GitHub', 'Gitea'], gh ? 'GitHub' : 'Gitea');
		const help = this.box.createDiv({ cls: 'sm-guide' });
		const guide = () => {
			const github = provider.value === 'GitHub';
			help.empty();
			if (!github) {
				help.createDiv({ text: 'Gitea 站点地址（含端口及子路径，不清楚请询问管理员）' });
				const input = help.createEl('input', { type: 'text', attr: { placeholder: 'https://git.example.org:3000/git/' } });
				input.value = this.site;
				input.oninput = () => { this.site = input.value.trim(); };
			}
			this.button(github ? '打开 GitHub 新建页' : '打开 Gitea 站点', () => {
				if (github) return openInBrowser('https://github.com/new');
				ensure(/^https?:\/\//i.test(this.site) && !/[@?#\\\s]/.test(this.site), '请填写干净的 HTTP(S) 站点地址。');
				openInBrowser(new URL(this.site).href);
			}, false, help);
			help.createDiv({ text: '① 登录或注册 → 新建仓库 → 选择个人或组织，填写仓库名，建议私有。\n② 保持空仓库，关闭初始化、README、许可证和模板。\n③ 复制仓库首页的 HTTPS 或 SSH 克隆地址，回到这里粘贴。已有仓库可直接粘贴。' });
			const auth = help.createEl('details');
			auth.createEl('summary', { text: 'Git 登录、重新授权和权限帮助' });
			auth.createDiv({ text: '网页登录与 Git 授权相互独立。优先复用系统 Git 凭据或已配置的 SSH。请向仓库所有者确认写入权限。\n' +
				(github ? 'HTTPS 可安装 Git Credential Manager，在系统弹出的浏览器里授权，再点「测试连接」。' :
					'检查内网、VPN 和证书。开启双重验证后，可用 SSH 或在「设置 → 应用」创建访问令牌，仅交给系统凭据管理器。') +
				' 不要把令牌放在地址里。' });
			this.button('打开认证帮助', () => openInBrowser(github ?
				'https://docs.github.com/zh/get-started/git-basics/caching-your-github-credentials-in-git' :
				'https://docs.gitea.com/usage/user-setting/multi-factor-authentication/'), false, auth);
		};
		provider.onchange = guide;
		guide();
		const url = this.field('我已创建 · 粘贴克隆地址', address, 'https://github.com/team/course.git');
		url.onpaste = (e) => {
			try { validRemote(e.clipboardData.getData('text').trim()); }
			catch (err) { e.preventDefault(); this.report.setText(err.message); }
		};
		this.box.createEl('small', { text: 'SSH 示例　ssh://git@git.example.org:2222/team/course.git' });
		const branch = this.options('推送分支', state.branches, state.branch);
		const test = async () => {
			const target = this.required(url);
			const parsed = validRemote(target);
			ensure((provider.value === 'GitHub') === (parsed.hostname === 'github.com'), '平台与目标主机不匹配，请核对地址或切换平台。');
			const plan = await this.g.inspect(dir, target, branch.value, state);
			plan.rel = rel;
			this.review(plan);
		};
		if (!rel) this.button('换机检查', () => this.check());
		this.button('测试连接', test, true);
		if (quick && address && state.url === state.push && !this.closed) await test();
	}

	web(url) {
		const parsed = validRemote(url);
		if (parsed.protocol === 'ssh:' && parsed.hostname !== 'github.com') {
			ensure(/^https?:\/\//i.test(this.site) && !/[@?#\\\s]/.test(this.site),
				'SSH 与网页端口可能不同。请返回配置页填写 Gitea 网页站点地址。');
			return openInBrowser(new URL(this.site.replace(/\/?$/, '/') + parsed.pathname.split('/').slice(-2).join('/').replace(/\.git$/, '')).href);
		}
		openInBrowser(normalizeRepoUrl(url));
	}

	review(plan) {
		const { rel, url, state, branch, sha, count, files, modules, conflict } = plan;
		const parsed = validRemote(url);
		this.page('确认上传范围', '读取成功 · 写入待验证');
		this.note((rel || '宝库父库') + ' → ' + url + '\n' + branch + ' · ' + (plan.old ? shortSha(plan.old) : '空分支') + ' → ' + shortSha(sha) + ' · ' + count + ' 个提交');
		if (state.url && state.url !== url)
			this.note('保存或推送将修改 ' + state.name + ' 连接。原地址 ' + displayRemote(state.url) + '\n新地址 ' + url, true);
		this.note('可见性未知，请打开网页核实是否私有。' + (url.startsWith('http:') ? 'HTTP 未加密，建议使用 HTTPS。' : '') +
			'\n推送会包含该分支的提交历史。请检查笔记、插件设置、附件及已删除的私密文件。未提交的编辑不会上传。' +
			(!rel ? '\n父库旧历史可能仍包含已拆分的文件。此次不推送子库。' : ''), true);
		this.list(plan.old && !conflict ? '与远端相比的文件变化' : '当前提交文件（不含旧版清单）', files);
		if (modules.length) this.list('子库来源 · 仅本机的来源不能换机取回',
			modules.map((m) => m.rel + ' · ' + shortSha(m.sha) + ' · ' + displayRemote(m.url)));
		this.button('返回修改', () => this.remote(rel, false, url));
		if (parsed.protocol === 'ssh:' && parsed.hostname !== 'github.com' && !this.site) {
			const site = this.field('Gitea 网页站点（打开网页时使用）', '', 'https://git.example.org/');
			site.oninput = () => { this.site = site.value.trim(); };
		}
		this.button('查看远端', () => this.web(url));
		if (conflict) this.note(conflict, true);
		if (plan.old === sha && rel && state.branch === branch && state.url === url)
			this.button('已推送，继续更新父库', () => this.share(plan));
		this.button('仅保存连接', async () => {
			await this.write(() => this.g.saveConnection(plan));
			this.page('连接已保存');
			this.note('没有上传。之后可通过面板继续推送。');
			this.button('继续检查', () => this.remote(rel, true));
		});
		if (!conflict) this.button('确认推送', async () => {
			const result = await this.write(() => this.g.publish(plan));
			this.result(plan, result);
		}, true);
	}

	result(plan, result) {
		const { rel, url, branch, sha } = plan;
		this.page(result.pending ? '推送待核验' : '远端版本已核对', (rel || '父库') + ' · ' + branch);
		this.note(url + '\n' + shortSha(sha) + ' · ' + (result.message ||
			(rel ? '父库未上传。下次可在子库卡片点「推送」。' : '只核验了父库。请分别检查子库是否可取回。')), result.pending);
		this.button('打开远端仓库', () => this.web(url));
		this.button('检查连接', () => this.remote(rel));
		if (result.pending) {
			this.button('重新核验', async () => {
				ensure(await this.g.verify(plan), '远端仍未匹配。可检查连接、重新授权后重试。');
				this.result(plan, { pending: false });
			}, true);
		} else if (rel && plan.state.branch === branch) {
			this.button('继续更新父库', () => this.share(plan), true);
		} else if (!rel) this.button('换机检查', () => this.check());
	}

	async share({ rel, url, sha }) {
		const { cwdAbs: parent, pathspec: target } = this.view.routeFor(rel);
		const expected = await this.g.head(parent);
		const m = (await this.g.modules(parent, expected)).find((entry) => entry.rel === target);
		ensure(m, '未找到父库登记，请重新检查子模块。');
		this.page('确认父库的共享来源', '只更新本地父库 · ' + rel);
		this.note('原来源 ' + displayRemote(m.url) + '\n记录版本 ' + shortSha(m.sha) + ' → ' + shortSha(sha));
		this.note('请确认协作者可以读取此地址。个人推送地址可以和共享地址不同。核对成功后将单独提交 .gitmodules 和指针，不上传父库。', true);
		const source = this.field('供他人克隆的地址', displayRemote(m.url) === m.url ? m.url : url);
		const who = await this.identity(parent);
		this.button('核对并提交关联', async () => {
			await this.write(async () => {
				validRemote(this.required(source));
				await this.g.setIdentity(parent, who());
				await this.g.updateSource(parent, target, this.required(source), sha, expected);
			});
			this.page('已核对父库关联');
			this.note('子库已推送，父库仍未上传。' + (parent !== this.g.base ? '这是嵌套子库，请先推送其直接父库。' : ''));
			this.button('继续配置父库', () => this.remote(path.relative(this.g.base, parent).split(path.sep).join('/')), true);
		}, true);
	}

	async check() {
		const rev = await this.g.head(this.g.base);
		const modules = await this.g.modules(this.g.base, rev);
		this.page('换机检查', '父库当前提交 · ' + shortSha(rev));
		const state = await this.g.remoteState(this.g.base);
		this.note('父库当前分支 ' + (state.branch || '已分离') + ' · ' + displayRemote(state.url) +
			'\n这里只检查子库依赖。请单独确认父库提交也已推送。');
		this.note('将按下列地址检查已登记的子仓库。只读取远端引用，不上传文件。检查结果仅代表当前账号。');
		const rows = modules.map((m) => {
			const row = this.box.createDiv({ cls: 'sm-tip' });
			row.createDiv({ text: m.rel + ' · ' + shortSha(m.sha) + '\n' + displayRemote(m.url) });
			const status = row.createDiv({ text: '待检查' });
			if (this.view.rows.some((r) => r.path === m.rel && r.state !== 'off'))
				this.button('检查连接 / 更新关联', () => this.remote(m.rel), false, row);
			return { m, status };
		});
		if (!modules.length) this.note('当前父库提交中没有子仓库。');
		this.button('配置父库远端', () => this.remote(''));
		if (modules.length) this.button('检查这些地址', async () => {
			for (const { m, status } of rows) {
				if (this.closed) break;
				if (!m.url || displayRemote(m.url) !== m.url) {
					status.setText('本机或相对来源，换机前请配置可用地址。');
					continue;
				}
				status.setText('正在核对…');
				try {
					const child = path.join(this.g.base, m.rel);
					if (statMaybe(child)) validateFolder(this.g.base, m.rel);
					const ok = await this.g.checkSource(child, m.url, m.sha);
					status.setText(ok ? '已核对此版本。嵌套依赖需另行检查。' : '未找到指定版本或本机历史不足，请先核对子库推送。');
				} catch (e) { status.setText(e.message); }
			}
		}, true);
	}
}


/* ---------------- 侧边栏视图 ---------------- */

class SubmoduleManagerView extends ItemView {
	wizard(action, rel = '') {
		if (!this.acting && !this.plugin.setupBusy) new SetupModal(this, action, rel).open();
	}

	async locate(rel) {
		this.filter = 'all';
		if (!this.rows.some((r) => r.path === rel)) await this.refresh();
		else this.render();
		const row = [...this.contentEl.querySelectorAll('.sm-row')].find((el) => el.dataset.path === rel);
		if (row) {
			row.scrollIntoView({ block: 'center' });
			row.addClass('sm-located');
		}
	}

	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.rows = [];
		this.repoRoot = null;
		this.rootModules = []; // 根 .gitmodules 的 name/path/url 列表
		this.error = null;
		this.loading = false;
		this.acting = null; // { op, path }
		this.filter = 'all'; // 状态筛选：all | mounted | hidden | uninit | drift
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
		if (this.loading || this.acting || this.plugin.setupBusy) return;
		if (this._debounceTimer) clearTimeout(this._debounceTimer);
		this._debounceTimer = setTimeout(() => {
			this._debounceTimer = null;
			if (!this.loading && !this.acting && !this.plugin.setupBusy) this.refresh();
		}, 1500);
	}

	async refresh() {
		if (this.refreshing) await this.refreshing;
		if (this.refreshing) return this.refreshing;
		this.refreshing = this.readPanel();
		try { await this.refreshing; } finally { this.refreshing = null; }
	}

	async readPanel() {
		this.loading = true;
		this.error = null;
		this.setupKind = null;
		this.render();
		try {
			this.rows = [];
			this.rootModules = [];
			this.repoRoot = null;
			const g = this.plugin.setup();
			const { kind, root, message } = await g.location();
			this.setupKind = kind;
			if (kind !== 'repo') {
				this.error = message;
				return;
			}
			this.repoRoot = this.plugin._repoRoot = root;
			if (!(await g.head(root))) {
				this.setupKind = 'unborn';
				this.error = '当前宝库还没有提交。请先创建空的首次提交。';
				return;
			}
			if (fs.existsSync(path.join(root, '.gitmodules'))) {
				const r = await this.plugin.git(['submodule', 'status', '--recursive']);
				if (!r.ok) {
					this.error = 'git submodule status 失败：' + (r.err || '').slice(0, 300);
				} else {
					this.rows = parseStatus(r.out);
					try {
						this.rootModules = parseDotGitmodules(fs.readFileSync(path.join(root, '.gitmodules'), 'utf8'));
					} catch (e) {
						this.rootModules = [];
					}
					// 逐行补充明细（避免并发 git 风暴）
					for (const row of this.rows) {
						if (row.state === 'off') {
							/* 区分两种"-"态：
							 * local  = 已隐藏：.git/modules 数据还在且含锁定提交 → 离线可恢复（取消隐藏）
							 * remote = 未初始化/已深度移除：本地无数据 → 需联网克隆 */
							const gd = gitdirForPath(root, row.path, this.rootModules, this.plugin.gitBinary());
							const chk = gd
								? await this.plugin.git(['--git-dir', gd, 'cat-file', '-e', row.sha + '^{commit}'])
								: { ok: false };
							row.offKind = chk.ok ? 'local' : 'remote';
							// 仓库网页地址：优先 git 数据里的 origin，取不到再回退 .gitmodules 的 url
							let rawUrl = '';
							if (gd) {
								const u = await this.plugin.git(['--git-dir', gd, 'config', '--get', 'remote.origin.url']);
								if (u.ok && u.out) rawUrl = u.out;
							}
							if (!rawUrl) {
								const mod = this.rootModules.find((m) => m.path === row.path);
								if (mod && mod.url) rawUrl = mod.url;
							}
							row.webUrl = normalizeRepoUrl(rawUrl);
							continue;
						}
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
						// 仓库网页地址：origin 优先，否则首个 remote
						let rawUrl = '';
						const remNames = await this.plugin.git(['-C', abs, 'remote'], root);
						if (remNames.ok && remNames.out) {
							const names = remNames.out.split('\n').map((s) => s.trim()).filter(Boolean);
							const pick = names.includes('origin') ? 'origin' : names[0];
							const u = await this.plugin.git(['-C', abs, 'remote', 'get-url', pick], root);
							if (u.ok && u.out) rawUrl = u.out;
						}
						row.webUrl = normalizeRepoUrl(rawUrl);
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
		btnRefresh.disabled = this.loading || !!this.acting;
		btnRefresh.onclick = () => this.refresh();

		if (this.loading) {
			el.createDiv({ cls: 'sm-empty', text: '正在读取仓库…' });
			return;
		}
		const entry = (box, text, action) => {
			box.createEl('button', { text }).onclick = () => this.wizard(action);
		};
		if (this.error) {
			el.createDiv({ cls: 'sm-empty', text: this.error });
			if (['plain', 'unborn'].includes(this.setupKind))
				entry(el, this.setupKind === 'plain' ? '为当前宝库启用 Git' : '创建首次提交', 'parent');
			if (this.setupKind === 'missing') {
				const settings = el.createDiv({ cls: 'sm-toolbar' });
				settings.createEl('button', { text: '检查 Git 设置' }).onclick = () => {
					this.app.setting.open();
					this.app.setting.openTabById(this.plugin.manifest.id);
				};
				settings.createEl('button', { text: '重新检测' }).onclick = () => this.refresh();
			}
			return;
		}
		if (this.repoRoot) {
			el.createDiv({ cls: 'sm-sub', text: this.repoRoot });
		}

		const setup = el.createDiv({ cls: 'sm-toolbar sm-start' });
		entry(setup, this.rows.length ? '＋ 添加子仓库' : '添加第一个子仓库', 'add');
		entry(setup, '配置父库远端', 'remote');
		if (this.rows.length) entry(setup, '换机检查', 'check');

		/* 汇总（可点击筛选）+ 工具条 */
		const mounted = this.rows.filter((r) => r.state !== 'off');
		const offLocal = this.rows.filter((r) => r.state === 'off' && r.offKind === 'local');
		const offRemote = this.rows.filter((r) => r.state === 'off' && r.offKind !== 'local');
		const off = [...offLocal, ...offRemote];
		const drift = this.rows.filter((r) => r.state === 'drift');
		const filterDefs = [
			{ key: 'all', label: '全部', title: '显示全部子仓库' },
			{ key: 'mounted', label: `挂载 ${mounted.length}`, title: '只显示已挂载的子仓库' },
			{ key: 'hidden', label: `已隐藏 ${offLocal.length}`, title: '只显示已隐藏（本地可恢复）的子仓库' },
			{ key: 'uninit', label: `未初始化 ${offRemote.length}`, title: '只显示未初始化（需联网）的子仓库' },
			{ key: 'drift', label: `指针漂移 ${drift.length}`, title: '只显示指针漂移的子仓库' },
		];
		const summary = el.createDiv({ cls: 'sm-summary' });
		summary.createSpan({ cls: 'sm-filter-label', text: `共 ${this.rows.length} 个：` });
		for (const f of filterDefs) {
			const btn = summary.createEl('button', {
				cls: 'sm-filter' + (this.filter === f.key ? ' is-active' : ''),
				text: f.label,
				attr: { title: f.title + '（再次点击当前分类可取消筛选）' },
			});
			btn.onclick = () => {
				this.filter = this.filter === f.key && f.key !== 'all' ? 'all' : f.key;
				this.render();
			};
		}

		/* 批量按钮随当前筛选联动：已隐藏/未初始化筛选下只作用于该分类，其余情况沿用全部未挂载项 */
		const offScoped = this.filter === 'hidden' ? offLocal : this.filter === 'uninit' ? offRemote : off;
		const toolbar = el.createDiv({ cls: 'sm-toolbar' });
		if (offScoped.length > 1) {
			const hasRemote = offScoped.some((r) => r.offKind !== 'local');
			const bAll = toolbar.createEl('button', {
				text: hasRemote ? '全部初始化' : '全部取消隐藏',
				cls: 'mod-cta',
			});
			bAll.title = '依次恢复所有未挂载的子仓库（本地优先，需联网的会走远端克隆）';
			bAll.onclick = () => this.actAll(offScoped, 'init');
		}

		if (this.acting) {
			el.createDiv({
				cls: 'sm-acting-bar',
				text: `正在执行：${this.actLabel(this.acting.op)} → ${this.acting.path}`,
			});
		}

		/* 行（按当前筛选渲染） */
		const visibleRows = this.rows.filter((r) => {
			if (this.filter === 'mounted') return r.state !== 'off';
			if (this.filter === 'hidden') return r.state === 'off' && r.offKind === 'local';
			if (this.filter === 'uninit') return r.state === 'off' && r.offKind !== 'local';
			if (this.filter === 'drift') return r.state === 'drift';
			return true;
		});
		const list = el.createDiv({ cls: 'sm-list' });
		if (!this.rows.length && !this.loading) {
			list.createDiv({ cls: 'sm-empty', text: '选择一个成果目录，可在本机独立提交。也可以右键文件夹 → 转为子仓库。' });
		} else if (!visibleRows.length && !this.loading) {
			const labelMap = { mounted: '挂载', hidden: '已隐藏', uninit: '未初始化', drift: '指针漂移' };
			list.createDiv({
				cls: 'sm-empty',
				text: `当前没有「${labelMap[this.filter] || this.filter}」状态的子仓库。`,
			});
		}
		for (const r of visibleRows) this.renderRow(list, r);
	}

	/* 嵌套子仓库路由：根仓库的 submodule 命令不认识嵌套路径（如 龙虾工作区/openscreen），
	 * 需进入最近的顶层子仓库目录执行，pathspec 用余下的相对路径 */
	routeFor(smPath) {
		const mods = this.rootModules || [];
		if (mods.some((m) => m.path === smPath)) {
			return { cwdAbs: this.repoRoot, pathspec: smPath };
		}
		const anc = mods
			.filter((m) => smPath.startsWith(m.path + '/'))
			.sort((a, b) => b.path.length - a.path.length)[0];
		if (anc) {
			return { cwdAbs: path.join(this.repoRoot, anc.path), pathspec: smPath.slice(anc.path.length + 1) };
		}
		return { cwdAbs: this.repoRoot, pathspec: smPath };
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
		} else if (r.offKind === 'local') {
			bits.push(`git 数据仍在本地，离线即可恢复 · 父库记录 ${shortSha(r.sha)}`);
		} else {
			bits.push(`父库记录 ${shortSha(r.sha)}，需联网从远端拉取`);
		}
		return bits.join(' · ');
	}

	renderRow(container, r) {
		const row = container.createDiv({ cls: 'sm-row' + (r.state === 'off' ? ' is-off' : '') });
		row.dataset.path = r.path;
		const top = row.createDiv({ cls: 'sm-row-top' });
		const nameEl = top.createDiv({ cls: 'sm-name' });
		if (r.webUrl) {
			const link = nameEl.createEl('a', { cls: 'sm-name-link', text: shortName(r.path) });
			link.href = r.webUrl;
			link.title = `${r.webUrl}\n点击在默认浏览器打开仓库网页`;
			link.onclick = (evt) => {
				evt.preventDefault();
				evt.stopPropagation();
				openInBrowser(r.webUrl);
			};
		} else {
			nameEl.setText(shortName(r.path));
		}
		const chips = top.createDiv({ cls: 'sm-chips' });
		if (r.state === 'ok') chips.createSpan({ cls: 'sm-chip is-ok', text: '已挂载' });
		if (r.state === 'off' && r.offKind === 'local')
			chips.createSpan({
				cls: 'sm-chip is-hidden',
				text: '已隐藏',
				attr: { title: '工作区已摘除，git 数据仍在本地——离线即可恢复' },
			});
		if (r.state === 'off' && r.offKind !== 'local')
			chips.createSpan({
				cls: 'sm-chip is-off',
				text: '未初始化',
				attr: { title: '本地无 git 数据，恢复需联网从远端克隆' },
			});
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
			const isLocal = r.offKind === 'local';
			const b = actions.createEl('button', { text: isLocal ? '取消隐藏' : '初始化并拉取', cls: 'mod-cta' });
			b.title = isLocal
				? 'git submodule update --init：从本地保留的 git 数据直接恢复工作区，无需联网'
				: 'git submodule update --init：从远端克隆并检出父库锁定的提交';
			b.onclick = () => this.act(r, 'init');
			if (isLocal) {
				const bPurge = actions.createEl('button', { text: '深度移除' });
				bPurge.title =
					'该子仓库当前只剩 git 数据（.git/modules）；深度移除将其彻底删除以释放磁盘。父库记录保留，之后再恢复需联网重新克隆';
				bPurge.onclick = () => this.act(r, 'purge');
			}
		} else {
			const bPull = actions.createEl('button', { text: '拉取更新' });
			bPull.title = 'git pull --ff-only（在子仓库当前分支上快进）';
			bPull.onclick = () => this.act(r, 'pull');
			if (r.branch === 'HEAD') {
				const bRestore = actions.createEl('button', { text: '切回分支', cls: 'mod-cta' });
				bRestore.title = '该子仓库处于分离头指针（detached HEAD，如对齐父库指针后），切回本地分支以恢复正常提交/推送';
				bRestore.onclick = () => this.act(r, 'checkoutbranch');
			}
			if (r.state === 'drift') {
				const bAdv = actions.createEl('button', { text: '更新父库指针', cls: 'mod-cta' });
				bAdv.title = '把父库记录的指针前进到子仓库当前提交（前进方向；与「对齐父库指针」的回退方向相反）';
				bAdv.onclick = () => this.act(r, 'updateptr');
				const bAlign = actions.createEl('button', { text: '对齐父库指针' });
				bAlign.title = '把子仓库工作区切回父库记录的提交（回退方向，本地提交仍保留在分支上）';
				bAlign.onclick = () => this.act(r, 'align');
			}
			const bHide = actions.createEl('button', { text: '隐藏' });
			bHide.title = 'stash 未提交改动后 git submodule deinit，释放磁盘并停止索引';
			bHide.onclick = () => this.act(r, 'hide');
			const openApps = this.availableOpenApps();
			if (openApps.length) {
				const bOpen = actions.createEl('button', { text: '打开' });
				bOpen.title =
					openApps.length > 1
						? '选择用哪个软件打开该目录（' + openApps.map((a) => a.label).join(' / ') + '）'
						: `用 ${openApps[0].label} 打开该目录`;
				bOpen.onclick = (evt) => {
					const apps = this.availableOpenApps(); // 点击时实时取，应用增删后菜单不过期
					if (!apps.length) return;
					if (apps.length === 1) {
						// 只剩一种方式：不弹菜单直接执行（文件管理器=原行为）
						this.act(r, apps[0].id === 'finder' ? 'open' : 'openwith:' + apps[0].id);
						return;
					}
					const menu = new Menu();
					for (const a of apps) {
						menu.addItem((item) =>
							item
								.setTitle(a.id === 'finder' ? '在文件管理器中打开' : `用 ${a.label} 打开`)
								.onClick(() => this.act(r, a.id === 'finder' ? 'open' : 'openwith:' + a.id))
						);
					}
					menu.showAtMouseEvent(evt);
				};
			}
			const bPurge = actions.createEl('button', { text: '深度移除' });
			bPurge.title =
				'删除工作区 + git 数据（.git/modules），彻底释放磁盘；父库记录保留，随时可重新初始化（需联网重新克隆）';
			bPurge.onclick = () => this.act(r, 'purge');
			const bCommit = actions.createEl('button', { text: '提交' });
			bCommit.title = '弹出备注输入框后 git add -A && git commit';
			bCommit.onclick = () => this.act(r, 'commit');
			const bPush = actions.createEl('button', { text: '推送' });
			bPush.title = 'git push（无上游分支时自动建立跟踪）';
			bPush.onclick = () => this.act(r, 'push');
			actions.createEl('button', { text: r.webUrl ? '管理远端' : '配置远端' }).onclick = () => this.wizard('remote', r.path);
		}
	}

	actLabel(op) {
		if (op && op.indexOf('openwith:') === 0) {
			const id = op.slice('openwith:'.length);
			const custom = id.indexOf('custom:') === 0 ? parseCustomOpeners(this.plugin.settings.customOpeners)[parseInt(id.slice(7), 10)] : null;
			const label = custom ? custom.name : (OPEN_APPS[id] || {}).label || id;
			return `用 ${label} 打开`;
		}
		return (
			{ init: '恢复挂载', pull: '拉取更新', align: '对齐父库指针', updateptr: '更新父库指针', checkoutbranch: '切回分支', hide: '隐藏', open: '打开文件夹', purge: '深度移除', commit: '提交', push: '推送' }[op] || op
		);
	}

	noticeErr(prefix, r) {
		new Notice(`${prefix}失败：${(r.err || '未知错误').slice(0, 400)}`, 8000);
	}

	/* 当前可用的外部打开方式（设置开关 + 安装探测；未安装/未启用的不出现） */
	availableOpenApps() {
		const ow = this.plugin.settings.openWith || {};
		const out = [];
		if (ow.finder !== false) out.push({ id: 'finder', label: '文件管理器' });
		if (process.platform === 'darwin') {
			for (const id of ['vscode', 'cursor', 'warp']) {
				const def = OPEN_APPS[id];
				if (ow[id] && def.probe && fs.existsSync(def.probe)) out.push({ id, label: def.label });
			}
		}
		if (ow.orca && this.resolveOrcaCli()) out.push({ id: 'orca', label: 'Orca' });
		for (const c of parseCustomOpeners(this.plugin.settings.customOpeners)) {
			// 绝对路径且不存在 → 静默隐藏；相对路径假定依赖 PATH，失败时由 Notice 透出
			if (path.isAbsolute(c.cmd) && !fs.existsSync(c.cmd)) continue;
			out.push({ id: `custom:${c.index}`, label: c.name });
		}
		return out;
	}

	/* 解析 orca CLI 路径：设置优先，其次常见安装位置；都找不到返回 ''（菜单隐藏该项） */
	resolveOrcaCli() {
		const candidates = [];
		const cfg = (this.plugin.settings.orcaCliPath || '').trim();
		if (cfg) candidates.push(cfg);
		candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca');
		for (const c of candidates) {
			if (c && fs.existsSync(c)) return c;
		}
		return cfg ? cfg : ''; // 配置了但不存在仍返回配置值，让错误透出而不是静默隐藏
	}

	/* 按菜单项分发启动（act 的 openwith:* 分支调用） */
	async launchOpenApp(appId, abs) {
		if (appId === 'orca') return this.openWithOrca(abs);
		if (appId.indexOf('custom:') === 0) {
			const idx = parseInt(appId.slice('custom:'.length), 10);
			const c = parseCustomOpeners(this.plugin.settings.customOpeners)[idx];
			if (!c) {
				new Notice('自定义打开命令配置已变化，请重新点开「打开」菜单。', 6000);
				return;
			}
			const args = c.args.map((a) => a.replace(/\{path\}/g, abs));
			try {
				spawn(c.cmd, args, { detached: true, stdio: 'ignore' }).unref();
			} catch (e) {
				new Notice(`启动 ${c.name} 失败：${String((e && e.message) || e)}（若依赖 PATH，请填写可执行文件的绝对路径）`, 10000);
			}
			return;
		}
		const def = OPEN_APPS[appId];
		if (!def || !def.macApp) {
			new Notice(`未知的打开方式：${appId}`);
			return;
		}
		if (process.platform !== 'darwin') {
			new Notice(`${def.label} 打开方式当前仅支持 macOS；可在设置里用自定义命令替代。`, 8000);
			return;
		}
		try {
			// open -a 走 LaunchServices 找应用，不依赖 Obsidian 进程 PATH；参数数组不经 shell，中文/空格路径安全
			spawn('open', ['-a', def.macApp, abs], { detached: true, stdio: 'ignore' }).unref();
		} catch (e) {
			new Notice(`启动 ${def.label} 失败：${String((e && e.message) || e)}`, 8000);
		}
	}

	/* Orca 适配器：直接用 --worktree path:<绝对路径> 开新窗口（已注册即一步到位，
	 * 真机实测 selector 有效；repo list 里的 id 是响应包装 id 之外另有仓库 id，
	 * 但 path selector 无需 id，也就不依赖 repo add 的返回结构）。
	 * 未注册（selector_not_found）时先确认再 repo add 后重开；各步失败均 Notice 透出。 */
	async openWithOrca(abs) {
		const cli = this.resolveOrcaCli();
		if (!cli) {
			new Notice('未找到 orca CLI：请确认 Orca 已安装，或在插件设置里填写 orca 可执行文件路径。', 8000);
			return;
		}
		const runOrca = (args, timeoutMs) => runProcess(cli, args, timeoutMs);
		const parseJson = (r) => {
			try {
				return JSON.parse(r.out);
			} catch (e) {
				return null;
			}
		};
		const errMsg = (r, d) =>
			((d && d.error && d.error.message) || r.err || r.out || '未知错误').slice(0, 300);

		const first = await runOrca(['open', '--new-window', '--worktree', 'path:' + abs, '--json'], 30000);
		const firstData = parseJson(first);
		if (firstData && firstData.ok) {
			new Notice(`已用 Orca 打开：${(firstData.result && firstData.result.label) || shortName(abs)}`, 5000);
			return;
		}
		const notFound =
			firstData &&
			firstData.ok === false &&
			firstData.error &&
			(firstData.error.code === 'selector_not_found' || /not found/i.test(firstData.error.message || ''));
		if (!notFound) {
			new Notice(`Orca 打开失败：${errMsg(first, firstData)}`, 10000);
			return;
		}
		const self = this;
		new ConfirmModal(
			this.app,
			'在 Orca 中注册并打开',
			`Orca 中尚未注册该目录：\n${abs}\n\n点击「注册并打开」将执行 orca repo add（--kind git）注册它，随后在新窗口打开。该目录会出现在 Orca 的项目列表里，不需要时可在 Orca 中移除。`,
			async () => {
				const add = await runOrca(['repo', 'add', '--path', abs, '--kind', 'git', '--json'], 20000);
				const addData = parseJson(add);
				if ((addData && addData.ok === false) || (!add.ok && !addData)) {
					new Notice(`orca repo add 失败：${errMsg(add, addData)}`.trim(), 10000);
					return;
				}
				const open = await runOrca(['open', '--new-window', '--worktree', 'path:' + abs, '--json'], 30000);
				const openData = parseJson(open);
				if (!openData || openData.ok === false) {
					new Notice(`Orca 打开失败：${errMsg(open, openData)}`, 10000);
					return;
				}
				new Notice(`已在 Orca 注册并打开：${shortName(abs)}`, 6000);
			},
			'注册并打开'
		).open();
	}

	async actAll(rows, op) {
		for (const r of rows) {
			if (r.state === 'off') await this.act(r, op, true);
		}
		await this.refresh();
	}

	async act(r, op, silent = false) {
		if (this.loading || this.acting || this.plugin.setupBusy) return;
		if (op === 'push') return this.wizard('push', r.path);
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
			if (r.state !== 'off' && (op === 'hide' || op === 'purge')) {
				// deinit 会删除被忽略的文件，stash -u 无法保留它们。
				const ignored = await git(['-C', abs, 'ls-files', '-oi', '--exclude-standard', '-z']);
				if (!ignored.ok || ignored.out) {
					new Notice('请先备份并移出子仓库中被忽略的文件，避免卸载时丢失。', 8000);
					return;
				}
			}
			if (op === 'init') {
				// 恢复与初始化同一条命令：git submodule update --init [--recursive] -- <path>
				const route = this.routeFor(r.path);
				const args = ['submodule', 'update', '--init'];
				if (this.plugin.settings.recursiveInit) args.push('--recursive');
				args.push('--', route.pathspec);
				const res = await git(args, route.cwdAbs);
				if (!res.ok) return this.noticeErr(r.offKind === 'local' ? '取消隐藏' : '初始化', res);
				new Notice(
					r.offKind === 'local' ? `已取消隐藏：${shortName(r.path)}（本地恢复，未联网）` : `已初始化并拉取：${shortName(r.path)}`
				);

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
			} else if (op === 'commit') {
				/* 弹窗收集备注（必填）→ git add -A + git commit。
				 * detached HEAD 时拒绝：游离提交不属于任何分支，后续无法推送、
				 * 深度移除的安全检查③也会拦截，故在这里先挡下。 */
				const bRes = await git(['-C', abs, 'rev-parse', '--abbrev-ref', 'HEAD']);
				const branchNow = bRes.ok ? bRes.out : '?';
				if (!branchNow || branchNow === 'HEAD' || branchNow === '?') {
					new Notice(`${shortName(r.path)} 处于 detached HEAD 或分支异常，提交会产生游离提交；请先在子仓库里切换/新建分支。`, 8000);
					return;
				}
				const st = await git(['-C', abs, 'status', '--porcelain', '-uall']);
				if (!st.ok) return this.noticeErr('读取改动', st);
				const dirtyNow = countLines(st.out);
				if (!dirtyNow) {
					new Notice(`${shortName(r.path)} 没有可提交的改动。`);
					return;
				}
				const self = this;
				new CommitModal(this.app, shortName(r.path), dirtyNow, async (msg) => {
					self.acting = { op: 'commit', path: r.path };
					self.render();
					try {
						const add = await git(['-C', abs, 'add', '-A']);
						if (!add.ok) {
							self.noticeErr('暂存改动', add);
							return;
						}
						const cm = await git(['-C', abs, 'commit', '-m', msg]);
						if (!cm.ok) {
							// 典型失败：子仓库未配置 user.name / user.email，git 报错原文会给出指引
							self.noticeErr('提交', cm);
							return;
						}
						const head = await git(['-C', abs, 'rev-parse', '--short', 'HEAD']);
						new Notice(`已提交：${shortName(r.path)} @ ${head.ok ? head.out : '?'}`, 6000);
					} finally {
						self.acting = null;
					}
					await self.refresh();
					try {
						const og = self.app.plugins && self.app.plugins.plugins && self.app.plugins.plugins['obsidian-git'];
						if (og && typeof og.refresh === 'function') og.refresh();
					} catch (e) { /* 联动失败不影响主流程 */ }
				}).open();
				return; // 后续收尾由 Modal 回调自行完成
			} else if (op === 'updateptr') {
				/* 前进方向：把父库记录的 gitlink 指针更新为子仓库当前 HEAD。
				 * ① 先在父库核对指针（distinct from align 的回退方向）；
				 * ② detached HEAD 拒绝（与提交/推送口径一致）；
				 * ③ HEAD 尚未推送时先警告确认；
				 * ④ 弹窗收集父库 commit 说明（留空则只暂存不提交）。 */
				const route = this.routeFor(r.path);
				const headRes = await git(['-C', abs, 'rev-parse', 'HEAD']);
				if (!headRes.ok || !headRes.out) return this.noticeErr('读取子仓库 HEAD', headRes);
				const newSha = headRes.out;

				const pinRes = await git(['ls-files', '-s', '--', route.pathspec], route.cwdAbs);
				if (!pinRes.ok) return this.noticeErr('读取父库指针', pinRes);
				const cols = pinRes.out ? pinRes.out.split(/\s+/) : [];
				const oldSha = cols[1] || '';
				if (!oldSha) {
					new Notice(`父库中没有找到 ${shortName(r.path)} 的 gitlink 记录，无法更新指针。`, 8000);
					return;
				}
				if (oldSha === newSha) {
					new Notice(`父库指针已是最新（${shortName(r.path)} @ ${shortSha(newSha)}），无需更新。`, 5000);
					return;
				}

				const bRes = await git(['-C', abs, 'rev-parse', '--abbrev-ref', 'HEAD']);
				const branch = bRes.ok ? bRes.out : '?';
				if (!branch || branch === 'HEAD' || branch === '?') {
					new Notice(`${shortName(r.path)} 处于 detached HEAD，拒绝更新指针：请先在子仓库里切换或新建分支。`, 8000);
					return;
				}

				// 未推送检查：无 upstream 或领先 upstream → 需要用户确认
				const up = await git(['-C', abs, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
				let unpushed = false;
				let upDetail = '';
				if (!up.ok) {
					unpushed = true;
					upDetail = '当前分支还没有 upstream';
				} else {
					const ahead = await git(['-C', abs, 'rev-list', '--count', `${up.out}..HEAD`]);
					const n = ahead.ok ? parseInt(ahead.out, 10) || 0 : 0;
					if (n > 0) {
						unpushed = true;
						upDetail = `相对 ${up.out} 领先 ${n} 个提交`;
					}
				}

				const self = this;
				const openPointerModal = () => {
					new PointerModal(
						self.app,
						shortName(r.path),
						oldSha,
						newSha,
						r.dirty,
						`更新子仓库指针：${shortName(r.path)} @ ${shortSha(newSha)}`,
						async (msg) => {
							self.acting = { op: 'updateptr', path: r.path };
							self.render();
							try {
								const mod = self.rootModules.find((m) => m.path === r.path);
								if (mod && isLocalSource(mod.url)) {
									try { await self.plugin.setup().keepLocalVersion(r.path, mod.url, newSha); }
									catch (e) { new Notice(e.message, 8000); return; }
								}
								// 只暂存该 gitlink 路径，不碰父库其他改动
								const add = await self.plugin.git(['-C', route.cwdAbs, '--literal-pathspecs', 'add', '--', route.pathspec]);
								if (!add.ok) {
									self.noticeErr('暂存父库指针', add);
									return;
								}
								if (msg) {
									// git commit -- <path>：只提交该 gitlink，父库其他已暂存改动保持原样
									const cm = await self.plugin.git(['-C', route.cwdAbs, '--literal-pathspecs', 'commit', '-m', msg, '--', route.pathspec]);
									if (!cm.ok) {
										self.noticeErr('提交父库指针', cm);
										return;
									}
									new Notice(
										`已更新父库指针并提交：${shortName(r.path)} ${shortSha(oldSha)} → ${shortSha(newSha)}`,
										6000
									);
								} else {
									new Notice(
										`已暂存父库指针（未提交）：${shortName(r.path)} ${shortSha(oldSha)} → ${shortSha(newSha)}，可在父库自行提交`,
										8000
									);
								}
								if (route.cwdAbs !== root) {
									new Notice(
										'嵌套子仓库的指针已在其父级子仓库中更新；如该父级本身也是子仓库，请再对其点击「更新父库指针」。',
										8000
									);
								}
							} finally {
								self.acting = null;
							}
							await self.refresh();
							try {
								const og = self.app.plugins && self.app.plugins.plugins && self.app.plugins.plugins['obsidian-git'];
								if (og && typeof og.refresh === 'function') og.refresh();
							} catch (e) { /* 联动失败不影响主流程 */ }
						}
					).open();
				};

				if (unpushed) {
					new ConfirmModal(
						this.app,
						'子仓库提交尚未推送',
						`${shortName(r.path)} 的当前提交 ${shortSha(newSha)}（分支 ${branch}）尚未推送到远端：${upDetail}。\n\n若此时更新父库指针，父库将指向远端不存在的提交，其他人克隆父库时可能拉取不到这个子仓库版本。\n\n建议先「推送」再更新指针。仍要继续吗？`,
						openPointerModal,
						'仍然更新'
					).open();
					return;
				}
				openPointerModal();
				return; // 后续收尾由 Modal 回调自行完成
			} else if (op === 'checkoutbranch') {
				/* detached HEAD 恢复出口：只在分离头指针时出现（对齐父库指针 / 初始化后）。
				 * 目标分支按优先级：reflog 最近切出的本地分支 → 唯一本地分支 → 弹窗选本地分支
				 * → 本地无分支时从远端分支创建跟踪分支。普通 checkout，不 reset --hard。 */
				const finish = async () => {
					await this.refresh();
					try {
						const og = this.app.plugins && this.app.plugins.plugins && this.app.plugins.plugins['obsidian-git'];
						if (og && typeof og.refresh === 'function') og.refresh();
					} catch (e) { /* 联动失败不影响主流程 */ }
				};
				const self = this;
				const doCheckout = async (branchName) => {
					self.acting = { op: 'checkoutbranch', path: r.path };
					self.render();
					try {
						const res = await self.plugin.git(['-C', abs, 'checkout', branchName]);
						if (!res.ok) {
							self.noticeErr(`切回分支 ${branchName}`, res);
							return;
						}
						new Notice(`已切回分支：${shortName(r.path)} → ${branchName}`, 6000);
					} finally {
						self.acting = null;
					}
					await finish();
				};

				const bList = await git(['-C', abs, 'for-each-ref', '--format=%(refname:short)', 'refs/heads']);
				const localBranches = bList.ok ? bList.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];

				let target = '';
				// ① reflog 最近一次 "checkout: moving from <branch> to <sha>"，且该本地分支仍存在
				const reflog = await git(['-C', abs, 'reflog', '-n', '30', '--format=%gs']);
				if (reflog.ok) {
					for (const line of reflog.out.split('\n')) {
						const m = line.trim().match(/^checkout: moving from (.+?) to /);
						if (m && localBranches.includes(m[1])) {
							target = m[1];
							break;
						}
					}
				}
				// ② 唯一本地分支
				if (!target && localBranches.length === 1) target = localBranches[0];
				// ③ 多本地分支 → 弹窗选择
				if (!target && localBranches.length > 1) {
					new BranchPickModal(this.app, shortName(r.path), localBranches, (b) => doCheckout(b)).open();
					return;
				}
				// ④ 本地无分支 → 从远端分支创建本地跟踪分支（git checkout <name> 会 DWIM 建跟踪）
				if (!target && localBranches.length === 0) {
					const rList = await git(['-C', abs, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes']);
					const remoteNames = rList.ok ? rList.out.split('\n').map((s) => s.trim()).filter((s) => s && s.includes('/') && !/\/HEAD$/.test(s)) : [];
					const candidates = [...new Set(remoteNames.map((s) => s.replace(/^[^/]+\//, '')))];
					if (!candidates.length) {
						new Notice(`子仓库 ${shortName(r.path)} 没有任何本地或远端分支，无法切回；请先在子仓库里创建分支。`, 8000);
						return;
					}
					if (candidates.length === 1) {
						await doCheckout(candidates[0]);
						return;
					}
					new BranchPickModal(this.app, shortName(r.path), candidates, (b) => doCheckout(b)).open();
					return;
				}
				if (!target) {
					new Notice(`无法确定 ${shortName(r.path)} 要切回的分支，请在子仓库里手动 checkout。`, 6000);
					return;
				}
				await doCheckout(target);
				return; // doCheckout 内部已刷新
			} else if (op === 'align') {
				if (r.dirty > 0) {
					new Notice(`${shortName(r.path)} 有 ${r.dirty} 条未提交改动，请先提交或处理后再对齐（已中止，避免丢失）。`, 6000);
					return;
				}
				const routeA = this.routeFor(r.path);
				const res = await git(['submodule', 'update', '--', routeA.pathspec], routeA.cwdAbs);
				if (!res.ok) return this.noticeErr('对齐', res);
				new Notice(`已对齐父库指针：${shortName(r.path)}`);
			} else if (op === 'hide') {
				if (r.dirty > 0) {
					const today = new Date().toISOString().slice(0, 10);
					const st = await git(['-C', abs, 'stash', 'push', '-u', '-m', `${STASH_TAG} ${today}`]);
					if (!st.ok) return this.noticeErr('暂存', st);
				}
				const routeH = this.routeFor(r.path);
				const res = await git(['submodule', 'deinit', '-f', '--', routeH.pathspec], routeH.cwdAbs);
				if (!res.ok) return this.noticeErr('隐藏', res);
				try {
					if (fs.existsSync(abs) && fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
				} catch (e) { /* 空目录清理失败可忽略 */ }
				new Notice(`已隐藏：${shortName(r.path)}（重新初始化即可恢复）`);
			} else if (op === 'purge') {
				/* 深度移除 = 隐藏(deinit) + 删除 .git/modules 下的 git 数据目录。
				 * 父库侧的 .gitmodules 与 gitlink 锁定指针不动，面板仍显示"未初始化"，
				 * 随时可重新初始化（需联网从远端重新克隆）。 */
				if (this.rootModules.some((m) => m.path === r.path && isLocalSource(m.url))) {
					new Notice('该子库只有本机来源。请先推送并更新父库共享地址，再深度移除。', 8000);
					return;
				}
				const gd = gitdirForPath(root, r.path, this.rootModules, this.plugin.gitBinary());
				if (!gd) {
					new Notice('未找到该子仓库的 git 数据目录，可能已深度移除过，无需重复操作。', 6000);
					return;
				}
				// 显式 --git-dir 指向子仓库 git 数据目录（不依赖 cwd 解析）
				const gdc = (a) => this.plugin.git(['--git-dir', gd, ...a]);

				// 安全检查 ①：git 数据里有任何 stash（含隐藏前自动暂存的 ob-hide）→ 拒绝
				const stash = await gdc(['stash', 'list']);
				if (stash.ok && stash.out) {
					new Notice(
						`${shortName(r.path)} 的 git 数据里有 stash 暂存记录（可能是隐藏前自动暂存的改动），深度移除会永久丢失。请先"初始化并拉取"恢复并处理后再深度移除。`,
						10000
					);
					return;
				}
				// 安全检查 ②：工作区有未提交改动 → 拒绝
				if (r.state !== 'off' && r.dirty > 0) {
					new Notice(`${shortName(r.path)} 有 ${r.dirty} 条未提交改动，深度移除会永久丢失。请先提交并推送后再操作。`, 10000);
					return;
				}
				// 安全检查 ③：当前 HEAD 必须已在某个远端分支上（否则本地独有提交会被永久删除）
				const headRes = await gdc(['rev-parse', 'HEAD']);
				if (!headRes.ok || !headRes.out) {
					new Notice('无法读取该子仓库的 HEAD，为安全起见拒绝深度移除。', 8000);
					return;
				}
				const contains = await gdc(['branch', '-r', '--contains', headRes.out]);
				if (!contains.ok || !contains.out) {
					new Notice(
						`当前 HEAD（${shortSha(headRes.out)}）不在任何远端分支上——本地独有的提交会被永久删除，已拒绝。请先推送再深度移除。`,
						10000
					);
					return;
				}

				const nested = findGitDirs(path.join(gd, 'modules'));
				const relGd = path.relative(path.join(root, '.git'), gd).split(path.sep).join('/');
				const self = this;
				new ConfirmModal(
					this.app,
					'深度移除子仓库',
					`将删除 ${r.path} 的 git 数据目录：\n.git/${relGd}` +
						(nested.length ? `\n\n注意：其中还嵌套着 ${nested.length} 个子仓库的 git 数据，将一并删除。` : '') +
						`\n\n父仓库中的记录（.gitmodules 与锁定指针）保持不变，面板仍会显示"未初始化"，随时可重新初始化拉取。\n恢复需要联网从远端重新克隆（私有 Gitea 需 Tailscale 在线）。` +
						`\n\n已通过安全检查：无 stash 暂存、当前 HEAD 在远端分支上。`,
					async () => {
						self.acting = { op: 'purge', path: r.path };
						self.render();
						try {
							if (r.state !== 'off') {
								const routeP = self.routeFor(r.path);
								const res = await self.plugin.git(['submodule', 'deinit', '-f', '--', routeP.pathspec], routeP.cwdAbs);
								if (!res.ok) {
									self.noticeErr('隐藏（深度移除前置步骤）', res);
									return;
								}
							}
							try {
								fs.rmSync(gd, { recursive: true, force: true });
							} catch (e) {
								new Notice('删除 git 数据目录失败：' + String((e && e.message) || e), 8000);
								return;
							}
							try {
								const abs2 = path.join(root, r.path);
								if (fs.existsSync(abs2) && fs.readdirSync(abs2).length === 0) fs.rmdirSync(abs2);
							} catch (e) {
								/* 空目录清理失败可忽略 */
							}
							new Notice(`已深度移除：${shortName(r.path)}（磁盘空间已释放，恢复需联网重新克隆）`, 6000);
						} finally {
							self.acting = null;
						}
						await self.refresh();
						try {
							const og = self.app.plugins && self.app.plugins.plugins && self.app.plugins.plugins['obsidian-git'];
							if (og && typeof og.refresh === 'function') og.refresh();
						} catch (e) {
							/* 联动失败不影响主流程 */
						}
					},
					'确认深度移除'
				).open();
				return; // 后续收尾由 Modal 回调自行完成
			} else if (op === 'open' || op.indexOf('openwith:') === 0) {
				if (!fs.existsSync(abs)) {
					new Notice('目录不存在（未初始化），先初始化再打开。');
					return;
				}
				if (op === 'open') {
					const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
					spawn(cmd, [abs], { detached: true, stdio: 'ignore' }).unref();
				} else {
					await this.launchOpenApp(op.slice('openwith:'.length), abs);
				}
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
		const loaded = (await this.loadData()) || {};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
		// openWith 是嵌套对象：浅合并会被旧版本存档整块替换，这里逐一补默认值
		this.settings.openWith = Object.assign({}, DEFAULT_SETTINGS.openWith, loaded.openWith || {});
		this._repoRoot = null;

		this.registerView(VIEW_TYPE, (leaf) => new SubmoduleManagerView(leaf, this));

		this.addRibbonIcon('git-branch', '子仓库管理', () => this.activateView());

		this.addCommand({
			id: 'open-submodule-manager',
			name: '打开子仓库管理面板',
			callback: () => this.activateView(),
		});

		this.addSettingTab(new SMSettingTab(this.app, this));
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
			if (!file || !file.children || file.path === '/') return;
			menu.addItem((item) => item.setTitle('转为子仓库').setIcon('git-branch').onClick(async () => {
				const view = await this.activateView();
				if (view) view.wizard('add', file.path);
			}));
		}));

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

	setup() {
		return new SetupGit(this.gitBinary(), this.app.vault.adapter.basePath);
	}

	async detectRepoRoot() {
		const state = await this.setup().location();
		this._repoRoot = state.root || null;
		return this._repoRoot;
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
		await workspace.revealLeaf(leaf);
		return leaf.view;
	}
};

// 供测试脚本在隔离环境中调用内部逻辑
module.exports.__internals = { SetupModal, parseCustomOpeners, OPEN_APPS, normalizeRepoUrl, parseStatus, SetupGit, validRemote, displayRemote, redactGit, SubmoduleManagerView };
