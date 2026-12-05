import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiAttachment, UiToolActivity } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { ImagePreviewDialog, type PreviewImage } from './ImagePreviewDialog';
import { Icon } from './Icons';

type ImageAttachment = Extract<UiAttachment, { kind: 'image' }>;

/** A visible tool row loads one thumbnail; expansion loads the remaining images.
 * The header, detail strip and viewer share requests without carrying image bytes
 * in timeline events. A replaced bridge or conversation gets a fresh cache. */
export function useToolResultImages(activity: UiToolActivity, expanded: boolean) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const sessionPath = useChatStore(s => s.sessionPath);
	const sessionId = useChatStore(s => s.sessionId);
	const images = activity.images ?? [];
	const scope = useMemo(() => ({ bridge, sessionPath, requests: new Map<number, Promise<ImageAttachment>>() }), [bridge, sessionPath, sessionId, activity.id]);
	const [state, setState] = useState({ scope, loaded: {} as Record<number, ImageAttachment>, failed: {} as Record<number, boolean> });
	const [preview, setPreview] = useState<{ scope: typeof scope; index: number; trigger: HTMLElement } | null>(null);
	const [visibleScope, setVisibleScope] = useState<typeof scope | null>(null);
	const thumbnailRef = useRef<HTMLButtonElement>(null);
	const loaded = state.scope === scope ? state.loaded : {};
	const failed = state.scope === scope ? state.failed : {};
	const count = images.length;
	const settled = activity.status !== 'running';
	const loadError = t('chat.tool.imageLoadFailed');

	const load = useMemo(() => (index: number): Promise<ImageAttachment> => {
		const cached = scope.requests.get(index);
		if (cached) return cached;
		const request = Promise.resolve().then(async () => {
			if (!scope.bridge || !scope.sessionPath) throw new Error(loadError);
			const attachment = await scope.bridge.getToolResultImage(scope.sessionPath, activity.id, index);
			if (attachment.kind !== 'image' || !attachment.data) throw new Error(loadError);
			return attachment;
		}).then(attachment => {
			// Viewer retries share this loader, so a successful retry also repairs
			// the row thumbnail. Late results cannot update a replacement scope.
			setState(value => value.scope === scope ? { ...value, loaded: { ...value.loaded, [index]: attachment }, failed: { ...value.failed, [index]: false } } : value);
			return attachment;
		}, error => {
			setState(value => value.scope === scope ? { ...value, failed: { ...value.failed, [index]: true } } : value);
			throw error;
		});
		scope.requests.set(index, request);
		void request.catch(() => { if (scope.requests.get(index) === request) scope.requests.delete(index); });
		return request;
	}, [scope, activity.id, loadError]);

	useEffect(() => {
		const node = thumbnailRef.current;
		if (!node || !count) return;
		if (typeof IntersectionObserver === 'undefined') { setVisibleScope(scope); return; }
		const observer = new IntersectionObserver(entries => {
			if (entries.some(entry => entry.isIntersecting)) { setVisibleScope(scope); observer.disconnect(); }
		});
		observer.observe(node);
		return () => observer.disconnect();
	}, [scope, count]);
	useEffect(() => {
		setPreview(null);
		setState({ scope, loaded: {}, failed: {} });
	}, [scope]);
	useEffect(() => {
		if (visibleScope !== scope || !settled || !scope.bridge || !scope.sessionPath) return;
		for (let index = 0; index < (expanded ? count : Math.min(count, 1)); index++) {
			void load(index).catch(() => {});
		}
	}, [scope, visibleScope, settled, expanded, count, load]);

	if (!count) return { thumbnail: null, gallery: null, dialog: null };
	const previews: PreviewImage[] = images.map((_image, index) => ({
		id: `${sessionId}:${activity.id}:${index}`,
		name: t('chat.tool.imageName', { tool: activity.tool, index: index + 1 }),
		...(loaded[index] && !failed[index] ? { attachment: loaded[index] } : { load: () => load(index) }),
	}));
	const image = (index: number) => {
		const attachment = loaded[index];
		return attachment && !failed[index] ? <img src={`data:${attachment.mimeType};base64,${attachment.data}`} alt={previews[index]!.name} loading="lazy" onError={() => {
			scope.requests.delete(index);
			setState(value => value.scope === scope ? { ...value, failed: { ...value.failed, [index]: true } } : value);
		}} /> : null;
	};
	const disabled = !settled || !bridge || !sessionPath;
	return {
		thumbnail: <button ref={thumbnailRef} type="button" className={'pd-activity-image-preview' + (failed[0] ? ' is-error' : '')} disabled={disabled}
			title={failed[0] ? t('chat.tool.imageLoadFailed') : t('chat.tool.imageCount', { count })}
			aria-label={t('chat.tool.previewImage', { name: previews[0]!.name })}
			onClick={event => setPreview({ scope, index: 0, trigger: event.currentTarget })}>
			{image(0) ?? <Icon name="image" width="18" height="18" />}
			{count > 1 && <span className="pd-activity-image-count">+{count - 1}</span>}
		</button>,
		gallery: <div className="pd-activity-images">{images.map((metadata, index) => <figure className="pd-activity-image" key={index}>
			<button type="button" disabled={disabled} aria-label={t('chat.tool.previewImage', { name: previews[index]!.name })} onClick={event => setPreview({ scope, index, trigger: event.currentTarget })}>
				{image(index) ?? <span className={'pd-activity-image-note' + (failed[index] ? ' is-error' : '')}>{failed[index] ? t('chat.tool.imageLoadFailed') : metadata.mimeType}</span>}
			</button>
		</figure>)}</div>,
		dialog: preview?.scope === scope && <ImagePreviewDialog images={previews} initialIndex={preview.index} returnFocus={preview.trigger} onClose={() => setPreview(null)} />,
	};
}
