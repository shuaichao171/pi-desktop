/** Keep the row still. SessionHoverPreview exposes the full title and summary. */
export function SidebarSessionTitle({ title }: { title: string }) {
	return <strong className="pd-session-title"><span className="pd-session-title-text">{title}</span></strong>;
}
