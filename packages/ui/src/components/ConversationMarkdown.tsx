import { Fragment, memo, useContext, useRef } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseResultFileReference, remarkResultFiles } from '../resultFileReferences';
import { StreamingContentContext } from '../streamingContent';
import { splitStreamingMarkdown } from '../streamingMarkdown';
import { remarkWindowsPathEscapes } from '../windowsPathEscapes';
import { renderMarkdownPre } from './CodeBlock';
import { MarkdownImage } from './MarkdownImage';
import { MarkdownTable } from './MarkdownTable';
import { ResultFileLink } from './ResultFileLink';
import { FilePreviewBaseContext } from './FilePreviewBaseContext';

// Windows path recovery must run before linkification reads the parsed paths.
const plugins = [remarkGfm, remarkWindowsPathEscapes, remarkResultFiles];
const components = { pre: renderMarkdownPre, a: ResultFileLink, table: MarkdownTable, img: MarkdownImage };

/** Local file links/images and inline raster images survive; everything else uses react-markdown's safe defaults. */
function urlTransform(url: string, key: string): string {
  if ((key === 'href' || key === 'src') && parseResultFileReference(url)) return url;
  if (key === 'src' && /^data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=]+$/i.test(url)) return url;
  return defaultUrlTransform(url);
}

const MarkdownPiece = memo(function MarkdownPiece({ children }: { children: string }) {
  return <Markdown remarkPlugins={plugins} components={components} urlTransform={urlTransform}>{children}</Markdown>;
});

/** Streaming and highlight re-renders are frequent; identical text must not re-run remark. */
export const ConversationMarkdown = memo(function ConversationMarkdown({ children, baseFilePath }: { children: string; baseFilePath?: string }) {
  // A streamed reply keeps its pieces once it settles: merging them would remount finished blocks.
  const streaming = useContext(StreamingContentContext);
  const streamed = useRef(streaming);
  if (streaming) streamed.current = true;
  const pieces = streamed.current ? splitStreamingMarkdown(children) : [children];
  const markdown = pieces.map((piece, index) => <Fragment key={index}>{index > 0 && '\n'}<MarkdownPiece>{piece}</MarkdownPiece></Fragment>);
  return baseFilePath ? <FilePreviewBaseContext.Provider value={baseFilePath}>{markdown}</FilePreviewBaseContext.Provider> : <>{markdown}</>;
});
