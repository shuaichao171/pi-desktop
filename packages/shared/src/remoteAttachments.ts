import type { UiAttachment, UiAttachmentReference, UiMessage } from './index.ts';
import type { RemoteWsPushEvent } from './remoteAccess.ts';

interface MessageAttachments {
  readonly attachments?: UiAttachment[];
  readonly attachmentReferences?: UiAttachmentReference[];
  readonly attachmentsOmitted?: number;
}

/** Transport-only projection. Existing omitted indices name the persisted array,
 * while the inline array contains only its remaining entries, in original order. */
export function referenceRemoteAttachments<T extends MessageAttachments>(message: T): T {
  if (!message.attachments?.length) return message;
  const references = [...(message.attachmentReferences ?? [])];
  const omittedIndices = new Set(references.map(reference => reference.index));
  let originalIndex = 0;
  for (const attachment of message.attachments) {
    while (omittedIndices.has(originalIndex)) originalIndex++;
    references.push({
      index: originalIndex++, kind: attachment.kind, name: attachment.name, mimeType: attachment.mimeType,
      size: attachment.kind === 'image' ? attachment.data.length : new TextEncoder().encode(attachment.text).byteLength,
    });
  }
  references.sort((a, b) => a.index - b.index);
  return {
    ...message,
    attachments: [],
    attachmentReferences: references,
    attachmentsOmitted: (message.attachmentsOmitted ?? message.attachmentReferences?.length ?? 0) + message.attachments.length,
  };
}

export function referenceRemoteTimelineAttachments<T extends { readonly messages: UiMessage[] }>(timeline: T): T {
  return { ...timeline, messages: timeline.messages.map(message => referenceRemoteAttachments(message)) };
}

export function referenceRemoteEventAttachments(event: RemoteWsPushEvent): RemoteWsPushEvent {
  if (event.channel !== 'agent-event') return event;
  const payload = event.payload.event;
  const projected = payload.type === 'ready' ? referenceRemoteTimelineAttachments(payload)
    : payload.type === 'user-message' ? referenceRemoteAttachments(payload) : payload;
  return projected === payload ? event : { ...event, payload: { ...event.payload, event: projected } };
}
