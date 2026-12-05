import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { UiSubagentInspectMessage, UiSubagentInspectReply } from '@pidesktop/shared';
import { useT } from '../i18n';
import { ActivityLabel } from './ActivityDisclosure';
import { ConversationMarkdown } from './ConversationMarkdown';
import { Icon, type IconName } from './Icons';
import { ImagePreviewDialog, type PreviewImage } from './ImagePreviewDialog';

const TOOL_ICONS: Record<string, IconName> = { read: 'file', bash: 'terminal', powershell: 'terminal', edit: 'pencil', write: 'pencil', grep: 'search', find: 'search', ls: 'folder', subagent: 'subagents' };

/** Read-only child activity: never send tool interrupts or image requests to the parent session. */
function SubagentToolStep({ message, attachmentsOnly = false }: { message: UiSubagentInspectMessage; attachmentsOnly?: boolean }) {
	const { t } = useT();
	const detailId = useId();
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState('');
	const [preview, setPreview] = useState<{ images: PreviewImage[]; index: number; trigger: HTMLElement } | null>(null);
	const copyRequest = useRef(0);
	useEffect(() => () => { copyRequest.current++; }, []);
	const tool = attachmentsOnly ? undefined : message.tool;
	const name = tool?.name ?? '';
	const images = (message.images ?? []).filter(image => /^image\/(png|jpeg|gif|webp|bmp|avif)$/i.test(image.mimeType) && image.data);
	const running = tool?.status === 'running';
	const kind = ['bash', 'powershell'].includes(name) ? 'command' : ['grep', 'find', 'ls', 'search'].includes(name) ? 'search' : ['edit', 'write'].includes(name) ? 'edit' : name === 'read' ? 'read' : name === 'subagent' ? 'subagent' : null;
	const label = images.length ? t(attachmentsOnly ? 'fleet.imageAttachments' : 'fleet.viewedImages', { count: images.length })
		: kind ? t(`fleet.tool.${kind}${running ? 'Running' : ''}`)
			: tool?.title || name || message.text.split('\n')[0] || t('fleet.role.tool');
	const icon = images.length ? 'image' : TOOL_ICONS[name] ?? 'code';
	const previews: PreviewImage[] = images.map((image, index) => {
		const name = image.name ?? t('chat.tool.imageName', { tool: tool?.name ?? t('fleet.role.tool'), index: index + 1 });
		return { id: `${message.id ?? detailId}:${index}`, name, attachment: { kind: 'image', name, mimeType: image.mimeType, data: image.data } };
	});
	const output = attachmentsOnly ? '' : tool?.output ?? message.text;
	const raw = [tool?.command, output].filter(Boolean).join('\n\n');
	async function copy() {
		const request = ++copyRequest.current;
		try { await navigator.clipboard.writeText(raw); if (request === copyRequest.current) setCopied(t('chat.tool.copied')); }
		catch { if (request === copyRequest.current) setCopied(t('chat.tool.copyFailed')); }
	}
	return <div className={`pd-fleet-tool-step${tool?.status === 'error' ? ' is-error' : ''}`} data-tool-status={tool?.status}>
		<button type="button" className="pd-fleet-tool-toggle" aria-expanded={expanded} aria-controls={detailId} title={tool?.title} onClick={() => setExpanded(value => !value)}>
			<Icon name={tool?.status === 'error' ? 'alert' : icon} width="17" height="17" />
			<ActivityLabel active={running}>{label}</ActivityLabel>
			{tool?.status === 'error' && <span className="pd-fleet-tool-status">{t('chat.tool.error')}</span>}
			{tool?.status === 'interrupted' && <span className="pd-fleet-tool-status">{t('chat.tool.interrupted')}</span>}
			<Icon name={expanded ? 'chevronDown' : 'chevronRight'} width="12" height="12" />
		</button>
		<div id={detailId} hidden={!expanded} className="pd-fleet-tool-content">
			{expanded && images.length > 0 && <div className="pd-fleet-tool-images">{previews.map((image, index) => <button type="button" key={image.id} aria-label={t('chat.tool.previewImage', { name: image.name })} onClick={event => setPreview({ images: previews, index, trigger: event.currentTarget })}>
				<img src={`data:${images[index]!.mimeType};base64,${images[index]!.data}`} alt={image.name} loading="lazy" />
			</button>)}</div>}
			{tool?.files?.length ? <ul className="pd-fleet-tool-files">{tool.files.map(path => <li key={path} title={path}>{path}</li>)}</ul> : null}
			{raw && <details className="pd-fleet-tool-output" open={images.length ? undefined : true}>
				<summary>{t('chat.tool.result')}</summary>
				{tool?.command && <pre className="pd-fleet-tool-command">{tool.command}</pre>}
				{output && <pre>{output}</pre>}
				<button type="button" className="pd-fleet-copy-output" onClick={() => void copy()}>{t('chat.tool.copy')}</button>
				{copied && <span role="status">{copied}</span>}
			</details>}
			{!raw && !images.length && !tool?.files?.length && <p className="pd-fleet-empty">{t(running ? 'chat.tool.waiting' : 'chat.tool.noOutput')}</p>}
		</div>
		{preview && <ImagePreviewDialog images={preview.images} initialIndex={preview.index} returnFocus={preview.trigger} onClose={() => setPreview(null)} />}
	</div>;
}

/** One chronological transcript, including the final response only once. */
export function SubagentTranscript({ reply }: { reply: UiSubagentInspectReply }) {
	const { t } = useT();
	const contentRef = useRef<HTMLDivElement>(null);
	const followsBottom = useRef(true);
	useLayoutEffect(() => {
		const scroller = contentRef.current?.closest<HTMLElement>('.pd-fleet-detail-scroll');
		if (!scroller) return;
		const scroll = () => { followsBottom.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40; };
		scroller.addEventListener('scroll', scroll);
		return () => scroller.removeEventListener('scroll', scroll);
	}, []);
	useLayoutEffect(() => {
		const scroller = contentRef.current?.closest<HTMLElement>('.pd-fleet-detail-scroll');
		if (scroller && followsBottom.current) scroller.scrollTop = scroller.scrollHeight;
	}, [reply]);
	const messages = reply.messages ?? [];
	const lastAssistant = messages.findLastIndex(message => message.role === 'assistant');
	const finalInTranscript = Boolean(reply.finalOutput?.trim() && lastAssistant >= 0 && messages[lastAssistant]!.text.trim() === reply.finalOutput.trim());
	const occurrences = new Map<string, number>();
	return <div ref={contentRef} className="pd-fleet-transcript">
		{reply.error && <p className="pd-fleet-inspect-error" role="alert">{t('fleet.inspectFailed')}: {reply.error.message} <code>({reply.error.code})</code></p>}
		{reply.task && <details className="pd-fleet-inspect-task"><summary>{t('fleet.inspectTask')}</summary><p>{reply.task}</p></details>}
		{messages.length > 0 && <section className="pd-fleet-inspect-block" aria-label={t('fleet.inspectTranscript')}><ol>{messages.map((message, index) => {
			// Task metadata can repeat the first instruction; preserve later instructions.
			if (index === 0 && message.role === 'user' && message.text.trim() === reply.task?.trim() && !message.images?.length) return null;
			const role = message.role ?? 'tool';
			const tool = Boolean(message.tool || role === 'tool' || role === 'toolResult');
			const thinking = role === 'thinking' || role === 'reasoning';
			const final = finalInTranscript && index === lastAssistant;
			const identity = message.id ?? `${role}:${index}`;
			const occurrence = occurrences.get(identity) ?? 0;
			occurrences.set(identity, occurrence + 1);
			const attachments = !tool && message.images?.length ? <SubagentToolStep message={message} attachmentsOnly /> : null;
			return <li key={`${identity}:${occurrence}`} data-message-role={role} data-subagent-message-id={message.id}>
				{tool ? <SubagentToolStep message={message} />
					: role === 'user' || role === 'system' ? <details className="pd-fleet-instruction"><summary>{t(role === 'user' ? 'fleet.role.user' : 'fleet.role.system')}</summary><div className="pd-markdown"><ConversationMarkdown>{message.text}</ConversationMarkdown></div>{attachments}</details>
						: <><span className="pd-fleet-sr-only">{t(thinking ? 'fleet.role.thinking' : 'fleet.role.assistant')}</span><div className={`pd-markdown${thinking ? ' pd-fleet-thinking' : ''}${final ? ' pd-fleet-final-output' : ''}`}><ConversationMarkdown>{message.text}</ConversationMarkdown></div>{attachments}</>}
			</li>;
		})}</ol></section>}
		{reply.finalOutput && !finalInTranscript && <div className="pd-markdown pd-fleet-final-output"><ConversationMarkdown>{reply.finalOutput}</ConversationMarkdown></div>}
		{!reply.error && !reply.task && !messages.length && !reply.finalOutput && <p className="pd-fleet-empty">{t('fleet.noTranscript')}</p>}
		{reply.truncated && <p className="pd-fleet-empty">{t('fleet.truncated')}</p>}
	</div>;
}
