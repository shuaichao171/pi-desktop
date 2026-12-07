import { useId } from 'react';
import type { UiExtensionWidget, UiTodoStatus, UiTodoWidget } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useDisclosureChoice } from '../conversationDisclosure';
import { useT } from '../i18n';
import { Icon } from './Icons';
import './extensionWidgets.css';

/** Pi RPC widgets contain display text, never HTML or executable TUI components. */
export function ExtensionWidgets({ placement }: { placement: UiExtensionWidget['placement'] }) {
	const widgets = useChatStore(state => state.extensionWidgets);
	const visible = widgets.filter(widget => widget.placement === placement && widget.lines.length > 0);
	if (!visible.length) return null;
	return <div className="pd-extension-widgets" data-widget-placement={placement}>
		{visible.map(widget => widget.todo
			? <TodoWidget key={widget.key} widgetKey={widget.key} todo={widget.todo} />
			: <section className="pd-extension-widget" key={widget.key} data-extension-widget={widget.key} aria-label={widget.lines[0] || widget.key}>
				{widget.lines.map((line, index) => <div className="pd-extension-widget-line" key={index}>{line || '\u00a0'}</div>)}
			</section>)}
	</div>;
}

/** Status glyphs follow the plan list convention: filled check, filled dot trio, dashed ring. */
function TodoStatusIcon({ status }: { status: UiTodoStatus }) {
	if (status === 'completed') return <svg className="pd-todo-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path className="pd-todo-check" d="m4.9 8.1 2.1 2.1 4.1-4.2" /></svg>;
	if (status === 'in_progress') return <svg className="pd-todo-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><circle className="pd-todo-dot" cx="5" cy="8" r="1" /><circle className="pd-todo-dot" cx="8" cy="8" r="1" /><circle className="pd-todo-dot" cx="11" cy="8" r="1" /></svg>;
	return <svg className="pd-todo-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle className="pd-todo-ring" cx="8" cy="8" r="6.4" /></svg>;
}

/**
 * pi-todo publishes its plan as text; `todo` is the parsed view of those lines.
 * The header doubles as the disclosure: a finished plan folds to one strip by
 * default, and the user's own choice always wins afterwards.
 */
export function TodoWidget({ widgetKey, todo }: { widgetKey: string; todo: UiTodoWidget }) {
	const { t } = useT();
	const listId = useId();
	const { done, total, revision, hidden, items } = todo;
	const allDone = done >= total;
	const [choice, setChoice] = useDisclosureChoice(`widget-todo:${widgetKey}`);
	const expanded = choice ?? !allDone;
	const current = items.find(item => item.status === 'in_progress') ?? items.find(item => item.status !== 'completed');
	const progressLabel = t('todo.progress', { done: String(done), total: String(total) });
	const title = [
		revision != null ? t('todo.revision', { revision: String(revision) }) : null,
		t(expanded ? 'todo.collapse' : 'todo.expand'),
	].filter(Boolean).join(' · ');
	return <section className="pd-extension-widget pd-todo" data-extension-widget={widgetKey} data-todo-state={allDone ? 'complete' : current?.status === 'in_progress' ? 'active' : 'planned'} aria-label={`${t('todo.title')} ${progressLabel}`}>
		<button type="button" className="pd-todo-head" onClick={() => setChoice(!expanded)} aria-expanded={expanded} aria-controls={listId} title={title}>
			<Icon name="listTodo" width="15" height="15" className="pd-todo-icon" />
			<span className="pd-todo-title">{t('todo.title')}</span>
			<span className="pd-todo-count">{done}/{total}</span>
			{!expanded && (allDone
				? <span className="pd-todo-current">{t('todo.allDone')}</span>
				: current && <span className="pd-todo-current">{t('todo.current', { subject: current.subject })}</span>)}
			{/* Decorative: a button owns its children in the accessibility tree, so the section label announces progress instead. */}
			<span className="pd-todo-bar" aria-hidden="true"><span style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} /></span>
			{hidden > 0 && <span className="pd-todo-more">{t('todo.moreHidden', { count: String(hidden) })}</span>}
			<Icon name="chevronDown" className={'pd-chevron' + (expanded ? ' is-open' : '')} width="14" height="14" />
		</button>
		{expanded && <ul className="pd-todo-list" id={listId}>
			{items.map((item, index) => <li key={index} className={'pd-todo-item is-' + item.status}>
				<TodoStatusIcon status={item.status} />
				<span className="pd-todo-sr-only">{t(`todo.status.${item.status}`)}</span>
				<span className="pd-todo-subject">{item.subject}</span>
				{item.displayNumber !== undefined && <span className="pd-todo-ref">#{item.displayNumber}</span>}
				{item.dependencyNumbers?.length ? <span className="pd-todo-ref">← {item.dependencyNumbers.map(number => `#${number}`).join(', ')}</span> : null}
			</li>)}
		</ul>}
	</section>;
}
