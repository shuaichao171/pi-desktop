import { createHash } from 'node:crypto';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

const reminders = new Map([
	[3, '请先检查已有结果，确认下一步能获得新信息。'],
	[5, '请换一种方法，或先验证阻碍任务推进的假设。'],
	[8, '请停止原样重试，核对已有操作的影响。若仍无法推进，请说明阻碍和需要的帮助。'],
]);
const bookkeeping = new Set(['todo_write', 'team_task_update', 'update_goal']);

function isWaiting(name: string, input: unknown): boolean {
	const tool = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
	if (/(?:^|[_.:/-])(?:wait|poll|sleep|status|job_output|ask_user_question)(?:$|[_.:/-])/.test(tool)) return true;
	if (tool !== 'bash' && tool !== 'powershell') return false;
	const command = (input as { command?: unknown } | null)?.command;
	return typeof command === 'string' && /(?:^|[;&|\n])\s*(?:sleep|start-sleep|wait|watch|wait-process|wait-job|kubectl\s+wait)(?:\s|$)/i.test(command);
}

/** Only the previous fingerprint survives a completed call. Never quote tool inputs or output in a notice. */
export class RepeatToolGuard {
	private previous?: string;
	private count = 0;

	reset(): void {
		this.previous = undefined;
		this.count = 0;
	}

	observe(name: string, input: unknown, output: unknown, isError: boolean): number | undefined {
		if (bookkeeping.has(name)) return;
		try {
			if (!isError && isWaiting(name, input)) {
				this.reset();
				return;
			}
			// JSON object key order can vary between requests. Array order is significant.
			const json = JSON.stringify([name, input, output, isError], (_, value) => {
				if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
				return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
			});
			const fingerprint = createHash('sha256').update(json).digest('hex');
			this.count = this.previous === fingerprint ? this.count + 1 : 1;
			this.previous = fingerprint;
			if (reminders.has(this.count)) return this.count;
		} catch {
			// A non-JSON extension result should never interrupt a tool or the next request.
			this.reset();
		}
	}
}

/** Ignore the per-call locator but keep changes anywhere in the original text significant. */
function comparableResult(content: unknown, details: unknown) {
	if (details && typeof details === 'object' && 'desktopLog' in details && 'desktopSpill' in details) {
		const { desktopLog: _log, desktopSpill, ...original } = details;
		if (desktopSpill && typeof desktopSpill === 'object' && 'contentHash' in desktopSpill
			&& typeof desktopSpill.contentHash === 'string' && /^[0-9a-f]{64}$/.test(desktopSpill.contentHash)) {
			return [desktopSpill.contentHash, original];
		}
	}
	return [content, details];
}

export const repeatToolGuardExtension: ExtensionFactory = pi => {
	const guard = new RepeatToolGuard();
	const pending = new Map<string, unknown>();
	const notices = new Map<string, string>();
	const reset = () => {
		pending.clear();
		notices.clear();
		guard.reset();
	};
	pi.on('agent_end', reset);
	pi.on('message_end', ({ message }) => {
		if (message.role === 'user') reset();
		if (message.role === 'assistant') {
			pending.clear();
			notices.clear();
			for (const part of message.content) {
				if (part.type === 'toolCall') pending.set(part.id, part.arguments);
			}
		}
		if (message.role !== 'toolResult' || !pending.has(message.toolCallId)) return;
		const input = pending.get(message.toolCallId);
		pending.delete(message.toolCallId);
		const count = guard.observe(message.toolName, input, comparableResult(message.content, message.details), message.isError);
		if (count) notices.set(message.toolCallId, `[Pi Desktop] 已连续 ${count} 次以相同参数调用同一工具并得到相同结果。${reminders.get(count)}`);
	});
	// Annotate only the next request's copy. Never modify tool returns, history or the user's input.
	pi.on('context', ({ messages }) => {
		if (!notices.size) return;
		const next = messages.slice();
		for (let i = next.length - 1; i >= 0; i--) {
			const message = next[i]!;
			if (message.role === 'assistant' || message.role === 'user') break;
			if (message.role !== 'toolResult') continue;
			const text = notices.get(message.toolCallId);
			if (text) next[i] = { ...message, content: [...message.content, { type: 'text', text }] };
		}
		return { messages: next };
	});
};
