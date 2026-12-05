import type { UiExtensionWidget } from '@pidesktop/shared';
import { useChatStore } from '../store';
import './extensionWidgets.css';

/** Pi RPC widgets contain display text, never HTML or executable TUI components. */
export function ExtensionWidgets({ placement }: { placement: UiExtensionWidget['placement'] }) {
	const widgets = useChatStore(state => state.extensionWidgets);
	const visible = widgets.filter(widget => widget.placement === placement && widget.lines.length > 0);
	if (!visible.length) return null;
	return <div className="pd-extension-widgets" data-widget-placement={placement}>
		{visible.map(widget => <section className="pd-extension-widget" key={widget.key} data-extension-widget={widget.key} aria-label={widget.lines[0] || widget.key}>
			{widget.lines.map((line, index) => <div className="pd-extension-widget-line" key={index}>{line || '\u00a0'}</div>)}
		</section>)}
	</div>;
}
