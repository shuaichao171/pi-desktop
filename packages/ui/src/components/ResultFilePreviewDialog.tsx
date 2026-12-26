import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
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
import { ConversationMarkdown } from './ConversationMarkdown';
import { previewWorkspacePath } from '../filePreviewBase';
import { preferredEditorId } from '../editorPreference';
import { ImagePreviewDialog } from './ImagePreviewDialog';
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

export function ResultFilePreviewDialog({ target, resolvedPath, onResolved, onClose, embedded = false, active = true, locationKey, headerActions }: { target: ResultFileTarget; resolvedPath?: string; onResolved?(target: ResultFileTarget, path: string): void; onClose(): void; embedded?: boolean; active?: boolean; locationKey?: string | number; headerActions?: ReactNode }) {
	const { t, locale } = useT();
	const bridge = useChatStore(state => state.bridge);
	const cwd = useChatStore(state => state.cwd);
	const titleId = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const closeButton = useRef<HTMLButtonElement>(null);
	const imageElement = useRef<HTMLImageElement>(null);
	const moreActions = useRef<HTMLDetailsElement>(null);
	const mounted = useRef(false);
	const closed = useRef(false);
	const activeRef = useRef(active);
	activeRef.current = active;
	const request = useRef(0);
	const actionLock = useRef<symbol | null>(null);
	const automaticRevealRequest = useRef<number | null>(null);
	const closeCallback = useRef(onClose);
	closeCallback.current = onClose;
	const origin = useRef(resultFileSessionSnapshot(useChatStore.getState()));
	const [retry, setRetry] = useState(0);
	const [result, setResult] = useState<{ key: string; requestId: number; preview: ResultFilePreview } | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [busy, setBusy] = useState<'open' | 'reveal' | 'editor' | null>(null);
	const [topLine, setTopLine] = useState(1);
	const [zoom, setZoom] = useState<number | 'width' | null>(() => embedded ? 'width' : null);
	const [fullImage, setFullImage] = useState<{ key: string; source: string; trigger: HTMLElement } | null>(null);
	const [mediaError, setMediaError] = useState(false);
	const [mode, setMode] = useState<'preview' | 'source'>(target.line ? 'source' : 'preview');
	const [sourceVisitedKey, setSourceVisitedKey] = useState<string | null>(null);
	const previewFailed = useCallback(() => setMediaError(true), []);
	// Navigation within the same file must not refetch it or reset its reader.
	const readKey = JSON.stringify([target.cwd, target.path, target.candidates, target.presented]);
	const resolvedRead = useRef<{ key: string; path: string } | null>(null);
	const resolveCallback = useRef(onResolved);
	resolveCallback.current = onResolved;
	const targetKey = JSON.stringify([target.cwd, target.path, target.line, target.column]);
	const preview = result?.key === readKey ? result.preview : null;
	// Reads and actions share the binding even while a refresh is pending or failed.
	const boundPath = resolvedPath ?? (resolvedRead.current?.key === readKey ? resolvedRead.current.path : undefined);
	const resolvedTarget = boundPath ? { ...target, path: boundPath, candidates: undefined } : target;
	const name = preview?.name ?? fileName(target.path);
	const loading = !preview && !loadError;
	const imageSource = preview?.kind === 'image' && /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon|avif);base64,/i.test(preview.dataUrl ?? '') ? preview.dataUrl : undefined;
	const pdfSource = preview?.kind === 'pdf' && /^data:application\/pdf;base64,/i.test(preview.dataUrl ?? '') ? preview.dataUrl : undefined;
	const markdown = preview?.kind === 'text' && /\.(?:md|markdown|mdx)$/i.test(preview.path);
	const canToggleMode = markdown || preview?.kind === 'html';
	const sourceView = !canToggleMode || mode === 'source';
	useEffect(() => { setMode(target.line ? 'source' : 'preview'); }, [readKey]);
	useEffect(() => { if (target.line) setMode('source'); }, [target.line, target.column, locationKey]);
	useEffect(() => { if (preview && sourceView) setSourceVisitedKey(readKey); }, [preview?.kind, sourceView, readKey]);
	useEffect(() => { setFullImage(null); }, [bridge, readKey, active, retry]);

	function sameContext() {
		const current = resultFileSessionSnapshot(useChatStore.getState());
		// A workbench tab belongs to its workspace, not to a particular chat.
		if (embedded) return current.bridge === bridge && current.cwd === target.cwd;
		// The first settle of a new conversation assigns its session file path; that
		// upgrade is the same session, so an open preview survives the completion
		// resync instead of vanishing under the click that opened it.
		return sameResultFileSession(origin.current, current);
	}
	function isCurrentContext() { return mounted.current && !closed.current && sameContext(); }
	function close() {
		if (closed.current || !activeRef.current) return;
		closed.current = true;
		request.current++;
		dialog.current?.close();
		closeCallback.current();
	}

	useEffect(() => {
		mounted.current = true;
		closed.current = false;
		const node = dialog.current;
		const returnFocus = !embedded && document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (!embedded) { node?.showModal(); closeButton.current?.focus({ preventScroll: true }); }
		let environment = resultFileSessionSnapshot(useChatStore.getState());
		const unsubscribe = useChatStore.subscribe(() => {
			if (!embedded) { if (!isCurrentContext()) close(); return; }
			const next = resultFileSessionSnapshot(useChatStore.getState());
			if (next.bridge !== environment.bridge || next.cwd !== environment.cwd) {
				// Invalidate synchronously, before effects from a new environment run.
				request.current++; actionLock.current = null;
				setResult(null); setBusy(null); setActionError(null);
			}
			environment = next;
		});
		return () => {
			unsubscribe();
			const restoreFocus = !embedded && sameContext();
			mounted.current = false;
			request.current++;
			node?.close();
			// A session change may remove the original link while the dialog is open.
			if (restoreFocus && returnFocus?.isConnected && !returnFocus.closest('[inert]')) returnFocus.focus({ preventScroll: true });
		};
	}, [embedded]);

	useEffect(() => {
		const currentRequest = ++request.current;
		setResult(null); setLoadError(null); setActionError(null); setZoom(embedded ? 'width' : null); setMediaError(false);
		actionLock.current = null; setBusy(null);
		if (!bridge) {
			setLoadError(t('filePreview.serviceNotReady'));
			return;
		}
		if (!sameContext()) return;
		const current = () => isCurrentContext() && request.current === currentRequest;
		// Binding the successful read must not reload the reader. Refreshes and remounts
		// use that absolute path without allowing old fallback candidates to replace it.
		void bridge.previewResultFile(resolvedTarget).then(value => {
			if (!current()) return;
			resolvedRead.current = { key: readKey, path: value.path };
			setResult({ key: readKey, requestId: currentRequest, preview: value });
			resolveCallback.current?.(target, value.path);
		}).catch((cause: unknown) => { if (current()) setLoadError(errorMessage(cause)); });
		return () => { if (request.current === currentRequest) request.current++; };
	}, [bridge, cwd, readKey, retry]);

	useEffect(() => {
		if (!active || !bridge || !preview?.systemOpenBlocked || result?.requestId !== request.current || !isCurrentContext() || actionLock.current) return;
		const unavailable = mediaError || preview.kind === 'unsupported' || preview.kind === 'directory'
			|| (preview.kind === 'image' && !imageSource)
			|| (preview.kind === 'pdf' && !pdfSource);
		const currentRequest = request.current;
		if (!unavailable || automaticRevealRequest.current === currentRequest) return;
		automaticRevealRequest.current = currentRequest;
		const action = Symbol('reveal');
		actionLock.current = action; setBusy('reveal'); setActionError(null);
		// Use the resolved path: a relative mention may have matched a fallback
		// outside the workspace. Never try the blocked system file association.
		void bridge.revealResultFile(resolvedTarget).then(() => {
			if (activeRef.current && isCurrentContext() && request.current === currentRequest) close();
		}).catch((cause: unknown) => {
			if (isCurrentContext() && request.current === currentRequest) setActionError(errorMessage(cause));
		}).finally(() => {
			if (actionLock.current === action) { actionLock.current = null; if (isCurrentContext()) setBusy(null); }
		});
	}, [active, bridge, result, mediaError, busy]);

	async function act(action: 'open' | 'reveal' | 'editor') {
		if (!activeRef.current || !bridge || actionLock.current || !isCurrentContext()) return;
		const currentRequest = request.current;
		const token = Symbol(action);
		actionLock.current = token; setBusy(action); setActionError(null);
		if (action === 'reveal') automaticRevealRequest.current = currentRequest;
		try {
			if (action === 'editor') {
				const path = previewWorkspacePath(target.cwd, resolvedTarget.path);
				if (path) await bridge.openWorkspacePathInEditor(path, topLine, undefined, preferredEditorId(), target.cwd);
			} else await (action === 'open' ? bridge.openResultFile(resolvedTarget) : bridge.revealResultFile(resolvedTarget));
		} catch (cause) {
			if (isCurrentContext() && request.current === currentRequest) setActionError(errorMessage(cause));
		} finally {
			if (actionLock.current === token) { actionLock.current = null; if (isCurrentContext()) setBusy(null); }
		}
	}
	const changeZoom = (delta: number) => setZoom(value => {
		const image = imageElement.current;
		const displayed = image?.naturalWidth ? image.getBoundingClientRect().width / image.naturalWidth : 1;
		// Continue from the displayed fit scale, rather than jumping from a small
		// fitted screenshot directly to 125% of its native width.
		return Math.min(4, Math.max(.05, Math.round(((typeof value === 'number' ? value : displayed) + delta) * 100) / 100));
	});
	function openFullImage(trigger: HTMLElement) {
		if (embedded && activeRef.current && imageSource && isCurrentContext()) setFullImage({ key: readKey, source: imageSource, trigger });
	}
	const retryPreview = () => setRetry(value => value + 1);
	const openLabel = preview?.kind === 'directory' ? t('filePreview.openFolder') : t('filePreview.openFile');
	function unavailableReason(): string {
		if (preview?.kind === 'directory') return t('filePreview.folderHint');
		if (preview?.reason === 'too-large') return t('filePreview.tooLarge');
		return t('filePreview.unsupported');
	}

	function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
		if (!active) return;
		if (!embedded) event.stopPropagation();
		if (preview?.kind !== 'image' || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key === '+' || event.key === '=') { event.preventDefault(); changeZoom(.25); }
		if (event.key === '-') { event.preventDefault(); changeZoom(-.25); }
		if (event.key === '0') setZoom(null);
		if (event.key === '1') setZoom(1);
	}
	const sourceReader = preview && <WorkbenchTextView key={`${readKey}:${retry}`} active={active && sourceView} path={preview.path} text={preview.text ?? ''} omitted={preview.truncated} initialLine={target.line} initialColumn={target.column} locationKey={locationKey ?? targetKey} onTopLineChange={setTopLine} onQuote={(quote) => { if (activeRef.current && isCurrentContext()) requestCodeQuote({ cwd: target.cwd, path: preview.path, ...quote }); }} />;
	const content = <>
		{!embedded && <header className="pd-result-file-preview-header">
			<Icon name={preview?.kind === 'directory' ? 'folder' : 'file'} width="20" height="20" />
			<div className="pd-result-file-preview-heading"><h2 id={titleId}>{name}</h2><p>{preview?.path ?? target.path}{target.line ? `:${target.line}${target.column ? `:${target.column}` : ''}` : ''}</p></div>
			{!embedded && <button ref={closeButton} type="button" className="pd-result-file-preview-close" aria-label={t('filePreview.close')} onClick={close}><Icon name="close" width="18" height="18" /></button>}
		</header>}
		<div className="pd-result-file-preview-actions">
			{embedded && <span id={titleId} className="pd-result-file-preview-path" title={preview?.path ?? target.path}>{preview?.path ?? target.path}{target.line ? `:${target.line}${target.column ? `:${target.column}` : ''}` : ''}</span>}
			{canToggleMode && <div className="pd-result-file-preview-mode" role="group" aria-label={t('filePreview.viewMode')}>
				<button type="button" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>{t('filePreview.rendered')}</button>
				<button type="button" aria-pressed={mode === 'source'} onClick={() => setMode('source')}>{t('filePreview.source')}</button>
			</div>}
			{!embedded && <span>{preview && preview.kind !== 'directory' ? fileSize(preview.size, locale) : t('filePreview.title')}</span>}
			{headerActions}
			<button type="button" className="pd-result-file-preview-refresh" disabled={!bridge || loading || busy !== null} title={t('filePreview.refresh')} aria-label={t('filePreview.refresh')} onClick={retryPreview}><Icon name="refresh" width="14" height="14" /></button>
			{embedded ? <details ref={moreActions} className="pd-result-file-preview-more" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }} onKeyDown={event => { if (event.key === 'Escape' && event.currentTarget.open) { event.preventDefault(); event.stopPropagation(); event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}>
				<summary aria-label={t('filePreview.moreActions')} title={t('filePreview.moreActions')}><Icon name="more" width="15" height="15" /></summary>
				<div className="pd-result-file-preview-more-content">
					{preview && preview.kind !== 'directory' && <span>{fileSize(preview.size, locale)}</span>}
					{preview && previewWorkspacePath(target.cwd, preview.path) && bridge?.openWorkspacePathInEditor && <button type="button" disabled={busy !== null} onClick={() => { if (moreActions.current) moreActions.current.open = false; void act('editor'); }}><Icon name="code" width="14" height="14" />{t('workbench.openInEditor')}</button>}
					<button type="button" className="pd-result-file-preview-open" disabled={!bridge || busy !== null} onClick={() => { if (moreActions.current) moreActions.current.open = false; void act('open'); }}><Icon name="arrowUp" width="14" height="14" />{busy === 'open' ? t('filePreview.opening') : openLabel}</button>
					<button type="button" className="pd-result-file-preview-reveal" disabled={!bridge || busy !== null} onClick={() => { if (moreActions.current) moreActions.current.open = false; void act('reveal'); }}><Icon name="folder" width="14" height="14" />{busy === 'reveal' ? t('filePreview.opening') : t('filePreview.reveal')}</button>
				</div>
			</details> : <>
			<button type="button" className="pd-result-file-preview-open" disabled={!bridge || busy !== null} onClick={() => void act('open')}><Icon name="arrowUp" width="14" height="14" />{busy === 'open' ? t('filePreview.opening') : openLabel}</button>
			<button type="button" className="pd-result-file-preview-reveal" disabled={!bridge || busy !== null} onClick={() => void act('reveal')}><Icon name="folder" width="14" height="14" />{busy === 'reveal' ? t('filePreview.opening') : t('filePreview.reveal')}</button>
			</>}
		</div>
		{actionError && <p className="pd-result-file-preview-error" role="alert">{actionError}</p>}
		<ScopedErrorBoundary scope="preview" resetKeys={[readKey, retry, mode]} onError={previewFailed} onReset={retryPreview}><div className={`pd-result-file-preview-body${preview ? ` is-${preview.kind}` : ''}${markdown && sourceView ? ' is-markdown' : ''}`} aria-busy={loading}>
			{loadError ? <div className="pd-result-file-preview-state" role="alert"><Icon name="file" width="32" height="32" /><strong>{t('filePreview.failed')}</strong><p>{loadError}</p><button type="button" onClick={retryPreview}>{t('filePreview.retry')}</button></div> : loading ?
				<div className="pd-result-file-preview-state" role="status"><p>{t('filePreview.loading')}</p></div> : markdown ? <>
					<div className="pd-result-file-preview-view is-rendered" hidden={sourceView}>
						{preview?.truncated && <p className="pd-result-file-preview-note" role="status">{t('textView.truncated')}</p>}
						<article className="pd-result-file-preview-markdown pd-markdown" tabIndex={0} aria-label={name}><ConversationMarkdown key={result?.requestId} baseFilePath={preview?.path}>{preview?.text ?? ''}</ConversationMarkdown></article>
					</div>
					<div className="pd-result-file-preview-view is-source" hidden={!sourceView}>{(sourceView || sourceVisitedKey === readKey) && sourceReader}</div>
				</> : preview?.kind === 'text' || preview?.kind === 'html' && sourceView ?
				sourceReader : preview?.kind === 'image' ? <>
					<div className="pd-result-file-preview-zoom"><button type="button" aria-pressed={zoom === 'width'} onClick={() => setZoom('width')}>{t('filePreview.fitToWidth')}</button><button type="button" aria-pressed={zoom === null} onClick={() => setZoom(null)}>{t('filePreview.fitToWindow')}</button><button type="button" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>100%</button><button type="button" aria-label={t('filePreview.zoomOut')} disabled={zoom === .05} onClick={() => changeZoom(-.25)}>−</button><output>{zoom === null ? t('filePreview.fit') : zoom === 'width' ? t('filePreview.fitWidth') : `${Math.round(zoom * 100)}%`}</output><button type="button" aria-label={t('filePreview.zoomIn')} disabled={zoom === 4} onClick={() => changeZoom(.25)}>+</button>{embedded && <button type="button" className="pd-result-file-preview-full-image" disabled={!imageSource || mediaError} onClick={event => openFullImage(event.currentTarget)}><Icon name="expandCorners" width="14" height="14" />{t('filePreview.viewImage')}</button>}</div>
					{mediaError || !imageSource ? <div className="pd-result-file-preview-state" role="alert"><p>{t('filePreview.imageFailed')}</p><button type="button" onClick={retryPreview}>{t('filePreview.retry')}</button></div> : <div className={`pd-result-file-preview-image${zoom === null ? ' is-fit' : zoom === 'width' ? ' is-width' : ''}`}><img ref={imageElement} key={`${targetKey}:${retry}`} src={imageSource} alt={name} style={typeof zoom === 'number' ? { zoom } : undefined} role={embedded ? 'button' : undefined} tabIndex={embedded ? 0 : undefined} title={embedded ? t('filePreview.viewImage') : undefined} aria-label={embedded ? `${t('filePreview.viewImage')}: ${name}` : undefined} onClick={embedded ? event => openFullImage(event.currentTarget) : undefined} onKeyDown={embedded ? event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); openFullImage(event.currentTarget); } } : undefined} onError={() => setMediaError(true)} /></div>}
				</> : preview?.kind === 'office' && preview.bytesBase64 && preview.officeFormat ?
				<Suspense fallback={<div className="pd-result-file-preview-state" role="status">{t('filePreview.loading')}</div>}><OfficeFilePreview key={`${targetKey}:${retry}`} bytesBase64={preview.bytesBase64} format={preview.officeFormat} onPreviewError={previewFailed} /></Suspense> : preview?.kind === 'pdf' && pdfSource && !mediaError ?
				<iframe className="pd-result-file-preview-pdf" title={`${t('filePreview.pdf')}: ${name}`} src={pdfSource} onError={() => setMediaError(true)} /> : preview?.kind === 'html' && typeof preview.text === 'string' ?
				<div className="pd-result-file-preview-html">
					<p className="pd-result-file-preview-note">{t('filePreview.htmlInteractive')}{preview.truncated ? t('filePreview.htmlTruncated') : null}</p>
					<HtmlFilePreview key={`${targetKey}:${retry}`} title={`${t('filePreview.html')}: ${name}`} html={preview.text} />
				</div> :
				<div className="pd-result-file-preview-state"><Icon name={preview?.kind === 'directory' ? 'folder' : 'file'} width="36" height="36" /><strong>{preview?.kind === 'directory' ? t('filePreview.folder') : t('filePreview.none')}</strong><p>{preview?.kind === 'pdf' ? t('filePreview.pdfFailed') : unavailableReason()}</p><button type="button" disabled={!bridge || busy !== null} onClick={() => void act('open')}>{openLabel}</button></div>}
		</div></ScopedErrorBoundary>
		{embedded && active && imageSource && fullImage?.key === readKey && fullImage.source === imageSource && <ImagePreviewDialog images={[{ id: readKey, name, attachment: { kind: 'image', name, mimeType: imageSource.slice(5, imageSource.indexOf(';')), data: imageSource.slice(imageSource.indexOf(',') + 1) } }]} initialIndex={0} returnFocus={fullImage.trigger} onClose={() => setFullImage(null)} />}
	</>;
	if (embedded) return <section className="pd-result-file-preview is-embedded" aria-labelledby={titleId} onKeyDown={handleKeyDown}>{content}</section>;
	return createPortal(<dialog ref={dialog} className="pd-result-file-preview" role="dialog" aria-modal="true" aria-labelledby={titleId}
		onCancel={event => { event.preventDefault(); close(); }}
		onClick={event => {
			if (event.target !== event.currentTarget) return;
			const bounds = event.currentTarget.getBoundingClientRect();
			if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
		}}
		onKeyDown={handleKeyDown}>{content}</dialog>, document.body);
}

/** Stable owner of the preview dialog: links anywhere in the transcript open into this one instance. */
export function ResultFilePreviewDialogRoot({ onOpenHtml, onOpenFile }: { onOpenHtml?(target: ResultFileTarget, origin: ResultFileSessionSnapshot): void; onOpenFile?(target: ResultFileTarget, origin: ResultFileSessionSnapshot): void } = {}) {
	const target = useResultFilePreviewStore(state => state.target);
	const origin = useResultFilePreviewStore(state => state.origin);
	const close = useResultFilePreviewStore(state => state.close);
	// HTML source locations use the file reader; plain HTML links keep their interactive surface.
	const handler = onOpenHtml && target && isHtmlResultPath(target.path) && !target.line ? onOpenHtml : onOpenFile;
	const route = useRef(handler);
	route.current = handler;
	const routed = Boolean(handler);
	useEffect(() => {
		if (!target || !origin) return;
		const current = useChatStore.getState();
		if (current.navigationPending || !sameResultFileSession(origin, resultFileSessionSnapshot(current))) { close(); return; }
		if (routed) {
			route.current?.(target, origin);
			// Do not clear a newer request created while handling this one.
			if (useResultFilePreviewStore.getState().target === target) close();
		}
	}, [target, origin, routed, close]);
	if (!target || routed) return null;
	return <ResultFilePreviewDialog target={target} onClose={close} />;
}
