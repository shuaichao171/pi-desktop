/**
 * Splits a growing Markdown reply into pieces that render exactly like the whole
 * text, so a streamed token re-parses only the last piece instead of the entire
 * reply.
 *
 * A cut is made only before an unindented line that follows a blank line and
 * cannot continue a list: there every list, quote and table above has ended.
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

export function splitStreamingMarkdown(text: string, minPieceChars = MIN_PIECE_CHARS): string[] {
	const pieces: string[] = [];
	let pieceStart = 0;
	let fence: { indent: number; mark: string } | null = null;
	let afterBlank = false;
	let splitting = true;
	let label = false;
	for (let start = 0; start < text.length;) {
		const newline = text.indexOf('\n', start);
		const end = newline < 0 ? text.length : newline;
		const line = text.slice(start, end).replace(/\r$/, '');
		const lineStart = start;
		start = end + 1;
		const indent = line.length - line.trimStart().length;
		// Leaving the list that owns an indented fence also ends the fence.
		if (fence && line.trim() && indent < fence.indent) { splitting = false; fence = null; }
		// A definition may arrive long after the cuts it invalidates.
		if (!fence && (DEFINITION.test(line) || label && LABEL_CLOSES.test(line))) return [text];
		label = !fence && !!line.trim() && (LABEL_OPEN.test(line) || label && LABEL_CONTINUES.test(line));
		if (!splitting) continue;
		if (!line.trim()) { afterBlank = true; continue; }
		if (fence) {
			const close = FENCE.exec(line);
			if (close && !close[3]!.trim() && close[2]![0] === fence.mark[0] && close[2]!.length >= fence.mark.length
				&& (fence.indent ? indent === fence.indent : indent <= 3)) { fence = null; afterBlank = false; }
			continue;
		}
		if (afterBlank && lineStart - pieceStart >= minPieceChars && NOT_A_LIST_ITEM.test(line)) {
			pieces.push(text.slice(pieceStart, lineStart));
			pieceStart = lineStart;
		}
		afterBlank = false;
		if (UNCLEAR_BLOCK.test(line)) { splitting = false; continue; }
		const open = FENCE.exec(line);
		if (open && !(open[2]![0] === '`' && open[3]!.includes('`'))) fence = { indent: open[1]!.length, mark: open[2]! };
	}
	pieces.push(text.slice(pieceStart));
	return pieces;
}
