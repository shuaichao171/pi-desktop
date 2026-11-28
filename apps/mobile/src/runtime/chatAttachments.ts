import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';
import type { UiAttachment, UiPdfInputRequest, UiPdfInputResult } from '@pidesktop/shared';
import { inspectAttachmentFile } from '@pidesktop/shared/attachmentPolicy';
import { REMOTE_MAX_MESSAGE_BYTES } from '@pidesktop/shared/remoteAccess';
import { RemoteRpcCallError } from '@pidesktop/shared/remoteClient';
import { t } from '../i18n';

export type AttachmentSource = 'camera' | 'library' | 'files';
export type ProcessPdf = (request: UiPdfInputRequest) => Promise<UiPdfInputResult>;

export interface PickedFile {
  uri: string;
  name: string;
  mimeType: string;
}

const WIRE_OVERHEAD_BYTES = 1024;
const MAX_REMOTE_PDF_BYTES = 10 * 1024 * 1024;

export function promptFitsRemote(text: string, attachments: UiAttachment[]): boolean {
  const json = JSON.stringify({ text, attachments });
  let bytes = json.length;
  // JSON.stringify already escapes isolated surrogates and control characters.
  for (const match of json.matchAll(/[^\x00-\x7f]/gu)) {
    const char = match[0];
    bytes += char.length === 2 || char.charCodeAt(0) >= 0x800 ? 2 : 1;
  }
  return bytes + WIRE_OVERHEAD_BYTES <= REMOTE_MAX_MESSAGE_BYTES;
}

export async function pickChatFiles(source: AttachmentSource, remaining: number): Promise<PickedFile[]> {
  if (source === 'files') {
    const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    return (result.assets ?? []).map(({ uri, name, mimeType }) => ({ uri, name, mimeType: mimeType ?? '' }));
  }

  // Android's compression path can write JPEG bytes while still reporting the original MIME type.
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: Platform.OS === 'android' ? 1 : 0.85 };
  if (source === 'camera') {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) throw new Error(t('chat.cameraPermission'));
  }
  const result = source === 'camera'
    ? await ImagePicker.launchCameraAsync(options)
    : await ImagePicker.launchImageLibraryAsync({
        ...options,
        allowsMultipleSelection: true,
        selectionLimit: remaining,
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      });
  return (result.assets ?? []).map(({ uri, fileName, mimeType }) => ({
    uri,
    name: fileName || uri.split('/').at(-1) || 'image',
    mimeType: mimeType ?? '',
  }));
}

export async function readChatAttachment(file: PickedFile, processPdf: ProcessPdf): Promise<UiAttachment> {
  const info = await FileSystem.getInfoAsync(file.uri);
  if (!info.exists || info.isDirectory) throw new Error(t('chat.attachmentReadError', { name: file.name }));

  const policy = inspectAttachmentFile({ name: file.name, type: file.mimeType, size: info.size });
  if ('errorKey' in policy) throw new Error(t(policy.errorKey));
  const { kind, mimeType } = policy;
  if (kind === 'text') {
    const text = await FileSystem.readAsStringAsync(file.uri);
    return { kind, name: file.name, mimeType, text };
  }
  if (kind === 'pdf' && info.size > MAX_REMOTE_PDF_BYTES) throw new Error(t('chat.attachmentPdfSize'));
  const data = await FileSystem.readAsStringAsync(file.uri, { encoding: FileSystem.EncodingType.Base64 });
  if (kind === 'image') return { kind, name: file.name, mimeType, data };

  const name = /\.pdf$/i.test(file.name) ? file.name : `${file.name}.pdf`;
  const requestId = `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  try {
    return (await processPdf({ name, requestId, data })).attachment;
  } catch (error) {
    if (error instanceof RemoteRpcCallError && error.code === 'unknown_method') throw new Error(t('chat.attachmentPdfHost'));
    throw error;
  }
}

export async function cleanPickedFiles(files: PickedFile[]): Promise<void> {
  const cache = FileSystem.cacheDirectory;
  if (!cache) return;
  await Promise.allSettled(files.filter(({ uri }) => uri.startsWith(cache)).map(({ uri }) =>
    FileSystem.deleteAsync(uri, { idempotent: true }),
  ));
}
