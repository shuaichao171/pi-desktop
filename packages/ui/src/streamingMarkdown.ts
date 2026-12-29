import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/**
 * Splits a growing Markdown reply into pieces that render exactly like the whole
 * text, so a streamed token re-parses only the last piece instead of the entire
 * reply.
 *
 * A cut is made only before an unindented line that follows a blank line or
 * top-level closing fence and cannot continue a list.
 * Constructs that reach across blank lines (raw HTML blocks, unclear fences) end
 * the splitting, and link or footnote definitions, which apply to the whole
 * document, disable it. Cuts depend only on the text before them, so they never
 * move while the reply grows.
 */

/** Merge short blocks: hundreds of tiny pieces would cost more than they save. */
const MIN_PIECE_CHARS = 600;
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:\\.|[^\]\\])+\]:/;
/** A definition's name may wrap over several lines, but holds no unescaped bracket. */
const LABEL_OPEN = /^[ \t>*+\-\d.)]*\[(?:\\.|[^[\]\\])*\\?$/;
const LABEL_CONTINUES = /^(?:\\.|[^[\]\\])*\\?$/;
const LABEL_CLOSES = /^(?:\\.|[^[\]\\])*\]:/;
/** First characters that rule out a list item, even while the line is still arriving. */
const NOT_A_LIST_ITEM = /^(?:[^\s\-+*\d]|[-+*]\S|\d+[^\d.)]|\d+[.)]\S)/;
const FENCE = /^( *)(`{3,}|~{3,})(.*)$/;
/** Raw HTML, whose lines may look like Markdown, or a fence opened on a list item's or quote's own line. */
const UNCLEAR_BLOCK = /^[\s>\-+*\d.)]*<[a-z/!?]|^\s*(?:[-+*>]|\d+[.)])[\s>\-+*\d.)]*(?:`{3}|~{3})/i;

interface Fence {
	indent: number;
	mark: string;
	start: number;
	body: number;
	line: number;
}

interface Cursor {
	offset: number;
	pieceStart: number;
	line: number;
	fence: Fence | null;
	afterBlank: boolean;
	splitting: boolean;
	label: boolean;
	whole: boolean;
}

/** The open block is literal code, not a second Markdown document. */
export interface OpenCode {
	/** Offset of the opening marker within the last Markdown piece. */
	offset: number;
	source: string;
	lineCount: number;
}

/** A complete fence carries the final LF that the normal Markdown renderer
 * supplies. Only an open fence needs an incremental line count. */
export type LiteralCode = Pick<OpenCode, 'offset' | 'source'> & { lineCount?: number };

export interface StreamingMarkdown {
	text: string;
	pieces: string[];
	openCode: OpenCode | null;
	/** Only complete lines are committed. The next token may change the last partial line. */
	checkpoint: Cursor;
	frozen: number;
}

function readLine(cursor: Cursor, pieces: string[], text: string, end: number, minPieceChars: number): void {
	const start = cursor.offset;
	const line = text.slice(start, end).replace(/\r$/, '');
	cursor.offset = end + 1;
	cursor.line++;
	// Bare CR and NUL require the parser's own line/character normalization.
	if (line.includes('\r') || line.includes('\0')) { cursor.whole = true; return; }
	const indent = line.length - line.trimStart().length;
	// Leaving the list that owns an indented fence also ends the fence.
	if (cursor.fence && line.trim() && indent < cursor.fence.indent) {
		cursor.splitting = false;
		cursor.fence = null;
	}
	const fence = cursor.fence;
	if (fence) {
		const close = FENCE.exec(line);
		if (close && /^[ \t]*$/.test(close[3]!) && close[2]![0] === fence.mark[0] && close[2]!.length >= fence.mark.length
			&& (fence.indent ? indent === fence.indent : indent <= 3)) {
			cursor.fence = null;
			// Prose can follow a top-level closing marker without a blank line.
			cursor.afterBlank = fence.indent === 0;
		}
		return;
	}
	// A late definition may change links in any earlier piece.
	if (DEFINITION.test(line) || cursor.label && LABEL_CLOSES.test(line)) { cursor.whole = true; return; }
	cursor.label = !!line.trim() && (LABEL_OPEN.test(line) || cursor.label && LABEL_CONTINUES.test(line));
	if (!cursor.splitting) return;
	if (!line.trim()) { cursor.afterBlank = true; return; }
	if (cursor.afterBlank && start - cursor.pieceStart >= minPieceChars && NOT_A_LIST_ITEM.test(line)) {
		pieces.push(text.slice(cursor.pieceStart, start));
		cursor.pieceStart = start;
	}
	cursor.afterBlank = false;
	if (UNCLEAR_BLOCK.test(line)) { cursor.splitting = false; return; }
	const open = FENCE.exec(line);
	if (open && !(open[2]![0] === '`' && open[3]!.includes('`'))) {
		cursor.fence = { indent: open[1]!.length, mark: open[2]!, start, body: cursor.offset, line: cursor.line };
	}
}

/** Restrict literal rendering to an unindented, parser-confirmed top-level fence. */
function openCodeAt(text: string, cursor: Cursor, previous?: StreamingMarkdown): OpenCode | null {
	const fence = cursor.fence;
	if (!fence || fence.indent !== 0 || fence.body >= text.length) return null;
	const offset = fence.start - cursor.pieceStart;
	if (previous?.checkpoint.fence !== fence || !previous.openCode) {
		const header = text.slice(cursor.pieceStart, fence.body);
		const last = fromMarkdown(header, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children.at(-1);
		if (last?.type !== 'code' || last.position?.start.offset !== offset) return null;
	}
	// For a column-zero fence the source itself holds the finished lines.
	// CommonMark omits exactly one terminal line ending, even for a partial CRLF.
	const end = text.length - (text.endsWith('\r\n') ? 2 : text.endsWith('\n') || text.endsWith('\r') ? 1 : 0);
	if (end <= fence.body) return null;
	return { offset, source: text.slice(fence.body, end), lineCount: cursor.line - fence.line };
}

function scan(text: string, minPieceChars: number, previous: StreamingMarkdown | undefined, live: boolean): StreamingMarkdown {
	const cursor: Cursor = previous ? { ...previous.checkpoint } : {
		offset: 0, pieceStart: 0, line: 0, fence: null, afterBlank: false, splitting: true, label: false, whole: false,
	};
	const pieces = previous ? previous.pieces.slice(0, previous.frozen) : [];
	while (!cursor.whole && cursor.offset < text.length) {
		const end = text.indexOf('\n', cursor.offset);
		if (end < 0) break;
		readLine(cursor, pieces, text, end, minPieceChars);
	}
	const checkpoint = { ...cursor };
	const frozen = pieces.length;
	if (!cursor.whole && cursor.offset < text.length) readLine(cursor, pieces, text, text.length, minPieceChars);
	if (cursor.whole) return { text, pieces: [text], openCode: null, checkpoint, frozen: 0 };

	const openCode = live ? openCodeAt(text, cursor, previous) : null;
	// A stable header keeps the memoized remark subtree intact. The matching
	// pre component receives the body through context until the fence closes.
	pieces.push(text.slice(cursor.pieceStart, openCode ? cursor.fence!.body : text.length));
	// A V8 slice can pin an entire earlier reply. Detach newly rendered pieces
	// before React sees them, including the live tail: a memoized paragraph
	// can keep its first props even after the piece freezes. A piece already
	// spanning half the reply cannot retain more than twice its own size.
	if (live) {
		for (let i = previous?.frozen ?? 0; i < pieces.length; i++) {
			const piece = pieces[i]!;
			if (piece.length * 2 < text.length) pieces[i] = structuredClone(piece);
		}
	}
	return { text, pieces, openCode, checkpoint, frozen };
}

export function splitStreamingMarkdown(text: string, minPieceChars = MIN_PIECE_CHARS): string[] {
	return scan(text, minPieceChars, undefined, false).pieces;
}

/** Pure update. Abandoned React renders cannot advance a committed cursor. */
export function advanceStreamingMarkdown(text: string, previous?: StreamingMarkdown): StreamingMarkdown {
	if (previous?.text === text) return previous;
	return scan(text, MIN_PIECE_CHARS, previous && text.startsWith(previous.text) ? previous : undefined, true);
}

/** Reuse the confirmed literal body when a large fence closes at the end of
 * its piece. Uncertain boundaries still go through the full Markdown grammar. */
export function completedCodePiece(text: string): { header: string; code: LiteralCode } | null {
	if (text.length < 32 * 1024 || text.includes('\r')) return null;
	const closing = /\n {0,3}(\x60{3,}|~{3,})[ \t]*\n*$/.exec(text);
	if (!closing) return null;
	const prefix = text.slice(0, closing.index + 1);
	const frame = advanceStreamingMarkdown(prefix);
	const fence = frame.checkpoint.fence;
	if (!fence || !frame.openCode || frame.pieces.length !== 1 || !closing[1]!.startsWith(fence.mark)
		|| prefix.length - fence.body < 32 * 1024) return null;
	return { header: frame.pieces[0]!, code: { offset: frame.openCode.offset, source: prefix.slice(fence.body) } };
}
