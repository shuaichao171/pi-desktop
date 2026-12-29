/**
 * Pi agent host implementation. Loaded by the bootstrap entry
 * (`agentHost.ts`) after any custom engine redirect has been installed.
 *
 * Pi runs in an Electron utility process so SDK work cannot block the window's
 * main process. Only plain data crosses this internal RPC boundary.
 */
import { AgentService, configureAgentSystemProxy, configureProviderNetwork } from '@pidesktop/agent';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { readSessionContext, readSessionPreview, searchSessions, searchWorkspaceFiles, searchSessionsPage, searchProjectFiles, rebuildSearchIndex, cancelDataSearch, getProjectSearchRules, setProjectSearchRules } from './searchService';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProjectTrustDecision } from '@pidesktop/agent';
import type { UiExtensionDialogRequest, UiExtensionDialogResponse } from '@pidesktop/shared';
import { agentHostErrorMessage, createAgentHostMethods, invokeAgentHostMethod, type AgentHostToMain, type MainToAgentHost } from './agentHostProtocol';

const parent = process.parentPort;
if (!parent) throw new Error('Pi agent host requires an Electron parent port');

let nextUiRequestId = 0;
const callContext = new AsyncLocalStorage<number>();
const pendingUi = new Map<number, {
	resolve(value: unknown): void;
	reject(error: Error): void;
}>();

function post(message: AgentHostToMain): void {
	parent.postMessage(message);
}

function askMain<T>(
	request: Extract<AgentHostToMain, { kind: 'ui-request' }>['request'],
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) return Promise.resolve(null as T);
	const id = ++nextUiRequestId;
	return new Promise<T>((resolve, reject) => {
		const abort = (): void => {
			if (!pendingUi.delete(id)) return;
			resolve(null as T);
			try { post({ kind: 'ui-cancel', id }); }
			catch { /* The parent port may already be closed during shutdown. */ }
		};
		pendingUi.set(id, {
			resolve: (value) => {
				signal?.removeEventListener('abort', abort);
				resolve(value as T);
			},
			reject: (error) => {
				signal?.removeEventListener('abort', abort);
				reject(error);
			},
		});
		signal?.addEventListener('abort', abort, { once: true });
		try {
			post({ kind: 'ui-request', id, callId: callContext.getStore(), request });
		} catch (error) {
			pendingUi.delete(id);
			signal?.removeEventListener('abort', abort);
			reject(error);
		}
	});
}

const resolveSystemProxy = async (url: string): Promise<string> => {
	const proxy = await askMain<string | null>({ kind: 'resolve-proxy', url }, AbortSignal.timeout(10000));
	if (proxy === null) throw new Error('系统代理解析超时，请检查本机代理设置');
	return proxy;
};
configureProviderNetwork(resolveSystemProxy);
// Agent processes (agy, codex, ...) read only proxy variables, not the system setting.
configureAgentSystemProxy(resolveSystemProxy);

const agent = new AgentService(
	(cwd): Promise<ProjectTrustDecision> => askMain({ kind: 'project-trust', cwd }),
	(dialog: UiExtensionDialogRequest, signal?: AbortSignal): Promise<UiExtensionDialogResponse> =>
		askMain({ kind: 'extension', dialog }, signal),
);
agent.onEvent((envelope) => post({ kind: 'event', envelope }));
agent.onRemoteEvent((envelope) => post({ kind: 'remote-event', envelope }));
agent.onBackgroundActivity((cwd, path) => post({ kind: 'background-activity', cwd, path }));
agent.onInitTiming((timing) => post({ kind: 'init-timing', timing }));

const methods = createAgentHostMethods(agent, {
	// A live runtime may have advanced since the sidebar last recorded its branch.
	searchSessionsPage: (workspaces, request, metadata, excludedPaths, selections) => searchSessionsPage(
		join(getAgentDir(), 'sessions'), workspaces, request, metadata, { ...selections, ...agent.getSessionBranchHeads() }, excludedPaths),
 searchProjectFiles, cancelDataSearch, getProjectSearchRules, setProjectSearchRules,
 rebuildSearchIndex: workspaces => rebuildSearchIndex(join(getAgentDir(), 'sessions'), workspaces),
	searchSessions: (workspaces, query, selections) => searchSessions(join(getAgentDir(), 'sessions'), workspaces, query, { ...selections, ...agent.getSessionBranchHeads() }),
	searchWorkspaceFiles,
	readSessionContext: (cwd, path, branchHead) => readSessionContext(join(getAgentDir(), 'sessions'), cwd, path, branchHead),
	readSessionPreview: (cwd, path, branchHead) => readSessionPreview(join(getAgentDir(), 'sessions'), cwd, path, branchHead),
});
parent.on('message', (event) => {
	const message = event.data as MainToAgentHost;
	if (!message || typeof message !== 'object') return;
	if (message.kind === 'ui-reply' || message.kind === 'ui-error') {
		const pending = pendingUi.get(message.id);
		if (!pending) return;
		pendingUi.delete(message.id);
		if (message.kind === 'ui-reply') pending.resolve(message.value);
		else pending.reject(new Error(typeof message.message === 'string' ? message.message : 'Pi UI returned an invalid error'));
		return;
	}
	if (message.kind !== 'call') return;
	void callContext.run(message.id, async () => {
		try {
			const value = await invokeAgentHostMethod(methods, message);
			post({ kind: 'reply', id: message.id, value });
		} catch (error) {
			try { post({ kind: 'error', id: message.id, message: agentHostErrorMessage(error) }); }
			catch { console.error('Pi agent could not send the RPC error to the parent process'); }
		}
	});
});

post({ kind: 'ready' });
