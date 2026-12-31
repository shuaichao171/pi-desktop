import { app, dialog, shell, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS, type WorkspaceGitPushExpectation, type WorkspacePageExportResult } from '@pidesktop/shared';
import { lstat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { getAppLocale } from './appLocale';
import { createPageFile, IncompletePageWriteError } from './exclusivePageFile.ts';
import { WorkbenchService, type ProjectNicknameStore } from './workbenchService';
import { ResultFileService } from './resultFileService';
import { createWorkspaceWatcher } from './workspaceWatcher.ts';
import { broadcastToRenderers, handleRendererInvoke, hostedSenderWorkspace, requireRendererSender } from './rendererIpc';

// The preload receives the error message, not the original Error subclass.
function rethrowPageWriteError(error: unknown): never {
	if (error instanceof IncompletePageWriteError && getAppLocale() === 'en-US') {
		throw new Error(error.englishMessage, { cause: error });
	}
	throw error;
}

export function registerWorkbenchIpc(getWorkspace: () => string, nicknameStore?: ProjectNicknameStore): WorkbenchService {
	const resultFiles = new ResultFileService(getWorkspace);
	// The main process can switch projects before the renderer receives its
	// ready event. An old relative path must never resolve in the new project.
	function requireWorkspace(expectedCwd: unknown): void {
		if (expectedCwd !== undefined && expectedCwd !== getWorkspace()) {
			throw new Error(getAppLocale() === 'en-US' ? 'Workspace changed. Try again.' : '工作区已切换，请重试');
		}
	}
	// A hosted pai window previews files in the folder it was opened for, so its
	// link guards compare against that folder instead of the main window's one.
	const filesFor = (event: IpcMainInvokeEvent): ResultFileService => {
		const hosted = hostedSenderWorkspace(event);
		return hosted === undefined || hosted === getWorkspace() ? resultFiles : new ResultFileService(() => hosted);
	};
	handleRendererInvoke(IPC_CHANNELS.resultFileOpen, (event, target: unknown) => filesFor(event).openResultFile(target, (path) => {
		requireRendererSender(event);
		return shell.openPath(path);
	}));
	handleRendererInvoke(IPC_CHANNELS.resultFileReveal, (event, target: unknown) => filesFor(event).revealResultFile(target, (path) => {
		requireRendererSender(event);
		shell.showItemInFolder(path);
	}));
	handleRendererInvoke(IPC_CHANNELS.resultFilePreview, (event, target: unknown) => filesFor(event).previewResultFile(target).then(preview => {
		requireRendererSender(event);
		return preview;
	}));
	const service = new WorkbenchService(getWorkspace, undefined, nicknameStore);
	const watcher = createWorkspaceWatcher((event) => broadcastToRenderers(IPC_CHANNELS.workspaceChanged, event));
	handleRendererInvoke(IPC_CHANNELS.workspaceWatch, (_event, cwd: unknown) => {
		if (cwd === null) { watcher.watch(null); return; }
		// Only the active workspace may be watched; a stale request after a switch is ignored.
		if (typeof cwd !== 'string' || !cwd || cwd !== getWorkspace()) return;
		watcher.watch(cwd);
	});
	const disposeService = service.dispose.bind(service);
	service.dispose = async () => { watcher.stop(); await disposeService(); };
	handleRendererInvoke(IPC_CHANNELS.workspaceOpenFolder, async (event, cwd: string) => {
		await service.openWorkspaceFolder(cwd, (path) => {
			requireRendererSender(event);
			return shell.openPath(path);
		});
	});
	// 自定义命令的“打开文件或文件夹”：相对路径按项目根解析，~ 展开为用户目录；文件用默认程序，文件夹用资源管理器。
	handleRendererInvoke(IPC_CHANNELS.workspaceOpenPath, async (event, path: unknown, cwd: unknown) => {
		requireRendererSender(event);
		if (typeof path !== 'string' || path.trim().length === 0 || path.length > 32768 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('路径无效');
		if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.length > 32768 || /[\u0000-\u001f\u007f]/.test(cwd)) throw new Error('项目路径无效');
		const trimmed = path.trim();
		// Reject UNC / Win32 device paths (including mixed slashes /\ and \/) and non-drive URI schemes.
		if (/^[\\/]{2}/.test(trimmed) || /^[\\/]{2}/.test(cwd.trim()) || (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed))) {
			throw new Error('不支持打开网络共享或 URI 路径');
		}
		const expanded = trimmed === '~' || /^~[\\/]/.test(trimmed)
			? join(app.getPath('home'), trimmed.slice(1))
			: trimmed;
		const resolved = isAbsolute(expanded) ? expanded : join(cwd, expanded);
		if (/^[\\/]{2}/.test(resolved)) throw new Error('不支持打开网络共享或 URI 路径');
		const failure = await shell.openPath(resolved);
		if (failure) throw new Error(failure);
	});
	handleRendererInvoke(IPC_CHANNELS.workspacePickPath, async (event, mode: unknown, cwd: unknown) => {
		requireRendererSender(event);
		if (mode !== 'file' && mode !== 'folder') throw new Error('选择模式无效');
		const result = await dialog.showOpenDialog({ properties: mode === 'file' ? ['openFile', 'treatPackageAsDirectory'] : ['openDirectory'], defaultPath: typeof cwd === 'string' && cwd ? cwd : undefined });
		return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceOpenWith, async (_event, cwd: unknown, openerId: unknown) => {
		if (typeof cwd !== 'string' || typeof openerId !== 'string') throw new Error('打开方式无效');
		await service.openWorkspaceWith(cwd, openerId);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceOpenInVsCode, async (_event, cwd: string) => {
		await service.openWorkspaceInVsCode(cwd);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceOpenPathInEditor, async (_event, relativePath: unknown, line: unknown, column: unknown, editorId: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof relativePath !== 'string') throw new Error('文件路径无效');
		await service.openPathInEditor(relativePath, typeof line === 'number' ? line : undefined, typeof column === 'number' ? column : undefined, typeof editorId === 'string' && editorId ? editorId : undefined);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceRevealPath, async (_event, relativePath: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof relativePath !== 'string') throw new Error('文件路径无效');
		await service.revealPathInFolder(relativePath, (path) => shell.showItemInFolder(path));
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceOpeners, () => service.listWorkspaceOpeners());
	handleRendererInvoke(IPC_CHANNELS.workspaceProjectNickname, async (_event, cwd: unknown) => {
		if (typeof cwd !== 'string') throw new Error('工作区路径无效');
		return service.getProjectNickname(cwd);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceSetProjectNickname, async (_event, cwd: unknown, nickname: unknown) => {
		if (typeof cwd !== 'string' || typeof nickname !== 'string') throw new Error('备注名参数无效');
		await service.setProjectNickname(cwd, nickname);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceCommitContext, () => service.gitCommitContext());
	handleRendererInvoke(IPC_CHANNELS.workspaceCommit, (_event, message: string, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		return service.gitCommit(message);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceListEntries, (event, relativePath?: string) => service.listEntries(relativePath, hostedSenderWorkspace(event)));
	handleRendererInvoke(IPC_CHANNELS.workspaceListEntriesPage, (event, relativePath: unknown, offset: unknown) => {
		if ((relativePath !== undefined && typeof relativePath !== 'string') || typeof offset !== 'number') throw new Error('列表参数无效');
		return service.listEntriesPage(relativePath, hostedSenderWorkspace(event), offset);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceReadFile, (_event, relativePath: string, snapshot?: boolean, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		return snapshot === true ? service.readFileSnapshot(relativePath) : service.readFile(relativePath);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceCreateEntry, (_event, parentPath: unknown, name: unknown, kind: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof parentPath !== 'string' || typeof name !== 'string' || (kind !== 'file' && kind !== 'directory')) throw new Error('新建参数无效');
		return service.createEntry(parentPath, name, kind);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceWriteFile, (_event, relativePath: unknown, content: unknown, options?: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof relativePath !== 'string' || typeof content !== 'string') throw new Error('写入参数无效');
		if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
			throw new Error('写入参数无效');
		}
		const { overwrite, expectedRevision } = (options ?? {}) as { overwrite?: unknown; expectedRevision?: unknown };
		if (overwrite !== undefined && typeof overwrite !== 'boolean') throw new Error('写入参数无效');
		if (expectedRevision !== undefined && expectedRevision !== null
			&& (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision))) throw new Error('文件版本无效');
		return service.writeWorkspaceFile(relativePath, content, { overwrite, expectedRevision }).catch(rethrowPageWriteError);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceExportPage, async (event, title: unknown, content: unknown, expectedCwd?: unknown): Promise<WorkspacePageExportResult> => {
		requireWorkspace(expectedCwd);
		if (typeof title !== 'string') throw new Error('页面标题无效');
		WorkbenchService.validatePageContent(content);
		const win = requireRendererSender(event);
		const cwd = getWorkspace();
		const english = getAppLocale() === 'en-US';
		// The renderer suggests a leaf name only. Never use a renderer-supplied
		// path for a write outside the workspace.
		const name = basename(title.replace(/\\/g, '/')).trim().replace(/\.md$/i, '')
			.replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/^\.+/, '').slice(0, 100) || 'draft';
		const choice = await dialog.showSaveDialog(win, {
			title: english ? 'Export a copy' : '导出副本',
			defaultPath: name + '.md',
			filters: [{ name: 'Markdown', extensions: ['md'] }],
		});
		if (choice.canceled || !choice.filePath) return { exported: false, reason: 'cancelled' };
		const path = choice.filePath;
		if (!isAbsolute(path)) throw new Error('导出路径无效');
		WorkbenchService.validateEntryName(basename(path));
		const guard = () => {
			requireRendererSender(event);
			if (getWorkspace() !== cwd) throw new Error(english ? 'Workspace changed. Export again.' : '工作区已切换，请重新导出。');
		};
		guard();
		if (!await createPageFile(path, content, guard).catch(rethrowPageWriteError)) {
			// MoveFileW can fail for reasons other than a collision.
			await lstat(path).catch(() => {
				throw new Error(english ? 'Could not create the copy. Choose a writable folder.' : '无法创建副本，请选择可写的文件夹。');
			});
			return { exported: false, reason: 'exists' };
		}
		return { exported: true, path };
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceRenameEntry, (_event, path: unknown, newName: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof path !== 'string' || typeof newName !== 'string') throw new Error('重命名参数无效');
		return service.renameEntry(path, newName);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceDeleteEntry, (_event, path: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof path !== 'string') throw new Error('删除参数无效');
		// Trash semantics keep every delete recoverable from the OS recycle bin.
		return service.deleteEntry(path, (target) => shell.trashItem(target));
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitStatus, (_event, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		return service.gitStatus();
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitDiff, (_event, relativePath: string, source?: 'staged' | 'unstaged' | 'all', expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		return service.gitDiff(relativePath, source);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceBranches, (_event, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		return service.gitBranches();
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceCheckoutBranch, (_event, branch: string, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		return service.gitCheckout(branch);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitSetStaged, (_event, paths: unknown, staged: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (!Array.isArray(paths) || typeof staged !== 'boolean') throw new Error('暂存参数无效');
		return service.gitSetStaged(paths, staged);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitDiscard, (_event, paths: unknown, expectedCwd?: unknown, expectedDiff?: unknown) => {
		requireWorkspace(expectedCwd);
		if (!Array.isArray(paths) || typeof expectedDiff !== 'string' || !expectedDiff) throw new Error('请先查看待丢弃的差异');
		return service.gitDiscard(paths, expectedDiff);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitLog, (_event, limit: unknown) => {
		const count = typeof limit === 'number' ? limit : 30;
		return service.gitLog(count);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitSync, (_event, action: unknown, expected?: WorkspaceGitPushExpectation, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (action !== 'fetch' && action !== 'pull' && action !== 'push') throw new Error('Git 同步操作无效');
		return service.gitSync(action, expected);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitPushTarget, (_event, cwd: string, branch: string) => service.gitPushTarget(cwd, branch));
	handleRendererInvoke(IPC_CHANNELS.workspaceGitGraph, (_event, limit: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		const count = typeof limit === 'number' ? limit : 60;
		return service.gitGraph(count);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceGitCreateBranch, (_event, name: unknown, checkout: unknown, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof name !== 'string' || typeof checkout !== 'boolean') throw new Error('分支参数无效');
		return service.gitCreateBranch(name, checkout);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceCommandStart, async (event, command: string, expectedCwd?: unknown) => {
		requireWorkspace(expectedCwd);
		if (typeof command !== 'string' || !command.trim() || command.length > 4000) throw new Error('命令无效或过长');
		const win = requireRendererSender(event);
		const cwd = getWorkspace();
		const generation = service.workspaceGeneration;
		const { sender, senderFrame } = event;
		if (!cwd) throw new Error('请先打开工作区');
		const english = getAppLocale() === 'en-US';
		const result = await dialog.showMessageBox(win, {
			type: 'warning',
			buttons: english ? ['Cancel', 'Run command'] : ['取消', '运行命令'],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
			message: english ? 'Run this command on your computer?' : '要在本机运行此命令吗？',
			detail: `${english ? 'Workspace' : '工作区'}: ${cwd}\n\n${command}`,
		});
		// An empty id means the user cancelled; no process is started.
		if (result.response !== 1) return '';
		if (win.isDestroyed() || sender.isDestroyed() || sender.mainFrame !== senderFrame) return '';
		if (getWorkspace() !== cwd || generation !== service.workspaceGeneration) throw new Error(english ? 'Workspace changed; run the command again.' : '工作区已切换，请重新运行命令');
		// Only the requesting pane owns this run. Other windows do not need
		// its output, and a reloaded renderer cannot resume a command by ID.
		return service.startCommand(command, cwd, message => {
			try {
				if (!sender.isDestroyed() && sender.mainFrame === senderFrame) sender.send(IPC_CHANNELS.workspaceCommandEvent, message);
			} catch { /* The owning frame closed during delivery. */ }
		});
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceCommandStop, (_event, id: string) => service.stopCommand(id));
	return service;
}
