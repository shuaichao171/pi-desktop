import type { UiSubagentInspectImage, UiSubagentInspectMessage, UiSubagentInspectTool } from '@pidesktop/shared';

export const SUBAGENT_IMAGE_LIMITS = { count: 8, imageChars: 1024 * 1024, transcriptChars: 2 * 1024 * 1024, historyChars: 8 * 1024 * 1024 } as const;
const IMAGE_MIME = /^image\/(?:png|jpeg|webp|gif|avif|bmp)$/i;
const TOOL_STATUSES = new Set(['running', 'done', 'error', 'interrupted']);
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, max: number): string | undefined => typeof value === 'string' && value.trim() ? value.slice(0, max) : undefined;

/** Validate inline raster content, without resolving paths or loading remote URLs. */
export function projectSubagentImages(raw: unknown): { images?: UiSubagentInspectImage[]; truncated: boolean } {
	if (!Array.isArray(raw)) return { truncated: false };
	const images: UiSubagentInspectImage[] = [];
	let size = 0, truncated = false;
	for (const value of raw) {
		const item = object(value);
		const data = item?.data, mimeType = item?.mimeType;
		if (images.length >= SUBAGENT_IMAGE_LIMITS.count || typeof data !== 'string' || !data || data.length > SUBAGENT_IMAGE_LIMITS.imageChars
			|| typeof mimeType !== 'string' || !IMAGE_MIME.test(mimeType) || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
			|| size + data.length > SUBAGENT_IMAGE_LIMITS.transcriptChars) { truncated = true; continue; }
		size += data.length;
		const name = text(item?.name, 200);
		images.push({ mimeType: mimeType.toLowerCase(), data, ...(name ? { name } : {}) });
	}
	return { images: images.length ? images : undefined, truncated };
}

export function cloneSubagentMessage(message: UiSubagentInspectMessage): UiSubagentInspectMessage {
	return { ...message, ...(message.tool ? { tool: { ...message.tool, ...(message.tool.files ? { files: [...message.tool.files] } : {}) } } : {}),
		...(message.images ? { images: message.images.map(image => ({ ...image })) } : {}) };
}

/** Shared defensive reader for plugin replies and persisted native transcripts. */
export function projectSubagentMessage(raw: unknown, maxText = 48_000): { message?: UiSubagentInspectMessage; truncated: boolean } {
	const value = object(raw);
	if (!value) return { truncated: false };
	const rawText = typeof value.text === 'string' ? value.text : '';
	const result = projectSubagentImages(value.images);
	let truncated = result.truncated || rawText.length > maxText;
	const source = object(value.tool);
	let tool: UiSubagentInspectTool | undefined;
	if (source && text(source.name, 100)) {
		tool = { name: text(source.name, 100)! };
		const title = text(source.title, 500), command = text(source.command, 4000);
		if (title) tool.title = title;
		if (command) tool.command = command;
		if (typeof source.output === 'string') tool.output = source.output.slice(0, maxText);
		if (TOOL_STATUSES.has(String(source.status))) tool.status = source.status as UiSubagentInspectTool['status'];
		if (Array.isArray(source.files)) tool.files = source.files.filter((path): path is string => typeof path === 'string' && !!path.trim()).slice(0, 64).map(path => path.slice(0, 2048));
		truncated ||= typeof source.output === 'string' && source.output.length > maxText || typeof source.command === 'string' && source.command.length > 4000
			|| Array.isArray(source.files) && source.files.length > 64;
	}
	if (!rawText.trim() && !tool && !result.images?.length) return { truncated };
	const id = text(value.id, 600), role = text(value.role, 40);
	return { message: { ...(id ? { id } : {}), role, text: rawText.slice(0, maxText), ...(tool ? { tool } : {}), ...(result.images ? { images: result.images } : {}) }, truncated };
}

/** Keep the newest image groups inside one transcript's payload budget. */
export function boundSubagentImages(messages: UiSubagentInspectMessage[], maxChars: number = SUBAGENT_IMAGE_LIMITS.transcriptChars): { truncated: boolean; chars: number } {
	let chars = 0, count = 0, truncated = false;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (!message.images) continue;
		const images = message.images.filter(image => {
			if (count >= SUBAGENT_IMAGE_LIMITS.count || chars + image.data.length > maxChars) { truncated = true; return false; }
			count++; chars += image.data.length; return true;
		});
		if (images.length) message.images = images;
		else delete message.images;
	}
	return { truncated, chars };
}
