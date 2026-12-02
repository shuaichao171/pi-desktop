import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ResultFilePreview, ResultFileTarget } from '@pidesktop/shared';
import { resultFileSessionSnapshot, sameResultFileSession, type ResultFileSessionSnapshot } from '../resultFileContext';
import { useResultFilePreviewStore } from '../resultFilePreviewStore';
import { isHtmlResultPath } from '../workbenchTabs';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { Icon } from './Icons';
import { WorkbenchTextView } from './WorkbenchTextView';
import { requestCodeQuote } from '../codeQuote';
import { ScopedErrorBoundary } from './ScopedErrorBoundary';
import { HtmlFilePreview } from './HtmlFilePreview';
const OfficeFilePreview = lazy(() => import('./OfficeFilePreview'));
import './workbenchReading.css';
import './resultFilePreview.css';

const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

function fileSize(size: number, locale: string): string {
	if (size < 1024) return `${size} B`;
	const unit = size >= 1024 * 1024 ? 'MB' : 'KB';
	return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(size / (unit === 'MB' ? 1024 * 1024 : 1024))} ${unit}`;
}

export function ResultFilePreviewDialog({ target, onClose }: { target: ResultFileTarget; onClose(): void }) {
	const { t, locale } = useT();
	const bridge = useChatStore(state => state.bridge);
	const titleId = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const closeButton = useRef<HTMLButtonElement>(null);
	const mounted = useRef(false);
	const closed = useRef(false);
	const request = useRef(0);
	const actionLock = useRef(false);
	const automaticRevealRequest = useRef<number | null>(null);
	const closeCallback = useRef(onClose);
	closeCallback.current = onClose;
	const origin = useRef(resultFileSessionSnapshot(useChatStore.getState()));
	const [retry, setRetry] = useState(0);
	const [result, setResult] = useState<{ key: string; requestId: number; preview: ResultFilePreview } | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [busy, setBusy] = useState<'open' | 'reveal' | null>(null);
	const [zoom, setZoom] = useState<number | null>(null);
	const [mediaError, setMediaError] = useState(false);
	const previewFailed = useCallback(() => setMediaError(true), []);
	const targetKey = JSON.stringify([target.cwd, target.path, target.line, target.column]);
	const preview = result?.key === targetKey ? result.preview : null;
	const name = preview?.name ?? fileName(target.path);
	const loading = !preview && !loadError;
	const imageSource = preview?.kind === 'image' && /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon|avif);base64,/i.test(preview.dataUrl ?? '') ? preview.dataUrl : undefined;
	const pdfSource = preview?.kind === 'pdf' && /^data:application\/pdf;base64,/i.test(preview.dataUrl ?? '') ? preview.dataUrl : undefined;
	// Markdown sources read in a Monokai-styled code view (resultFilePreview.css).
	const markdown = preview?.kind === 'text' && /\.(?:md|markdown|mdx)$/i.test(preview.path);

	function sameContext() {
		// The first settle of a new conversation assigns its session file path; that
		// upgrade is the same session, so an open preview survives the completion
		// resync instead of vanishing under the click that opened it.
		return sameResultFileSession(origin.current, resultFileSessionSnapshot(useChatStore.getState()));
	}
	function isCurrentContext() { return mounted.current && !closed.current && sameContext(); }
	function close() {
		if (closed.current) return;
		closed.current = true;
		request.current++;
		dialog.current?.close();
		closeCallback.current();
	}

	useEffect(() => {
		mounted.current = true;
		closed.current = false;
		const node = dialog.current;
		const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		node?.showModal();
		closeButton.current?.focus({ preventScroll: true });
		const unsubscribe = useChatStore.subscribe(() => { if (!isCurrentContext()) close(); });
		return () => {
			unsubscribe();
			const restoreFocus = sameContext();
			mounted.current = false;
			request.current++;
			node?.close();
			// A session change may remove the original link while the dialog is open.
			if (restoreFocus && returnFocus?.isConnected && !returnFocus.closest('[inert]')) returnFocus.focus({ preventScroll: true });
		};
	}, []);

	useEffect(() => {
		const currentRequest = ++request.current;
		setResult(null); setLoadError(null); setActionError(null); setZoom(null); setMediaError(false);
		if (!bridge) {
			setLoadError(t('filePreview.serviceNotReady'));
			return;
		}
		const current = () => isCurrentContext() && request.current === currentRequest;
		void bridge.previewResultFile(target).then(value => {
			if (current()) setResult({ key: targetKey, requestId: currentRequest, preview: value });
		}).catch((cause: unknown) => { if (current()) setLoadError(errorMessage(cause)); });
		return () => { if (request.current === currentRequest) request.current++; };
	}, [bridge, targetKey, retry]);

	useEffect(() => {
		if (!bridge || !preview?.systemOpenBlocked || result?.requestId !== request.current || !isCurrentContext() || actionLock.current) return;
		const unavailable = mediaError || preview.kind === 'unsupported' || preview.kind === 'directory'
			|| (preview.kind === 'image' && !imageSource)
			|| (preview.kind === 'pdf' && !pdfSource);
		const currentRequest = request.current;
		if (!unavailable || automaticRevealRequest.current === currentRequest) return;
		automaticRevealRequest.current = currentRequest;
		actionLock.current = true; setBusy('reveal'); setActionError(null);
		// Use the resolved path: a relative mention may have matched a fallback
		// outside the workspace. Never try the blocked system file association.
		void bridge.revealResultFile({ ...target, path: preview.path, candidates: undefined }).then(() => {
			if (isCurrentContext() && request.current === currentRequest) close();
		}).catch((cause: unknown) => {
			if (isCurrentContext() && request.current === currentRequest) setActionError(errorMessage(cause));
		}).finally(() => {
			actionLock.current = false;
			if (isCurrentContext()) setBusy(null);
		});
	}, [bridge, result, mediaError, busy]);

	async function act(action: 'open' | 'reveal') {
		if (!bridge || actionLock.current || !isCurrentContext()) return;
		const currentRequest = request.current;
		actionLock.current = true; setBusy(action); setActionError(null);
		if (action === 'reveal') automaticRevealRequest.current = currentRequest;
		try {
			await (action === 'open' ? bridge.openResultFile(target) : bridge.revealResultFile(target));
		} catch (cause) {
			if (isCurrentContext() && request.current === currentRequest) setActionError(errorMessage(cause));
		} finally {
			actionLock.current = false;
			if (isCurrentContext()) setBusy(null);
		}
	}
	const changeZoom = (delta: number) => setZoom(value => Math.min(4, Math.max(.25, (value ?? 1) + delta)));
	const retryPreview = () => setRetry(value => value + 1);
	const openLabel = preview?.kind === 'directory' ? t('filePreview.openFolder') : t('filePreview.openFile');
	function unavailableReason(): string {
		if (preview?.kind === 'directory') return t('filePreview.folderHint');
		if (preview?.reason === 'too-large') return t('filePreview.tooLarge');
		return t('filePreview.unsupported');
	}

	return createPortal(<dialog ref={dialog} className="pd-result-file-preview" role="dialog" aria-modal="true" aria-labelledby={titleId}
		onCancel={event => { event.preventDefault(); close(); }}
		onClick={event => {
			if (event.target !== event.currentTarget) return;
			const bounds = event.currentTarget.getBoundingClientRect();
			if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
		}}
		onKeyDown={event => {
			event.stopPropagation();
			if (preview?.kind !== 'image' || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
			if (event.key === '+' || event.key === '=') { event.preventDefault(); changeZoom(.25); }
			if (event.key === '-') { event.preventDefault(); changeZoom(-.25); }
			if (event.key === '0') setZoom(null);
			if (event.key === '1') setZoom(1);
		}}>
		<header className="pd-result-file-preview-header">
			<Icon name={preview?.kind === 'directory' ? 'folder' : 'file'} width="20" height="20" />
			<div className="pd-result-file-preview-heading"><h2 id={titleId}>{name}</h2><p>{preview?.path ?? target.path}{target.line ? `:${target.line}${target.column ? `:${target.column}` : ''}` : ''}</p></div>
			<button ref={closeButton} type="button" className="pd-result-file-preview-close" aria-label={t('filePreview.close')} onClick={close}><Icon name="close" width="18" height="18" /></button>
		</header>
		<div className="pd-result-file-preview-actions">
			<span>{t('filePreview.title')}{preview && preview.kind !== 'directory' ? ` · ${fileSize(preview.size, locale)}` : ''}</span>
			<button type="button" disabled={!bridge || busy !== null} onClick={() => void act('open')}><Icon name="arrowUp" width="14" height="14" />{busy === 'open' ? t('filePreview.opening') : openLabel}</button>
			<button type="button" disabled={!bridge || busy !== null} onClick={() => void act('reveal')}><Icon name="folder" width="14" height="14" />{busy === 'reveal' ? t('filePreview.opening') : t('filePreview.reveal')}</button>
		</div>
		{actionError && <p className="pd-result-file-preview-error" role="alert">{actionError}</p>}
		<ScopedErrorBoundary scope="preview" resetKeys={[targetKey, retry]} onError={previewFailed} onReset={retryPreview}><div className={`pd-result-file-preview-body${preview ? ` is-${preview.kind}` : ''}${markdown ? ' is-markdown' : ''}`} aria-busy={loading}>
			{loadError ? <div className="pd-result-file-preview-state" role="alert"><Icon name="file" width="32" height="32" /><strong>{t('filePreview.failed')}</strong><p>{loadError}</p><button type="button" onClick={retryPreview}>{t('filePreview.retry')}</button></div> : loading ?
				<div className="pd-result-file-preview-state" role="status"><p>{t('filePreview.loading')}</p></div> : preview?.kind === 'text' ?
				<WorkbenchTextView key={`${targetKey}:${retry}`} path={preview.path} text={preview.text ?? ''} omitted={preview.truncated} onQuote={(quote) => requestCodeQuote({ cwd: target.cwd, path: target.path, ...quote })} /> : preview?.kind === 'image' ? <>
					<div className="pd-result-file-preview-zoom"><button type="button" aria-pressed={zoom === null} onClick={() => setZoom(null)}>{t('filePreview.fitToWindow')}</button><button type="button" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>100%</button><button type="button" aria-label={t('filePreview.zoomOut')} disabled={zoom === .25} onClick={() => changeZoom(-.25)}>−</button><output>{zoom === null ? t('filePreview.fit') : `${Math.round(zoom * 100)}%`}</output><button type="button" aria-label={t('filePreview.zoomIn')} disabled={zoom === 4} onClick={() => changeZoom(.25)}>+</button></div>
					{mediaError || !imageSource ? <div className="pd-result-file-preview-state" role="alert"><p>{t('filePreview.imageFailed')}</p><button type="button" onClick={retryPreview}>{t('filePreview.retry')}</button></div> : <div className={`pd-result-file-preview-image${zoom === null ? ' is-fit' : ''}`}><img key={`${targetKey}:${retry}`} src={imageSource} alt={name} style={zoom === null ? undefined : { zoom }} onError={() => setMediaError(true)} /></div>}
				</> : preview?.kind === 'office' && preview.bytesBase64 && preview.officeFormat ?
				<Suspense fallback={<div className="pd-result-file-preview-state" role="status">{t('filePreview.loading')}</div>}><OfficeFilePreview key={`${targetKey}:${retry}`} bytesBase64={preview.bytesBase64} format={preview.officeFormat} onPreviewError={previewFailed} /></Suspense> : preview?.kind === 'pdf' && pdfSource && !mediaError ?
				<iframe className="pd-result-file-preview-pdf" title={`${t('filePreview.pdf')}: ${name}`} src={pdfSource} onError={() => setMediaError(true)} /> : preview?.kind === 'html' && typeof preview.text === 'string' ?
				<div className="pd-result-file-preview-html">
					<p className="pd-result-file-preview-note">{t('filePreview.htmlInteractive')}{preview.truncated ? t('filePreview.htmlTruncated') : null}</p>
					<HtmlFilePreview key={`${targetKey}:${retry}`} title={`${t('filePreview.html')}: ${name}`} html={preview.text} />
				</div> :
				<div className="pd-result-file-preview-state"><Icon name={preview?.kind === 'directory' ? 'folder' : 'file'} width="36" height="36" /><strong>{preview?.kind === 'directory' ? t('filePreview.folder') : t('filePreview.none')}</strong><p>{preview?.kind === 'pdf' ? t('filePreview.pdfFailed') : unavailableReason()}</p><button type="button" disabled={!bridge || busy !== null} onClick={() => void act('open')}>{openLabel}</button></div>}
		</div></ScopedErrorBoundary>
	</dialog>, document.body);
}

/** Stable owner of the preview dialog: links anywhere in the transcript open into this one instance. */
export function ResultFilePreviewDialogRoot({ onOpenHtml }: { onOpenHtml?(target: ResultFileTarget, origin: ResultFileSessionSnapshot): void } = {}) {
	const target = useResultFilePreviewStore(state => state.target);
	const origin = useResultFilePreviewStore(state => state.origin);
	const close = useResultFilePreviewStore(state => state.close);
	const route = useRef(onOpenHtml);
	route.current = onOpenHtml;
	const html = Boolean(onOpenHtml && target && isHtmlResultPath(target.path));
	useEffect(() => {
		if (!target || !origin) return;
		const current = useChatStore.getState();
		if (current.navigationPending || !sameResultFileSession(origin, resultFileSessionSnapshot(current))) { close(); return; }
		if (html) {
			route.current?.(target, origin);
			// Do not clear a newer request created while handling this one.
			if (useResultFilePreviewStore.getState().target === target) close();
		}
	}, [target, origin, html, close]);
	if (!target || html) return null;
	return <ResultFilePreviewDialog target={target} onClose={close} />;
}
