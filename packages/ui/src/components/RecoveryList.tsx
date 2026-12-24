import { useEffect, useState } from 'react';
import type { UiDamagedSession, UiInterruptedRun, UiSessionMoveIssue } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useInputQueue } from '../useInputQueue';
import { useT } from '../i18n';
import { INTERRUPTED_RUN_RESUME_PROMPT } from '../interruptedRunResume';
import { autoResumeEnabled, closeRecords, dismissInterruption, interruptionDismissed, pendingInterrupted, rememberInterrupted, storeAutoResume, watchInterrupted } from '../recordPanel';

export function RecoveryList() {
	const { t, locale } = useT(), en = locale === 'en-US';
	const bridge = useChatStore(s => s.bridge);
	const cwd = useChatStore(s => s.cwd);
	const path = useChatStore(s => s.sessionPath);
	const hosted = useChatStore(s => s.hostedChatWindow);
	const status = useChatStore(s => s.status);
	const last = useChatStore(s => s.runs.at(-1));
	const tasks = useChatStore(s => s.backgroundTasks);
	const queued = useChatStore(s => s.queuedMessages);
	const { queue, mutate, ready, error, pending } = useInputQueue(queued);
	const [runs, setRuns] = useState(pendingInterrupted);
	const [auto, setAuto] = useState(autoResumeEnabled);
	const [moves, setMoves] = useState<UiSessionMoveIssue[]>([]);
	const [damaged, setDamaged] = useState<UiDamagedSession[]>();
	const [working, setWorking] = useState(false);
	const [message, setMessage] = useState('');
	const [created, setCreated] = useState<Record<string, string>>({});
	const [reviewing, setReviewing] = useState('');
	const recovered = queue?.items.filter(row => row.state === 'recovered') ?? [];
	const parked = tasks.filter(task => task.status !== 'running' && !task.delivered && task.notification !== 'cancelled' && task.notification !== 'notified');
	const interrupted = !hosted ? [...runs] : [];
	if (last?.status === 'interrupted' && path && !interrupted.some(run => run.path === path) && !interruptionDismissed(last.id, path)) interrupted.unshift({ cwd, path });

	useEffect(() => watchInterrupted(() => setRuns(pendingInterrupted())), []);
	useEffect(() => {
		if (hosted || !bridge?.listSessionMoveIssues) return;
		let live = true;
		void bridge.listSessionMoveIssues().then(issues => { if (live) setMoves(issues); }, cause => { if (live) setMessage(String(cause)); });
		return () => { live = false; };
	}, [bridge, hosted]);
	async function run(action: () => Promise<void>) {
		setWorking(true); setMessage('');
		try { await action(); }
		catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
		finally { setWorking(false); }
	}
	async function open(target: UiInterruptedRun) {
		if (!await useChatStore.getState().selectSession(target.cwd, target.path)) throw new Error(en ? 'Could not open session' : '打开会话失败');
		closeRecords();
	}
	async function resume(target: UiInterruptedRun) {
		const state = useChatStore.getState();
		if (state.cwd !== target.cwd || state.sessionPath !== target.path || state.status !== 'idle' || !state.sessionId
			|| state.sessionPreparation || state.navigationPending || state.sessionLoading || state.checkingHostedSelection() || !state.bridge) throw new Error(t('store.sessionBusy'));
		await state.send(INTERRUPTED_RUN_RESUME_PROMPT, undefined, undefined, crypto.randomUUID());
		rememberInterrupted([], [target]);
		closeRecords();
	}
	return <div className="pd-record-list pd-recovery">
		{(message || error) && <p role="alert" className="pd-record-warning">{message || error}</p>}
		{!hosted && <label><input type="checkbox" checked={auto} onChange={event => {
			const checked = event.target.checked;
			void run(async () => { storeAutoResume(checked); setAuto(checked); });
		}} />{en ? 'Automatically continue interrupted conversations on startup' : '启动时自动继续上次中断的对话'}</label>}
		<h3>{en ? 'Interrupted conversations' : '中断的对话'} · {interrupted.length}</h3>
		{interrupted.map(item => <article key={item.path}>
			<strong>{item.path === path ? (en ? 'Current session' : '当前会话') : item.cwd}</strong>
			<p>{item.path}</p>
			<div className="pd-record-controls">
				{item.path !== path ? <button disabled={working} onClick={() => void run(() => open(item))}>{en ? 'Review' : '打开核对'}</button>
					: <button disabled={working || status !== 'idle'} onClick={() => void run(() => resume(item))}>{en ? 'Send continuation request' : '发送继续请求'}</button>}
				<button disabled={working} onClick={() => dismissInterruption(item, item.path === path && last?.status === 'interrupted' ? last.id : undefined)}>{en ? 'Dismiss reminder' : '移除提醒'}</button>
			</div>
		</article>)}
		<h3>{en ? 'Unconfirmed inputs in this session' : '当前会话待确认输入'} · {recovered.length}</h3>
		{recovered.map(row => <article key={row.id}>
			<p>{row.text}</p>{row.attachments?.map((file, i) => <small key={i}>{file.name} </small>)}
			<div className="pd-record-controls">
				<button disabled={!ready || pending} onClick={() => void mutate('confirm', row.id)}>{t('queue.confirmRestore')}</button>
				<button disabled={!ready || pending} onClick={() => void mutate('remove', row.id)}>{t('composer.queueDelete')}</button>
			</div>
		</article>)}
		{!!parked.length && <><h3>{en ? 'Background results awaiting delivery' : '待投递的后台结果'}</h3>
			{parked.map(task => <article key={task.taskId}>{task.command}<p>{t(task.notification === 'queued' ? 'bgTasks.queuedDelivery' : 'bgTasks.pendingDelivery')}</p></article>)}
		</>}
		{!hosted && <>
			<h3>{en ? 'Unfinished transfers' : '未完成的转移'} · {moves.length}</h3>
			{moves.map(move => <article key={move.id}>
				<strong>{move.reason || (en ? 'Check both copies' : '请核对原会话和副本')}</strong>
				<p>{move.source.cwd} → {move.target.cwd}</p>
				<p>{new Date(move.updatedAt).toLocaleString(locale)} · {en ? 'Side chats' : '侧边聊天'} {move.sideChatCount}</p>
				<div className="pd-record-controls">
					<button disabled={working || !move.sourceExists} onClick={() => void run(() => open(move.source))}>{en ? 'Open original' : '查看原会话'}</button>
					<button disabled={working || !move.targetExists} onClick={() => void run(() => open(move.target))}>{en ? 'Open copy' : '查看副本'}</button>
					<button disabled={working || !bridge?.resolveSessionMoveIssue} onClick={() => {
						if (reviewing !== move.id) { setReviewing(move.id); return; }
						void run(async () => {
							await bridge!.resolveSessionMoveIssue!(move.id, move.updatedAt);
							setMoves(old => old.filter(item => item.id !== move.id));
						});
					}}>{reviewing === move.id ? (en ? 'Keep both and dismiss' : '保留现有文件，仅移除记录') : (en ? 'Mark reviewed' : '已核对')}</button>
				</div>
			</article>)}
			{bridge?.scanDamagedSessions && <section>
				<h3>{en ? 'Current project' : '当前项目会话检查'}</h3>
				<p>{en ? 'Check saved transcripts. A recovery creates a new session and leaves the original untouched.' : '检查会话记录完整性。恢复时另存为新会话，保留原文件。'}</p>
				<button disabled={!cwd || working} onClick={() => void run(async () => { setDamaged(await bridge.scanDamagedSessions!(cwd)); })}>
					{working ? (en ? 'Working…' : '处理中…') : (en ? 'Check sessions' : '检查会话文件')}
				</button>
				{damaged?.length === 0 && <p role="status">{en ? 'No damaged transcripts found' : '未发现异常会话文件'}</p>}
				{damaged?.map(item => <article key={item.path}>
					<strong>{item.reason}</strong><p>{item.path}</p>
					<div className="pd-record-controls">
						{created[item.path] ? <button disabled={working} onClick={() => void run(() => open({ cwd, path: created[item.path]! }))}>{en ? 'Open recovered copy' : '打开恢复副本'}</button>
							: item.recoverable && <button disabled={working || !bridge.recoverDamagedSession} onClick={() => void run(async () => {
								const copy = await bridge.recoverDamagedSession!(cwd, item.path);
								setCreated(old => ({ ...old, [item.path]: copy }));
								void useChatStore.getState().refreshWorkspaceSessions(cwd);
							})}>{en ? 'Recover a copy' : '恢复为新副本'}</button>}
						<button disabled={working} onClick={() => void run(() => bridge.revealSessionFile(item.path))}>{t('sidebar.revealSessionFile')}</button>
					</div>
				</article>)}
			</section>}
		</>}
	</div>;
}
