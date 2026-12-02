import { createContext, useContext, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';

interface WorkbenchSubagentsContextValue {
	host: HTMLElement | null;
	setHost: Dispatch<SetStateAction<HTMLElement | null>>;
	visible: boolean;
	open(): void;
	close(): void;
}

const WorkbenchSubagentsContext = createContext<WorkbenchSubagentsContextValue | null>(null);

/** Connect the session-owned agent panel to the main window's shared tab pane. */
export function WorkbenchSubagentsProvider({ children, visible, onOpen, onClose }: {
	children: ReactNode;
	visible: boolean;
	onOpen(): void;
	onClose(): void;
}) {
	const [host, setHost] = useState<HTMLElement | null>(null);
	const value = useMemo(() => ({ host, setHost, visible, open: onOpen, close: onClose }), [host, visible, onOpen, onClose]);
	return <WorkbenchSubagentsContext.Provider value={value}>{children}</WorkbenchSubagentsContext.Provider>;
}

/** Compact and split windows have no provider and keep their own agent sidebar. */
export function useWorkbenchSubagents() {
	return useContext(WorkbenchSubagentsContext);
}
