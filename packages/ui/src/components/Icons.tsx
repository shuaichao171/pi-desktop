import type { ReactNode, SVGProps } from 'react';

export type IconName =
	| 'image'
	| 'panel'
	| 'folder'
	| 'folderPlus'
	| 'layers'
	| 'box'
	| 'code'
	| 'home'
	| 'homeSolid'
	| 'plus'
	| 'minusCircle'
	| 'rotateCcw'
	| 'gitCommit'
	| 'refresh'
	| 'update'
	| 'queue'
	| 'steer'
	| 'message'
	| 'smartphone'
	| 'arrowUp'
	| 'arrowDown'
	| 'arrowLeft'
	| 'arrowRight'
	| 'square'
	| 'spark'
	| 'messageDot'
	| 'dockTop'
	| 'brain'
	| 'lightbulb'
	| 'clock'
	| 'automation'
	| 'calendarCheck'
	| 'plugins'
	| 'search'
	| 'close'
	| 'sort'
	| 'settings'
	| 'minimize'
	| 'maximize'
	| 'restore'
	| 'chevronRight'
	| 'chevronLeft'
	| 'chevronDown'
	| 'chevronUp'
	| 'more'
	| 'archive'
	| 'panelRight'
	| 'file'
	| 'gitBranch'
	| 'terminal'
	| 'loader'
	| 'subagents'
	| 'hash'
	| 'filter'
	| 'expandAll'
	| 'collapseAll'
	| 'check'
	| 'copy'
	| 'pencil'
	| 'compose'
	| 'trash'
	| 'pin'
	| 'eye'
	| 'eyeOff'
	| 'globe'
	| 'github'
	| 'sources'
	| 'alert'
	| 'shield'
	| 'play'
	| 'keyboard'
	| 'palette'
	| 'cloud'
	| 'cpu'
	| 'user'
	| 'summary'
	| 'messagePlus'
	| 'diffSquare'
	| 'fileText'
	| 'expandCorners'
	| 'externalLink'
	| 'listTodo';

const paths: Record<IconName, ReactNode> = {
	image: <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8" cy="8" r="1.5" /><path d="m21 15-5-5L5 21" /></>,
	eye: <><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /><circle cx="12" cy="12" r="3" /></>,
	eyeOff: <><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" /><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" /><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" /><path d="m2 2 20 20" /></>,
	loader: <path d="M21 12a9 9 0 1 1-9-9" />,
	subagents: <><path d="M12 3a9 9 0 0 1 9 9M12 21a9 9 0 0 1-9-9" /><circle cx="12" cy="12" r="2.3" fill="currentColor" stroke="none" /></>,
	globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>,
	github: <path fill="currentColor" stroke="none" d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.87c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.64-1.34-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02a9.5 9.5 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.56 4.93.36.31.68.92.68 1.86v2.76c0 .26.18.58.69.48A10 10 0 0 0 12 2Z" />,
	sources: <><circle cx="5" cy="18" r="2.5" /><circle cx="19" cy="6" r="2.5" /><path d="M7.5 18H12a3 3 0 0 0 2.12-5.12L10.88 9.7A2.2 2.2 0 0 1 12.44 6h4.06" /></>,
	hash: <path d="m10 3-4 18M18 3l-4 18M4 9h17M3 15h17" />,
	filter: <path d="M4 6h16M7 12h10M10 18h4" />,
	expandAll: <><path d="M8 3H3v5M3 3l6 6M16 21h5v-5M21 21l-6-6" /></>,
	collapseAll: <><path d="M3 9h6V3M9 9 3 3M21 15h-6v6M15 15l6 6" /></>,
	check: <path d="m5 12 4 4L19 6" />,
	copy: <><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
	pencil: <><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3Z" /></>,
	compose: <><path d="M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" /><path d="M17.5 3.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z" /></>,
	trash: <><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6h14ZM10 11v6M14 11v6" /></>,
	pin: <><path d="m15 3 6 6-3 1-4 4v3l-2 2-7-7 2-2h3l4-4 1-3ZM8 16l-5 5" /></>,
	panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
	folder: <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
	folderPlus: <><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /><path d="M9 13.5h6M12 10.5v6" /></>,
	layers: <><path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" /><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" /><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" /></>,
	box: <><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" /><path d="m3.3 7 8.7 5 8.7-5" /><path d="M12 22V12" /></>,
	code: <><path d="m16 18 6-6-6-6" /><path d="m8 6-6 6 6 6" /></>,
	home: <><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" /><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>,
	homeSolid: <path d="M10.1 3.4a3 3 0 0 1 3.8 0l6 5A3 3 0 0 1 21 10.7V19a2 2 0 0 1-2 2h-3a1 1 0 0 1-1-1v-5a3 3 0 0 0-6 0v5a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2v-8.3a3 3 0 0 1 1.1-2.3z" fill="currentColor" stroke="none" />,
	plus: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
	minusCircle: <><circle cx="12" cy="12" r="10" /><path d="M8 12h8" /></>,
	rotateCcw: <><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /></>,
	gitCommit: <><circle cx="12" cy="12" r="3" /><path d="M3 12h6" /><path d="M15 12h6" /></>,
	refresh: <><path d="M20 7v5h-5" /><path d="M4 17v-5h5" /><path d="M5.9 9a7 7 0 0 1 12.1-2L20 12M4 12l2 5a7 7 0 0 0 12.1-2" /></>,
	update: <><path d="M12 3v12m-5-5 5 5 5-5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></>,
	queue: <path d="M4 6h16M4 12h10M4 18h5m7-4 4 4-4 4m-4-4h8" />,
	steer: <path d="M4 20v-8a4 4 0 0 1 4-4h12m-5-5 5 5-5 5" />,
	message: <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H6l-3 2v-9.5A7.5 7.5 0 0 1 10.5 4h2A7.5 7.5 0 0 1 20 11.5Z" />,
	messageDot: <><path d="M19.5 11.5a7.5 7.5 0 0 1-7.5 7.5H6l-3 2v-9.5A7.5 7.5 0 0 1 10.5 4H13" /><circle cx="18.5" cy="5.5" r="2.6" fill="currentColor" stroke="none" /></>,
	dockTop: <><rect x="3.5" y="3.5" width="17" height="17" rx="2.5" /><path d="M3.5 9h17" /><path d="M12 17.5v-5.5M9.5 14.5 12 12l2.5 2.5" /></>,
	arrowUp: <><path d="M12 19V5" /><path d="m6 11 6-6 6 6" /></>,
	arrowDown: <><path d="M12 5v14" /><path d="m6 13 6 6 6-6" /></>,
	arrowLeft: <><path d="M19 12H5" /><path d="m11 6-6 6 6 6" /></>,
	arrowRight: <><path d="M5 12h14" /><path d="m13 6 6 6-6 6" /></>,
	square: <rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none" />,
	spark: <><path d="m12 3 1.9 6.1L20 11l-6.1 1.9L12 19l-1.9-6.1L4 11l6.1-1.9Z" /><path d="m19 17 .5 1.5L21 19l-1.5.5L19 21l-.5-1.5L17 19l1.5-.5Z" /></>,
	play: <><path d="M7 4.5v15l12-7.5z" /></>,
	alert: <><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></>,
	shield: <><path d="M12 3 5 6v5.5c0 4.3 2.9 8 7 9.5 4.1-1.5 7-5.2 7-9.5V6Z" /><path d="M12 8.5V13M12 16h.01" /></>,
	lightbulb: <><path d="M9 18h6M10 21h4" /><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1.1 1.3 1.1 2.2h5c0-.9.5-1.7 1.1-2.2A6 6 0 0 0 12 3Z" /></>,
	brain: <><path d="M12 18V5a3 3 0 0 0-5.8-1A4 4 0 0 0 3 10a4 4 0 0 0 .5 7A4 4 0 0 0 12 18ZM12 5a3 3 0 0 1 5.8-1A4 4 0 0 1 21 10a4 4 0 0 1-.5 7A4 4 0 0 1 12 18" /><path d="M8 8a3 3 0 0 1-2 3M16 8a3 3 0 0 0 2 3M8 16a3 3 0 0 0-2-2M16 16a3 3 0 0 1 2-2" /></>,
	clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
	keyboard: <><rect x="2.5" y="5.5" width="19" height="13" rx="2" /><path d="M6.5 9.5h.01M10 9.5h.01M14 9.5h.01M17.5 9.5h.01M6.5 13h.01M17.5 13h.01M10 13h4M8 15.5h8" /></>,
	palette: <><path d="M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.4A4.6 4.6 0 0 0 21 9.8C21 6 17 3 12 3Z" /><circle cx="7.5" cy="11.5" r=".8" /><circle cx="9.5" cy="7.5" r=".8" /><circle cx="14.5" cy="7.5" r=".8" /></>,
	cloud: <path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z" />,
	cpu: <><rect x="5" y="5" width="14" height="14" rx="2" /><rect x="9" y="9" width="6" height="6" rx="1" /><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" /></>,
	user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
	smartphone: <><rect x="6" y="2.5" width="12" height="19" rx="2.5" /><path d="M10.5 18.5h3" /></>,
	automation: <path d="m13 2-10 12h8l-1 8 11-12h-8l1-8Z" />,
	calendarCheck: <><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M8 3v5M16 3v5m-9 7 3 3 6-7" /></>,
	plugins: <path d="M9 5V3a2 2 0 0 1 4 0v2h6a1 1 0 0 1 1 1v4h-2a2 2 0 0 0 0 4h2v5a1 1 0 0 1-1 1h-5v-2a2 2 0 0 0-4 0v2H5a1 1 0 0 1-1-1v-5H3a2 2 0 0 1 0-4h1V6a1 1 0 0 1 1-1Z" />,
	search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></>,
	close: <><path d="M5 5 19 19M19 5 5 19" /></>,
	sort: <><path d="M4 7h16M7 12h10M10 17h4" /></>,
	settings: <><path d="M10 2h4l.6 2.4 1.7.7 2.1-1.3 2.8 2.8-1.3 2.1.7 1.7L23 11v2l-2.4.6-.7 1.7 1.3 2.1-2.8 2.8-2.1-1.3-1.7.7L14 22h-4l-.6-2.4-1.7-.7-2.1 1.3-2.8-2.8 1.3-2.1-.7-1.7L1 13v-2l2.4-.6.7-1.7-1.3-2.1 2.8-2.8 2.1 1.3 1.7-.7L10 2Z" /><circle cx="12" cy="12" r="3" /></>,
	minimize: <path d="M5 12h14" />,
	maximize: <rect x="5" y="5" width="14" height="14" rx="1" />,
	restore: <><path d="M8 6V4h12v12h-2" /><rect x="4" y="8" width="12" height="12" rx="1" /></>,
	chevronRight: <path d="m9 5 7 7-7 7" />,
	chevronLeft: <path d="m15 5-7 7 7 7" />,
	chevronDown: <path d="m5 9 7 7 7-7" />,
	chevronUp: <path d="m5 15 7-7 7 7" />,
	more: <><circle cx="5" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.3" fill="currentColor" stroke="none" /></>,
	archive: <><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></>,
	panelRight: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>,
	file: <><path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" /><path d="M14 3v5h5" /></>,
	gitBranch: <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9a8 8 0 0 1-8 8H8" /></>,
	terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M12 15h5" /></>,
	summary: <><circle cx="6" cy="8" r="2.2" /><circle cx="6" cy="16" r="2.2" /><path d="M11.5 8h7.5M11.5 16h7.5" /></>,
	messagePlus: <><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H6l-3 2v-9.5A7.5 7.5 0 0 1 10.5 4h2A7.5 7.5 0 0 1 20 11.5Z" /><path d="M11.5 8.5v6M8.5 11.5h6" /></>,
	diffSquare: <><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M9 10h6M12 7v6M9 16h6" /></>,
	fileText: <><path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" /><path d="M14 3v4h4M8 12h8M8 16h6" /></>,
	expandCorners: <><path d="M9 4H4v5M15 20h5v-5" /></>,
	externalLink: <><path d="M14 4h6v6M10 14 20 4M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" /></>,
	// Three rows in the three task states: done, active, pending.
	listTodo: <><path d="M10 6h11M10 12h11M10 18h11" /><path d="m3 6 1.5 1.5L7 5" /><circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="5" cy="18" r="1.6" /></>,
};

export function Icon({ name, ...props }: SVGProps<SVGSVGElement> & { name: IconName }) {
	return (
		<svg
			viewBox="0 0 24 24"
			width="18"
			height="18"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			{...props}
		>
			{paths[name]}
		</svg>
	);
}
