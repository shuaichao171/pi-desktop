import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { operationFeedback, type OperationNotice } from '../operationFeedback';
import { useT } from '../i18n';
import { operationNoticeTimeoutMs, useOperationNoticeTimeoutSeconds } from '../operationNoticeTimeout';
import { Icon } from './Icons';
import './operationFeedback.css';

function Notice({ notice, index, count, expanded, paused, onDismiss }: {
	notice: OperationNotice;
	index: number;
	count: number;
	expanded: boolean;
	paused: boolean;
	onDismiss(id: string): void;
}) {
	const { t } = useT();
	const [timeoutSeconds] = useOperationNoticeTimeoutSeconds();
	// Remaining time survives a pause: hovering or focusing holds the countdown
	// instead of restarting it, so a card never disappears mid-read.
	const remaining = useRef(0);
	const timeout = operationNoticeTimeoutMs(notice.kind, timeoutSeconds);
	useEffect(() => {
		if (timeout === null) return;
		remaining.current = timeout;
	}, [notice, timeout]);
	useEffect(() => {
		if (timeout === null || paused) return;
		const started = performance.now();
		const timer = window.setTimeout(() => operationFeedback.dismiss(notice.id), remaining.current);
		return () => {
			window.clearTimeout(timer);
			remaining.current = Math.max(0, remaining.current - (performance.now() - started));
		};
	}, [notice, timeout, paused]);
	// Errors lead with what failed and why; only a longer trace stays behind "details".
	const error = notice.kind === 'error';
	const [reason = '', ...rest] = (notice.detail ?? '').trim().split(/\r?\n/);
	const shortReason = reason.length > 160 ? `${reason.slice(0, 157)}…` : reason;
	const hasMore = rest.some(line => line.trim()) || shortReason !== reason;
	const title = error ? t('operation.failed', { title: notice.title }) : notice.title;
	const hidden = !expanded && index > 0;
	return <section className={`pd-operation-notice is-${notice.kind}`} data-operation-id={notice.id} style={{ '--notice-depth': Math.min(index, 2), zIndex: count - index } as CSSProperties} inert={hidden} aria-hidden={hidden || undefined} role={error ? 'alert' : 'status'} aria-busy={notice.kind === 'pending'}>
		<div className="pd-operation-notice-heading"><Icon name={notice.kind === 'success' ? 'check' : notice.kind === 'pending' ? 'clock' : 'alert'} width="15" height="15" className="pd-operation-notice-icon" /><strong>{title}</strong><button type="button" className="pd-operation-notice-close" aria-label={t('operation.dismiss')} onClick={() => onDismiss(notice.id)}><Icon name="close" width="14" height="14" /></button></div>
		{/* Retry sits beside the reason instead of adding a row of its own. */}
		{(shortReason || notice.retry || notice.action) && <div className="pd-operation-notice-body">
			{shortReason && <p className="pd-operation-notice-reason">{shortReason}</p>}
			{notice.action && <button type="button" className="pd-operation-notice-retry" onClick={() => void notice.action?.run().catch(cause => operationFeedback.show({ ...notice, kind: 'error', action: undefined, detail: cause instanceof Error ? cause.message : String(cause) }))}>{notice.action.label}</button>}
			{notice.retry && <button type="button" className="pd-operation-notice-retry" onClick={() => void notice.retry?.().catch(cause => operationFeedback.show({ ...notice, kind: 'error', detail: cause instanceof Error ? cause.message : String(cause) }))}>{t('operation.retry')}</button>}
		</div>}
		{hasMore && <details><summary>{t('operation.fullMessage')}</summary><p>{notice.detail}</p></details>}
	</section>;
}

export function OperationFeedback({ scopePrefix }: { scopePrefix?: string | readonly string[] } = {}) {
	const { t } = useT();
	const listId = useId();
	const stack = useRef<HTMLDivElement>(null);
	const transferFocus = useRef(false);
	const togglePointerExpanded = useRef<boolean | null>(null);
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
	const notices = useSyncExternalStore(operationFeedback.subscribe, operationFeedback.getSnapshot, operationFeedback.getSnapshot);
	const rawPrefixes = scopePrefix === undefined ? [] : typeof scopePrefix === 'string' ? [scopePrefix] : scopePrefix;
	const prefixes = rawPrefixes.filter(Boolean);
	const prefixKey = prefixes.join('\0');
	useEffect(() => prefixKey ? operationFeedback.presentLocally(prefixKey.split('\0')) : undefined, [prefixKey]);
	const visible = notices.filter(notice => prefixes.length
		? prefixes.some(prefix => notice.id.startsWith(prefix))
		: !operationFeedback.isPresentedLocally(notice.id)).reverse();
	const expanded = visible.length > 1 && (manualExpanded ?? (hovered || focused));
	useLayoutEffect(() => {
		if (transferFocus.current && document.activeElement === document.body) {
			const target = stack.current?.querySelector<HTMLButtonElement>('.pd-operation-notice:not([inert]) button');
			target?.focus({ preventScroll: true });
			// An older card may have scrolled the new focus target out of view.
			target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		}
		transferFocus.current = false;
		setFocused(stack.current?.contains(document.activeElement) ?? false);
		if (!visible.length) { setHovered(false); setManualExpanded(null); }
	}, [notices, visible.length]);
	function dismiss(id: string) {
		transferFocus.current = document.activeElement?.closest<HTMLElement>('.pd-operation-notice')?.dataset.operationId === id;
		operationFeedback.dismiss(id);
	}
	return visible.length ? <div ref={stack} className={`pd-operation-feedback${expanded ? ' is-expanded' : ''}`} role="region" aria-label={t('operation.notifications')}
		style={{ '--stack-peek': `${Math.min(visible.length - 1, 2) * 8}px` } as CSSProperties}
		onPointerEnter={event => { if (event.pointerType === 'mouse') setHovered(true); }}
		onPointerLeave={event => { if (event.pointerType === 'mouse') { setHovered(false); if (!stack.current?.contains(document.activeElement)) setManualExpanded(null); } }}
		onFocusCapture={() => setFocused(true)}
		onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) { setFocused(false); if (!hovered) setManualExpanded(null); } }}
		onKeyDown={event => { if (event.key === 'Escape' && expanded) { event.preventDefault(); event.stopPropagation(); setManualExpanded(false); stack.current?.querySelector<HTMLButtonElement>('.pd-operation-feedback-toggle')?.focus(); } }}
	>
		{visible.length > 1 && <button type="button" className="pd-operation-feedback-toggle" aria-expanded={expanded} aria-controls={listId}
			onPointerDown={() => { togglePointerExpanded.current = expanded; }}
			onPointerCancel={() => { togglePointerExpanded.current = null; }}
			onClick={event => {
				// A touch focuses the control before clicking it; use its state before focus expanded the stack.
				const wasExpanded = event.detail > 0 ? togglePointerExpanded.current ?? expanded : expanded;
				togglePointerExpanded.current = null;
				setManualExpanded(!wasExpanded);
			}}
		>
			<span>{t('operation.notificationCount', { count: visible.length })}</span><span>{t(expanded ? 'operation.collapseNotifications' : 'operation.expandNotifications')}</span><Icon name={expanded ? 'chevronUp' : 'chevronDown'} width="12" height="12" />
		</button>}
		<div id={listId} className="pd-operation-feedback-list">{visible.map((notice, index) => <Notice key={notice.id} notice={notice} index={index} count={visible.length} expanded={expanded} paused={hovered || focused || expanded} onDismiss={dismiss} />)}</div>
	</div> : null;
}
