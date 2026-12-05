import { resizeImage } from '@earendil-works/pi-coding-agent';
import type { UiAttachment } from '@pidesktop/shared';

/** Keep automatic timeline reads small before they cross the process boundary. */
export async function toolResultThumbnail(image: UiAttachment): Promise<UiAttachment> {
	if (image.kind !== 'image') throw new Error('工具结果不是图片');
	const resized = await resizeImage(Buffer.from(image.data, 'base64'), image.mimeType, {
		maxWidth: 256,
		maxHeight: 256,
		maxBytes: 128 * 1024,
		jpegQuality: 75,
	});
	// Never fall back to the original payload when decoding/resizing fails.
	if (!resized || !resized.data || resized.data.length > 128 * 1024
		|| !(resized.width > 0 && resized.width <= 256 && resized.height > 0 && resized.height <= 256)) {
		throw new Error('无法生成工具图片缩略图');
	}
	return { kind: 'image', name: image.name.replace(/\.[^.]+$/, '') + `.${resized.mimeType.split('/')[1]}`, mimeType: resized.mimeType, data: resized.data };
}
