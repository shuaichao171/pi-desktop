import type { BrowserWindow, IpcMainInvokeEvent, WebContents, WebContentsView } from 'electron';
import type { createIsolatedAgentService } from './agentClient';
import type { UiSideChatParent } from '@pidesktop/shared';

export interface PaiPaneSlot {
	paneId: number;
	view: WebContentsView;
	parentWin: BrowserWindow;
	webContents: WebContents;
	cwd: string;
	sessionPath?: string;
	/** Workbench tabs are native views too, but never regular split columns. */
	sideChatParent?: UiSideChatParent;
	agent: PaneAgentService;
	liveSessionPath: string | null;
	busy: boolean;
	/** Hidden by its own close button: off-screen but alive, listed under "Loaded sessions". */
	hidden?: boolean;
	loaded: boolean;
	firstPaintReady: boolean;
	rendererReady: boolean;
	revealed: boolean;
	closing: boolean;
	disposed: boolean;
}

export type PaneAgentService = ReturnType<typeof createIsolatedAgentService>;

const paneSlotMap = new Map<WebContents, PaiPaneSlot>();

export function registerPaneSlot(slot: PaiPaneSlot): void {
	paneSlotMap.set(slot.webContents, slot);
}

export function unregisterPaneSlot(webContents: WebContents): void {
	paneSlotMap.delete(webContents);
}

export function paneSlots(): PaiPaneSlot[] {
	return [...paneSlotMap.values()];
}

export function paneSlotForSender(sender: WebContents | undefined): PaiPaneSlot | undefined {
	// Registry lookup first: unknown senders are not panes, whatever their shape.
	const slot = sender ? paneSlotMap.get(sender) : undefined;
	return slot && !sender!.isDestroyed() ? slot : undefined;
}

export function isPaneSender(event: IpcMainInvokeEvent): boolean {
	return paneSlotForSender(event.sender) !== undefined;
}

/** Conversations hosted split panes are writing; other agents must not restore them. */
export function paneHeldSessionPaths(): string[] {
	const paths: string[] = [];
	for (const slot of paneSlotMap.values()) {
		// The requested path counts from the moment the pane opens: the agent init
		// takes seconds and the session must not be double-activated meanwhile.
		if (slot.sessionPath) paths.push(slot.sessionPath);
		if (slot.liveSessionPath && slot.liveSessionPath !== slot.sessionPath) paths.push(slot.liveSessionPath);
	}
	return paths;
}

