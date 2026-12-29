/** One flat list or GFM table whose completed rows can be parsed in groups. */
export interface MarkdownRows {
  kind: 'ul' | 'ol' | 'table';
  lead: string;
  header: string;
  start?: number;
  groups: string[];
}

const GROUP_SIZE = 16;
const LIST_MARKER = /^(?:([-+*])|(\d{1,9})([.)]))(?: |$)/;

/**
 * Keep the ordinary parser for loose lists, nested blocks, task lists, HTML,
 * definitions and ambiguous boundaries. Each group goes through the same GFM
 * and link plugins as a complete reply. A table repeats its alignment header.
 */
export function splitMarkdownRows(text: string): MarkdownRows | null {
  if (text.length < 256 || !text.includes('\n') || /[<\0]|\]:/.test(text)) return null;
  if (text.includes('\r')) {
    text = text.replaceAll('\r\n', '\n');
    if (text.includes('\r')) return null;
  }
  const lines = text.split('\n');
  while (lines.at(-1) === '') lines.pop();
  if (lines.length < 2 * GROUP_SIZE) return null;
  // A short standalone introduction may share the piece with the rows.
  let first = 0;
  if (lines[1] === '' && /^(?:#{1,6} )?\p{L}/u.test(lines[0]!)) first = 2;
  const lead = first ? structuredClone(lines[0]!) : '';
  const head = lines[first]!;
  let kind: MarkdownRows['kind'], header = '', start: number | undefined;
  if (head.startsWith('|')) {
    const rule = lines[first + 1]!;
    if (!head.endsWith('|') || head.includes('\\') || !/^\|(?:[ \t]*:?-+:?[ \t]*\|)+$/.test(rule)
      || head.split('|').length !== rule.split('|').length) return null;
    kind = 'table';
    header = structuredClone(head + '\n' + rule + '\n');
    first += 2;
    for (let i = first; i < lines.length; i++) if (!lines[i]!.startsWith('|')) return null;
  } else {
    const marker = LIST_MARKER.exec(head);
    if (!marker) return null;
    kind = marker[1] ? 'ul' : 'ol';
    if (marker[2] && Number(marker[2]) !== 1) start = Number(marker[2]);
    for (let i = first; i < lines.length; i++) {
      const line = lines[i]!;
      const row = LIST_MARKER.exec(line);
      if (!row || row[1] !== marker[1] || row[3] !== marker[3]) return null;
      const body = line.slice(row[0].length);
      if (!body && i === lines.length - 1) continue;
      // Reject anything that might open a sub-list, task, fence, blockquote,
      // heading or thematic break. Inline formatting after the text is fine.
      if (!/^[\p{L}\p{N}]/u.test(body) || /^\d{1,9}[.)](?:\s|$)/.test(body)) return null;
    }
  }
  if (lines.length - first < GROUP_SIZE * 2) return null;
  const groups: string[] = [];
  for (let i = first; i < lines.length; i += GROUP_SIZE) {
    const group = lines.slice(i, i + GROUP_SIZE);
    // A one-row tail can otherwise retain the entire backing reply in React.
    groups.push(group.length === 1 ? structuredClone(group[0]!) : group.join('\n'));
  }
  return { kind, lead, header, start, groups };
}
