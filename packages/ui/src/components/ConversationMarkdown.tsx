import { createContext, Fragment, memo, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import Markdown, { defaultUrlTransform, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { mayContainFileReference, parseResultFileReference, remarkResultFiles } from '../resultFileReferences';
import { StreamingContentContext } from '../streamingContent';
import { splitMarkdownRows } from '../markdownRows';
import { advanceStreamingMarkdown, completedCodePiece, splitStreamingMarkdown, type LiteralCode, type StreamingMarkdown } from '../streamingMarkdown';
import { remarkWindowsPathEscapes } from '../windowsPathEscapes';
import { renderMarkdownPre } from './CodeBlock';
import { MarkdownImage, MarkdownImageCacheContext } from './MarkdownImage';
import { MarkdownTable } from './MarkdownTable';
import { ResultFileLink } from './ResultFileLink';
import { FilePreviewBaseContext } from './FilePreviewBaseContext';

// Windows path recovery must run before linkification reads the parsed paths.
const plugins = [remarkGfm, remarkWindowsPathEscapes, remarkResultFiles];
const components = { pre: MarkdownPre, a: ResultFileLink, table: MarkdownTable, img: MarkdownImage };
const CodeContext = createContext<LiteralCode | null>(null);

function MarkdownPre({ children, node }: ExtraProps & { children?: ReactNode }) {
  const code = useContext(CodeContext);
  return renderMarkdownPre({ children, literal: code && node?.position?.start.offset === code.offset ? code : null });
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

function unwrap({ children }: { children?: ReactNode }) { return <>{children}</>; }
function listItems({ children }: { children?: ReactNode }) {
  // The enclosing list supplies the first newline. Keep each group's last
  // newline as the separator before the next item.
  return <>{Array.isArray(children) && children[0] === '\n' ? children.slice(1) : children}</>;
}
const itemComponents = { ...components, ul: listItems, ol: listItems };
const headerComponents = { ...components, table: unwrap };
const rowComponents = { ...headerComponents, thead: () => null, tbody: unwrap };

const RowGroup = memo(function RowGroup({ header, rows }: { header: string; rows: string }) {
  const renderers = !header ? itemComponents : rows ? rowComponents : headerComponents;
  return <Markdown remarkPlugins={plugins} components={renderers} urlTransform={urlTransform}>{header + rows}</Markdown>;
});

/** A single very long plain paragraph can otherwise reflow from its first
 * glyph on every delta. Keep one text node and append just the new characters. */
function PlainParagraph({ text }: { text: string }) {
  const paragraph = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const element = paragraph.current!;
    const node = element.firstChild;
    if (node instanceof Text && !node.nextSibling && text.startsWith(node.data)) {
      if (text.length > node.length) node.appendData(text.slice(node.length));
    } else element.textContent = text;
  }, [text]);
  // In the desktop client the effect owns the text node. Avoid retaining a
  // potentially much larger initial value when the final reply replaces it.
  return <p ref={paragraph}>{typeof document === 'undefined' ? text : null}</p>;
}

function plainTail(text: string) {
  if (text.length < 8192) return null;
  const split = text.lastIndexOf('\n\n');
  const body = split < 0 ? text : text.slice(split + 2);
  // One line beginning with a letter. As soon as syntax, links, entities or
  // significant whitespace appear, hand the whole piece back to the parser.
  if (body.length < 8192 || !/^\p{L}/u.test(body) || /[\0\n\r\t\\\x60<>&@:[\]*_~]/.test(body)
    || body.endsWith(' ') || mayContainFileReference(body)) return null;
  if (split < 0) return { lead: '', body };
  const lead = text.slice(0, split);
  if (!/^(?:#{1,6} )?\p{L}/u.test(lead) || /[\0\n\r<]/.test(lead)) return null;
  return { lead: structuredClone(lead), body };
}

const StreamingPiece = memo(function StreamingPiece({ children }: { children: string }) {
  const plain = plainTail(children);
  if (plain) return <>
    {plain.lead && <><MarkdownPiece>{plain.lead}</MarkdownPiece>{'\n'}</>}
    <PlainParagraph text={plain.body} />
  </>;
  const block = splitMarkdownRows(children);
  if (!block) return <MarkdownPiece>{children}</MarkdownPiece>;
  const groups = block.groups.map((rows, i) => <RowGroup key={i} header={block.header} rows={rows} />);
  return <>
    {block.lead && <><MarkdownPiece>{block.lead}</MarkdownPiece>{'\n'}</>}
    {block.kind === 'table'
      ? <MarkdownTable><RowGroup header={block.header} rows="" /><tbody>{groups}</tbody></MarkdownTable>
      : block.kind === 'ol' ? <ol start={block.start}>{'\n'}{groups}</ol> : <ul>{'\n'}{groups}</ul>}
  </>;
});

const ReplyPiece = memo(function ReplyPiece({ children, open }: { children: string; open: LiteralCode | null }) {
  const closed = open ? null : completedCodePiece(children);
  return <CodeContext.Provider value={open ?? closed?.code ?? null}>
    <StreamingPiece>{closed?.header ?? children}</StreamingPiece>
  </CodeContext.Provider>;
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
      {next || previous
        ? <ReplyPiece open={index === pieces.length - 1 ? next?.openCode ?? null : null}>{piece}</ReplyPiece>
        : <MarkdownPiece>{piece}</MarkdownPiece>}
    </Fragment>
  ));
  return baseFilePath && documentImages ? <FilePreviewBaseContext.Provider value={baseFilePath}>
    <MarkdownImageCacheContext.Provider value={documentImages}>{markdown}</MarkdownImageCacheContext.Provider>
  </FilePreviewBaseContext.Provider> : <>{markdown}</>;
});
