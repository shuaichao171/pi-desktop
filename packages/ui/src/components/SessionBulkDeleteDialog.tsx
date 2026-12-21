import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { managementCopy } from '../managementCopy';

export type SessionDeleteTarget = { path: string; title: string };

/**
 * Confirmation modal for bulk deletion. Confirming closes the modal immediately
 * and hands the deletion batch off to background execution with toast progress.
 */
export function SessionBulkDeleteDialog({ sessions, onConfirm, onClose }: {
	sessions: SessionDeleteTarget[];
	onConfirm(targets: SessionDeleteTarget[]): void;
	onClose(confirmed: boolean): void;
}) {
	const { t, locale } = useT();
	const copy = managementCopy(locale);
	const id = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const submitted = useRef(false);
	useEffect(() => {
		const node = dialog.current;
		node?.showModal();
		return () => { node?.close(); };
	}, []);
	function close(confirmed: boolean) {
		dialog.current?.close();
		onClose(confirmed);
	}
	function submit() {
		if (submitted.current) return;
		submitted.current = true;
		onConfirm(sessions);
		close(true);
	}
	return createPortal(<dialog ref={dialog} className="pd-session-delete-dialog pd-session-bulk-trash-dialog" aria-labelledby={id} onCancel={(event) => { event.preventDefault(); close(false); }}>
		<h2 id={id}>{t('sidebar.trashSelectedTitle', { count: sessions.length })}</h2>
		<ul className="pd-session-bulk-trash-list">{sessions.map((session) => <li key={session.path}><strong>{session.title}</strong></li>)}</ul>
		<footer><button autoFocus type="button" onClick={() => close(false)}>{copy.cancel}</button><button type="button" className="is-danger" onClick={submit}>{copy.remove}</button></footer>
	</dialog>, document.body);
}
