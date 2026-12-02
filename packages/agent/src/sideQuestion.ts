import type { UiSideQuestionAskRequest } from '@pidesktop/shared';

/**
 * 侧问（side question）：一次独立的旁路模型调用。
 *
 * 与 nextInputSuggestion / generateCommitMessage 同构：completeSimple 直连
 * 供应商，不经过会话转录，主对话上下文因此结构性不含侧问内容。纯辅助
 * （系统提示词、提示词拼装、答案清理）集中在这里，便于脱离模型测试。
 */

/** 侧问是一次性小问答；超时比完整回合短，比 next-input 建议长。 */
export const SIDE_QUESTION_TIMEOUT_MS = 180_000;

export const SIDE_QUESTION_SYSTEM_PROMPT = [
	'你在一个 AI 编程助手桌面应用的「侧问」通道里回答问题。',
	'用户正在阅读一段对话记录，并针对其中某一轮提出了一个旁路问题。',
	'规则：',
	'- 只依据给出的对话片段回答，不要假设未出现的上下文；片段之外需要的信息就直说看不到。',
	'- 用提问使用的语言回答；直接给答案，不要复述问题。',
	'- 简洁为主：通常几句话到一小段；需要代码或命令时给最小可用片段（Markdown）。',
	'- 侧问不会进入主对话：不要建议「让我来修改」「我们继续」这类主对话式的行动。',
	'- 你的回答只展示给提问者本人，作为对话旁的折叠卡片。',
].join('\n');

/** Assembles the single user message: quoted context slice, then the question. */
export function buildSideQuestionPrompt(request: Pick<UiSideQuestionAskRequest, 'context' | 'question'>): string {
	const context = request.context.trim();
	const quoted = context ? `以下是对话中该轮次附近的片段（可能被截断）：\n\n<<<CONVERSATION\n${context}\nCONVERSATION\n\n` : '';
	return `${quoted}用户针对这个轮次的旁路问题：${request.question.trim()}`;
}

/** The slice of a completeSimple reply the answer extraction reads. */
export interface SideQuestionReply {
	stopReason?: string;
	errorMessage?: string;
	content: readonly { type: string; text?: string }[];
}

/**
 * Turns a completeSimple reply into the answer text. pi-ai reports provider
 * failures by resolving with `stopReason: 'error'` (plus `errorMessage`) rather
 * than rejecting, and an abort (our timeout) as `stopReason: 'aborted'`; both
 * must fail the ask with their real reason instead of a generic "no answer",
 * and any text streamed before the failure must never be stored as a done answer.
 */
export function sideQuestionAnswerFrom(reply: SideQuestionReply, timedOut = false): string {
	if (reply.stopReason === 'aborted') throw new Error(timedOut ? `侧问超时（${SIDE_QUESTION_TIMEOUT_MS / 1000} 秒）` : '侧问已取消');
	if (reply.stopReason === 'error') throw new Error(reply.errorMessage?.trim() || '模型调用失败');
	const answer = cleanSideQuestionAnswer(reply.content
		.filter((block) => block.type === 'text' && typeof block.text === 'string')
		.map((block) => block.text!).join(''));
	if (!answer) throw new Error('模型未返回侧问答案');
	return answer;
}

/** Keeps the model answer as-is except for whitespace and a stray full-body code fence. */
export function cleanSideQuestionAnswer(raw: string): string {
	const text = raw.trim();
	// Only a complete Markdown wrapper is redundant. Language-labelled code
	// fences and fences inside an ordinary answer are part of its formatting.
	const opening = /^(`{3,})(?:markdown|md)?[\t ]*\r?\n/i.exec(text);
	if (!opening) return text;
	const closing = new RegExp('^ {0,3}`{' + opening[1]!.length + ',}[\\t ]*\\r?$', 'm');
	const body = text.slice(opening[0].length);
	const end = closing.exec(body);
	if (!end || body.slice(end.index + end[0].length).trim()) return text;
	return body.slice(0, end.index).trim();
}
