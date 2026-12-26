import { createHash } from 'node:crypto';
import type { ExtensionFactory, ToolDefinition, ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { archiveToolText, matchesShellResult, readToolArchive } from './sessionRecords.ts';

const READER = 'read_tool_output';
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const record = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === 'object' && !Array.isArray(value);

/** Same four UTF-16 units per estimated token as Pi's text result estimator.
 * Reserve about 1/32 of the current model window for one result, including its locator. */
export function toolOutputBudget(contextWindow?: number): number {
	const window = contextWindow && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 65536;
	return 4 * Math.max(512, Math.min(6000, Math.floor(window / 32)));
}

const parameters = Type.Object({
	id: Type.String({ pattern: ID.source, description: 'Output ID shown in a tool preview.' }),
	line: Type.Optional(Type.Integer({ minimum: 1, description: 'First line to read (one-based).' })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: 'Maximum lines, for reading without a search.' })),
	query: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Literal case-insensitive search.' })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Continuation offset from a previous page. Replaces line.' })),
}, { additionalProperties: false });

export function createToolOutputReader(agentDir: string) {
	return {
		name: READER,
		label: '读取工具输出',
		description: 'Read an archived tool result from this conversation by its output ID. Read line ranges or search for text. Use nextOffset for more text, or nextSearchOffset with the same query for the next match. No command is executed.',
		parameters,
		annotations: { readOnlyHint: true, openWorldHint: false },
		async execute(_call, params, signal, _onUpdate, ctx) {
			const { id, line, limit, query, offset } = params;
			if (typeof id !== 'string' || !ID.test(id)
				|| line !== undefined && (!Number.isSafeInteger(line) || line < 1 || offset !== undefined)
				|| offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)
				|| limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || query !== undefined)
				|| query !== undefined && (typeof query !== 'string' || !query || query.length > 256)) {
				throw new Error('请指定输出 ID，按行读取或搜索。line 和 offset、limit 和 query 不能同时使用');
			}
			signal?.throwIfAborted();
			const manager = ctx.sessionManager, sessionId = manager.getSessionId();
			const entry = manager.getBranch().findLast(entry => {
				if (entry.type !== 'message' || entry.message.role !== 'toolResult') return false;
				const details = entry.message.details;
				return record(details) && record(details.desktopSpill) && record(details.desktopLog)
					&& details.desktopLog.scoped === true && details.desktopLog.id === id;
			});
			if (!entry || entry.type !== 'message' || entry.message.role !== 'toolResult') throw new Error('当前会话分支中没有此工具输出');
			const log = (entry.message.details as { desktopLog: unknown }).desktopLog;
			const page = await readToolArchive(agentDir, sessionId, log, toolOutputBudget(ctx.model?.contextWindow) - 192, params, signal);
			signal?.throwIfAborted();
			if (manager.getSessionId() !== sessionId || !manager.getBranch().some(item => item.id === entry.id)) throw new Error('会话分支已切换');
			const position = [
				`offset=${page.offset}`,
				...(page.next !== undefined ? [`nextOffset=${page.next}`] : []),
				...(page.match !== undefined && query ? [`match=${page.match}`, `nextSearchOffset=${page.match + query.length}`] : []),
			].join(' ');
			return {
				content: [{ type: 'text', text: `[${position}]\n${page.text || (query ? 'No match.' : 'End of output.')}` }],
				details: { offset: page.offset, next: page.next, match: page.match },
			};
		},
	} satisfies ToolDefinition<typeof parameters>;
}

function safeHead(text: string, size: number) {
	return text.slice(0, size).replace(/[\uD800-\uDBFF]$/, '');
}

function locator(id: string, bytes: number) {
	return `\n\n[… Full output: ${bytes} bytes. Use ${READER} with id="${id}" and line/limit or query. …]\n\n`;
}

/** Only the model needs the lookup syntax. Tool cards have a direct link to the log. */
export function archivedToolPreview(result: unknown, text: string): string | undefined {
	if (!record(result) || !record(result.details) || !record(result.details.desktopSpill)) return;
	const log = result.details.desktopLog;
	if (!record(log) || typeof log.id !== 'string' || !ID.test(log.id) || typeof log.bytes !== 'number') return;
	return text.replace(locator(log.id, log.bytes), '\n\n…\n\n');
}

/** Only top-level text results can be shortened. Nested calls feed another tool's program. */
export async function previewToolOutput(event: ToolResultEvent, agentDir: string, sessionId: string, contextWindow?: number) {
	if (!sessionId || event.parentToolCallId || ['read', READER, 'present', 'edit', 'write'].includes(event.toolName)
		|| !event.content.length || !event.content.every(block => block.type === 'text')) return;
	const shell = event.toolName === 'bash' || event.toolName === 'powershell';
	if (event.structuredContent !== undefined && !shell) return;
	const details = event.details ?? {};
	if (!record(details) || 'desktopSpill' in details) return;
	const log = details.desktopLog;
	const retained = shell && record(log) && log.scoped === true && typeof log.id === 'string' && ID.test(log.id);
	if (!retained && (log !== undefined || details.fullOutputPath || record(details.truncation) && details.truncation.truncated)) return;
	const budget = toolOutputBudget(contextWindow);
	const original = event.content.map(block => block.text).join('\n');
	if (retained ? !matchesShellResult(log, log.id, original) : original.length <= budget) return;

	try {
		// Pi may already have truncated a shell result to a suffix and a temporary path.
		// Read the head from the durable copy and keep any final exit status in the tail.
		const headSize = Math.floor((budget - 240) / 2);
		const start = retained ? await readToolArchive(agentDir, sessionId, log, budget, {}) : undefined;
		// The SDK may omit early lines even for a small file. Replace the
		// temporary path with a durable locator without duplicating the tail.
		const head = start && start.next === undefined ? '' : safeHead(start?.text ?? original, headSize);
		const archived = retained ? log : await archiveToolText(agentDir, sessionId, original);
		const notice = locator(String(archived.id), Number(archived.bytes));
		const suffix = retained ? original.replace(/\n\n\[Showing [^\n]*Full output: [^\n]*\](?=\n\nCommand exited with code -?\d+$|$)/, '') : original;
		const tail = suffix.slice(-(budget - head.length - notice.length)).replace(/^[\uDC00-\uDFFF]/, '');
		const text = head + notice + tail;
		return {
			content: [{ type: 'text' as const, text }],
			details: { ...details, desktopLog: archived, desktopSpill: {
				...(!retained && { contentHash: createHash('sha256').update(original).digest('hex') }),
				savedTokens: Math.max(0, Math.ceil(original.length / 4) - Math.ceil(text.length / 4)),
			} },
			...(event.structuredContent !== undefined && { structuredContent: event.structuredContent }),
		};
	} catch {
		// An archive is an optimization. Never fail or repeat a completed tool on storage errors.
		return;
	}
}

export function toolOutputExtension(agentDir: string): ExtensionFactory {
	return pi => {
		pi.on('tool_result', (event, ctx) => {
			if (!pi.getActiveTools().includes(READER)) return;
			return previewToolOutput(event, agentDir, ctx.sessionManager.getSessionId(), ctx.model?.contextWindow);
		});
	};
}
