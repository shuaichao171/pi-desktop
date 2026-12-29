import { isValidElement, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { TranscriptSearchContext } from '../transcriptSearch';
import { findRegExp } from '../transcriptFind';
import { useHighlighter, type Highlighter } from '../codeHighlighter';
import { useWorkerHighlight, WORKER_HIGHLIGHT_LINE_LIMIT } from '../codeHighlightWorkerPool';
import { StreamingContentContext } from '../streamingContent';
import type { LiteralCode } from '../streamingMarkdown';
import { useT } from '../i18n';
import { Icon } from './Icons';
import { MermaidDiagram } from './MermaidDiagram';
import { useCodeWrap } from '../codeWrapPreference';
import './codeBlock.css';

/** Blocks taller or denser than this start folded to their header bar. */
export const DEFAULT_COLLAPSE_LINES = 10;
export const DEFAULT_COLLAPSE_CHARS = 600;
const PREVIEW_MAX_CHARS = 120;
/** Beyond this size synchronous highlighting is skipped so one huge block cannot block input. */
const HIGHLIGHT_LINE_LIMIT = 2000;
const HIGHLIGHT_CHAR_LIMIT = 8 * 1024;

function countLines(source: string): number {
	if (!source) return 0;
	let lines = 1;
	for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) lines++;
	return lines;
}

/** Folded blocks unmount this subtree, releasing markup and cancelling work. */
function CodeBody({ source, language, highlighter, worker }: {
	source: string; language: string; highlighter: Highlighter | null; worker: boolean;
}) {
	const workerHtml = useWorkerHighlight(source, language, worker);
	const html = useMemo(() => {
		if (worker) return workerHtml;
		if (!highlighter || !language) return '';
		try { return highlighter.highlight(source, { language, ignoreIllegals: true }).value; }
		catch { return ''; }
	}, [worker, workerHtml, highlighter, source, language]);
	return html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{source}</code>;
}

export function shouldDefaultCollapse(source: string, lineCount: number): boolean {
	return lineCount > DEFAULT_COLLAPSE_LINES || source.length > DEFAULT_COLLAPSE_CHARS;
}

/** First non-empty line, bounded so a minified megabyte block stays cheap to summarize. */
export function codePreviewLine(source: string): string | null {
	let start = 0;
	while (start < source.length) {
		const nextBreak = source.indexOf('\n', start);
		const end = nextBreak === -1 ? source.length : nextBreak;
		const normalized = source.slice(start, Math.min(end, start + 512)).trim().replace(/\s+/g, ' ');
		if (normalized) {
			return normalized.length > PREVIEW_MAX_CHARS ? `${normalized.slice(0, PREVIEW_MAX_CHARS).trimEnd()}…` : normalized;
		}
		if (nextBreak === -1) break;
		start = nextBreak + 1;
	}
	return null;
}

/** Fenced code block with a language label, copy action, and compact folding. */
export function CodeBlock({ code, language, defaultCollapsed, openLineCount }: { code: string; language?: string; defaultCollapsed?: boolean; openLineCount?: number }) {
	const { t, locale } = useT();
	const bodyId = useId();
	// A live fence already holds the literal source without HAST's extra newline.
	const source = useMemo(() => openLineCount === undefined ? code.replace(/\n$/, '') : code, [code, openLineCount]);
	const lineCount = useMemo(() => openLineCount ?? countLines(source), [source, openLineCount]);
	const isMermaid = (language ?? '').trim().toLowerCase() === 'mermaid';
	const findQuery = useContext(TranscriptSearchContext).trim();
	const findExpands = Boolean(findRegExp(findQuery)?.test(source));
	// The index searches diagram source, not the generated SVG. Temporarily
	// reveal that source without changing the view chosen before searching.
	const [preferredView, setPreferredView] = useState<'chart' | 'source'>('chart');
	const [searchView, setSearchView] = useState<'chart' | 'source'>('source');
	useEffect(() => { if (isMermaid) setSearchView('source'); }, [findQuery, isMermaid]);
	const view = findExpands ? searchView : preferredView;
	const setView = findExpands ? setSearchView : setPreferredView;
	const foldable = !isMermaid || view === 'source';
	const autoCollapsed = shouldDefaultCollapse(source, lineCount);
	const initialCollapsed = defaultCollapsed ?? autoCollapsed;
	const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
	const collapsed = foldable && !findExpands && (userCollapsed ?? initialCollapsed);
	const needsBody = foldable && !collapsed;
	const streaming = useContext(StreamingContentContext);
	const trimmedLanguage = (language ?? '').trim();
	// Plain text first: the highlighter chunk loads on demand (codeHighlighter.ts), and stays idle while folded.
	const deferHighlight = openLineCount !== undefined && autoCollapsed;
	const large = lineCount > HIGHLIGHT_LINE_LIMIT || source.length > HIGHLIGHT_CHAR_LIMIT;
	const hljs = useHighlighter(needsBody && !deferHighlight && Boolean(trimmedLanguage) && !large);
	const resolved = trimmedLanguage && hljs?.getLanguage(trimmedLanguage) ? trimmedLanguage : '';
	// Wait for a stable block before scheduling a worker.
	const worker = large && !streaming && !deferHighlight && lineCount <= WORKER_HIGHLIGHT_LINE_LIMIT;
	const previewLine = useMemo(() => (collapsed ? codePreviewLine(source) : null), [collapsed, source]);
	const [copied, setCopied] = useState(false);
	const [wrap, setWrap] = useCodeWrap();
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(source);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1200);
		} catch {
			// Clipboard refusal is non-fatal; the code stays selectable as text.
		}
	};
	const toggleCollapsed = () => setUserCollapsed(!collapsed);
	const languageLabel = isMermaid ? 'Mermaid' : resolved || (!hljs && trimmedLanguage) || t('chat.code.plain');
	const lineCountLabel = lineCount > 0 && (lineCount > 1 || collapsed)
		? (lineCount === 1 ? t('chat.code.line') : t('chat.code.lines', { count: lineCount.toLocaleString(locale) }))
		: null;
	return (
		<div className={`pd-code-block${collapsed ? ' is-collapsed' : ''}`}>
			<div className="pd-code-block-header">
				{foldable ? (
					<button
						type="button"
						className="pd-code-block-summary"
						aria-expanded={!collapsed}
						aria-controls={bodyId}
						onClick={toggleCollapsed}
					>
						<Icon name="chevronDown" className={`pd-chevron${collapsed ? '' : ' is-open'}`} width="13" height="13" />
						<span className="pd-code-block-language">{languageLabel}</span>
						{lineCountLabel && <span className="pd-code-block-meta">{lineCountLabel}</span>}
						{collapsed && previewLine && <span className="pd-code-block-preview">{previewLine}</span>}
						<span className="pd-code-block-summary-action">{t(collapsed ? 'chat.code.expandShort' : 'chat.code.collapse')}</span>
					</button>
				) : (
					<span className="pd-code-block-language">{languageLabel}</span>
				)}
				<div className="pd-code-block-actions">
					{isMermaid && <button type="button" aria-pressed={view === 'source'} onClick={() => setView(current => current === 'chart' ? 'source' : 'chart')}>{t(view === 'chart' ? 'chat.diagram.showSource' : 'chat.diagram.showChart')}</button>}
					{foldable && !collapsed && <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{t(wrap ? 'chat.code.noWrap' : 'chat.code.wrap')}</button>}
					<button type="button" onClick={() => void copy()}>{t(copied ? 'chat.code.copied' : 'chat.code.copy')}</button>
				</div>
			</div>
			{isMermaid && view === 'chart' ? (
				<div className="pd-mermaid-body"><MermaidDiagram source={source} /></div>
			) : !collapsed ? (
				<>
					<pre id={bodyId} className={`pd-code-block-body${wrap ? ' is-wrapped' : ''}`}><CodeBody
						source={source} language={worker ? trimmedLanguage : resolved}
						highlighter={large || deferHighlight ? null : hljs} worker={worker}
					/></pre>
					{autoCollapsed && (
						<button type="button" className="pd-code-block-toggle" aria-expanded={true} aria-controls={bodyId} onClick={toggleCollapsed}>
							{t('chat.code.collapse')}
						</button>
					)}
				</>
			) : null}
		</div>
	);
}

/** Extract fenced-block source from react-markdown's `<pre>` children. */
export function extractCodeBlock(children: ReactNode, liveSource?: string): { code: string; language?: string } | null {
	const child = Array.isArray(children) ? children.find((item) => isValidElement(item)) : children;
	if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return null;
	const className = child.props.className ?? '';
	const language = /language-([^\s]+)/.exec(className)?.[1];
	const raw = liveSource ?? child.props.children;
	const text = typeof raw === 'string'
		? raw
		: Array.isArray(raw) && raw.every((part) => typeof part === 'string')
			? raw.join('')
			: null;
	if (text === null) return null;
	return { code: text, language };
}

/** Shared react-markdown renderer: fenced blocks become CodeBlock, inline stays. */
export function renderMarkdownPre({ children, literal }: { children?: ReactNode; literal?: LiteralCode | null }): ReactNode {
	const block = extractCodeBlock(children, literal?.source);
	return block ? <CodeBlock code={block.code} language={block.language} openLineCount={literal?.lineCount} /> : <pre>{children}</pre>;
}
