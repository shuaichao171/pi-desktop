import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiBackgroundTask, UiBackgroundTaskLog, UiBackgroundTaskPolicy, UiBackgroundTaskScope } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';

export function BackgroundTaskLog({ task, scope }: { task: UiBackgroundTask; scope: UiBackgroundTaskScope }) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const request = useMemo(() => ({ ...scope, taskId: task.taskId }), [scope.sessionId, scope.sessionPath, task.taskId]);
	const [log, setLog] = useState<UiBackgroundTaskLog>();
	const [error, setError] = useState(false);
	const [notice, setNotice] = useState('');
	const [follow, setFollow] = useState(true);
	const [query, setQuery] = useState('');
	const [index, setIndex] = useState(0);
	const [revision, refresh] = useState(0);
	const lastRead = useRef(-1);
	const output = useRef<HTMLPreElement>(null);
	const running = task.status === 'running';
	useEffect(() => {
		if (!bridge?.readBackgroundTaskLog || !follow && running && lastRead.current === revision) return;
		let active = true;
		let timer: number | undefined;
		async function read() {
			try {
				const snapshot = await bridge!.readBackgroundTaskLog!(request);
				if (active) { lastRead.current = revision; setLog(snapshot); setError(false); }
			} catch { if (active) setError(true); }
			if (active && running && follow) timer = window.setTimeout(read, 1200);
		}
		void read();
		return () => { active = false; window.clearTimeout(timer); };
	}, [bridge, request, follow, running, revision]);

	const text = log?.text ?? '';
	const matches = useMemo(() => {
		const hits: number[] = [];
		if (!query) return hits;
		const needle = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
		for (const match of text.matchAll(needle)) hits.push(match.index);
		return hits;
	}, [query, text]);
	const selected = matches.length ? index % matches.length : 0;
	const hit = matches[selected];
	useEffect(() => {
		const pre = output.current;
		if (!pre) return;
		const mark = pre.querySelector('mark');
		if (mark) pre.scrollTop = mark.offsetTop - pre.clientHeight / 2;
		else if (follow && !query) pre.scrollTop = pre.scrollHeight;
	}, [text, hit, follow, query]);
	if (!bridge?.readBackgroundTaskLog) return null;
	const step = (delta: number) => { if (matches.length) setIndex((selected + delta + matches.length) % matches.length); };
	const perform = async (action: () => Promise<void>, success = '') => {
		try { await action(); setNotice(success); }
		catch { setNotice(t('bgTasks.actionFailed')); }
	};
	return <div className="pd-task-log">
		<div className="pd-task-tools">
			<input type="search" aria-label={t('bgTasks.searchLog')} placeholder={t('bgTasks.searchLog')} maxLength={256}
				value={query} onChange={event => { setQuery(event.target.value); setIndex(0); if (running && event.target.value) setFollow(false); }}
				onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); } }} />
			{query && <>
				<span aria-live="polite">{matches.length ? selected + 1 : 0}/{matches.length}</span>
				<button type="button" disabled={!matches.length} aria-label={t('bgTasks.prev')} onClick={() => step(-1)}>↑</button>
				<button type="button" disabled={!matches.length} aria-label={t('bgTasks.next')} onClick={() => step(1)}>↓</button>
			</>}
		</div>
		<pre ref={output} tabIndex={0} className="pd-task-log-output" aria-label={t('bgTasks.logFile')}>
			{hit !== undefined ? <>{text.slice(0, hit)}<mark>{text.slice(hit, hit + query.length)}</mark>{text.slice(hit + query.length)}</>
				: text || (error ? '' : log ? t('bgTasks.emptyLog') : '…')}
		</pre>
		{log?.truncated && <span>{t('bgTasks.truncated')}</span>}
		{error && <span role="alert">{t('bgTasks.logFailed')}</span>}
		<div className="pd-task-tools">
			{running && <label><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)} />{t('bgTasks.follow')}</label>}
			{(!follow || error) && <button type="button" onClick={() => refresh(value => value + 1)}>{t('bgTasks.refresh')}</button>}
			<button type="button" disabled={!text} onClick={() => void perform(() => navigator.clipboard.writeText(text), t('bgTasks.copied'))}>{t('bgTasks.copyLog')}</button>
			{bridge.openBackgroundTaskLog && <button type="button" onClick={() => void perform(() => bridge.openBackgroundTaskLog!(request))}>{t('bgTasks.openLog')}</button>}
		</div>
		{notice && <span role="status">{notice}</span>}
	</div>;
}

export function BackgroundTaskSettings({ scope, policy, onChange }: {
	scope: UiBackgroundTaskScope;
	policy: UiBackgroundTaskPolicy | undefined;
	onChange: (policy: UiBackgroundTaskPolicy) => void;
}) {
	const bridge = useChatStore(s => s.bridge);
	const { t } = useT();
	const [limit, setLimit] = useState('');
	const [error, setError] = useState('');
	const [saving, setSaving] = useState(false);
	useEffect(() => {
		if (!bridge?.backgroundTaskPolicy) return;
		let active = true;
		void bridge.backgroundTaskPolicy(scope).then(value => {
			if (active) { onChange(value); setLimit(String(value.maxWakes)); }
		}, reason => { if (active) setError(String(reason)); });
		return () => { active = false; };
	}, [bridge, scope.sessionId, scope.sessionPath, onChange]);
	if (!bridge?.backgroundTaskPolicy) return null;
	const save = async (change: UiBackgroundTaskPolicy) => {
		setSaving(true);
		try {
			const value = await bridge.backgroundTaskPolicy!(scope, change);
			onChange(value); setLimit(String(value.maxWakes)); setError('');
		} catch (reason) { setError(String(reason)); }
		finally { setSaving(false); }
	};
	return <details className="pd-task-settings">
		<summary>{t('bgTasks.settings')}{policy && policy.mode !== 'auto' && ' · ' + t(policy.mode === 'notify' ? 'bgTasks.notify' : 'bgTasks.paused')}</summary>
		{policy && <>
			<div className="pd-task-tools">
				<select aria-label={t('bgTasks.settings')} disabled={saving} value={policy.mode}
					onChange={event => void save({ ...policy, mode: event.target.value as UiBackgroundTaskPolicy['mode'] })}>
					<option value="auto">{t('bgTasks.auto')}</option>
					<option value="notify">{t('bgTasks.notify')}</option>
					<option value="paused">{t('bgTasks.paused')}</option>
				</select>
				{policy.mode === 'auto' && <label>{t('bgTasks.maxWakes')}
					<input type="number" min={1} max={100} step={1} disabled={saving} value={limit} onChange={e => setLimit(e.target.value)}
						onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
						onBlur={() => { if (Number(limit) !== policy.maxWakes) void save({ ...policy, maxWakes: Number(limit) }); }} />
				</label>}
			</div>
			<span>{t(policy.mode === 'paused' ? 'bgTasks.pauseHint' : policy.mode === 'notify' ? 'bgTasks.notifyHint' : 'bgTasks.limitHint')}</span>
		</>}
		{error && <span role="alert">{error}</span>}
	</details>;
}
