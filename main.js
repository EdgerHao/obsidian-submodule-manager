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

const { Plugin, ItemView, Notice, PluginSettingTab, Setting, Modal, Menu, MarkdownRenderer } = require('obsidian');
const { execFile, spawn } = require('child_process');
const httpMod = require('http');
const httpsMod = require('https');
const { PassThrough } = require('stream');
const crypto = require('crypto');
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
	release: {                // 发版（tag + Release + 附件上传）设置
		giteaTokenEnc: '',    // Gitea 访问令牌（safeStorage 加密后的 base64；空=未走此通道）
		githubTokenEnc: '',   // GitHub 访问令牌（同上；优先使用本机 gh CLI 登录态）
		tokenStore: {},       // 令牌实际存放通道：kind -> 'keychain' | 'safeStorage' | ''（设置页状态展示用）
		versionPref: 'semver', // 版本建议偏好：semver | date（实际建议仍以仓库历史写法为准）
		notesTemplate: '',    // 新建发版的说明模板（初始内容）
		excludeGlobs: '~$*, *.pre.md', // 默认排除的附件（逗号分隔通配，匹配文件名或相对路径）
		defaultGiteaSite: '', // Gitea 站点根默认值（如 https://git.example.org:3000）：设置页测试连接与 SSH 远端子仓库的兜底
		giteaSites: {},       // host(含端口) -> Gitea 站点根（对话框里显式修正时记录，优先级最高）
		history: {},          // 子仓库路径 -> { lastTag, lastFiles, lastBody, latest, draft }
	},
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

		/* ---- 发版（tag + Release + 附件上传）---- */
		containerEl.createEl('h4', { text: '发版（Release）' });

		const testGitea = async () => {
			const sites = this.plugin.settings.release.giteaSites || {};
			const host = Object.keys(sites)[0];
			const siteRoot = String((host && sites[host]) || this.plugin.settings.release.defaultGiteaSite || '')
				.trim()
				.replace(/\/+$/, '');
			if (!siteRoot) {
				new Notice('还没有 Gitea 站点地址：请在下方「Gitea 站点根（默认）」填一次（含端口，有子路径带上）。', 8000);
				return;
			}
			const token = await this.plugin.resolveGiteaToken();
			if (!token) {
				new Notice('请先在上方粘贴 Gitea 访问令牌。');
				return;
			}
			const a = new GiteaAdapter(
				{ kind: 'gitea', apiBase: siteRoot + '/api/v1', webBase: siteRoot, owner: 'test', repo: 'test', host: host || 'default' },
				token
			);
			const r = await a.whoAmI().catch((e) => ({ ok: false, err: String(e && e.message) }));
			new Notice(
				r.ok ? `连接成功：${r.login}${r.version ? ' · Gitea ' + r.version : ''}（${siteRoot}）` : '连接失败：' + r.err,
				r.ok ? 5000 : 9000
			);
		};
		const testGithub = async () => {
			const token = await this.plugin.resolveGithubToken();
			if (!token) {
				new Notice('未配置 GitHub 令牌，也没有检测到本机 gh CLI 登录。可安装并登录 gh（gh auth login），或在上方保存令牌。', 9000);
				return;
			}
			const a = new GithubAdapter(
				{ kind: 'github', apiBase: 'https://api.github.com', webBase: 'https://github.com', owner: 'test', repo: 'test' },
				token
			);
			const r = await a.whoAmI().catch((e) => ({ ok: false, err: String(e && e.message) }));
			new Notice(r.ok ? `连接成功：${r.login}（GitHub）` : '连接失败：' + r.err, r.ok ? 5000 : 9000);
		};
		const tokenField = (kind, name, baseDesc, testFn) => {
			const stateText = () => {
				const where = (this.plugin.settings.release.tokenStore || {})[kind];
				if (where === 'keychain') return baseDesc + '\n当前状态：已存入 macOS 钥匙串 ✓（系统加密；输入新令牌回车即替换）';
				if (where === 'safeStorage') return baseDesc + '\n当前状态：已加密保存 ✓（safeStorage；输入新令牌回车即替换）';
				return baseDesc + '\n当前状态：未保存。粘贴令牌回车即加密保存（macOS 存入钥匙串）。';
			};
			const setting = new Setting(containerEl)
				.setName(name)
				.setDesc(stateText())
				.addText((t) => {
					t.inputEl.type = 'password';
					t.setPlaceholder('粘贴令牌，回车即加密保存');
					t.onChange(async (v) => {
						const val = v.trim();
						if (!val) return;
						const res = await this.plugin.storeToken(kind, val);
						setting.setDesc(stateText());
						t.setValue('');
						new Notice(res.note, 8000);
					});
				})
				.addButton((b) => b.setButtonText('测试连接').onClick(() => testFn()))
				.addExtraButton((b) =>
					b.setIcon('eraser').setTooltip('清除已保存的令牌').onClick(async () => {
						await this.plugin.clearToken(kind);
						setting.setDesc(stateText());
						new Notice('已清除保存的令牌。');
					})
				);
		};
		tokenField(
			'gitea',
			'Gitea 访问令牌',
			'用于建 Release、上传附件和读取实例附件限制（推 tag 仍走 git 自己的凭据）。一个令牌按平台存一份，该 Gitea 站点上所有子仓库发版共用，无需按仓库配置；需要账号对仓库的读写权限。保存时用系统密钥链加密（macOS 存入钥匙串），绝不明文落盘。',
			testGitea
		);
		tokenField(
			'github',
			'GitHub 访问令牌',
			'优先使用本机已登录的 gh CLI（gh auth login），无需在此保存；没有 gh 时才用这里的令牌。',
			testGithub
		);

		new Setting(containerEl)
			.setName('Gitea 站点根（默认）')
			.setDesc(
				'Gitea 的网页/API 地址，含端口与子路径，如 https://git.example.org:3000 或 http://100.111.110.31:3000/git。' +
					'用于设置页「测试连接」和 SSH 远端子仓库的发版兜底。优先级：发版对话框里按站点修正的值 > 子仓库远端地址自动推导 > 这里。'
			)
			.addText((t) =>
				t.setPlaceholder('https://git.example.org:3000')
					.setValue(this.plugin.settings.release.defaultGiteaSite || '')
					.onChange(async (v) => {
						this.plugin.settings.release.defaultGiteaSite = v.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('版本建议偏好')
			.setDesc('实际建议以仓库已有的 tag 写法为准；这里决定同仓库两种写法都存在时优先展示哪种。')
			.addDropdown((d) => {
				d.addOption('semver', '语义版本（vX.Y.Z）');
				d.addOption('date', '日期型（前缀-YYYYMMDD-HHMM）');
				d.setValue(this.plugin.settings.release.versionPref || 'semver');
				d.onChange(async (v) => {
					this.plugin.settings.release.versionPref = v;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName('发版说明模板')
			.setDesc('新建发版时说明框的初始内容（Markdown）。支持后可在对话框里点「载入上一版说明」覆盖。')
			.addTextArea((t) => {
				t.setPlaceholder('### 本版改动\n- \n\n### 交付物\n- ');
				t.setValue(this.plugin.settings.release.notesTemplate || '');
				t.onChange(async (v) => {
					this.plugin.settings.release.notesTemplate = v;
					await this.plugin.saveSettings();
				});
				t.inputEl.rows = 4;
				t.inputEl.style.width = '100%';
			});

		new Setting(containerEl)
			.setName('默认排除的附件')
			.setDesc('逗号分隔的通配规则（支持 * ?，匹配文件名或相对路径）。默认排除 Word 临时文件和导出中间文件。')
			.addText((t) =>
				t.setValue(this.plugin.settings.release.excludeGlobs || '').onChange(async (v) => {
					this.plugin.settings.release.excludeGlobs = v.trim();
					await this.plugin.saveSettings();
				})
			);
	}
}

/* ---------------- 确认/输入对话框（Obsidian 原生 Modal，统一收尾防残留忙碌态） ---------------- */

class ActionModal extends Modal {
	constructor(app, onCancel) {
		super(app);
		this.onCancel = typeof onCancel === 'function' ? onCancel : null;
		this.settled = false;
	}

	confirm(fn) {
		if (this.settled) return;
		this.settled = true;
		this.close();
		try {
			if (typeof fn === 'function') fn();
		} catch (e) {
			if (this.onCancel) this.onCancel();
			throw e;
		}
	}

	onClose() {
		if (this.settled) return;
		this.settled = true;
		if (this.contentEl && typeof this.contentEl.empty === 'function') this.contentEl.empty();
		if (this.onCancel) this.onCancel();
	}
}

class ConfirmModal extends ActionModal {
	constructor(app, title, body, onOk, okLabel, onCancel) {
		super(app, onCancel);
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
			.onclick = () => this.confirm(() => this.onOk && this.onOk());
	}
}

/* ---------------- 提交备注输入框（必填，空备注禁止提交） ---------------- */

class CommitModal extends ActionModal {
	constructor(app, name, dirty, onSubmit, onCancel) {
		super(app, onCancel);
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
			this.confirm(() => this.onSubmit(msg));
		};
		ta.addEventListener('input', () => {
			btnOk.disabled = !ta.value.trim();
		});
		ta.addEventListener('keydown', (evt) => {
			if ((evt.ctrlKey || evt.metaKey) && evt.key === 'Enter' && ta.value.trim()) btnOk.onclick();
		});
		setTimeout(() => {
			if (!this.settled) ta.focus();
		}, 50);
	}
}

/* ---------------- 父库指针更新弹窗（说明可留空=只暂存） ---------------- */

class PointerModal extends ActionModal {
	constructor(app, name, oldSha, newSha, dirty, initial, onSubmit, onCancel) {
		super(app, onCancel);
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
			this.confirm(() => this.onSubmit(msg));
		};
		ta.addEventListener('keydown', (evt) => {
			if ((evt.ctrlKey || evt.metaKey) && evt.key === 'Enter') btnOk.onclick();
		});
		setTimeout(() => {
			if (this.settled) return;
			ta.focus();
			ta.select();
		}, 50);
	}
}

/* ---------------- 分支选择弹窗（detached HEAD 恢复时多分支挑选） ---------------- */

class BranchPickModal extends ActionModal {
	constructor(app, name, branches, onPick, onCancel) {
		super(app, onCancel);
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
			this.confirm(() => this.onPick(v));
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


/* ---------------- 发版：通用工具 ---------------- */

/* 附件大小显示（列表用）；结果块用 resultSize（与 thesis-release 回报一致，23.9M） */
function humanSize(bytes) {
	const n = Number(bytes) || 0;
	if (n < 1024) return n + ' B';
	if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
	if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
	return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}
function resultSize(bytes) {
	const mb = (Number(bytes) || 0) / (1024 * 1024);
	return (mb >= 100 ? Math.round(mb) : mb.toFixed(1)) + 'M';
}

/* 极简通配匹配（只支持 * ?），匹配文件名或以 / 分隔的相对路径，大小写不敏感 */
function globToRegExp(glob) {
	let re = '';
	for (const ch of String(glob)) {
		if (ch === '*') re += '[^/]*';
		else if (ch === '?') re += '[^/]';
		else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	}
	return new RegExp('(^|/)' + re + '$', 'i');
}
function isExcludedRel(rel, regexes) {
	return regexes.some((re) => re.test(rel));
}
function parseGlobs(text) {
	return String(text || '')
		.split(/[,;\n]/)
		.map((s) => s.trim())
		.filter(Boolean)
		.map(globToRegExp);
}

function sha256File(file) {
	return new Promise((resolve, reject) => {
		const h = crypto.createHash('sha256');
		const s = fs.createReadStream(file);
		s.on('data', (c) => h.update(c));
		s.on('error', reject);
		s.on('end', () => resolve(h.digest('hex')));
	});
}

/* 令牌加密落盘：Electron safeStorage（系统密钥链）。
 * 不可用或失败时返回 ''，调用方退回「仅本次会话」；绝不明文写进设置。 */
function safeStorageApi() {
	try {
		const electron = require('electron');
		if (electron && electron.safeStorage && typeof electron.safeStorage.isEncryptionAvailable === 'function')
			return electron.safeStorage;
	} catch (e) { /* 测试环境 / 非桌面端 */ }
	return null;
}
function canEncryptSecret() {
	const ss = safeStorageApi();
	return !!(ss && ss.isEncryptionAvailable());
}
function encryptSecret(plain) {
	if (!plain || !canEncryptSecret()) return '';
	try {
		return safeStorageApi().encryptString(String(plain)).toString('base64');
	} catch (e) {
		return '';
	}
}
function decryptSecret(enc) {
	if (!enc) return '';
	const ss = safeStorageApi();
	if (!ss) return '';
	try {
		return ss.decryptString(Buffer.from(String(enc), 'base64'));
	} catch (e) {
		return '';
	}
}

/* safeStorage 在 Electron 里是主进程专用模块，Obsidian 插件（渲染进程）取不到——
 * 真机确认不可用。macOS 改走 /usr/bin/security 命令行直接读写同一个系统钥匙串，
 * 加密等级相同；其他平台退回「仅会话」。条目 ACL 只信任 security 工具本身。 */
const KEYCHAIN_SERVICE = 'obsidian-submodule-manager';

async function keychainSet(account, secret) {
	if (process.platform !== 'darwin') return false;
	const r = await runProcess('/usr/bin/security',
		['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w', secret, '-T', '/usr/bin/security'], 10000);
	return r.ok;
}
async function keychainGet(account) {
	if (process.platform !== 'darwin') return '';
	const r = await runProcess('/usr/bin/security',
		['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], 10000);
	return r.ok ? r.out.trim() : '';
}
async function keychainDelete(account) {
	if (process.platform !== 'darwin') return;
	await runProcess('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], 10000);
}

/* 把敏感串从任意错误文本里抹掉（适配层所有对外消息都要过一遍） */
function redactSecrets(s, secrets) {
	let out = String(s || '');
	for (const sec of secrets || []) {
		if (sec && typeof sec === 'string') out = out.split(sec).join('***');
	}
	return out;
}

/* Node http/https 的 JSON 请求（错误经 secrets 抹除，不回显令牌）。
 * 返回 { ok, status, json, text, err }；GET 请求跟随 30x 重定向。 */
function apiRequest(opts) {
	return new Promise((resolve) => {
		let u;
		try {
			u = new URL(opts.url);
		} catch (e) {
			resolve({ ok: false, status: 0, err: '地址无效' });
			return;
		}
		const mod = u.protocol === 'http:' ? httpMod : httpsMod;
		const req = mod.request(u, { method: opts.method || 'GET', headers: opts.headers || {} }, (res) => {
			const loc = res.headers && res.headers.location;
			if ([301, 302, 307, 308].includes(res.statusCode) && loc && !opts.body && !opts.stream) {
				res.resume();
				resolve(apiRequest({ ...opts, url: new URL(loc, u).href }));
				return;
			}
			const chunks = [];
			res.on('data', (c) => chunks.push(c));
			res.on('end', () => {
				const text = Buffer.concat(chunks).toString('utf8');
				let json = null;
				try {
					json = text ? JSON.parse(text) : null;
				} catch (e) { /* 非 JSON 响应原样保留 text */ }
				resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text, err: '' });
			});
			res.on('error', () => resolve({ ok: false, status: res.statusCode || 0, err: '读取响应失败' }));
		});
		req.on('error', (e) =>
			resolve({ ok: false, status: 0, err: redactSecrets(String((e && e.message) || e), opts.secrets) })
		);
		if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('请求超时')));
		if (opts.body != null) req.end(opts.body);
		else req.end();
	});
}

/* Gitea 附件上传的 multipart 首尾帧（纯函数，便于测试边界长度计算） */
function buildMultipartParts(filename) {
	const boundary = '----smBoundary' + crypto.randomBytes(12).toString('hex');
	const safeName = String(filename || 'attachment').replace(/["\\\r\n]/g, '_');
	const head = Buffer.from(
		`--${boundary}\r\n` +
			`Content-Disposition: form-data; name="attachment"; filename="${safeName}"\r\n` +
			'Content-Type: application/octet-stream\r\n\r\n',
		'utf8'
	);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
	return { boundary, head, tail };
}

/* 流式上传单个附件：Node http 直传，onProgress 上报文件字节进度。
 * （requestUrl 没有上传进度回调，这里必须走底层模块。） */
function streamUploadTo(opts) {
	return new Promise((resolve) => {
		let u;
		try {
			u = new URL(opts.url);
		} catch (e) {
			resolve({ ok: false, status: 0, err: '地址无效' });
			return;
		}
		const mod = u.protocol === 'http:' ? httpMod : httpsMod;
		const size = Number(opts.size) || 0;
		let head = null;
		let tail = null;
		const headers = { ...(opts.headers || {}) };
		let contentLength = size;
		if (opts.multipart) {
			const p = buildMultipartParts(opts.name || 'attachment');
			head = p.head;
			tail = p.tail;
			contentLength = size + p.head.length + p.tail.length;
			headers['Content-Type'] = 'multipart/form-data; boundary=' + p.boundary;
		} else {
			headers['Content-Type'] = 'application/octet-stream';
		}
		headers['Content-Length'] = contentLength;
		const req = mod.request(u, { method: 'POST', headers }, (res) => {
			const chunks = [];
			// 响应流必须挂 error 监听：上传中断连接重置时 IncomingMessage 会发 error，
			// 无监听会抛未捕获异常而不是走 resolve
			res.on('error', (e) =>
				resolve({ ok: false, status: res.statusCode || 0, err: redactSecrets(String((e && e.message) || e), opts.secrets) })
			);
			res.on('data', (c) => chunks.push(c));
			res.on('end', () => {
				const text = Buffer.concat(chunks).toString('utf8');
				let json = null;
				try {
					json = text ? JSON.parse(text) : null;
				} catch (e) { /* 保留原文 */ }
				resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text });
			});
		});
		req.on('error', (e) => resolve({ ok: false, status: 0, err: redactSecrets(String((e && e.message) || e), opts.secrets) }));
		const pt = new PassThrough();
		pt.pipe(req);
		if (head) pt.write(head);
		let written = 0;
		const src = fs.createReadStream(opts.filePath);
		src.on('data', (c) => {
			written += c.length;
			if (opts.onProgress) opts.onProgress(written, size);
		});
		src.on('error', (e) => {
			req.destroy();
			resolve({ ok: false, status: 0, err: '读取文件失败：' + String((e && e.message) || e) });
		});
		src.pipe(pt, { end: false });
		src.on('end', () => {
			if (tail) pt.write(tail);
			pt.end();
		});
	});
}

/* ---------------- 发版：平台识别与适配层 ---------------- */

/* 从 git 远端地址推导平台与 API 位置。
 * GitHub 固定 api.github.com；其余按 Gitea 处理：取 owner/repo 之前的路径作为站点根，
 * API = 站点根 + /api/v1。站点根优先级：按 host 的显式修正（siteOverrides，对话框学习）
 * > http(s) 远端自动推导 > 设置里的默认站点根（defaultSite，SSH 远端或无记录时兜底）。
 * SSH 远端推导出的 ssh:// 形态不是可访问的网页/API 地址，视为推导失败直接走默认值。 */
function parseReleaseTarget(rawUrl, siteOverrides = {}, defaultSite = '') {
	if (!rawUrl || isLocalSource(rawUrl)) return null;
	let url;
	try {
		url = validRemote(rawUrl);
	} catch (e) {
		return null;
	}
	let pathname = decodeURIComponent(url.pathname).replace(/\/+$/, '');
	if (pathname.toLowerCase().endsWith('.git')) pathname = pathname.slice(0, -4);
	const parts = pathname.split('/').filter(Boolean);
	if (parts.length < 2) return null;
	const owner = parts[parts.length - 2];
	const repo = parts[parts.length - 1];
	if (url.hostname.toLowerCase() === 'github.com') {
		return { kind: 'github', apiBase: 'https://api.github.com', webBase: 'https://github.com', owner, repo, host: url.host };
	}
	const origin = url.protocol + '//' + url.host;
	const override = siteOverrides[url.host] || siteOverrides[url.hostname] || '';
	const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
	const derivedFromRemote = isHttp ? (parts.length > 2 ? origin + '/' + parts.slice(0, -2).join('/') : origin) : '';
	const fallback = String(defaultSite || '').replace(/\/+$/, '');
	const siteRoot = String(override).replace(/\/+$/, '') || derivedFromRemote || fallback;
	return {
		kind: 'gitea',
		apiBase: siteRoot + '/api/v1',
		webBase: siteRoot,
		owner,
		repo,
		host: url.host,
		siteRoot,
		derived: !override,
	};
}

class ReleaseAdapter {
	constructor(target, token) {
		this.t = target;
		this.token = token || '';
		this.kind = target.kind;
	}
	get secrets() {
		return [this.token];
	}
	redact(s) {
		return redactSecrets(s, this.secrets);
	}
	headers(extra) {
		const h = {
			Accept: 'application/json',
			'User-Agent': 'obsidian-submodule-manager',
			...(this.token ? { Authorization: 'token ' + this.token } : {}),
			...extra,
		};
		return h;
	}
	repoApi(p) {
		return `${this.t.apiBase}/repos/${encodeURIComponent(this.t.owner)}/${encodeURIComponent(this.t.repo)}${p}`;
	}
	async request(method, url, payload, timeoutMs = 30000) {
		const r = await apiRequest({
			method,
			url,
			headers: this.headers(payload != null ? { 'Content-Type': 'application/json' } : {}),
			body: payload != null ? JSON.stringify(payload) : null,
			secrets: this.secrets,
			timeoutMs,
		});
		return r;
	}
	get(url) {
		return this.request('GET', url);
	}
	errText(r, fallback) {
		const detail = (r.json && (r.json.message || r.json.error)) || r.err || r.text || fallback || '';
		return this.redact(String(detail)).slice(0, 300);
	}
	compareUrl(a, b) {
		return `${this.t.webBase}/${this.t.owner}/${this.t.repo}/compare/${encodeURIComponent(a)}...${encodeURIComponent(b)}`;
	}
	assetsOf(rel) {
		return rel && Array.isArray(rel.assets) ? rel.assets : [];
	}
	releaseUrl(rel) {
		return (rel && (rel.html_url || rel.external_url)) || '';
	}
}

class GiteaAdapter extends ReleaseAdapter {
	async listReleases(limit = 12) {
		return this.request('GET', this.repoApi(`/releases?limit=${limit}&page=1`));
	}
	async getReleaseByTag(tag) {
		return this.request('GET', this.repoApi(`/releases/tags/${encodeURIComponent(tag)}`));
	}
	async createRelease(p) {
		return this.request('POST', this.repoApi('/releases'), {
			tag_name: p.tag,
			target_commitish: p.sha || '',
			name: p.title,
			body: p.body,
			draft: true,
			prerelease: false,
		});
	}
	async patchRelease(id, payload) {
		return this.request('PATCH', this.repoApi('/releases/' + id), payload);
	}
	async deleteRelease(id) {
		return this.request('DELETE', this.repoApi('/releases/' + id));
	}
	async uploadAsset(release, filePath, name, size, onProgress) {
		return streamUploadTo({
			url: this.repoApi(`/releases/${release.id}/assets?name=${encodeURIComponent(name)}`),
			headers: this.headers({}),
			filePath,
			size,
			multipart: true,
			name,
			onProgress,
			secrets: this.secrets,
		});
	}
	async deleteAsset(release, assetId) {
		return this.request('DELETE', this.repoApi(`/releases/${release.id}/assets/${assetId}`));
	}
	/* 实例附件限制（单文件上限 MB、类型白名单）；读取失败返回 null（按不限处理） */
	async limits() {
		const r = await this.request('GET', this.t.apiBase + '/settings/attachment', null, 15000);
		if (!r.ok || !r.json) return null;
		return {
			maxSizeBytes: Number(r.json.max_size) > 0 ? Number(r.json.max_size) * 1024 * 1024 : 0,
			allowedTypes: Array.isArray(r.json.allowed_types) ? r.json.allowed_types : [],
		};
	}
	async whoAmI() {
		const u = await this.request('GET', this.t.apiBase + '/user', null, 15000);
		if (!u.ok) return { ok: false, err: this.errText(u, '连接失败') };
		const v = await this.request('GET', this.t.apiBase + '/version', null, 15000);
		return { ok: true, login: (u.json && u.json.login) || '?', version: (v.ok && v.json && v.json.version) || '' };
	}
	assetDigest(asset) {
		return '';
	}
}

class GithubAdapter extends ReleaseAdapter {
	async listReleases(limit = 12) {
		return this.request('GET', this.repoApi(`/releases?per_page=${limit}`));
	}
	async getReleaseByTag(tag) {
		return this.request('GET', this.repoApi(`/releases/tags/${encodeURIComponent(tag)}`));
	}
	async createRelease(p) {
		return this.request('POST', this.repoApi('/releases'), {
			tag_name: p.tag,
			target_commitish: p.sha || '',
			name: p.title,
			body: p.body,
			draft: true,
			prerelease: false,
		});
	}
	async patchRelease(id, payload) {
		return this.request('PATCH', this.repoApi('/releases/' + id), payload);
	}
	async deleteRelease(id) {
		return this.request('DELETE', this.repoApi('/releases/' + id));
	}
	async uploadAsset(release, filePath, name, size, onProgress) {
		const base = String(release.upload_url || '').replace(/\{[^}]*\}\s*$/, '');
		if (!base) return { ok: false, status: 0, err: 'Release 响应缺少上传地址' };
		return streamUploadTo({
			url: `${base}?name=${encodeURIComponent(name)}`,
			headers: this.headers({}),
			filePath,
			size,
			multipart: false,
			onProgress,
			secrets: this.secrets,
		});
	}
	async deleteAsset(release, assetId) {
		return this.request('DELETE', this.repoApi('/releases/assets/' + assetId));
	}
	async limits() {
		return { maxSizeBytes: 2 * 1024 * 1024 * 1024, allowedTypes: [] }; // GitHub 单文件上限 2 GiB
	}
	async whoAmI() {
		const u = await this.request('GET', this.t.apiBase + '/user', null, 15000);
		return u.ok ? { ok: true, login: (u.json && u.json.login) || '?', version: '' } : { ok: false, err: this.errText(u, '连接失败') };
	}
	assetDigest(asset) {
		return asset && asset.digest ? String(asset.digest).replace(/^sha256:/i, '') : '';
	}
}

function makeAdapter(target, token) {
	return target.kind === 'github' ? new GithubAdapter(target, token) : new GiteaAdapter(target, token);
}

/* 探测本机 gh CLI 的登录令牌（GitHub 优先用 gh；找不到或未登录返回 ''） */
async function probeGhToken() {
	for (const bin of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
		const r = await runProcess(bin, ['auth', 'token'], 10000);
		const tok = r.out.trim();
		if (r.ok && /^[A-Za-z0-9_]{20,}$/.test(tok)) return tok;
	}
	return '';
}

/* ---------------- 发版：版本（tag）逻辑 ---------------- */

/* 识别仓库已有 tag 的写法：语义版本 / 日期型 / 其他 */
function classifyTags(tags) {
	const semver = [];
	const dates = [];
	const others = [];
	for (const t of tags || []) {
		const m = String(t).match(/^(v?)(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/);
		if (m) {
			semver.push({ tag: t, v: m[1] === 'v', major: +m[2], minor: +m[3], patch: +m[4], suffix: m[5] || '' });
			continue;
		}
		const d = String(t).match(/^(.+)-(\d{8})-(\d{4})(-r\d+)?$/);
		if (d) {
			dates.push({ tag: t, prefix: d[1], stamp: d[2] + '-' + d[3], retry: d[4] || '' });
			continue;
		}
		others.push(t);
	}
	semver.sort((a, b) => a.major - b.major || a.minor - b.minor || a.patch - b.patch || (a.suffix < b.suffix ? -1 : 1));
	dates.sort((a, b) => (a.prefix + a.stamp + a.retry).localeCompare(b.prefix + b.stamp + b.retry));
	return { semver, dates, others };
}

function pad2(n) {
	return String(n).padStart(2, '0');
}
function dateStamp(now) {
	const d = now || new Date();
	return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/* 日期型建议：撞名加 -rN（与 thesis-release 同规则） */
function nextDateTag(existingTags, prefix, now) {
	const tags = new Set(existingTags || []);
	const stamp = dateStamp(now);
	const base = `${prefix}-${stamp}`;
	if (!tags.has(base)) return base;
	for (let n = 2; n < 100; n++) {
		const t = `${base}-r${n}`;
		if (!tags.has(t)) return t;
	}
	return `${base}-r${Date.now()}`;
}

/* 版本建议：语义版本按同系列最近 tag 给 patch/minor/major 三个候选；
 * 日期型沿已有前缀递增；带不带 v 跟随仓库习惯。 */
function suggestVersions(tags, now, pref = 'semver') {
	const c = classifyTags(tags);
	const semverSug = [];
	const dateSug = [];
	const last = c.semver[c.semver.length - 1];
	if (last && !last.suffix) {
		const p = (s) => (last.v ? 'v' : '') + s;
		semverSug.push({ value: p(`${last.major}.${last.minor}.${last.patch + 1}`), label: 'patch' });
		semverSug.push({ value: p(`${last.major}.${last.minor + 1}.0`), label: 'minor' });
		semverSug.push({ value: p(`${last.major + 1}.0.0`), label: 'major' });
	}
	const prefixes = [...new Set(c.dates.map((d) => d.prefix))].slice(-3);
	for (const px of prefixes) dateSug.push({ value: nextDateTag(tags, px, now), label: '日期 ' + px });
	const ordered = pref === 'date' ? [...dateSug, ...semverSug] : [...semverSug, ...dateSug];
	return { suggestions: ordered, all: [...semverSug, ...dateSug], classify: c };
}

/* git refname 合法性（git-check-ref-format 的常用子集），非法时抛出带原因的错误 */
function validateTagName(name) {
	if (!name) throw new Error('请输入版本号（tag 名）。');
	if (name !== name.trim()) throw new Error('版本号首尾不能有空格。');
	if (/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name)) throw new Error('版本号含非法字符（空格或 ~ ^ : ? * [ \\ 等）。');
	if (name.startsWith('.') || name.startsWith('/') || name.startsWith('-') || name.endsWith('/') || name.endsWith('.'))
		throw new Error('版本号不能以 "." "/" "-" 开头，也不能以 "/" "." 结尾。');
	if (name.includes('..') || name.includes('//') || name.includes('@{') || name === '@' || name.endsWith('.lock'))
		throw new Error('版本号含 git 不允许的写法（.. // @{ .lock 等）。');
	if (name.split('/').some((seg) => seg.startsWith('.'))) throw new Error('版本号的路径段不能以 "." 开头。');
	return name;
}

/* 把文件名里的旧版本号换成新版本号（带不带 v 都试；没出现旧版本号则原样返回） */
function swapVersionInName(name, oldTag, newTag) {
	let out = String(name || '');
	if (!oldTag || !newTag || oldTag === newTag) return out;
	if (out.includes(oldTag)) return out.split(oldTag).join(newTag);
	const bareOld = oldTag.replace(/^v/, '');
	const bareNew = newTag.replace(/^v/, '');
	if (bareOld && bareOld !== oldTag && bareOld.length >= 4 && out.includes(bareOld)) return out.split(bareOld).join(bareNew);
	return out;
}

/* 上传名规则：<名称>-<tag>.<扩展名>；名称里已含该版本号则不重复加 */
function uploadNameFor(baseName, tag, enabled) {
	if (!enabled || !tag) return baseName;
	const dot = baseName.lastIndexOf('.');
	const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
	const ext = dot > 0 ? baseName.slice(dot) : '';
	if (stem.toLowerCase().includes(String(tag).toLowerCase())) return baseName;
	return `${stem}-${tag}${ext}`;
}

function checksumsFileName(repoShort, tag) {
	return `${repoShort}-checksums-${tag}.sha256`;
}
function buildChecksumsText(pairs) {
	// pairs: [{uploadName, sha256}]，输出 sha256sum -c 兼容格式（两个空格）
	return pairs
		.slice()
		.sort((a, b) => a.uploadName.localeCompare(b.uploadName))
		.map((p) => `${p.sha256}  ${p.uploadName}`)
		.join('\n') + '\n';
}

/* ---------------- 发版：工作区扫描 ---------------- */

const DOC_EXTS = new Set(['pdf', 'docx', 'pptx', 'xlsx', 'md', 'zip', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
const fileExt = (p) => {
	const b = p.split('/').pop();
	const i = b.lastIndexOf('.');
	return i > 0 ? b.slice(i + 1).toLowerCase() : '';
};

/* 列出子仓库工作区全部文件（含被 .gitignore 忽略与未跟踪），并标 git 状态。
 * status --porcelain 会把整个被忽略的目录折叠成一条（secret/），
 * 所以忽略文件单独用 ls-files -o -i --exclude-standard 展开。
 * 返回 [{ path: 'a/b.md', status: 'clean'|'staged'|'modified'|'untracked'|'ignored' }] */
async function scanWorkspace(abs, git) {
	const map = new Map();
	const st = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
	if (st.ok) {
		const toks = st.out.split('\0');
		for (let i = 0; i < toks.length; i++) {
			const line = toks[i];
			if (!line || line.length < 4) continue;
			const xy = line.slice(0, 2);
			let p = line.slice(3);
			if (xy[0] === 'R' || xy[0] === 'C') i++; // rename/copy 的 -z 格式带第二个路径字段
			if (!p || p.endsWith('/') || p.split('/').some((s) => s === '.git' || s === '..')) continue;
			if (/[\r\n]/.test(p)) continue;
			let status = 'modified';
			if (xy === '??') status = 'untracked';
			else if (xy === '!!') status = 'ignored';
			else if (xy[0] !== ' ') status = 'staged';
			map.set(p, status);
		}
	}
	const tr = await git(['ls-files', '-z']);
	if (tr.ok) {
		for (const p of tr.out.split('\0')) {
			if (!p || map.has(p) || /[\r\n]/.test(p)) continue;
			map.set(p, 'clean');
		}
	}
	const ig = await git(['ls-files', '-z', '-o', '-i', '--exclude-standard']);
	if (ig.ok) {
		for (const p of ig.out.split('\0')) {
			if (!p || map.has(p) || p.endsWith('/') || /[\r\n]/.test(p)) continue;
			if (p.split('/').some((s) => s === '.git' || s === '..')) continue;
			map.set(p, 'ignored');
		}
	}
	return [...map.entries()].map(([p, status]) => ({ path: p, status }));
}

const STATUS_LABELS = { clean: '', staged: '已暂存', modified: '已修改', untracked: '未跟踪', ignored: '已忽略' };

/* ---------------- 发版：子仓库 git 操作 ---------------- */

class ReleaseGit {
	constructor(git) {
		this.git = git; // (args) => Promise<{ok,out,err}>，已绑定子仓库目录
	}

	async state() {
		const b = await this.git(['rev-parse', '--abbrev-ref', 'HEAD']);
		const branch = b.ok ? b.out.trim() : '?';
		const s = await this.git(['rev-parse', 'HEAD']);
		const sha = s.ok ? s.out.trim() : '';
		const d = await this.git(['status', '--porcelain', '-uall']);
		const dirty = d.ok ? countLines(d.out) : 0;
		const namesR = await this.git(['remote']);
		const names = namesR.ok ? namesR.out.split('\n').map((x) => x.trim()).filter(Boolean) : [];
		const name = names.includes('origin') ? 'origin' : names[0] || '';
		const urlR = name ? await this.git(['remote', 'get-url', name]) : { ok: false, out: '' };
		const url = urlR.ok ? urlR.out.trim() : '';
		const up = await this.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
		let unpushed = 0;
		let unpushedNote = '';
		if (!up.ok) unpushedNote = '分支未设置上游';
		else {
			const c = await this.git(['rev-list', '--count', `${up.out.trim()}..HEAD`]);
			if (c.ok) unpushed = parseInt(c.out, 10) || 0;
		}
		return { branch, sha, dirty, remoteName: name, remoteUrl: url, unpushed, unpushedNote };
	}

	/* 本地 tag -> 指向提交的 sha 映射 + 远端 tag 名集合（ls-remote，剥掉 ^{}）。
	 * 附注 tag 的 %(objectname) 是 tag 对象本身，用 %(*objectname) 解引用到提交；
	 * 轻量 tag 的 *objectname 为空，回退 %(objectname)（即提交）。 */
	async tagList(remoteName) {
		const local = new Map();
		const lr = await this.git(['tag', '--list', '--format=%(refname:short)%09%(*objectname)%09%(objectname)']);
		if (lr.ok) {
			for (const line of lr.out.split('\n')) {
				const [t, peeled, obj] = line.split('\t');
				if (t) local.set(t, ((peeled || obj) || '').trim());
			}
		}
		const remote = new Set();
		if (remoteName) {
			const rr = await this.git(['ls-remote', '--tags', remoteName]);
			if (rr.ok) {
				for (const line of rr.out.split('\n')) {
					const ref = line.split('\t')[1];
					if (!ref || !ref.startsWith('refs/tags/')) continue;
					remote.add(ref.slice('refs/tags/'.length).replace(/\^\{\}$/, ''));
				}
			}
		}
		return { local, remote };
	}

	async commitsSince(oldTag, limit = 40) {
		const range = oldTag ? `${oldTag}..HEAD` : 'HEAD';
		const r = await this.git(['log', '--oneline', '--no-decorate', '-n', String(limit), range]);
		return r.ok ? r.out.split('\n').filter(Boolean) : [];
	}

	/* 建 tag：本地已存在且指向同一提交则跳过（续传场景）；指向不同提交则报错换版本 */
	async createTag(tag, note, sha) {
		const has = await this.git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
		if (has.ok) {
			const pt = await this.git(['rev-parse', `${tag}^{commit}`]);
			if (pt.ok && pt.out.trim() === sha) return { skipped: true };
			throw new Error(`本地已有 tag ${tag}，但指向不同提交（${shortSha(pt.out.trim())}）。请换一个版本号。`);
		}
		const args = note ? ['-a', tag, '-m', note, sha] : [tag, sha];
		const r = await this.git(['tag', ...args]);
		if (!r.ok) throw new Error('创建 tag 失败：' + redactGit(r.err).slice(0, 300));
		return { skipped: false };
	}

	async pushTag(remoteName, tag) {
		const r = await this.git(['push', remoteName, `refs/tags/${tag}:refs/tags/${tag}`]);
		if (!r.ok) throw new Error('推送 tag 失败：' + redactGit(r.err).slice(0, 300));
		const v = await this.git(['ls-remote', '--tags', remoteName, `refs/tags/${tag}`]);
		if (!v.ok || !v.out.includes(`refs/tags/${tag}`)) throw new Error('无法确认远端 tag，请检查网络后重试。');
	}

	async deleteTagLocal(tag) {
		await this.git(['tag', '-d', tag]);
	}
	async deleteTagRemote(remoteName, tag) {
		const r = await this.git(['push', remoteName, `:refs/tags/${tag}`]);
		return r.ok;
	}
}

/* ---------------- 发版对话框 ---------------- */

const RELEASE_MODES = { release: '正式发布', pre: '预发布', draft: '草稿' };

class ReleaseModal extends Modal {
	constructor(view, row) {
		super(view.app);
		this.view = view;
		this.plugin = view.plugin;
		this.row = row;
		this.abs = path.join(view.repoRoot || '', row.path);
		this.git = (args) => this.plugin.git(args, this.abs);
		this.rg = new ReleaseGit(this.git);
		this.r = this.plugin.settings.release;
		this.closed = false;
		this.busy = false;
		this.state = null;
		this.target = null;
		this.adapter = null;
		this.tagInfo = { local: new Map(), remote: new Set() };
		this.remoteTagState = { exists: false, release: null };
		this.history = (this.r.history && this.r.history[row.path]) || null;
		this.draft = null; // { tag, release, uploadedNames }
		this.prevAssets = null; // { tag, names }（插件接手前发的上一版，退化为按文件名匹配）
		this.files = [];
		this.manual = new Map(); // path -> bool（用户手动勾选优先于默认值）
		this.uploadedNames = []; // 续传时远端已有的附件名
		this.filter = 'doc';
		this.search = '';
		this.renameOn = true;
		this.wantSha = false;
		this.mode = 'release';
		this.tag = '';
		this.tagNote = '';
		this.titleTouched = false;
		this.bodyTouched = false;
		this.connState = 'pending'; // pending | ok | noToken | fail | noTarget
		this.connText = '';
		this.fatalMsg = '';
		this.defaultSet = new Set();
		this.maxSizeBytes = 0;
		this.goneCount = 0;
		this._pendingRelease = null;
		this._pendingTag = '';
	}

	onOpen() {
		this.modalEl.addClass('sm-release-modal');
		this.contentEl.addClass('sm-release');
		this.titleEl.setText(`发版 · ${shortName(this.row.path)}`);
		this.contentEl.createDiv({ cls: 'sm-empty', text: '正在检查仓库与远端…' });
		this.init();
	}

	onClose() {
		this.closed = true;
	}

	fatal(msg) {
		this.fatalMsg = msg;
		this.contentEl.empty();
		this.contentEl.createDiv({ cls: 'sm-report is-alert', text: msg });
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '关闭' }).onclick = () => this.close();
	}

	async init() {
		try {
			this.state = await this.rg.state();
			if (this.state.branch === 'HEAD' || !this.state.sha) {
				this.fatal('该子仓库处于分离头指针（detached HEAD），发版产生的 tag 不属于任何分支。请先切回分支再发版。');
				return;
			}
			this.target = this.state.remoteUrl ? parseReleaseTarget(this.state.remoteUrl, this.r.giteaSites, this.r.defaultGiteaSite) : null;
			if (!this.state.remoteUrl || isLocalSource(this.state.remoteUrl)) this.target = null;
			this.renderShell();
			this.renderChecks();
			await this.probePlatform();
			await this.probeTags();
			await this.probeHistory();
			if (this.draft) this.renderChecks(); // 草稿横幅
			await this.scanFiles();
			this.renderVersion();
			this.renderNotes();
			this.renderFiles();
			this.renderMode();
			this.summaryBox = this.formBox.createDiv({ cls: 'sm-rel-summary' });
			this.updateTagDerived();
		} catch (e) {
			if (!this.closed) this.fatal('发版前检查失败：' + String((e && e.message) || e).slice(0, 300));
		}
	}

	/* ---- 数据探查 ---- */

	async probePlatform() {
		if (!this.target) {
			this.connState = 'noTarget';
			this.renderChecks();
			return;
		}
		const kind = this.target.kind;
		const token = await (kind === 'github' ? this.plugin.resolveGithubToken() : this.plugin.resolveGiteaToken());
		this.adapter = makeAdapter(this.target, token);
		if (!token) {
			this.connState = 'noToken';
			this.connText = kind === 'github' ? 'GitHub 未配置令牌（也没有检测到本机 gh CLI）。' : 'Gitea 未配置访问令牌。';
		} else {
			await this.testConnection();
		}
		this.renderChecks();
	}

	async testConnection() {
		this.connState = 'pending';
		this.connText = '正在测试连接…';
		this.renderChecks();
		const r = await this.adapter.whoAmI();
		if (this.closed) return;
		if (r.ok) {
			this.connState = 'ok';
			const plat = this.target.kind === 'gitea' ? 'Gitea' + (r.version ? ' ' + r.version : '') : 'GitHub';
			this.connText = `已连接 ${r.login}（${plat}）`;
		} else {
			this.connState = 'fail';
			this.connText = '连接失败：' + r.err;
		}
		this.renderChecks();
	}

	async probeTags() {
		if (!this.state.remoteName) return;
		this.tagInfo = await this.rg.tagList(this.state.remoteName);
	}

	async probeHistory() {
		// 上次中断的草稿：远端核对仍在才提供续传；网络失败时保留记录，不当作「草稿不存在」
		if (this.history && this.history.draft && this.adapter) {
			const rel = await this.adapter.getReleaseByTag(this.history.draft.tag).catch(() => ({ ok: false, status: 0 }));
			const networkFail = !rel.ok && !rel.status; // 没拿到 HTTP 状态 = 网络层失败
			if (rel.ok && rel.json && rel.json.draft) {
				this.draft = { tag: this.history.draft.tag, release: rel.json };
				this.uploadedNames = this.adapter.assetsOf(rel.json).map((a) => a.name);
			} else if (!networkFail) {
				// 只有确认远端没有草稿（404 / 已转正）才清除本地续传记录
				delete this.r.history[this.row.path].draft;
				this.plugin.saveSettings();
			}
		}
		// 本地没有上一版记录时，取远端最近一个正式 Release 的附件清单做退化匹配
		if (this.adapter && !(this.history && this.history.lastFiles && this.history.lastFiles.length)) {
			const list = await this.adapter.listReleases(5).catch(() => ({ ok: false }));
			if (list.ok && Array.isArray(list.json)) {
				const rel = list.json.find((x) => !x.draft) || null;
				if (rel && this.adapter.assetsOf(rel).length) {
					this.prevAssets = { tag: rel.tag_name, names: this.adapter.assetsOf(rel).map((a) => a.name) };
				}
			}
		}
	}

	async scanFiles() {
		const rows = await scanWorkspace(this.abs, this.git);
		const excludes = parseGlobs(this.r.excludeGlobs);
		// 平台单附件上限：Gitea 读实例设置（/settings/attachment）；GitHub 固定 2 GiB
		if (this.adapter && !this.maxSizeBytes) {
			const lim = await this.adapter.limits().catch(() => null);
			if (lim && lim.maxSizeBytes > 0) this.maxSizeBytes = lim.maxSizeBytes;
		}
		const now = Date.now();
		const gone = [];
		const alive = [];
		for (const f of rows) {
			f.doc = DOC_EXTS.has(fileExt(f.path));
			f.excluded = isExcludedRel(f.path, excludes);
			const st = await fs.promises.stat(path.join(this.abs, f.path)).catch(() => null);
			if (!st) {
				// 已暂存删除等场景：工作区里已没有这个文件，不可作为附件
				gone.push(f.path);
				continue;
			}
			f.size = st.size;
			f.mtime = st.mtimeMs;
			f.oversize = this.maxSizeBytes > 0 && f.size > this.maxSizeBytes;
			f.uploaded = false;
			f.hash = '';
			f.ageDays = Math.floor((now - f.mtime) / 86400000);
			alive.push(f);
		}
		this.files = alive;
		this.excludedCount = alive.filter((f) => f.excluded).length;
		this.goneCount = gone.length;
	}

	/* ---- 勾选与命名 ---- */

	effectiveChecked(f) {
		if (f.excluded || f.oversize) return false;
		if (f.uploaded) return true;
		if (this.manual.has(f.path)) return !!this.manual.get(f.path);
		return this.defaultSet ? this.defaultSet.has(f.path) : false;
	}

	checkedRows() {
		return this.files.filter((f) => this.effectiveChecked(f));
	}

	computeDefaults() {
		const set = new Set();
		const tag = this.tag;
		const h = this.history;
		if (h && h.lastFiles && h.lastFiles.length && h.lastTag) {
			for (const rec of h.lastFiles) {
				const base = rec.local.split('/').pop();
				const cands = new Set([rec.local, swapVersionInName(base, h.lastTag, tag)]);
				for (const c of cands) {
					if (!c) continue;
					let hit = this.files.find((f) => f.path === c);
					if (!hit) {
						const cb = c.split('/').pop();
						hit = this.files.find((f) => f.path.split('/').pop() === cb);
					}
					if (hit) {
						set.add(hit.path);
						break;
					}
				}
			}
		} else if (this.prevAssets && this.prevAssets.names.length && this.prevAssets.tag) {
			// 退化为按文件名匹配：本地文件名与上一版附件名一致，或去掉旧版本号后一致
			for (const name of this.prevAssets.names) {
				const stripped = String(name).split(this.prevAssets.tag).join('');
				let hit = this.files.find((f) => f.path.split('/').pop() === name);
				if (!hit) {
					hit = this.files.find((f) => {
						const b = f.path.split('/').pop();
						return b === name || b.split(tag || '').join('') === stripped || String(name).split(b).join('') === '';
					});
				}
				if (hit) set.add(hit.path);
			}
		} else {
			// 第一次发版：默认勾选最近修改的文档（90 天内，最多 5 个）
			const docs = this.files
				.filter((f) => f.doc && !f.excluded)
				.sort((a, b) => b.mtime - a.mtime)
				.slice(0, 5);
			for (const f of docs) if (f.ageDays <= 90) set.add(f.path);
		}
		this.defaultSet = set;
	}

	computeUploadName(f) {
		const base = f.path.split('/').pop();
		return uploadNameFor(base, this.tag, this.renameOn);
	}

	/* 版本号输入后的派生更新：校验、冲突检查、上传名、默认勾选、摘要 */
	updateTagDerived() {
		this.tag = (this.tagInput && this.tagInput.value.trim()) || '';
		this.tagHintEl.empty();
		try {
			validateTagName(this.tag);
		} catch (e) {
			if (this.tag) this.tagHintEl.createDiv({ cls: 'sm-rel-warn', text: e.message });
		}
		if (this.tag && this.tagInfo.remote.has(this.tag)) {
			this.remoteTagState = { exists: true, release: null, checking: true };
			this.tagHintEl.createDiv({ cls: 'sm-rel-muted', text: '远端已有此 tag，正在检查是否已有 Release…' });
			this.checkRemoteTag(this.tag);
		} else {
			this.remoteTagState = { exists: false, release: null };
			if (this.tag && this.tagInfo.local.has(this.tag)) {
				const lsha = this.tagInfo.local.get(this.tag) || '';
				if (lsha && this.state && lsha.startsWith(this.state.sha.slice(0, 7))) {
					this.tagHintEl.createDiv({ cls: 'sm-rel-muted', text: '本地已有同名 tag（指向当前提交），将直接推送。' });
				}
			}
		}
		if (this.tag && !this.titleTouched && this.titleInput) this.titleInput.value = this.tag;
		if (!this.tag && !this.titleTouched && this.titleInput) this.titleInput.value = '';
		this.computeDefaults();
		this.renderFiles();
		this.renderSummary();
	}

	async checkRemoteTag(tag) {
		if (!this.adapter || this.connState !== 'ok') {
			// 未连接时无法核对是否已有 Release；发布本身也会被「平台未连接」拦下
			this.remoteTagState = { exists: true, release: null, unknown: true };
			this.renderTagConflictHint();
			this.renderSummary();
			return;
		}
		const r = await this.adapter.getReleaseByTag(tag).catch(() => ({ ok: false, status: 0 }));
		if (this.closed || this.tag !== tag) return;
		if (r.ok && r.json && r.json.id != null) {
			this.remoteTagState = { exists: true, release: r.json };
			if (r.json.draft && !(this.draft && this.draft.release && this.draft.release.id === r.json.id)) {
				// 远端有草稿但本地没记录（如插件重装）：同样提供续传
				this.draft = { tag, release: r.json };
				this.uploadedNames = this.adapter.assetsOf(r.json).map((a) => a.name);
				this.renderChecks();
				this.renderFiles();
			}
		} else {
			this.remoteTagState = { exists: true, release: null };
		}
		this.tagHintEl.empty();
		this.renderTagConflictHint();
		this.renderSummary();
	}

	renderTagConflictHint() {
		const st = this.remoteTagState;
		if (!st.exists) return;
		if (st.checking) {
			this.tagHintEl.createDiv({ cls: 'sm-rel-muted', text: '远端已有此 tag，正在检查是否已有 Release…' });
			return;
		}
		if (st.unknown) {
			this.tagHintEl.createDiv({
				cls: 'sm-rel-warn',
				text: '远端已有此 tag；平台未连接，无法核对是否已有 Release。发布前请先在「平台连接」完成测试。',
			});
			return;
		}
		if (!st.release) {
			this.tagHintEl.createDiv({
				cls: 'sm-rel-muted',
				text: '复用远端已有 tag（尚无 Release）。将直接在这个 tag 上建 Release，不覆盖任何内容。',
			});
		} else if (st.release.draft) {
			this.tagHintEl.createDiv({
				cls: 'sm-rel-muted',
				text: `远端已有此 tag 的草稿 Release（${this.adapter.assetsOf(st.release).length} 个附件）。发布时将续用这个草稿，已传附件不重复上传。`,
			});
		} else {
			this.tagHintEl.createDiv({
				cls: 'sm-rel-warn',
				text: '远端已有此 tag 的正式/预发布 Release，不会覆盖。请换一个版本号，或在「管理」里编辑现有 Release。',
			});
		}
	}

	/* ---- 渲染 ---- */

	renderShell() {
		this.contentEl.empty();
		this.checksBox = this.contentEl.createDiv({ cls: 'sm-rel-checks' });
		this.bannerBox = this.contentEl.createDiv({ cls: 'sm-rel-banner', attr: { hidden: 'hidden' } });
		this.formBox = this.contentEl.createDiv({ cls: 'sm-rel-form' });
		this.btnRow = this.contentEl.createDiv({ cls: 'sm-modal-btns sm-rel-btnrow' });
		this.progBox = this.contentEl.createDiv({ cls: 'sm-rel-progress', attr: { hidden: 'hidden' } });
		this.resultBox = this.contentEl.createDiv({ cls: 'sm-rel-result', attr: { hidden: 'hidden' } });
		this.btnRow.createEl('button', { text: '取消' }).onclick = () => this.close();
		this.publishBtn = this.btnRow.createEl('button', { text: '发布', cls: 'mod-cta' });
		this.publishBtn.onclick = () => this.publish();
	}

	renderChecks() {
		if (!this.checksBox || this.closed) return;
		const box = this.checksBox;
		box.empty();
		const row = (label, value, cls, actions) => {
			const r = box.createDiv({ cls: 'sm-rel-checkrow ' + (cls || '') });
			r.createSpan({ cls: 'sm-rel-checklabel', text: label });
			r.createSpan({ cls: 'sm-rel-checkvalue', text: value });
			if (actions) {
				const a = r.createDiv({ cls: 'sm-rel-checkacts' });
				for (const [text, fn] of actions) a.createEl('button', { text }).onclick = fn;
			}
			return r;
		};
		const st = this.state;
		row('分支与提交', `${st.branch} @ ${shortSha(st.sha)}`, 'is-ok');
		row(
			'未提交改动',
			st.dirty > 0 ? `${st.dirty} 条` : '0',
			st.dirty > 0 ? 'is-warn' : 'is-ok',
			st.dirty > 0 ? [['去提交', () => { this.close(); this.view.act(this.row, 'commit'); }]] : null
		);
		const unpushedLabel = st.unpushed > 0 ? `${st.unpushed} 个未推送` : st.unpushedNote || '已推送';
		row(
			'未推送提交',
			unpushedLabel,
			st.unpushed > 0 || st.unpushedNote ? 'is-warn' : 'is-ok',
			st.unpushed > 0 || st.unpushedNote ? [['先推送', () => { this.close(); this.view.act(this.row, 'push'); }]] : null
		);
		this.renderConnRow(row);
		// 草稿续传横幅
		if (this.draft) {
			this.bannerBox.hidden = false;
			this.bannerBox.empty();
			this.bannerBox.createSpan({
				text: `检测到未完成的发版草稿：${this.draft.tag}（远端已有 ${this.uploadedNames.length} 个附件）。继续发布将续用该草稿，已传附件按名跳过。`,
			});
			const acts = this.bannerBox.createDiv({ cls: 'sm-rel-checkacts' });
			acts.createEl('button', {
				text: `设为当前版本 ${this.draft.tag}`,
				cls: 'mod-cta',
			}).onclick = () => {
				this.tag = this.draft.tag;
				if (this.tagInput) this.tagInput.value = this.tag;
				this.updateTagDerived();
			};
			acts.createEl('button', {
				text: '丢弃记录',
				attr: { title: '只清除本地续传记录；草稿 Release 仍留在远端，可在「管理」里删除' },
			}).onclick = async () => {
				if (this.r.history[this.row.path]) delete this.r.history[this.row.path].draft;
				this.plugin.saveSettings();
				this.draft = null;
				this.uploadedNames = [];
				this.bannerBox.hidden = true;
				this.updateTagDerived();
			};
		} else if (this.bannerBox) {
			this.bannerBox.hidden = true;
		}
	}

	renderConnRow(row) {
		if (this.connState === 'noTarget') {
			row('平台连接', '未配置远端或仅本机来源，无法发版。', 'is-warn', [
				['配置远端', () => { this.close(); this.view.wizard('remote', this.row.path); }],
			]);
			return;
		}
		if (this.connState === 'pending') {
			row('平台连接', this.connText || '正在测试连接…', '');
			return;
		}
		if (this.connState === 'ok') {
			row('平台连接', this.connText, 'is-ok', [['重新测试', () => this.testConnection()]]);
			return;
		}
		if (this.connState === 'fail') {
			const r = row('平台连接', this.connText, 'is-warn', [['重试', () => this.testConnection()]]);
			// SSH 远端无法推导 Gitea 网页端口/子路径，或子路径部署推导错误时，在此修正站点根
			if (this.target && this.target.kind === 'gitea') {
				const area = r.createDiv({ cls: 'sm-rel-token' });
				area.createSpan({ cls: 'sm-rel-muted', text: 'Gitea 站点根（SSH 远端或子路径部署时修正）' });
				const siteInput = area.createEl('input', {
					type: 'text',
					attr: { placeholder: 'https://git.example.org:3000/git', autocomplete: 'off' },
				});
				siteInput.value = this.target.siteRoot || '';
				area.createEl('button', { text: '应用并测试', cls: 'mod-cta' }).onclick = async () => {
					const v = siteInput.value.trim().replace(/\/+$/, '');
					if (!/^https?:\/\/.+/.test(v)) {
						new Notice('请填写 http(s):// 开头的 Gitea 站点根地址（含端口与子路径）。');
						return;
					}
					this.r.giteaSites[this.target.host] = v;
					this.plugin.saveSettings();
					this.target = parseReleaseTarget(this.state.remoteUrl, this.r.giteaSites, this.r.defaultGiteaSite);
					this.adapter = makeAdapter(this.target, this.adapter ? this.adapter.token : this.plugin.resolveGiteaToken());
					await this.testConnection();
				};
			}
		}
		if (this.connState === 'noToken') {
			const r = row('平台连接', this.connText, 'is-warn');
			const area = r.createDiv({ cls: 'sm-rel-token' });
			area.createEl('button', { text: '打开设置' }).onclick = () => {
				this.close();
				this.app.setting.open();
				this.app.setting.openTabById(this.plugin.manifest.id);
			};
			const input = area.createEl('input', { type: 'password', attr: { placeholder: '粘贴访问令牌', autocomplete: 'off' } });
			const remember = area.createEl('label', { cls: 'sm-rel-remember' });
			const cb = remember.createEl('input', { type: 'checkbox' });
			const canPersist = canEncryptSecret() || process.platform === 'darwin'; // safeStorage 或 macOS 钥匙串
			if (canPersist) cb.checked = true; // 默认记住：令牌按平台存一份，所有子仓库发版共用
			remember.createSpan({
				text: canEncryptSecret()
					? '记住（系统密钥加密，所有子仓库共用）'
					: process.platform === 'darwin'
						? '记住（存入 macOS 钥匙串，所有子仓库共用）'
						: '记住（本机不支持加密，将只保存在本次会话）',
				attr: { title: '令牌按平台保存一份：Gitea 一个、GitHub 一个，该平台上所有子仓库发版共用，无需按仓库配置' },
			});
			area.createEl('button', { text: '保存并测试', cls: 'mod-cta' }).onclick = async () => {
				const v = input.value.trim();
				if (!v) {
					new Notice('请先粘贴令牌。');
					return;
				}
				const kind = this.target.kind;
				if (cb.checked) {
					const res = await this.plugin.storeToken(kind, v);
					new Notice(res.note, 8000);
				} else {
					this.plugin.setSessionToken(kind, v);
					new Notice('令牌只在本次会话有效。');
				}
				this.adapter = makeAdapter(this.target, v);
				await this.testConnection();
			};
		}
	}

	renderVersion() {
		const sec = this.formBox.createDiv({ cls: 'sm-rel-sec' });
		sec.createDiv({ cls: 'sm-rel-sectitle', text: '版本（tag）' });
		const line = sec.createDiv({ cls: 'sm-rel-inline' });
		line.createSpan({ cls: 'sm-rel-lab', text: '版本' });
		this.tagInput = line.createEl('input', {
			type: 'text',
			attr: { placeholder: 'v0.4.3 / thesis-20260101-1200 …', autocomplete: 'off', list: 'sm-rel-taglist' },
		});
		const dl = line.createEl('datalist', { attr: { id: 'sm-rel-taglist' } });
		this.tagDatalist = dl;
		this.fillTagSuggestions();
		if (this.draft) this.tagInput.value = this.draft.tag;
		else {
			const sug = suggestVersions([...this.tagInfo.remote, ...this.tagInfo.local.keys()], new Date(), this.r.versionPref);
			if (sug.suggestions.length) this.tagInput.value = sug.suggestions[0].value;
		}
		this.tagInput.addEventListener('input', () => {
			if (this._tagTimer) clearTimeout(this._tagTimer);
			this._tagTimer = setTimeout(() => {
				if (!this.closed) this.updateTagDerived();
			}, 300);
		});
		this.tagHintEl = sec.createDiv({ cls: 'sm-rel-hints' });
		const noteLine = sec.createDiv({ cls: 'sm-rel-inline' });
		noteLine.createSpan({ cls: 'sm-rel-lab', text: '附注信息' });
		this.noteInput = noteLine.createEl('input', {
			type: 'text',
			attr: { placeholder: '可选。填写则建附注 tag，内容默认带入标题', autocomplete: 'off' },
		});
		this.tag = this.tagInput.value;
	}

	fillTagSuggestions() {
		const dl = this.tagDatalist;
		if (!dl) return;
		dl.empty();
		const sug = suggestVersions([...this.tagInfo.remote, ...this.tagInfo.local.keys()], new Date(), this.r.versionPref);
		for (const s of sug.suggestions) dl.createEl('option', { value: s.value, text: s.label + ' 建议' });
		const tags = [...this.tagInfo.remote, ...this.tagInfo.local.keys()].sort().slice(-40);
		for (const t of tags) dl.createEl('option', { value: t, text: '已有' });
	}

	renderNotes() {
		const sec = this.formBox.createDiv({ cls: 'sm-rel-sec' });
		sec.createDiv({ cls: 'sm-rel-sectitle', text: '标题与说明' });
		const tline = sec.createDiv({ cls: 'sm-rel-inline' });
		tline.createSpan({ cls: 'sm-rel-lab', text: '标题' });
		this.titleInput = tline.createEl('input', {
			type: 'text',
			attr: { placeholder: '默认等于版本号，可改成「版本号 + 一句话主题」', autocomplete: 'off' },
		});
		this.titleInput.value = this.tag;
		this.titleInput.addEventListener('input', () => {
			this.titleTouched = true;
		});
		sec.createDiv({ cls: 'sm-rel-lab', text: '说明（Markdown）' });
		this.bodyInput = sec.createEl('textarea', { cls: 'sm-rel-body' });
		this.bodyInput.placeholder = '这一版改了什么…（Ctrl/⌘ + Enter 发布）';
		this.bodyInput.rows = 7;
		const initial = (this.history && this.r.notesTemplate) || this.r.notesTemplate || '';
		if (this.draft && this.draft.release && this.draft.release.body) this.bodyInput.value = this.draft.release.body;
		else if (initial) this.bodyInput.value = initial;
		this.bodyInput.addEventListener('input', () => {
			this.bodyTouched = true;
		});
		this.bodyInput.addEventListener('keydown', (evt) => {
			if ((evt.ctrlKey || evt.metaKey) && evt.key === 'Enter') {
				evt.preventDefault();
				this.publish();
			}
		});
		const acts = sec.createDiv({ cls: 'sm-rel-noteacts' });
		acts.createEl('button', { text: '插入提交列表' }).onclick = () => this.insertCommitList();
		acts.createEl('button', { text: '载入上一版说明' }).onclick = () => this.loadLastBody();
		acts.createEl('button', { text: '预览' }).onclick = (evt) => this.togglePreview(evt, sec);
		this.previewEl = sec.createDiv({ cls: 'sm-rel-preview', attr: { hidden: 'hidden' } });
	}

	async insertCommitList() {
		const c = classifyTags([...this.tagInfo.remote, ...this.tagInfo.local.keys()]);
		const oldTag =
			(this.history && this.history.lastTag) ||
			this.prevAssets?.tag ||
			(c.semver.length ? c.semver[c.semver.length - 1].tag : c.dates.length ? c.dates[c.dates.length - 1].tag : '');
		const lines = await this.rg.commitsSince(oldTag || '');
		if (!lines.length) {
			new Notice('没有取到提交记录。');
			return;
		}
		const head = oldTag ? `### 自 ${oldTag} 以来的提交` : '### 最近提交';
		let text = `\n\n${head}\n` + lines.map((l) => '- ' + l).join('\n');
		if (oldTag && this.adapter) text += `\n\n对比：${this.adapter.compareUrl(oldTag, this.tag || 'HEAD')}`;
		this.bodyInput.value = (this.bodyInput.value || '') + text;
		this.bodyTouched = true;
	}

	async loadLastBody() {
		const lastTag = this.history && this.history.lastTag;
		if (!lastTag || !this.adapter) {
			new Notice('没有可载入的上一版说明（本地无记录或未连接）。');
			return;
		}
		const r = await this.adapter.getReleaseByTag(lastTag).catch(() => ({ ok: false }));
		if (!r.ok || !r.json) {
			new Notice(`取回 ${lastTag} 的说明失败：` + (r.err ? this.adapter.redact(r.err).slice(0, 200) : '远端没有这个 Release'));
			return;
		}
		this.bodyInput.value = r.json.body || '';
		this.bodyTouched = true;
		new Notice(`已载入 ${lastTag} 的说明，可以在此基础上修改。`);
	}

	togglePreview(evt, sec) {
		if (this.previewEl.hidden) {
			this.previewEl.empty();
			const md = this.bodyInput.value || '（空）';
			try {
				const maybe = MarkdownRenderer.renderMarkdown(md, this.previewEl, '', this.view);
				if (maybe && typeof maybe.then === 'function') maybe.catch(() => {});
			} catch (e) {
				this.previewEl.createEl('pre', { text: md });
			}
			this.previewEl.hidden = false;
			evt.target.textContent = '收起预览';
		} else {
			this.previewEl.hidden = true;
			evt.target.textContent = '预览';
		}
	}

	renderFiles() {
		if (!this.filesBox) {
			const sec = this.formBox.createDiv({ cls: 'sm-rel-sec' });
			sec.createDiv({ cls: 'sm-rel-sectitle', text: '附件（交付物）' });
			const bar = sec.createDiv({ cls: 'sm-rel-filebar' });
			this.filterSel = bar.createEl('select', {});
			for (const [v, t] of [['doc', '文档类'], ['all', '全部文件'], ['other', '其他文件']]) {
				this.filterSel.createEl('option', { value: v, text: t });
			}
			this.filterSel.value = this.filter;
			this.filterSel.onchange = () => {
				this.filter = this.filterSel.value;
				this.renderFiles();
			};
			this.searchInput = bar.createEl('input', {
				type: 'text',
				attr: { placeholder: '按路径搜索…', autocomplete: 'off' },
			});
			this.searchInput.oninput = () => {
				this.search = this.searchInput.value.trim().toLowerCase();
				this.renderFiles();
			};
			const t1 = bar.createEl('label', { cls: 'sm-rel-remember' });
			this.renameCb = t1.createEl('input', { type: 'checkbox' });
			this.renameCb.checked = this.renameOn;
			t1.createSpan({ text: '上传名统一带版本号', attr: { title: '上传名改为 <名称>-<tag>.<扩展名>' } });
			this.renameCb.onchange = () => {
				this.renameOn = this.renameCb.checked;
				this.renderFiles();
				this.renderSummary();
			};
			const t2 = bar.createEl('label', { cls: 'sm-rel-remember' });
			this.shaCb = t2.createEl('input', { type: 'checkbox' });
			t2.createSpan({ text: '生成 .sha256 附件', attr: { title: '生成 <名称>-checksums-<tag>.sha256 一并上传' } });
			this.shaCb.onchange = () => {
				this.wantSha = this.shaCb.checked;
				this.renderSummary();
			};
			this.filesHint = sec.createDiv({ cls: 'sm-rel-hints' });
			this.filesBox = sec.createDiv({ cls: 'sm-file-list' });
		} else {
			this.filesBox.empty();
			this.filesHint.empty();
		}
		const hint = this.filesHint;
		if (this.excludedCount > 0) {
			hint.createDiv({
				cls: 'sm-rel-muted',
				text: `已按默认规则隐藏 ${this.excludedCount} 个文件（Word 临时文件、导出中间文件等，可在设置里修改规则）。`,
			});
		}
		if (this.goneCount > 0) {
			hint.createDiv({ cls: 'sm-rel-muted', text: `已跳过 ${this.goneCount} 个工作区中已删除的路径（如已暂存删除）。` });
		}
		if (this.draft && this.uploadedNames.length) {
			hint.createDiv({ cls: 'sm-rel-muted', text: `续传：远端已有 ${this.uploadedNames.length} 个附件，同名上传将自动跳过。` });
		}
		const oversize = this.maxSizeBytes ? this.maxSizeBytes : 0;
		// 上传名重复检测要先于渲染（同名附件只允许勾选一个）
		const nameCount = new Map();
		for (const f of this.files.filter((x) => !x.excluded && this.effectiveChecked(x))) {
			const n = this.computeUploadName(f);
			nameCount.set(n, (nameCount.get(n) || 0) + 1);
		}
		this.uploadNameDupSet = new Set([...nameCount.entries()].filter(([, c]) => c > 1).map(([n]) => n));
		let shown = 0;
		const list = this.files
			.filter((f) => !f.excluded)
			.filter((f) => {
				if (this.search && !f.path.toLowerCase().includes(this.search)) return false;
				if (this.filter === 'doc') return f.doc;
				if (this.filter === 'other') return !f.doc;
				return true;
			})
			.sort((a, b) => (b.doc - a.doc) || (b.mtime - a.mtime) || a.path.localeCompare(b.path));
		for (const f of list) {
			if (shown >= 400) break;
			shown++;
			const upload = this.computeUploadName(f);
			const dup = this.uploadNameDupSet && this.uploadNameDupSet.has(upload);
			const over = oversize > 0 && f.size > oversize;
			const rowEl = this.filesBox.createDiv({ cls: 'sm-file-row' + (over ? ' is-excess' : '') });
			const cb = rowEl.createEl('input', { type: 'checkbox' });
			cb.checked = this.effectiveChecked(f) && !dup;
			cb.disabled = over || dup || f.uploaded;
			cb.onchange = () => {
				this.manual.set(f.path, cb.checked);
				// 勾选变化会改变上传名重复集（同 basename 不同目录），重渲染列表让冲突项即时可见
				this.renderFiles();
				this.renderSummary();
			};
			const nameEl = rowEl.createSpan({ cls: 'sm-file-name', text: f.path, attr: { title: f.path } });
			if (upload !== f.path.split('/').pop()) {
				rowEl.createSpan({ cls: 'sm-file-uploadname', text: '→ ' + upload, attr: { title: '上传名' } });
			}
			rowEl.createSpan({ cls: 'sm-file-meta', text: humanSize(f.size) });
			rowEl.createSpan({ cls: 'sm-file-meta', text: new Date(f.mtime).toISOString().slice(0, 10) });
			const stLabel = STATUS_LABELS[f.status] || '';
			if (stLabel) rowEl.createSpan({ cls: 'sm-chip sm-file-status is-' + f.status, text: stLabel });
			if (f.uploaded) rowEl.createSpan({ cls: 'sm-chip is-ok', text: '已传' });
			if (over) rowEl.createSpan({ cls: 'sm-chip is-dirty', text: `超过上限 ${humanSize(oversize)}` });
			if (dup) rowEl.createSpan({ cls: 'sm-chip is-dirty', text: '上传名重复' });
		}
		if (list.length > 400) {
			hint.createDiv({ cls: 'sm-rel-muted', text: `只显示前 400 个，共 ${list.length} 个；请用搜索或筛选缩小范围。` });
		}
		if (!list.length) hint.createDiv({ cls: 'sm-rel-muted', text: '没有匹配的文件。' });
	}

	renderMode() {
		const sec = this.formBox.createDiv({ cls: 'sm-rel-sec' });
		sec.createDiv({ cls: 'sm-rel-sectitle', text: '发布方式' });
		const bar = sec.createDiv({ cls: 'sm-rel-modebar' });
		this.modeInputs = [];
		for (const [v, label] of Object.entries(RELEASE_MODES)) {
			const lab = bar.createEl('label', { cls: 'sm-rel-mode' });
			const rb = lab.createEl('input', { type: 'radio', attr: { name: 'sm-rel-mode' } });
			rb.checked = this.mode === v;
			rb.onchange = () => {
				if (rb.checked) {
					this.mode = v;
					this.renderSummary();
				}
			};
			lab.createSpan({ text: label });
			this.modeInputs.push(rb);
		}
	}

	renderSummary() {
		if (!this.summaryBox || this.busy) return;
		const box = this.summaryBox;
		box.empty();
		const rows = this.checkedRows();
		const totalBytes = rows.reduce((s, f) => s + (f.size || 0), 0);
		const st = this.remoteTagState;
		const tagLine = !this.tag
			? 'Tag：请输入版本号'
			: st.exists && st.release && !st.release.draft
				? `Tag：${this.tag}（远端已有正式 Release，不能覆盖）`
				: st.exists
					? `Tag：复用远端已有 ${this.tag}`
					: `Tag：新建，打在 ${this.state.branch} @ ${shortSha(this.state.sha)}${this.noteInput && this.noteInput.value.trim() ? '（附注）' : ''}`;
		box.createDiv({ text: tagLine });
		box.createDiv({
			text: `Release：新建草稿，上传 ${rows.length} 个附件（共 ${humanSize(totalBytes)}），完成后转为「${RELEASE_MODES[this.mode]}」`,
		});
		const mds = rows.filter((f) => fileExt(f.path) === 'md');
		if (mds.length === 1) box.createDiv({ cls: 'sm-rel-muted', text: `说明开头将写入 md-sha256 行（源稿：${mds[0].path.split('/').pop()}）` });
		if (this.wantSha && rows.length) {
			box.createDiv({ cls: 'sm-rel-muted', text: `将生成 ${checksumsFileName(shortName(this.row.path), this.tag || '<tag>')} 附件` });
		}
		const warns = [];
		if (this.state && this.state.dirty > 0) warns.push(`子仓库有 ${this.state.dirty} 条未提交改动（交付物尚未提交也只提示，不阻止发版）`);
		if (mds.some((f) => f.status === 'modified' || f.status === 'untracked' || f.status === 'staged'))
			warns.push('选中的 md 源稿有未提交改动：附件内容可能与 tag 指向的提交对不上');
		if (this.connState !== 'ok') warns.push('平台未连接，发布前需先连上');
		if (!rows.length && !this.draft) warns.push('没有勾选任何附件（可以只发 Release，不传附件）');
		const dupCount = this.uploadNameDupSet ? this.uploadNameDupSet.size : 0;
		if (dupCount) warns.push(`${dupCount} 个上传名重复，重复项不会上传，请调整文件名或关闭改名`);
		const nonAscii = rows.filter((f) => /[^\x00-\x7f]/.test(this.computeUploadName(f)));
		if (nonAscii.length) warns.push(`${nonAscii.length} 个附件上传名含非 ASCII 字符（平台支持，但个别客户端下载可能不便）`);
		for (const w of warns) box.createDiv({ cls: 'sm-rel-warn', text: '⚠ ' + w });
		this.publishBtn.disabled =
			this.busy ||
			!this.tag ||
			this.connState !== 'ok' ||
			(st.exists && st.release && !st.release.draft);
	}

	/* ---- 发布执行 ---- */

	setProgress(text) {
		if (this.progStatus) this.progStatus.setText(text);
	}

	async publish() {
		if (this.busy || this.closed) return;
		const tag = (this.tagInput && this.tagInput.value.trim()) || '';
		try {
			validateTagName(tag);
		} catch (e) {
			new Notice(e.message);
			return;
		}
		this.tag = tag;
		if (this.connState !== 'ok' || !this.adapter) {
			new Notice('平台未连接：请先在顶部「平台连接」里配置令牌并测试。');
			return;
		}
		if (this.remoteTagState.exists && this.remoteTagState.release && !this.remoteTagState.release.draft) {
			new Notice('远端已有此 tag 的正式 Release，不能覆盖。请换一个版本号。');
			return;
		}
		this.busy = true;
		this.publishBtn.disabled = true;
		this.formBox.addClass('is-busy');
		this.progBox.hidden = false;
		this.progBox.empty();
		this.resultBox.hidden = true;
		this.progStatus = this.progBox.createDiv({ cls: 'sm-rel-progstatus', text: '准备发布…' });
		const steps = this.progBox.createDiv({ cls: 'sm-rel-progsteps' });
		const stepRow = (label) => {
			const r = steps.createDiv({ cls: 'sm-rel-step', text: '· ' + label });
			return (text, cls) => {
				r.setText(label + '：' + text);
				if (cls) r.addClass(cls);
			};
		};
		let release = null; // 跨重试保留：同一次会话内点「重试」必须复用已建的草稿，保证幂等
		try {
			// 1) tag：远端已有则复用，否则本地建 + 推送（走 git 凭据，本地远端一致）
			const reuseTag = this.tagInfo.remote.has(tag) || (this.remoteTagState.exists && this.remoteTagState.release);
			let tagDone;
			if (reuseTag) {
				tagDone = stepRow('创建 tag');
				tagDone(`复用远端已有 ${tag}`, 'is-ok');
			} else {
				tagDone = stepRow('创建 tag');
				tagDone('正在本地创建…');
				const note = this.noteInput ? this.noteInput.value.trim() : '';
				await this.rg.createTag(tag, note, this.state.sha);
				tagDone('正在推送…');
				await this.rg.pushTag(this.state.remoteName, tag);
				tagDone(`已推送 ${tag}`, 'is-ok');
			}

			// 2) 建（或续用）草稿 Release（续传横幅 / 重试残留 / 本次新建，三路归一）
			if (!release && this.draft && this.draft.release && this.draft.tag === tag) release = this.draft.release;
			if (!release && this._pendingRelease && this._pendingTag === tag) release = this._pendingRelease;
			if (release) {
				const rDone = stepRow('草稿 Release');
				rDone('续用已有草稿', 'is-ok');
			} else {
				const rDone = stepRow('草稿 Release');
				rDone('正在创建…');
				const title = (this.titleInput && this.titleInput.value.trim()) || tag;
				const created = await this.adapter.createRelease({ tag, sha: this.state.sha, title, body: this.bodyInput.value || '' });
				if (!created.ok || !created.json || created.json.id == null)
					throw new Error('创建 Release 失败：' + this.adapter.errText(created, 'HTTP ' + created.status));
				release = created.json;
				rDone('已创建草稿', 'is-ok');
			}
			this._pendingRelease = release;
			this._pendingTag = tag;

			// 3) 逐个上传附件（顺序上传，带进度；同名已传的跳过）
			const rows = this.checkedRows();
			const upBox = this.progBox.createDiv({ cls: 'sm-rel-uprows' });
			const uploaded = [];
			const hashes = new Map(); // path -> sha256（md 行与 .sha256 共用；GitHub 校验也用它）
			const computeHash = async (f) => {
				if (hashes.has(f.path)) return hashes.get(f.path);
				const h = await sha256File(path.join(this.abs, f.path));
				hashes.set(f.path, h);
				f.hash = h;
				return h;
			};
			let mdLine = '';
			for (let i = 0; i < rows.length; i++) {
				const f = rows[i];
				const upload = this.computeUploadName(f);
				const rowEl = upBox.createDiv({ cls: 'sm-rel-uprow' });
				const barWrap = rowEl.createDiv({ cls: 'bar' });
				const barFill = barWrap.createEl('i');
				const label = rowEl.createSpan({ cls: 'sm-rel-uplabel', text: `${upload}（${i + 1}/${rows.length}）` });
				if (this.uploadedNames.includes(upload)) {
					barFill.style.width = '100%';
					label.setText(`${upload}：远端已存在，跳过`);
					uploaded.push({ f, upload });
					continue;
				}
				label.setText(`${upload}（${i + 1}/${rows.length}）：准备…`);
				// 上传前重取文件大小：扫描后文件可能被导出流程改写，Content-Length 必须与实际一致
				const localPath = path.join(this.abs, f.path);
				const stNow = await fs.promises.stat(localPath).catch(() => null);
				if (!stNow) throw new Error(`文件已不存在，无法上传：${f.path}`);
				f.size = stNow.size;
				const onProgress = (w, total) => {
					const pct = total > 0 ? Math.floor((w / total) * 100) : 0;
					barFill.style.width = pct + '%';
					label.setText(`${upload}（${i + 1}/${rows.length}）：${pct}% · ${humanSize(w)}`);
				};
				this.setProgress(`上传中 ${i + 1}/${rows.length}：${upload}`);
				const res = await this.adapter.uploadAsset(release, localPath, upload, f.size, onProgress);
				if (!res.ok) {
					barWrap.addClass('is-fail');
					label.setText(`${upload}：上传失败 ${res.status || ''} ${this.adapter.redact(res.err || '').slice(0, 200)}`);
					throw new Error(`第 ${i + 1} 个附件（${upload}）上传失败，已上传 ${uploaded.length} 个。Release 停留在草稿，可重新发版续传。`);
				}
				barFill.style.width = '100%';
				label.setText(`${upload}：已上传（${humanSize(f.size)}）`);
				uploaded.push({ f, upload });
				this.uploadedNames.push(upload);
				// md 源稿的校验和写进说明开头（与 thesis-release 的约定一致）
				if (fileExt(f.path) === 'md') {
					const h = await computeHash(f);
					mdLine += `md-sha256: ${h}\n`;
				}
			}

			// 4) 可选 .sha256 汇总附件
			if (this.wantSha && uploaded.length) {
				const sDone = stepRow('.sha256 校验文件');
				sDone('正在计算校验和…');
				for (const u of uploaded) await computeHash(u.f);
				const text = buildChecksumsText(uploaded.map((u) => ({ uploadName: u.upload, sha256: hashes.get(u.f.path) })));
				const tmp = path.join(require('os').tmpdir(), `sm-checksums-${crypto.randomBytes(6).toString('hex')}.sha256`);
				fs.writeFileSync(tmp, text, 'utf8');
				const name = checksumsFileName(shortName(this.row.path), tag);
				const res = await this.adapter.uploadAsset(release, tmp, name, Buffer.byteLength(text), () => {});
				fs.rmSync(tmp, { force: true });
				if (!res.ok) {
					sDone('上传失败（不影响已传附件）：' + this.adapter.redact(res.err || '').slice(0, 150), 'is-warn');
				} else {
					sDone(`已上传 ${name}`, 'is-ok');
				}
			}

			// 5) 定稿：草稿 -> 所选发布方式；说明补 md-sha256 行
			const fDone = stepRow('发布');
			fDone('正在更新 Release…');
			const bodyRaw = this.bodyInput.value || '';
			const finalBody = mdLine ? mdLine + bodyRaw : bodyRaw;
			const title = (this.titleInput && this.titleInput.value.trim()) || tag;
			const patched = await this.adapter.patchRelease(release.id, {
				name: title,
				body: finalBody,
				draft: this.mode === 'draft',
				prerelease: this.mode === 'pre',
			});
			if (!patched.ok) throw new Error('切换发布状态失败：' + this.adapter.errText(patched, 'HTTP ' + patched.status));
			fDone(`已按「${RELEASE_MODES[this.mode]}」定稿`, 'is-ok');

			// 6) 核对：重取 Release，比对附件大小（GitHub 元数据带 sha256 时一并比对）
			const verify = await this.adapter.getReleaseByTag(tag).catch(() => ({ ok: false }));
			const warnings = [];
			if (verify.ok && verify.json) {
				const remoteAssets = this.adapter.assetsOf(verify.json);
				for (const u of uploaded) {
					const ra = remoteAssets.find((a) => a.name === u.upload);
					if (!ra) {
						warnings.push(`附件缺失：${u.upload}`);
						continue;
					}
					if (Number(ra.size) !== Number(u.f.size)) warnings.push(`大小不一致：${u.upload}（本地 ${u.f.size}，远端 ${ra.size}）`);
					const digest = this.adapter.assetDigest(ra);
					if (digest && hashes.has(u.f.path) && digest !== hashes.get(u.f.path)) warnings.push(`sha256 不一致：${u.upload}`);
				}
			} else {
				warnings.push('暂时无法重取 Release 核对附件，请稍后在网页上确认。');
			}

			// 7) 记录历史（上一版清单 + 最新版本徽标），清除续传草稿
			const files = uploaded.map((u) => ({ local: u.f.path, upload: u.upload }));
			const rec = {
				lastTag: tag,
				lastFiles: files,
				lastBody: finalBody,
			};
			if (this.mode !== 'draft') {
				rec.latest = {
					tag,
					name: title,
					url: this.adapter.releaseUrl(verify.ok ? verify.json : release),
					prerelease: this.mode === 'pre',
					date: new Date().toISOString().slice(0, 10),
				};
			}
			this.r.history[this.row.path] = Object.assign({}, this.r.history[this.row.path], rec);
			delete this.r.history[this.row.path].draft;
			await this.plugin.saveSettings();
			this._pendingRelease = null;
			this._pendingTag = '';
			if (this.view) this.view.render();

			// 8) 结果块（与 thesis-release 的回报格式一致）
			this.progStatus.setText('发版完成' + (warnings.length ? `（${warnings.length} 条核对提醒）` : ''));
			this.resultBox.hidden = false;
			this.resultBox.empty();
			const lines = [`Tag：${tag}`, `Release 页面：${this.adapter.releaseUrl(verify.ok ? verify.json : release)}`];
			if (this.mode === 'pre') lines.push('预发布：是');
			if (uploaded.length) {
				lines.push('附件下载：');
				for (const u of uploaded) {
					const ra = verify.ok ? this.adapter.assetsOf(verify.json).find((a) => a.name === u.upload) : null;
					const url = (ra && (ra.browser_download_url || ra.direct_url)) || this.adapter.releaseUrl(verify.ok ? verify.json : release);
					lines.push(`- ${fileExt(u.upload) || 'file'}（${resultSize(u.f.size)}）：${url}`);
				}
			}
			for (const w of warnings) lines.push('注意：' + w);
			const pre = this.resultBox.createEl('pre', { text: lines.join('\n') });
			pre.setAttribute('role', 'text');
			const acts = this.resultBox.createDiv({ cls: 'sm-modal-btns' });
			acts.createEl('button', { text: '复制结果', cls: 'mod-cta' }).onclick = async () => {
				try {
					await navigator.clipboard.writeText(lines.join('\n'));
					new Notice('已复制发版结果。');
				} catch (e) {
					new Notice('复制失败，请手动选择文本复制。');
				}
			};
			acts.createEl('button', { text: '打开 Release 页面' }).onclick = () => {
				const url = this.adapter.releaseUrl(verify.ok ? verify.json : release);
				if (url) openInBrowser(url);
			};
		} catch (e) {
			// 失败：Release 停在草稿，记录续传信息（tag、Release id、已传附件名）；
			// 已建的草稿对象留在 _pendingRelease / this.draft，本次会话点「重试」直接续用
			const msg = String((e && e.message) || e);
			if (release) this.draft = { tag: this.tag, release };
			try {
				this.r.history[this.row.path] = Object.assign({}, this.r.history[this.row.path], {
					lastTag: this.tag,
					lastFiles: this.checkedRows().map((f) => ({ local: f.path, upload: this.computeUploadName(f) })),
					draft: { tag: this.tag, releaseId: release ? release.id : null, platform: this.target ? this.target.kind : '' },
				});
				await this.plugin.saveSettings();
			} catch (e2) { /* 记录失败不影响错误提示 */ }
			this.progStatus.setText('发版未完成：' + msg);
			this.resultBox.hidden = false;
			this.resultBox.empty();
			this.resultBox.createDiv({
				cls: 'sm-report is-alert',
				text: msg + '\n\nRelease（若已创建）停留在草稿。重新点「发版」并输入同一个版本号即可续传，已上传的附件按名跳过。',
			});
			const acts = this.resultBox.createDiv({ cls: 'sm-modal-btns' });
			acts.createEl('button', { text: '重试', cls: 'mod-cta' }).onclick = () => this.publish();
			acts.createEl('button', { text: '关闭' }).onclick = () => this.close();
		} finally {
			this.busy = false;
			this.formBox.removeClass('is-busy');
			if (this.publishBtn) this.publishBtn.disabled = false;
		}
	}
}

/* ---------------- 发版：补传附件 / 编辑 / 管理 ---------------- */

/* 给已有 Release 补传附件（正文发出后补充审稿意见、补充材料等） */
class AssetAddModal extends Modal {
	constructor(view, row, adapter, release, onDone) {
		super(view.app);
		this.view = view;
		this.plugin = view.plugin;
		this.row = row;
		this.abs = path.join(view.repoRoot || '', row.path);
		this.git = (args) => this.plugin.git(args, this.abs);
		this.adapter = adapter;
		this.release = release;
		this.onDone = onDone;
		this.files = [];
		this.manual = new Map();
		this.busy = false;
		this.closed = false;
	}

	onOpen() {
		this.modalEl.addClass('sm-release-modal');
		this.contentEl.addClass('sm-release');
		this.titleEl.setText(`补传附件 · ${this.release.tag_name || ''}`);
		this.contentEl.createDiv({ cls: 'sm-empty', text: '正在扫描子仓库文件…' });
		this.init();
	}

	onClose() {
		this.closed = true;
	}

	async init() {
		try {
			const rows = await scanWorkspace(this.abs, this.git);
			const excludes = parseGlobs(this.plugin.settings.release.excludeGlobs);
			const existing = new Set(this.adapter.assetsOf(this.release).map((a) => a.name));
			for (const f of rows) {
				f.doc = DOC_EXTS.has(fileExt(f.path));
				f.excluded = isExcludedRel(f.path, excludes);
				const st = await fs.promises.stat(path.join(this.abs, f.path)).catch(() => null);
				f.size = st ? st.size : 0;
				f.mtime = st ? st.mtimeMs : 0;
				f.uploadName = f.path.split('/').pop();
				f.dup = existing.has(f.uploadName);
			}
			this.files = rows.sort((a, b) => (b.doc - a.doc) || (b.mtime - a.mtime));
			this.render();
		} catch (e) {
			this.contentEl.empty();
			this.contentEl.createDiv({ cls: 'sm-report is-alert', text: String((e && e.message) || e) });
		}
	}

	render() {
		this.contentEl.empty();
		this.contentEl.createDiv({ cls: 'sm-rel-muted', text: `该 Release 现有 ${this.adapter.assetsOf(this.release).length} 个附件；同名文件不上传。` });
		const list = this.contentEl.createDiv({ cls: 'sm-file-list' });
		const pick = this.files.filter((f) => !f.excluded).slice(0, 300);
		for (const f of pick) {
			const rowEl = list.createDiv({ cls: 'sm-file-row' + (f.dup ? ' is-dup' : '') });
			const cb = rowEl.createEl('input', { type: 'checkbox' });
			cb.checked = false;
			cb.disabled = f.dup;
			cb.onchange = () => this.manual.set(f.path, cb.checked);
			rowEl.createSpan({ cls: 'sm-file-name', text: f.path, attr: { title: f.path } });
			rowEl.createSpan({ cls: 'sm-file-meta', text: humanSize(f.size) });
			if (f.dup) rowEl.createSpan({ cls: 'sm-chip is-ok', text: '已有同名附件' });
		}
		this.progEl = this.contentEl.createDiv({ cls: 'sm-rel-progress', attr: { hidden: 'hidden' } });
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '关闭' }).onclick = () => this.close();
		this.uploadBtn = btns.createEl('button', { text: '上传所选', cls: 'mod-cta' });
		this.uploadBtn.onclick = () => this.upload();
	}

	async upload() {
		if (this.busy) return;
		const picks = this.files.filter((f) => !f.excluded && this.manual.get(f.path));
		if (!picks.length) {
			new Notice('请先勾选要补传的文件。');
			return;
		}
		this.busy = true;
		this.uploadBtn.disabled = true;
		this.progEl.hidden = false;
		this.progEl.empty();
		const status = this.progEl.createDiv({ cls: 'sm-rel-progstatus', text: '开始上传…' });
		const rowsBox = this.progEl.createDiv({ cls: 'sm-rel-uprows' });
		let okCount = 0;
		for (let i = 0; i < picks.length; i++) {
			const f = picks[i];
			const rowEl = rowsBox.createDiv({ cls: 'sm-rel-uprow' });
			const barFill = rowEl.createDiv({ cls: 'bar' }).createEl('i');
			const label = rowEl.createSpan({ cls: 'sm-rel-uplabel', text: `${f.uploadName}（${i + 1}/${picks.length}）` });
			status.setText(`上传中 ${i + 1}/${picks.length}`);
			const res = await this.adapter.uploadAsset(this.release, path.join(this.abs, f.path), f.uploadName, f.size, (w, total) => {
				const pct = total > 0 ? Math.floor((w / total) * 100) : 0;
				barFill.style.width = pct + '%';
				label.setText(`${f.uploadName}（${i + 1}/${picks.length}）：${pct}%`);
			});
			if (res.ok) okCount++;
			else {
				barFill.style.width = '100%';
				rowEl.addClass('is-fail');
				label.setText(`${f.uploadName}：失败 ${this.adapter.redact(res.err || '')}`);
			}
		}
		status.setText(`完成：${okCount}/${picks.length} 个上传成功。`);
		this.busy = false;
		if (okCount) {
			new Notice(`已补传 ${okCount} 个附件。`);
			if (this.onDone) this.onDone();
		}
		this.uploadBtn.disabled = false;
	}
}

/* 编辑已有 Release：标题、说明、正式/预发布标记（草稿提供一键发布） */
class ReleaseEditModal extends Modal {
	constructor(view, adapter, release, onDone) {
		super(view.app);
		this.view = view;
		this.adapter = adapter;
		this.release = release;
		this.onDone = onDone;
		this.busy = false;
	}

	onOpen() {
		this.contentEl.addClass('sm-commit');
		this.titleEl.setText(`编辑 Release · ${this.release.tag_name}`);
		this.contentEl.createEl('p', { text: this.release.draft ? '当前是草稿，发布后对所有人可见。' : '修改标题、说明或预发布标记，保存即生效。' });
		const tline = this.contentEl.createDiv({ cls: 'sm-rel-inline' });
		tline.createSpan({ cls: 'sm-rel-lab', text: '标题' });
		this.titleInput = tline.createEl('input', { type: 'text', attr: { autocomplete: 'off' } });
		this.titleInput.value = this.release.name || this.release.tag_name || '';
		this.contentEl.createDiv({ cls: 'sm-rel-lab', text: '说明（Markdown）' });
		this.bodyInput = this.contentEl.createEl('textarea', { cls: 'sm-rel-body' });
		this.bodyInput.value = this.release.body || '';
		this.bodyInput.rows = 9;
		const modeBar = this.contentEl.createDiv({ cls: 'sm-rel-modebar' });
		this.modeInputs = [];
		const modes = this.release.draft ? [['release', '转为正式'], ['pre', '转为预发布'], ['draft', '保持草稿']] : [['release', '正式'], ['pre', '预发布']];
		for (const [v, label] of modes) {
			const lab = modeBar.createEl('label', { cls: 'sm-rel-mode' });
			const rb = lab.createEl('input', { type: 'radio', attr: { name: 'sm-edit-mode' } });
			rb.checked = (v === 'draft' && this.release.draft) || (!this.release.draft && ((v === 'pre') === !!this.release.prerelease));
			rb.dataset.mode = v;
			lab.createSpan({ text: label });
			this.modeInputs.push(rb);
		}
		const btns = this.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '取消' }).onclick = () => this.close();
		this.saveBtn = btns.createEl('button', { text: '保存', cls: 'mod-cta' });
		this.saveBtn.onclick = () => this.save();
	}

	async save() {
		if (this.busy) return;
		const modeEl = this.modeInputs.find((r) => r.checked);
		const mode = modeEl ? modeEl.dataset.mode : 'release';
		this.busy = true;
		this.saveBtn.disabled = true;
		const payload = {
			name: this.titleInput.value.trim() || this.release.tag_name,
			body: this.bodyInput.value,
			draft: mode === 'draft',
			prerelease: mode === 'pre',
		};
		const r = await this.adapter.patchRelease(this.release.id, payload).catch((e) => ({ ok: false, err: String(e && e.message) }));
		this.busy = false;
		this.saveBtn.disabled = false;
		if (!r.ok) {
			new Notice('保存失败：' + this.adapter.redact((r && r.err) || 'HTTP ' + (r && r.status)).slice(0, 300), 8000);
			return;
		}
		new Notice('Release 已更新。');
		this.close();
		if (this.onDone) this.onDone();
	}
}

/* 管理最近 Release：打开页面、补传附件、编辑、删除（tag 可保留） */
class ReleaseManageModal extends Modal {
	constructor(view, row) {
		super(view.app);
		this.view = view;
		this.plugin = view.plugin;
		this.row = row;
		this.abs = path.join(view.repoRoot || '', row.path);
		this.adapter = null;
		this.target = null;
		this.releases = [];
		this.closed = false;
		this.busy = false;
	}

	onOpen() {
		this.modalEl.addClass('sm-release-modal');
		this.contentEl.addClass('sm-release');
		this.titleEl.setText(`管理 Release · ${shortName(this.row.path)}`);
		this.statusEl = this.contentEl.createDiv({ cls: 'sm-empty', text: '正在读取远端 Release…' });
		this.listBox = this.contentEl.createDiv();
		this.init();
	}

	onClose() {
		this.closed = true;
	}

	async resolveAdapter() {
		const git = (args) => this.plugin.git(args, this.abs);
		const rg = new ReleaseGit(git);
		const st = await rg.state();
		this.state = st;
		this.target = parseReleaseTarget(st.remoteUrl, this.plugin.settings.release.giteaSites, this.plugin.settings.release.defaultGiteaSite);
		if (!this.target) throw new Error('未配置远端或仅本机来源，无法管理 Release。');
		const token = await (this.target.kind === 'github' ? this.plugin.resolveGithubToken() : this.plugin.resolveGiteaToken());
		if (!token) throw new Error(`未配置${this.target.kind === 'github' ? ' GitHub' : ' Gitea'} 访问令牌，请在插件设置里配置。`);
		return makeAdapter(this.target, token);
	}

	async init() {
		try {
			this.adapter = await this.resolveAdapter();
			await this.load();
		} catch (e) {
			this.statusEl.setText(String((e && e.message) || e));
			this.statusEl.addClass('is-alert');
		}
	}

	async load() {
		const r = await this.adapter.listReleases(12).catch((e) => ({ ok: false, err: String(e && e.message) }));
		if (this.closed) return;
		if (!r.ok) {
			this.statusEl.setText('读取失败：' + this.adapter.redact((r && r.err) || 'HTTP ' + (r && r.status)).slice(0, 300));
			return;
		}
		this.releases = r.json || [];
		this.statusEl.setText(`共取到 ${this.releases.length} 条（草稿与预发布也在其中）`);
		this.render();
		this.updateLatestCache();
	}

	/* 面板徽标缓存：最新 = 第一个非草稿且非预发布的 Release */
	updateLatestCache() {
		const rel = this.releases.find((x) => !x.draft && !x.prerelease);
		const hist = this.plugin.settings.release.history;
		const cur = hist[this.row.path];
		if (rel) {
			hist[this.row.path] = Object.assign({}, cur, {
				latest: {
					tag: rel.tag_name,
					name: rel.name || rel.tag_name,
					url: this.adapter.releaseUrl(rel),
					prerelease: false,
					date: (rel.published_at || rel.created_at || '').slice(0, 10),
				},
			});
		} else if (cur && cur.latest && this.releases.length && !this.releases.some((x) => x.tag_name === cur.latest.tag)) {
			delete cur.latest;
		}
		this.plugin.saveSettings();
		if (this.view && !this.view.loading) this.view.render();
	}

	render() {
		this.listBox.empty();
		if (!this.releases.length) {
			this.listBox.createDiv({ cls: 'sm-rel-muted', text: '远端还没有任何 Release。' });
			return;
		}
		for (const rel of this.releases) {
			const assets = this.adapter.assetsOf(rel);
			const totalBytes = assets.reduce((s, a) => s + (Number(a.size) || 0), 0);
			const item = this.listBox.createDiv({ cls: 'sm-rel-item' });
			const head = item.createDiv({ cls: 'sm-rel-itemhead' });
			head.createSpan({ cls: 'sm-rel-itemtag', text: rel.tag_name + (rel.draft ? '（草稿）' : rel.prerelease ? '（预发布）' : '') });
			head.createSpan({ cls: 'sm-rel-itemmeta', text: `${rel.name || ''} · ${assets.length} 附件 ${humanSize(totalBytes)} · ${(rel.published_at || rel.created_at || '').slice(0, 10)}` });
			const acts = item.createDiv({ cls: 'sm-rel-itemacts' });
			acts.createEl('button', { text: '打开页面' }).onclick = () => {
				const url = this.adapter.releaseUrl(rel);
				if (url) openInBrowser(url);
			};
			acts.createEl('button', { text: '补传附件' }).onclick = () => {
				new AssetAddModal(this.view, this.row, this.adapter, rel, () => this.load()).open();
			};
			acts.createEl('button', { text: '编辑说明' }).onclick = () => {
				new ReleaseEditModal(this.view, this.adapter, rel, () => this.load()).open();
			};
			acts.createEl('button', { text: '删除', cls: '' }).onclick = () => this.confirmDelete(rel);
		}
	}

	confirmDelete(rel) {
		const tag = rel.tag_name;
		const body = [
			`将删除 Release：${tag}${rel.draft ? '（草稿）' : rel.prerelease ? '（预发布）' : ''}，含 ${this.adapter.assetsOf(rel).length} 个附件。`,
			'附件删除后不可恢复。下面的输入框里填写 tag 名以确认。',
		].join('\n');
		const self = this;
		const modal = new Modal(this.app);
		modal.titleEl.setText('删除 Release');
		modal.contentEl.addClass('sm-commit');
		modal.contentEl.createEl('p', { text: body, attr: { style: 'white-space:pre-wrap' } });
		const input = modal.contentEl.createEl('input', { type: 'text', attr: { placeholder: tag, autocomplete: 'off' } });
		const keepTagLab = modal.contentEl.createEl('label', { cls: 'sm-rel-remember' });
		const keepCb = keepTagLab.createEl('input', { type: 'checkbox' });
		keepCb.checked = true;
		keepTagLab.createSpan({ text: '保留 tag（只删 Release 和附件）' });
		const btns = modal.contentEl.createDiv({ cls: 'sm-modal-btns' });
		btns.createEl('button', { text: '取消' }).onclick = () => modal.close();
		const delBtn = btns.createEl('button', { text: '删除', cls: 'mod-warning' });
		delBtn.disabled = true;
		input.addEventListener('input', () => {
			delBtn.disabled = input.value.trim() !== tag;
		});
		delBtn.onclick = async () => {
			if (self.busy) return;
			self.busy = true;
			delBtn.disabled = true;
			const r = await self.adapter.deleteRelease(rel.id).catch((e) => ({ ok: false, err: String(e && e.message) }));
			let tagMsg = '';
			if (r.ok && !keepCb.checked) {
				const git = (args) => self.plugin.git(args, self.abs);
				const rg = new ReleaseGit(git);
				await rg.deleteTagLocal(tag);
				const remoteOk = await rg.deleteTagRemote(self.state ? self.state.remoteName : 'origin', tag);
				tagMsg = remoteOk ? '，远端 tag 已一并删除' : '，远端 tag 删除失败（可稍后 git push --delete 处理）';
			}
			self.busy = false;
			modal.close();
			if (!r.ok) {
				new Notice('删除失败：' + self.adapter.redact((r && r.err) || '').slice(0, 300), 8000);
				return;
			}
			new Notice(`已删除 Release ${tag}${tagMsg}`);
			await self.load();
		};
		modal.open();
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
		// 最新 Release 徽标（来自发版历史缓存；点击管理最近 Release）
		const latestRel = ((this.plugin.settings.release || {}).history || {})[r.path];
		if (r.state !== 'off' && latestRel && latestRel.latest) {
			const rl = latestRel.latest;
			const chip = chips.createSpan({
				cls: 'sm-chip is-release' + (rl.prerelease ? ' is-pre' : ''),
				text: `⬆ ${rl.tag}${rl.prerelease ? ' · 预发布' : ''}${rl.date ? ' · ' + rl.date : ''}`,
			});
			chip.title = `最新发版：${rl.tag}${rl.prerelease ? '（预发布）' : ''}\n${rl.url || ''}\n点击管理最近 Release（补传附件 / 改说明 / 删除）`;
			chip.onclick = (evt) => {
				evt.stopPropagation();
				if (this.acting || this.plugin.setupBusy) return;
				new ReleaseManageModal(this, r).open();
			};
		}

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
			/* 发版：打 tag、建 Release 并上传交付物（附件、交付文档走远端 Release，不进 git）。
			 * 只在挂载且处于分支上时可用；分离头指针下禁用并说明原因。 */
			const canRelease = r.branch && r.branch !== 'HEAD' && r.branch !== '?';
			const bRel = actions.createEl('button', { text: '发版' });
			bRel.title = canRelease
				? '打 tag、建 Release 并上传交付物（Word / PDF / PPT 等）'
				: '分离头指针（detached HEAD）下不能发版：tag 不属于任何分支，请先「切回分支」';
			bRel.disabled = !canRelease;
			bRel.onclick = () => {
				if (!canRelease) return;
				if (this.acting || this.plugin.setupBusy || this.loading) return;
				new ReleaseModal(this, r).open();
			};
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
		await new Promise((resolve, reject) => {
			let settled = false;
			const done = (err) => {
				if (settled) return;
				settled = true;
				if (err) reject(err);
				else resolve();
			};
			const modal = new ConfirmModal(
				this.app,
				'在 Orca 中注册并打开',
				`Orca 中尚未注册该目录：\n${abs}\n\n点击「注册并打开」将执行 orca repo add（--kind git）注册它，随后在新窗口打开。该目录会出现在 Orca 的项目列表里，不需要时可在 Orca 中移除。`,
				async () => {
					try {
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
					} finally {
						done();
					}
				},
				'注册并打开',
				() => done()
			);
			try {
				modal.open();
			} catch (e) {
				done(e);
			}
		});
	}

	notifyObsidianGit() {
		try {
			const og = this.app.plugins && this.app.plugins.plugins && this.app.plugins.plugins['obsidian-git'];
			if (og && typeof og.refresh === 'function') og.refresh();
		} catch (e) { /* 联动失败不影响主流程 */ }
	}

	/* 统一收尾：复位 acting 后立即重绘清掉横条并恢复按钮，再按需刷新面板与联动插件 */
	async finishAct(opts = {}) {
		const { refresh = true, notifyGit = true } = opts;
		this.acting = null;
		try {
			this.render();
		} catch (e) { /* 视图已卸载等极端情况不阻断清理 */ }
		if (refresh) {
			try {
				await this.refresh();
			} catch (e) { /* refresh 内部已兜底，此处防止未捕获拒绝 */ }
		}
		if (notifyGit) this.notifyObsidianGit();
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

		let handedOff = false;
		const handOff = () => { handedOff = true; };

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
				new CommitModal(
					this.app,
					shortName(r.path),
					dirtyNow,
					async (msg) => {
						try {
							self.acting = { op: 'commit', path: r.path };
							self.render();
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
							await self.finishAct();
						}
					},
					() => self.finishAct({ notifyGit: false })
				).open();
				handOff();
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
				let cleaned = false;
				const cancelAct = () => {
					if (cleaned) return;
					cleaned = true;
					return self.finishAct({ notifyGit: false });
				};
				const openPointerModal = () => {
					new PointerModal(
						self.app,
						shortName(r.path),
						oldSha,
						newSha,
						r.dirty,
						`更新子仓库指针：${shortName(r.path)} @ ${shortSha(newSha)}`,
						async (msg) => {
							if (cleaned) return;
							cleaned = true;
							try {
								self.acting = { op: 'updateptr', path: r.path };
								self.render();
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
								await self.finishAct();
							}
						},
						cancelAct
					).open();
				};

				if (unpushed) {
					new ConfirmModal(
						this.app,
						'子仓库提交尚未推送',
						`${shortName(r.path)} 的当前提交 ${shortSha(newSha)}（分支 ${branch}）尚未推送到远端：${upDetail}。\n\n若此时更新父库指针，父库将指向远端不存在的提交，其他人克隆父库时可能拉取不到这个子仓库版本。\n\n建议先「推送」再更新指针。仍要继续吗？`,
						openPointerModal,
						'仍然更新',
						cancelAct
					).open();
					handOff();
					return;
				}
				openPointerModal();
				handOff();
				return; // 后续收尾由 Modal 回调自行完成
			} else if (op === 'checkoutbranch') {
				/* detached HEAD 恢复出口：只在分离头指针时出现（对齐父库指针 / 初始化后）。
				 * 目标分支按优先级：reflog 最近切出的本地分支 → 唯一本地分支 → 弹窗选本地分支
				 * → 本地无分支时从远端分支创建跟踪分支。普通 checkout，不 reset --hard。 */
				const self = this;
				const doCheckout = async (branchName) => {
					try {
						self.acting = { op: 'checkoutbranch', path: r.path };
						self.render();
						const res = await self.plugin.git(['-C', abs, 'checkout', branchName]);
						if (!res.ok) {
							self.noticeErr(`切回分支 ${branchName}`, res);
							return;
						}
						new Notice(`已切回分支：${shortName(r.path)} → ${branchName}`, 6000);
					} finally {
						await self.finishAct();
					}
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
					new BranchPickModal(
						this.app,
						shortName(r.path),
						localBranches,
						(b) => doCheckout(b),
						() => this.finishAct({ notifyGit: false })
					).open();
					handOff();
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
						handOff();
						await doCheckout(candidates[0]);
						return;
					}
					new BranchPickModal(
						this.app,
						shortName(r.path),
						candidates,
						(b) => doCheckout(b),
						() => this.finishAct({ notifyGit: false })
					).open();
					handOff();
					return;
				}
				if (!target) {
					new Notice(`无法确定 ${shortName(r.path)} 要切回的分支，请在子仓库里手动 checkout。`, 6000);
					return;
				}
				handOff();
				await doCheckout(target);
				return; // doCheckout 内部已收尾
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
						try {
							self.acting = { op: 'purge', path: r.path };
							self.render();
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
							await self.finishAct();
						}
					},
					'确认深度移除',
					() => self.finishAct({ notifyGit: false })
				).open();
				handOff();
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
			if (!handedOff) await this.finishAct();
		}
	}
}

/* ---------------- 插件主体 ---------------- */

module.exports = class SubmoduleManagerPlugin extends Plugin {
	async onload() {
		const loaded = (await this.loadData()) || {};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
		// openWith / release 是嵌套对象：浅合并会被旧版本存档整块替换，这里逐一补默认值
		this.settings.openWith = Object.assign({}, DEFAULT_SETTINGS.openWith, loaded.openWith || {});
		this.settings.release = Object.assign({}, DEFAULT_SETTINGS.release, loaded.release || {});
		this.settings.release.giteaSites = Object.assign({}, loaded.release && loaded.release.giteaSites);
		this.settings.release.history = Object.assign({}, loaded.release && loaded.release.history);
		this.settings.release.tokenStore = Object.assign({}, loaded.release && loaded.release.tokenStore);
		this._sessionTokens = {}; // 令牌的会话内缓存（内存，不落盘）
		this._ghToken = null;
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

	/* 发版令牌：会话缓存 → 设置里解密；GitHub 再优先尝试本机 gh CLI。
	 * 令牌只在内存与加密存档之间流转，任何日志/Notice/报错都经 redactSecrets 抹除。 */
	setSessionToken(kind, value) {
		if (!this._sessionTokens) this._sessionTokens = {};
		if (value !== undefined) this._sessionTokens[kind] = value;
		return this._sessionTokens[kind] || '';
	}

	/* 写入令牌：safeStorage（若可用）→ macOS 钥匙串 → 仅会话，逐级退回并记录通道 */
	async storeToken(kind, value) {
		const encKey = kind === 'github' ? 'githubTokenEnc' : 'giteaTokenEnc';
		let where = '';
		if (canEncryptSecret()) {
			const enc = encryptSecret(value);
			if (enc) {
				this.settings.release[encKey] = enc;
				where = 'safeStorage';
			}
		}
		if (!where && (await keychainSet(kind, value))) where = 'keychain';
		this.settings.release.tokenStore[kind] = where;
		await this.saveSettings();
		this.setSessionToken(kind, value);
		if (where === 'safeStorage')
			return { stored: true, note: '令牌已用系统密钥（safeStorage）加密保存：按平台存一份，该平台所有子仓库发版共用。' };
		if (where === 'keychain')
			return { stored: true, note: '令牌已存入 macOS 钥匙串（系统加密）：按平台存一份，该平台所有子仓库发版共用。首次读取若系统弹窗询问钥匙串访问，请点「允许」。' };
		return { stored: false, note: '本机暂无可用加密通道：令牌只保留在本次会话，重启 Obsidian 后需重新输入。' };
	}

	async clearToken(kind) {
		const encKey = kind === 'github' ? 'githubTokenEnc' : 'giteaTokenEnc';
		this.settings.release[encKey] = '';
		this.settings.release.tokenStore[kind] = '';
		await this.saveSettings();
		this.setSessionToken(kind, '');
		await keychainDelete(kind);
	}

	async resolveGiteaToken() {
		const s = this.setSessionToken('gitea');
		if (s) return s;
		const enc = decryptSecret(this.settings.release.giteaTokenEnc);
		if (enc) return enc;
		const kc = await keychainGet('gitea');
		if (kc) {
			this.setSessionToken('gitea', kc);
			return kc;
		}
		return '';
	}

	async resolveGithubToken() {
		const session = this.setSessionToken('github');
		if (session) return session;
		if (this._ghToken === null) this._ghToken = await probeGhToken();
		if (this._ghToken) {
			this.setSessionToken('github', this._ghToken);
			return this._ghToken;
		}
		const enc = decryptSecret(this.settings.release.githubTokenEnc);
		if (enc) return enc;
		const kc = await keychainGet('github');
		if (kc) {
			this.setSessionToken('github', kc);
			return kc;
		}
		return '';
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
module.exports.__internals = {
	ActionModal,
	ConfirmModal,
	CommitModal,
	PointerModal,
	BranchPickModal,
	SetupModal,
	parseCustomOpeners,
	OPEN_APPS,
	normalizeRepoUrl,
	parseStatus,
	SetupGit,
	validRemote,
	displayRemote,
	redactGit,
	SubmoduleManagerView,
	// 发版模块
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
	ReleaseAdapter,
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
	ReleaseModal,
	ReleaseManageModal,
};
