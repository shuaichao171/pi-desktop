import { createContext, useContext, useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import type { ResultFilesBridge } from '@pidesktop/shared';
import { useT } from '../i18n';
import { parseResultFileReference } from '../resultFileReferences';
import { useChatStore } from '../store';
import { ImagePreviewDialog } from './ImagePreviewDialog';
import { Icon } from './Icons';
import { ResultFileLink } from './ResultFileLink';
import { FilePreviewBaseContext } from './FilePreviewBaseContext';
import { resolvePreviewReference } from '../filePreviewBase';

type ImageProps = ComponentPropsWithoutRef<'img'> & { node?: unknown };
type LoadedImage = { mimeType: string; data: string };

const INLINE_IMAGE = /^data:(image\/(?:png|jpeg|gif|webp|bmp|avif));base64,([A-Za-z0-9+/=]+)$/i;
type ImageCache = WeakMap<ResultFilesBridge, Map<string, Promise<LoadedImage | null>>>;
/** Streaming replies share reads. File previews provide their own cache for each document read. */
export const MarkdownImageCacheContext = createContext<ImageCache>(new WeakMap());

export function classifyMarkdownImage(src: string | undefined): 'remote' | 'inline' | 'local' | 'none' {
	if (!src) return 'none';
	if (/^https?:\/\//i.test(src)) return 'remote';
	if (INLINE_IMAGE.test(src)) return 'inline';
	return parseResultFileReference(src) ? 'local' : 'none';
}

function loadWorkspaceImage(workspaceImages: ImageCache, bridge: ResultFilesBridge, cwd: string, path: string, refresh: boolean): Promise<LoadedImage | null> {
	const key = `${cwd}\n${path}`;
	let cache = workspaceImages.get(bridge);
	if (!cache) { cache = new Map(); workspaceImages.set(bridge, cache); }
	if (refresh) cache.delete(key);
	let pending = cache.get(key);
	if (!pending) {
		pending = bridge.previewResultFile({ cwd, path }).then((preview) => {
			const match = preview.kind === 'image' ? INLINE_IMAGE.exec(preview.dataUrl ?? '') : null;
			return match ? { mimeType: match[1]!, data: match[2]! } : null;
		});
		cache.set(key, pending);
		const evict = () => { if (cache.get(key) === pending) cache.delete(key); };
		void pending.then((image) => { if (!image) evict(); }, evict);
		if (cache.size > 64) cache.delete(cache.keys().next().value!);
	}
	return pending;
}

/**
 * Markdown images (ZCode markdown-image): remote images never load inside the
 * app (the renderer CSP blocks them) and render as an external link card;
 * inline data images and workspace image files display with a click-to-zoom
 * viewer. Local failures keep a file link and retry action; unsafe destinations
 * fall back to inert alt text.
 */
export function MarkdownImage(props: ImageProps) {
	const cwd = useChatStore((state) => state.cwd);
	const baseFilePath = useContext(FilePreviewBaseContext);
	const src = props.src ? resolvePreviewReference(props.src, baseFilePath) : props.src;
	// A changed destination must never keep the previous thumbnail or zoom dialog.
	return <MarkdownImageContent key={JSON.stringify([cwd, src])} {...props} src={src} cwd={cwd} />;
}

function MarkdownImageContent({ node: _node, src, alt, title, cwd }: ImageProps & { cwd: string }) {
	const { t } = useT();
	const workspaceImages = useContext(MarkdownImageCacheContext);
	const bridge = useChatStore((state) => state.bridge);
	const kind = classifyMarkdownImage(src);
	const label = alt?.trim() || title?.trim() || '';
	const reference = kind === 'local' && src ? parseResultFileReference(src) : null;
	const inline = kind === 'inline' && src ? INLINE_IMAGE.exec(src) : null;
	const [loaded, setLoaded] = useState<LoadedImage | null | undefined>(inline ? { mimeType: inline[1]!, data: inline[2]! } : undefined);
	const [preview, setPreview] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [retry, setRetry] = useState(0);
	const trigger = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (kind !== 'local' || !reference) return;
		let current = true;
		setLoaded(undefined);
		setError(null);
		if (!bridge || !cwd) { setLoaded(null); return; }
		void loadWorkspaceImage(workspaceImages, bridge, cwd, reference.path, retry > 0).then((image) => { if (current) setLoaded(image); }).catch((cause: unknown) => {
			if (current) { setLoaded(null); setError(cause instanceof Error ? cause.message : String(cause)); }
		});
		return () => { current = false; };
	}, [workspaceImages, kind, reference?.path, cwd, bridge, retry]);

	if (kind === 'remote' && src) {
		let host = '';
		try { host = new URL(src).host; } catch { /* malformed URLs still show the alt text */ }
		return <a className="pd-md-image-link" href={src} title={t('chat.image.externalHint')}><Icon name="image" width="14" height="14" /><span>{label || t('chat.image.external')}</span>{host && <small>{host}</small>}</a>;
	}
	if (kind === 'none') return label ? <span className="pd-md-image-alt">[{label}]</span> : null;
	if (loaded === undefined) return <span className="pd-md-image-alt" role="status">{t('chat.image.loading')}</span>;
	if (loaded === null || error) return <span className="pd-md-image-error" role="alert">
		<Icon name="image" width="16" height="16" />
		<span className="pd-md-image-error-copy">{reference && src ? <ResultFileLink href={src}>{label || reference.path}</ResultFileLink> : <strong>{label}</strong>}<span>{t('chat.image.unavailable')}</span>{error && <small>{error}</small>}</span>
		{kind === 'local' && <button type="button" disabled={!bridge || !cwd} onClick={() => { setLoaded(undefined); setError(null); setRetry((value) => value + 1); }}>{t('filePreview.retry')}</button>}
	</span>;
	const name = label || reference?.path.split(/[\\/]/).pop() || 'image';
	return <>
		<button ref={trigger} type="button" className="pd-md-image" onClick={() => setPreview(true)} aria-label={name}><img src={`data:${loaded.mimeType};base64,${loaded.data}`} alt={label} onError={() => {
			if (bridge && reference) workspaceImages.get(bridge)?.delete(`${cwd}\n${reference.path}`);
			setError(t('chat.image.decodeFailed'));
		}} /></button>
		{preview && <ImagePreviewDialog images={[{ id: src ?? name, name, attachment: { kind: 'image', name, mimeType: loaded.mimeType, data: loaded.data } }]} initialIndex={0} returnFocus={trigger.current} onClose={() => setPreview(false)} />}
	</>;
}
