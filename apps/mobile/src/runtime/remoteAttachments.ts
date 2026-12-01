import type { UiAttachment } from '@pidesktop/shared';

export interface RemoteAttachmentScope {
  readonly connected: boolean;
  readonly connectionGeneration: number;
  readonly sessionGeneration: number;
  readonly environmentId: string | null;
  readonly sessionPath: string | null;
}

export interface RemoteAttachmentRequest {
  readonly sessionPath: string;
  readonly messageId: string;
  readonly index: number;
}

export class RemoteAttachmentScopeError extends Error {
  readonly reason: 'disconnected' | 'session-changed';
  constructor(reason: 'disconnected' | 'session-changed') {
    super(reason);
    this.reason = reason;
  }
}

/** A completed download may only be shown in the same host and conversation. */
export async function loadRemoteMessageAttachment(
  request: RemoteAttachmentRequest,
  currentScope: () => RemoteAttachmentScope,
  fetch: (request: RemoteAttachmentRequest) => Promise<UiAttachment>,
  signal?: AbortSignal,
): Promise<UiAttachment> {
  if (signal?.aborted) throw new Error('Attachment request cancelled');
  const initial = currentScope();
  if (!initial.connected) throw new RemoteAttachmentScopeError('disconnected');
  if (!request.sessionPath || initial.sessionPath !== request.sessionPath || !initial.environmentId) {
    throw new RemoteAttachmentScopeError('session-changed');
  }
  if (!request.messageId || !Number.isInteger(request.index) || request.index < 0) throw new Error('Invalid attachment reference');
  const attachment = await fetch(request);
  if (signal?.aborted) throw new Error('Attachment request cancelled');
  const current = currentScope();
  if (!current.connected) throw new RemoteAttachmentScopeError('disconnected');
  if (current.connectionGeneration !== initial.connectionGeneration || current.sessionGeneration !== initial.sessionGeneration ||
      current.environmentId !== initial.environmentId || current.sessionPath !== initial.sessionPath) {
    throw new RemoteAttachmentScopeError('session-changed');
  }
  return attachment;
}
