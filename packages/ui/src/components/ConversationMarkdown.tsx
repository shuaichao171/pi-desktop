import { createContext, Fragment, memo, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import Markdown, { defaultUrlTransform, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseResultFileReference, remarkResultFiles } from '../resultFileReferences';
import { StreamingContentContext } from '../streamingContent';
import { advanceStreamingMarkdown, splitStreamingMarkdown, type OpenCode, type StreamingMarkdown } from '../streamingMarkdown';
import { remarkWindowsPathEscapes } from '../windowsPathEscapes';
import { renderMarkdownPre } from './CodeBlock';
import { MarkdownImage, MarkdownImageCacheContext } from './MarkdownImage';
import { MarkdownTable } from './MarkdownTable';
import { ResultFileLink } from './ResultFileLink';
import { FilePreviewBaseContext } from './FilePreviewBaseContext';

// Windows path recovery must run before linkification reads the parsed paths.
const plugins = [remarkGfm, remarkWindowsPathEscapes, remarkResultFiles];
const components = { pre: MarkdownPre, a: ResultFileLink, table: MarkdownTable, img: MarkdownImage };
const OpenCodeContext = createContext<OpenCode | null>(null);

function MarkdownPre({ children, node }: ExtraProps & { children?: ReactNode }) {
  const open = useContext(OpenCodeContext);
  return renderMarkdownPre({ children, open: open && node?.position?.start.offset === open.offset ? open : null });
}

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
  const documentImages = useMemo(() => baseFilePath ? new WeakMap() : null, [baseFilePath]);
  const committed = useRef<StreamingMarkdown | 'settled' | null>(null);
  const previous = committed.current;
  const next = streaming ? advanceStreamingMarkdown(children, previous && previous !== 'settled' ? previous : undefined) : null;
  useLayoutEffect(() => {
    committed.current = next ?? (previous ? 'settled' : null);
  }, [next, previous]);
  // A settled but unterminated fence goes through the same grammar as saved history.
  const pieces = next?.pieces ?? (previous ? splitStreamingMarkdown(children) : [children]);
  const markdown = pieces.map((piece, index) => (
    <Fragment key={index}>
      {index > 0 && '\n'}
      <OpenCodeContext.Provider value={index === pieces.length - 1 ? next?.openCode ?? null : null}>
        <MarkdownPiece>{piece}</MarkdownPiece>
      </OpenCodeContext.Provider>
    </Fragment>
  ));
  return baseFilePath && documentImages ? <FilePreviewBaseContext.Provider value={baseFilePath}>
    <MarkdownImageCacheContext.Provider value={documentImages}>{markdown}</MarkdownImageCacheContext.Provider>
  </FilePreviewBaseContext.Provider> : <>{markdown}</>;
});
