import { useEffect, useRef, useState } from 'react';
import type { ResultFilePreview, ResultFileTarget } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { HtmlFilePreview } from './HtmlFilePreview';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import './workbenchHtmlPreview.css';

/** Each visited HTML tab owns its iframe, including animation and form state. */
export function WorkbenchHtmlPreview({ target }: { target: ResultFileTarget }) {
	const { t } = useT();
	const bridge = useChatStore(state => state.bridge);
	const cwd = useChatStore(state => state.cwd);
	const [revision, setRevision] = useState(0);
	const [preview, setPreview] = useState<ResultFilePreview | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const generation = useRef(0);
	const targetKey = JSON.stringify(target);
	useEffect(() => {
		const request = ++generation.current;
		setPreview(null); setError(null); setActionError(null); setBusy(false);
		const current = () => generation.current === request && useChatStore.getState().bridge === bridge && useChatStore.getState().cwd === target.cwd;
		if (!bridge || cwd !== target.cwd) {
			setError(t('filePreview.serviceNotReady'));
			return;
		}
		void bridge.previewResultFile(target).then(result => {
			if (!current()) return;
			if (result.kind !== 'html' || typeof result.text !== 'string') setError(t('filePreview.unsupported'));
			else setPreview(result);
		}, cause => { if (current()) setError(cause instanceof Error ? cause.message : String(cause)); });
		return () => { generation.current++; };
	}, [bridge, cwd, targetKey, revision]);

	async function act(action: 'open' | 'reveal') {
		if (!bridge || busy || cwd !== target.cwd) return;
		const request = generation.current;
		const resolved = preview ? { ...target, path: preview.path, candidates: undefined } : target;
		setBusy(true); setActionError(null);
		try { await (action === 'open' ? bridge.openResultFile(resolved) : bridge.revealResultFile(resolved)); }
		catch (cause) { if (generation.current === request) setActionError(cause instanceof Error ? cause.message : String(cause)); }
		finally { if (generation.current === request) setBusy(false); }
	}
	const name = preview?.name ?? target.path.split(/[\\/]/).at(-1) ?? target.path;
	return <section className="pd-workbench-html" aria-label={`${t('filePreview.html')}: ${name}`} aria-busy={!preview && !error}>
		<div className="pd-workbench-html-toolbar">
			<span className="pd-workbench-html-path" title={preview?.path ?? target.path}>{name}</span>
			<HoverTooltip title={t('workbenchTabs.webReload')}><button type="button" className="pd-icon-button" aria-label={t('workbenchTabs.webReload')} onClick={() => setRevision(value => value + 1)}><Icon name="refresh" width="15" height="15" /></button></HoverTooltip>
			<HoverTooltip title={t('filePreview.reveal')}><button type="button" className="pd-icon-button" disabled={!bridge || busy} aria-label={t('filePreview.reveal')} onClick={() => void act('reveal')}><Icon name="folder" width="15" height="15" /></button></HoverTooltip>
			<HoverTooltip title={t('resultFile.openDefault')}><button type="button" className="pd-icon-button" disabled={!bridge || busy} aria-label={t('resultFile.openDefault')} onClick={() => void act('open')}><Icon name="externalLink" width="15" height="15" /></button></HoverTooltip>
		</div>
		{actionError && <p className="pd-workbench-html-error" role="alert">{actionError}</p>}
		{error ? <div className="pd-workbench-html-state" role="alert"><strong>{t('filePreview.failed')}</strong><p>{error}</p><button type="button" className="pd-btn" onClick={() => setRevision(value => value + 1)}>{t('filePreview.retry')}</button></div>
			: !preview ? <div className="pd-workbench-html-state" role="status">{t('filePreview.loading')}</div>
				: <>
					{preview.truncated && <p className="pd-workbench-html-note">{t('filePreview.htmlTruncated')}</p>}
					<HtmlFilePreview key={`${targetKey}:${revision}`} html={preview.text!} title={`${t('filePreview.html')}: ${name}`} />
				</>}
	</section>;
}
