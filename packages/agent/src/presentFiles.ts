import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { UiPresentedFile, UiToolActivity } from '@pidesktop/shared';
import { Type } from 'typebox';

const MAX_FILES = 12;
const MAX_PATH = 4096;
const MAX_DESCRIPTION = 200;
const parameters = Type.Object({
	files: Type.Array(Type.Object({
		path: Type.String({ minLength: 1, maxLength: MAX_PATH }),
		description: Type.Optional(Type.String({ maxLength: MAX_DESCRIPTION })),
	}), { minItems: 1, maxItems: MAX_FILES }),
});

function validRelativePath(path: string): boolean {
	return path.length > 0 && path.length <= MAX_PATH && !/[\x00-\x1f\x7f<>|?*:\\]/.test(path)
		&& !path.startsWith('~/') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function pathInside(root: string, path: string): string {
	const local = relative(root, path);
	const normalized = local.split(sep).join('/');
	if (isAbsolute(local) || !validRelativePath(normalized)) throw new Error('请指定当前对话目录内的普通文件');
	return normalized;
}

/** The directory itself stays out of tool output and renderer metadata. */
export function presentationWorkspace(cwd: string): string {
	const path = resolve(cwd);
	return createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex');
}

export function createPresentTool() {
	return {
		name: 'present',
		label: '交付文件',
		description: '在本轮回答下方展示已完成的交付文件。files 每项包含当前对话目录内的文件路径 path 和可选简短说明 description。仅检查并展示已有文件，不创建、不上传、不打开。不要列出中间文件或普通代码改动。',
		promptSnippet: 'present(files): show completed documents, images or other requested deliverables as file cards after creating them in the workspace.',
		parameters,
		annotations: { readOnlyHint: true, openWorldHint: false },
		executionMode: 'sequential',
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (!Array.isArray(params?.files) || !params.files.length || params.files.length > MAX_FILES) throw new Error('请一次交付 1 至 12 个文件');
			const root = await realpath(ctx.cwd);
			const files = new Map<string, UiPresentedFile>();
			for (const file of params.files) {
				signal?.throwIfAborted();
				if (typeof file?.path !== 'string' || !file.path.trim() || file.path.length > MAX_PATH
					|| /[\x00-\x1f\x7f]|^[\\/]{2}/.test(file.path) || file.path.replace(/^[a-z]:[\\/]/i, '').includes(':')) {
					throw new Error('请提供本地文件路径');
				}
				if (file.description !== undefined && (typeof file.description !== 'string' || file.description.length > MAX_DESCRIPTION)) throw new Error('文件说明不能超过 200 个字符');
				const input = resolve(ctx.cwd, file.path);
				let insideWorkspace = false;
				try { pathInside(ctx.cwd, input); insideWorkspace = true; } catch { /* allow canonical realpath inside symlinked/junctioned workspaces */ }
				if (!insideWorkspace) pathInside(root, input);
				const absolute = await realpath(input);
				const path = pathInside(root, absolute);
				if (!(await stat(absolute)).isFile()) throw new Error('只能交付普通文件，不能交付目录');
				const description = file.description?.trim();
				files.set(path, { path, ...(description ? { description } : {}) });
			}
			signal?.throwIfAborted();
			return {
				content: [{ type: 'text', text: '已登记交付文件：\n' + [...files.keys()].join('\n') }],
				details: { presentedFiles: [...files.values()], presentedWorkspace: presentationWorkspace(ctx.cwd) },
			};
		},
	} satisfies ToolDefinition<typeof parameters, { presentedFiles: UiPresentedFile[]; presentedWorkspace: string }>;
}

/** Project both SDK events and persisted JSONL without trusting arbitrary tool metadata. */
export function presentedFilesFromResult(tool: string, isError: boolean, result: unknown, cwd: string, legacyWorkspace?: unknown): Pick<UiToolActivity, 'presentedFiles'> {
	if (tool !== 'present' || isError || !result || typeof result !== 'object' || !('details' in result)) return {};
	const details = result.details;
	if (!details || typeof details !== 'object' || !('presentedFiles' in details)) return {};
	const items = details.presentedFiles;
	if (!Array.isArray(items) || !items.length || items.length > MAX_FILES) return {};
	const workspace = 'presentedWorkspace' in details ? details.presentedWorkspace : legacyWorkspace;
	const moved = workspace !== undefined && workspace !== presentationWorkspace(cwd);
	const presentedFiles: UiPresentedFile[] = [];
	for (const item of items) {
		if (typeof item?.path !== 'string' || !validRelativePath(item.path)) return {};
		const description = item.description;
		if (description !== undefined && (typeof description !== 'string' || description.length > MAX_DESCRIPTION)) return {};
		presentedFiles.push({ path: item.path, ...(description ? { description } : {}), ...(moved && { moved: true as const }) });
	}
	return { presentedFiles };
}
