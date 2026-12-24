import { useEffect, useMemo, useRef, useState } from 'react';
import type { UiAttachment, UiToolActivity } from '@pidesktop/shared';
import { useT } from '../i18n';
import { useChatStore } from '../store';
import { ToolImageCache, ToolImageCacheBusyError, ToolImageCacheCancelledError } from '../toolImageCache';
import { ImagePreviewDialog, type PreviewImage } from './ImagePreviewDialog';
import { Icon } from './Icons';

type ImageAttachment = Extract<UiAttachment, { kind: 'image' }>;

let thumbnailCache = new ToolImageCache();
// Store ownership outlives virtual rows. Also release it when navigating to a
// conversation with no image rows, or when disconnecting the bridge.
useChatStore.subscribe((state, previous) => {
	if (state.bridge !== previous.bridge || state.sessionPath !== previous.sessionPath || state.sessionId !== previous.sessionId) {
		thumbnailCache.dispose();
		thumbnailCache = new ToolImageCache();
	}
});

/** Rows and expanded strips only fetch bounded thumbnails. Original bytes are
 * loaded by the viewer on demand and released when it closes. */
export function useToolResultImages(activity: UiToolActivity, expanded: boolean) {
	const { t } = useT();
	const bridge = useChatStore(s => s.bridge);
	const sessionPath = useChatStore(s => s.sessionPath);
	const sessionId = useChatStore(s => s.sessionId);
	const images = activity.images ?? [];
	// A call id may be reused in one session. Keep the same cache key across
	// virtual remounts, but discard the row state when its result changes.
	const { id, order, endedAt } = activity;
	const scope = useMemo(() => ({
		bridge, sessionPath, cache: thumbnailCache, active: true,
		key: (index: number) => JSON.stringify([id, order, endedAt, index]),
		requested: new Set<string>(), retries: new Map<number, ReturnType<typeof setTimeout>>(),
	}), [bridge, sessionPath, sessionId, id, order, endedAt]);
	const [state, setState] = useState({ scope, loaded: {} as Record<number, ImageAttachment>, failed: {} as Record<number, boolean> });
	const [preview, setPreview] = useState<{ scope: typeof scope; index: number; trigger: HTMLElement } | null>(null);
	const [visibleScope, setVisibleScope] = useState<typeof scope | null>(null);
	const thumbnailRef = useRef<HTMLButtonElement>(null);
	const loaded = state.scope === scope ? state.loaded : {};
	const failed = state.scope === scope ? state.failed : {};
	const count = images.length;
	const settled = activity.status !== 'running';
	const loadError = t('chat.tool.imageLoadFailed');

	const load = useMemo(() => function load(index: number): Promise<ImageAttachment> {
		clearTimeout(scope.retries.get(index));
		scope.retries.delete(index);
		const key = scope.key(index);
		scope.requested.add(key);
		return scope.cache.load(key, async () => {
			if (!scope.bridge || !scope.sessionPath) throw new Error(loadError);
			return scope.bridge.getToolResultThumbnail(scope.sessionPath, activity.id, index);
		}).then(attachment => {
			setState(value => value.scope === scope ? { ...value, loaded: { ...value.loaded, [index]: attachment }, failed: { ...value.failed, [index]: false } } : value);
			return attachment;
		}, error => {
			// The row left the screen before this read got a slot; nothing to show or retry.
			if (error instanceof ToolImageCacheCancelledError) throw error;
			// Fast scrolling can briefly fill the bounded queue. Keep a mounted
			// row loading and retry after capacity is freed, rather than showing
			// a permanent decode error. Unmounted rows do not schedule more work.
			if (error instanceof ToolImageCacheBusyError) {
				if (scope.active && !scope.retries.has(index)) scope.retries.set(index, setTimeout(() => {
					scope.retries.delete(index);
					if (scope.active) void load(index).catch(() => {});
				}, 250));
				throw error;
			}
			setState(value => value.scope === scope ? { ...value, failed: { ...value.failed, [index]: true } } : value);
			throw error;
		});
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
		scope.active = true;
		setPreview(null);
		setState({ scope, loaded: {}, failed: {} });
		return () => {
			scope.active = false;
			for (const timer of scope.retries.values()) clearTimeout(timer);
			scope.retries.clear();
			// Virtual rows unmount once they scroll out of the list. Drop their
			// thumbnails from the bounded queue so on-screen rows never wait behind
			// work nobody is looking at; reads already in flight still land in the
			// cache for when the row comes back.
			for (const key of scope.requested) scope.cache.cancel(key);
			scope.requested.clear();
		};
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
		load: async () => {
			if (!scope.bridge || !scope.sessionPath) throw new Error(loadError);
			const original = await scope.bridge.getToolResultImage(scope.sessionPath, activity.id, index);
			// Retrying the viewer can also repair a transient thumbnail failure,
			// without ever placing original bytes in the list or its cache.
			if (failed[index]) void load(index).catch(() => {});
			return original;
		},
	}));
	const image = (index: number) => {
		const attachment = loaded[index];
		return attachment && !failed[index] ? <img src={`data:${attachment.mimeType};base64,${attachment.data}`} alt={previews[index]!.name} loading="lazy" onError={() => {
			scope.cache.delete(scope.key(index));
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
