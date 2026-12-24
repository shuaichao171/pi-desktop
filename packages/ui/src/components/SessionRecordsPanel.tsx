import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiOutputPage, UiOutputRequest, UiSessionRecords } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { closeRecords, type RecordTab, type RecordView } from '../recordPanel';
import { Icon } from './Icons';
import { PresentedFiles } from './PresentedFiles';
import { RecoveryList } from './RecoveryList';
import './sessionRecords.css';

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const COPY_LIMIT = 8 * 1024 * 1024;

function highlighted(text: string, query: string, position?: number) {
	if (!query) return text;
	const index = position ?? text.search(new RegExp(query.replace(/[{}.*+?^$()|[\]\\]/g, '\\$&'), 'iu'));
	return index < 0 ? text : <>{text.slice(0, index)}<mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>;
}

function OutputReader({ request, initialQuery, back }: { request: UiOutputRequest; initialQuery: string; back(refresh: boolean): void }) {
	const bridge = useChatStore(s => s.bridge);
	const en = useT().locale === 'en-US';
	const [page, setPage] = useState<UiOutputPage>();
	const [query, setQuery] = useState(initialQuery);
	const [selected, setSelected] = useState(initialQuery);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState('');
	const generation = useRef(0);
	const refreshList = useRef(false);
	const pre = useRef<HTMLPreElement>(null);
	async function run(action: () => Promise<void>) {
		const seq = ++generation.current;
		setBusy(true); setNotice('');
		try { await action(); }
		catch (error) {
			if (generation.current === seq) {
				refreshList.current = true;
				setNotice(errorText(error));
			}
		}
		finally { if (generation.current === seq) setBusy(false); }
	}
	const source = page ? { sessionPath: request.sessionPath, entryId: page.entryId, expectedPartial: page.partial, expectedRevision: page.revision } : request;
	function read(offset: number, needle = '', backwards = false) {
		void run(async () => {
			if (!bridge?.getSessionOutput) throw new Error(en ? 'Log unavailable' : '无法读取日志');
			const seq = generation.current;
			let result = await bridge.getSessionOutput(backwards ? { ...source, before: offset } : { ...source, offset, query: needle });
			if (seq !== generation.current) return;
			if (needle && result.match === undefined && offset > 0) {
				result = await bridge.getSessionOutput({ ...source, offset: 0, query: needle });
				if (seq !== generation.current) return;
			}
			if (needle && result.match === undefined) {
				setNotice(en ? 'No matches' : '没有匹配结果');
				if (page) return;
				result = await bridge.getSessionOutput({ ...source, offset: 0 });
			}
			if (seq !== generation.current) return;
			setSelected(result.match === undefined ? '' : needle);
			setPage(result);
		});
	}
	useEffect(() => {
		read(request.offset ?? 0, initialQuery);
		return () => { generation.current++; };
	}, [request]);
	useEffect(() => {
		if (!pre.current) return;
		pre.current.scrollTop = 0;
		pre.current.querySelector('mark')?.scrollIntoView({ block: 'nearest' });
	}, [page]);
	async function copy() {
		if (!page || !bridge?.getSessionOutput) return;
		const parts: string[] = [];
		let offset: number | undefined = 0;
		const seq = generation.current;
		while (offset !== undefined) {
			const part: UiOutputPage = await bridge.getSessionOutput({ ...source, offset });
			if (generation.current !== seq) return;
			if (offset + part.text.length > COPY_LIMIT || part.next !== undefined && part.next >= COPY_LIMIT) {
				throw new Error(en ? 'Use Export for logs over 8M characters.' : '日志超过 800 万字符，请使用导出。');
			}
			parts.push(part.text);
			offset = part.next;
		}
		await navigator.clipboard.writeText(parts.join(''));
		setNotice(en ? 'Copied' : '已复制');
	}
	return <div className="pd-record-reader">
		<div className="pd-record-controls">
			<button onClick={() => back(refreshList.current)}>← {en ? 'Logs' : '日志列表'}</button>
			<strong>{page?.tool}</strong>
			<span className="pd-record-spacer" />
			<button disabled={!page || busy} onClick={() => void run(copy)}>{en ? 'Copy all' : '复制全文'}</button>
			<button disabled={!page || busy || !bridge?.exportSessionOutput} onClick={() => void run(async () => {
				if (page && await bridge?.exportSessionOutput?.(source)) setNotice(en ? 'Exported' : '已导出');
			})}>{en ? 'Export' : '导出'}</button>
		</div>
		<form className="pd-record-controls" onSubmit={event => {
			event.preventDefault();
			if (!busy) read(selected === query && page?.match !== undefined ? page.match + Math.max(query.length, 1) : 0, query);
		}}>
			<input type="search" maxLength={256} placeholder={en ? 'Find in log' : '在此日志中查找'} value={query} onChange={event => setQuery(event.target.value)} />
			<button disabled={busy || !query}>{en ? 'Find next' : '查找下一处'}</button>
		</form>
		{page?.partial && <p className="pd-record-warning">{en ? 'Only the saved portion is available.' : '完整副本不可用，查看、复制和导出仅包含已保存片段。'}</p>}
		<pre tabIndex={0} ref={pre}>{page ? highlighted(page.text, selected, page.match === undefined ? undefined : page.match - page.offset) : ''}</pre>
		<div className="pd-record-controls">
			<span role="status">{busy ? (en ? 'Reading…' : '处理中…') : notice || (page ? (page.offset + 1).toLocaleString() + '–' + (page.offset + page.text.length).toLocaleString() : '')}</span>
			<span className="pd-record-spacer" />
			<button disabled={!page?.offset || busy} onClick={() => page && read(page.offset, '', true)}>{en ? 'Previous' : '上一页'}</button>
			<button disabled={page?.next === undefined || busy} onClick={() => read(page!.next!)}>{en ? 'Next' : '下一页'}</button>
		</div>
	</div>;
}

function RecordList({ tab, path, initial }: { tab: 'outputs' | 'deliveries'; path: string | null; initial: RecordView }) {
	const bridge = useChatStore(s => s.bridge);
	const { locale } = useT(), en = locale === 'en-US';
	const files = tab === 'deliveries';
	const [input, setInput] = useState(initial.query ?? '');
	const [turn, setTurn] = useState('');
	const [selectedTurn, setSelectedTurn] = useState<number>();
	const [query, setQuery] = useState(initial.query ?? '');
	const [data, setData] = useState<UiSessionRecords>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [request, setRequest] = useState<UiOutputRequest | null>(() => path && initial.toolCallId ? { sessionPath: path, toolCallId: initial.toolCallId } : null);
	const generation = useRef(0);
	async function load(search: string, before?: string) {
		if (!path || !bridge?.getSessionRecords) return;
		const id = ++generation.current;
		const filter = before ? selectedTurn : turn ? Number(turn) : undefined;
		if (!before) { setData(undefined); setQuery(search); setSelectedTurn(filter); }
		setBusy(true); setError('');
		try {
			const page = await bridge.getSessionRecords({ sessionPath: path, kind: tab, query: search, before, turn: filter });
			if (generation.current !== id) return;
			setData(old => before && old ? { ...page, rows: [...old.rows, ...page.rows], partialCount: old.partialCount + page.partialCount } : page);
		} catch (e) { if (id === generation.current) setError(errorText(e)); }
		finally { if (id === generation.current) setBusy(false); }
	}
	useEffect(() => {
		// The reader only hides this list. Keep an earlier-page request alive
		// until it completes or the list itself leaves the session.
		if (!request) void load(query);
		return () => { generation.current++; };
	}, [bridge, path]);
	if (!path || !bridge?.getSessionRecords) return <p>{en ? 'No saved records yet.' : '此会话暂无已保存的记录。'}</p>;
	if (request) return <OutputReader request={request} initialQuery={query} back={refresh => {
		setRequest(null);
		if (refresh || !data && !busy) void load(query);
	}} />;
	const placeholder = files ? (en ? 'File name, extension or description' : '按文件名、扩展名或说明筛选') : (en ? 'Search all saved output in this branch' : '搜索当前分支的全部工具日志');
	return <>
		<form className="pd-record-controls" onSubmit={event => { event.preventDefault(); void load(input.trim()); }}>
			<input type="search" autoFocus aria-label={placeholder} placeholder={placeholder} maxLength={256} value={input} onChange={event => setInput(event.target.value)} />
			{files && <input type="number" min={1} step={1} aria-label={en ? 'Turn number' : '轮次编号'} placeholder={en ? 'Turn' : '轮次'} value={turn} onChange={event => setTurn(event.target.value)} />}
			<button className="is-primary" disabled={busy}>{en ? 'Search' : '查找'}</button>
		</form>
		<div className="pd-record-meta" role="status">{busy ? (en ? 'Searching…' : '正在查找…') : error || (data &&
			(en ? 'Current branch · ' + data.rows.length + ' records' : '当前分支 · ' + data.rows.length + ' 条记录') + (data.before ? '+' : ''))}
			{!!data?.partialCount && <span>{en ? ' · Partial logs ' : ' · 仅保留片段 '}{data.partialCount}</span>}
		</div>
		<div className="pd-record-list">
			{!data?.rows.length && !busy && !error && <p className="pd-record-empty">{query ? (en ? 'No matches' : '没有匹配结果') : files ? (en ? 'No files delivered yet' : '暂无交付文件') : (en ? 'No tool output yet' : '暂无工具输出')}</p>}
			{data?.rows.map(row => {
				const date = new Date(row.timestamp).toLocaleString(locale);
				return row.files ? <section className="pd-record-delivery" key={row.entryId}>
					<div className="pd-record-meta">{row.turn ? (en ? 'Turn ' + row.turn : '第 ' + row.turn + ' 轮') : (en ? 'Earlier delivery' : '历史交付')} · {date}</div>
					<PresentedFiles files={row.files} onOpen={closeRecords} />
				</section> : <button key={row.entryId} className="pd-record-row" onClick={() => setRequest({
					sessionPath: path, entryId: row.entryId, offset: row.match, expectedPartial: row.partial, expectedRevision: row.revision,
				})}>
					<span><b>{row.tool}</b>{row.failed && <em>{en ? 'Failed' : '失败'}</em>}{row.partial && <em>{en ? 'Partial' : '片段'}</em>}<time>{date}</time></span>
					<code>{highlighted(row.snippet, query)}</code>
				</button>;
			})}
			{data?.before && <button className="pd-record-more" disabled={busy} onClick={() => void load(query, data.before)}>{en ? 'Load earlier' : '加载更早记录'}</button>}
		</div>
	</>;
}

export default function SessionRecordsPanel({ initial }: { initial: RecordView }) {
	const ref = useRef<HTMLDialogElement>(null), id = useId();
	const { t, locale } = useT();
	const [tab, setTab] = useState<RecordTab>(initial.tab);
	const [changed, setChanged] = useState(false);
	const path = useChatStore(s => s.sessionPath);
	const tabs = locale === 'en-US' ? ['Tool logs', 'Deliveries', 'Recovery'] : ['工具日志', '交付文件', '恢复中心'];
	useEffect(() => {
		const dialog = ref.current!;
		dialog.showModal();
		return () => {
			dialog.close();
			if (initial.trigger?.isConnected && !document.querySelector('dialog[open]')) initial.trigger.focus({ preventScroll: true });
		};
	}, [initial]);
	return createPortal(<dialog ref={ref} aria-modal="true" aria-labelledby={id} className="pd-records" onCancel={event => { event.preventDefault(); closeRecords(); }}
		onKeyDown={event => {
			event.stopPropagation();
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
				const input = ref.current?.querySelector<HTMLInputElement>('input[type=search]');
				if (input) { event.preventDefault(); input.focus(); input.select(); }
			}
		}}>
		<header><h2 id={id}>{t('records.menu')}</h2><button className="pd-icon-button" onClick={closeRecords} aria-label={t('settings.close')}><Icon name="close" width="18" height="18" /></button></header>
		<nav>{(['outputs', 'deliveries', 'recovery'] as const).map((key, index) =>
			<button key={key} aria-pressed={key === tab} onClick={() => { setChanged(true); setTab(key); }}>{tabs[index]}</button>)}</nav>
		{tab === 'recovery' ? <RecoveryList /> : <RecordList key={tab} tab={tab} path={path} initial={changed ? { tab, trigger: null } : initial} />}
	</dialog>, document.body);
}
