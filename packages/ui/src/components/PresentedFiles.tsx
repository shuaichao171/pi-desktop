import { useState } from 'react';
import type { UiPresentedFile, UiToolActivity } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { useResultFilePreviewStore } from '../resultFilePreviewStore';
import { resultFileSessionSnapshot, sameResultFileSession } from '../resultFileContext';
import { runWithFeedback } from '../operationFeedback';
import { Icon } from './Icons';

/** Steering may split one run into several visible turns. Only the last renders its files. */
export function presentedFilesByRun(activities: readonly UiToolActivity[]) {
	const runs = new Map<string, Map<string, UiPresentedFile>>();
	for (const activity of activities) {
		if (!activity.runId || activity.tool !== 'present' || activity.status !== 'done' || !activity.presentedFiles?.length) continue;
		const files = runs.get(activity.runId) ?? new Map<string, UiPresentedFile>();
		for (const file of activity.presentedFiles) files.set(file.path, file);
		runs.set(activity.runId, files);
	}
	return new Map([...runs].map(([id, files]) => [id, [...files.values()]]));
}

export function PresentedFiles({ files, onOpen }: { files: (UiPresentedFile & { missing?: boolean })[]; onOpen?(): void }) {
	const { t } = useT();
	const [expanded, setExpanded] = useState(false);
	const enabled = useChatStore(state => Boolean(state.bridge && state.cwd && !state.navigationPending && !state.sessionLoading));
	function act(file: UiPresentedFile & { missing?: boolean }, action: 'preview' | 'reveal') {
		const state = useChatStore.getState();
		const { bridge, cwd } = state;
		if (file.missing || file.moved || !bridge || !cwd || state.navigationPending || state.sessionLoading) return;
		if (action === 'preview') onOpen?.();
		const target = { cwd, path: file.path, presented: true } as const;
		if (action === 'preview') return useResultFilePreviewStore.getState().open(target);
		const origin = resultFileSessionSnapshot(state);
		void runWithFeedback({
			id: 'present:reveal:' + cwd + ':' + file.path,
			title: t('resultFile.reveal'),
			run: () => bridge.revealResultFile(target),
			canRetry: () => sameResultFileSession(origin, resultFileSessionSnapshot(useChatStore.getState())),
		});
	}
	return <section className="pd-presented-files" aria-label={t('resultFile.deliveries')}>
		<strong>{t('resultFile.deliveries')}</strong>
		<div className="pd-presented-grid">
			{(expanded ? files : files.slice(0, 4)).map(file => {
				const name = file.path.split('/').at(-1);
				const disabled = !enabled || file.moved || file.missing;
				const notice = file.moved ? t('resultFile.notTransferred') : file.missing ? t('records.missing') : undefined;
				return <div className="pd-presented-item" key={file.path}>
					<button type="button" className="pd-presented-preview" disabled={disabled} title={file.path} onClick={() => act(file, 'preview')}>
						<Icon name="file" width="18" height="18" />
						<span><b dir="auto">{name}</b><small>{notice || file.description || (name === file.path ? t('resultFile.preview') : file.path)}</small></span>
					</button>
					<button type="button" className="pd-icon-button" disabled={disabled} title={notice || t('resultFile.reveal')} aria-label={t('resultFile.reveal') + ' ' + file.path} onClick={() => act(file, 'reveal')}><Icon name="folder" width="16" height="16" /></button>
				</div>;
			})}
		</div>
		{files.length > 4 && <button type="button" className="pd-activity-show-all" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
			{expanded ? t('resultFile.collapse') : t('resultFile.more', { count: files.length - 4 })}
		</button>}
	</section>;
}
