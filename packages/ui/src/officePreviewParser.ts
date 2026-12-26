import { unzipSync, strFromU8 } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import type { OfficeParagraph, OfficePreview, OfficeRun, OfficeSheet, OfficeSlide, OfficeTable } from './officePreviewTypes';

export const OFFICE_LIMITS = { archive: 10 * 1024 * 1024, expanded: 24 * 1024 * 1024, xml: 8 * 1024 * 1024, sheets: 50, rows: 1000, columns: 100, cells: 50_000, blocks: 2000, characters: 2_000_000, slides: 100, slideTexts: 300 } as const;
type Node = Record<string, any>;
const array = (value: any): any[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
function xml(source: string, ordered = false): any {
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('Unsupported XML declaration');
  return new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false, preserveOrder: ordered, processEntities: true }).parse(source);
}
function textValue(value: any): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  return String(value['#text'] ?? '');
}
function richText(value: any): string {
  if (!value) return '';
  return value.t !== undefined ? textValue(value.t) : array(value.r).map(run => textValue(run.t)).join('');
}
function columnIndex(reference: string): number {
  let result = 0; for (const char of reference.match(/^[A-Z]+/i)?.[0].toUpperCase() ?? '') result = result * 26 + char.charCodeAt(0) - 64;
  return result - 1;
}
/** Word content controls can wrap paragraphs, tables, rows, cells or inline runs. */
function* wordContent(nodes: Node[]): Generator<Node> {
  for (const node of nodes) {
    if (!node['w:sdt']) { yield node; continue; }
    for (const child of node['w:sdt']) if (child['w:sdtContent']) yield* wordContent(child['w:sdtContent']);
  }
}

function cellValue(cell: Node, strings: string[]): string {
  const value = textValue(cell.v);
  const formula = textValue(cell.f);
  // An empty <v/> is a valid cached string, but is not a numeric result.
  if (!value && formula && (cell.v === undefined || cell['@_t'] !== 'str')) return `=${formula}`;
  if (cell['@_t'] === 'inlineStr') return richText(cell.is);
  if (cell['@_t'] === 's') return value.trim() ? strings[Number(value)] ?? '' : '';
  if (cell['@_t'] === 'b') {
    if (value === '1' || value === 'true') return 'TRUE';
    if (value === '0' || value === 'false') return 'FALSE';
  }
  return value;
}
const PPT_NAMESPACES = ['http://schemas.openxmlformats.org/presentationml/2006/main', 'http://purl.oclc.org/ooxml/presentationml/main'];
const DRAWING_NAMESPACES = ['http://schemas.openxmlformats.org/drawingml/2006/main', 'http://purl.oclc.org/ooxml/drawingml/main'];
const RELATIONSHIP_NAMESPACES = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'];
const PACKAGE_NAMESPACE = ['http://schemas.openxmlformats.org/package/2006/relationships'];
interface XmlElement {
  name: string;
  namespace: string | undefined;
  namespaces: Map<string, string>;
  attributes: Node;
  children: Node[];
}
// Resolve each element's in-scope declarations. Default namespaces apply to
// elements only; attributes such as the slide's relationship ID need a prefix.
function* elements(nodes: Node[], inherited = new Map<string, string>()): Generator<XmlElement> {
  for (const node of nodes) {
    const attributes = node[':@'] ?? {};
    const namespaces = new Map(inherited);
    for (const [key, value] of Object.entries(attributes)) {
      if (key === '@_xmlns') namespaces.set('', String(value));
      else if (key.startsWith('@_xmlns:')) namespaces.set(key.slice(8), String(value));
    }
    for (const [key, children] of Object.entries(node)) {
      if (key === ':@' || key.startsWith('?') || !Array.isArray(children)) continue;
      const colon = key.indexOf(':');
      yield { name: key.slice(colon + 1), namespace: namespaces.get(colon < 0 ? '' : key.slice(0, colon)), namespaces, attributes, children };
    }
  }
}
function namedElements(nodes: Node[], namespaces: string[], name: string, inherited?: Map<string, string>): XmlElement[] {
  return [...elements(nodes, inherited)].filter(element => element.name === name && namespaces.includes(element.namespace ?? ''));
}
function namedChildren(parent: XmlElement | undefined, namespaces: string[], name: string): XmlElement[] {
  return parent ? namedElements(parent.children, namespaces, name, parent.namespaces) : [];
}
function relationshipId(element: XmlElement): string | undefined {
  for (const [key, value] of Object.entries(element.attributes)) {
    if (!key.startsWith('@_')) continue;
    const colon = key.indexOf(':');
    if (colon >= 0 && key.slice(colon + 1) === 'id' && RELATIONSHIP_NAMESPACES.includes(element.namespaces.get(key.slice(2, colon)) ?? '')) return String(value);
  }
  return undefined;
}
/** Parse only bounded XML parts. External relationships, macros, embedded objects and remote images are never loaded. */
export function parseOfficePreview(bytes: Uint8Array, format: 'docx' | 'xlsx' | 'pptx'): OfficePreview {
  if (bytes.length > OFFICE_LIMITS.archive) throw new Error('Office file is too large');
  let total = 0;
  const parts = unzipSync(bytes, { filter: entry => {
    const wanted = format === 'docx' ? entry.name === 'word/document.xml' : format === 'pptx' ? /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/.test(entry.name) : /^(?:xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/sheet\d+\.xml))$/.test(entry.name);
    if (!wanted) return false;
    total += entry.originalSize;
    if (entry.originalSize > OFFICE_LIMITS.xml || total > OFFICE_LIMITS.expanded) throw new Error('Expanded Office content is too large');
    return true;
  } });
  const read = (name: string, ordered = false) => {
    const bytes = parts[name]; if (!bytes) return null;
    if (bytes.length > OFFICE_LIMITS.xml) throw new Error('Office XML is too large');
    return xml(strFromU8(bytes), ordered);
  };
  if (format === 'docx') {
    const document = read('word/document.xml', true);
    if (!document) throw new Error('Word document body is missing');
    let truncated = false, count = 0, characters = 0, cellsRead = 0;
    function paragraph(nodes: Node[]): OfficeParagraph {
      const runs: OfficeRun[] = []; let heading: number | undefined;
      const append = (text: string, style: Omit<OfficeRun, 'text'>) => {
        const remaining = OFFICE_LIMITS.characters - characters;
        if (text.length > remaining) {
          text = text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, '');
          characters = OFFICE_LIMITS.characters;
          truncated = true;
        } else characters += text.length;
        if (text) runs.push({ text, ...style });
      };
      const walk = (children: Node[], style: Omit<OfficeRun, 'text'> = {}) => {
        for (const node of wordContent(children)) {
          if (node['w:tabs'] || node['w:rPr']) continue;
          if (node['w:pStyle']) { const value = node[':@']?.['@_w:val']; const match = /heading\s*([1-6])/i.exec(String(value)); if (match) heading = Number(match[1]); }
          if (node['w:r']) {
            const properties = (node['w:r'] as Node[]).find(child => child['w:rPr'])?.['w:rPr'] ?? [];
            const enabled = (key: string) => properties.some((child: Node) => key in child && !['0', 'false', 'none'].includes(child[':@']?.['@_w:val']));
            walk(node['w:r'], { bold: enabled('w:b'), italic: enabled('w:i'), underline: enabled('w:u') });
          } else if (node['w:t']) {
            const value = node['w:t'].map((item: Node) => item['#text'] ?? '').join('');
            append(value, style);
          } else if ('w:tab' in node) append('\t', style);
          else if ('w:br' in node || 'w:cr' in node) append('\n', style);
          else for (const [key, value] of Object.entries(node)) if (key !== ':@' && Array.isArray(value)) walk(value, style);
        }
      };
      walk(nodes); return { type: 'paragraph', runs, heading };
    }
    const blocks: (OfficeParagraph | OfficeTable)[] = [];
    const body = document.find((item: Node) => item['w:document'])?.['w:document']?.find((item: Node) => item['w:body'])?.['w:body'];
    if (!Array.isArray(body)) throw new Error('Word document body is invalid');
    for (const node of wordContent(body)) {
      if (!node['w:p'] && !node['w:tbl']) continue;
      if (count++ >= OFFICE_LIMITS.blocks || characters >= OFFICE_LIMITS.characters) { truncated = true; break; }
      if (node['w:p']) blocks.push(paragraph(node['w:p']));
      if (node['w:tbl']) {
        const rows: OfficeParagraph[][][] = [];
        for (const row of wordContent(node['w:tbl'])) {
          if (!row['w:tr']) continue;
          if (rows.length >= OFFICE_LIMITS.rows || characters >= OFFICE_LIMITS.characters || cellsRead >= OFFICE_LIMITS.cells) { truncated = true; break; }
          const cells = [...wordContent(row['w:tr'])].filter(child => child['w:tc']);
          if (cells.length > OFFICE_LIMITS.columns) truncated = true;
          const limited = cells.slice(0, Math.min(OFFICE_LIMITS.columns, OFFICE_LIMITS.cells - cellsRead));
          cellsRead += limited.length;
          if (limited.length < cells.length) truncated = true;
          rows.push(limited.map(cell => [...wordContent(cell['w:tc'])].filter(child => child['w:p']).map(child => paragraph(child['w:p']))));
        }
        blocks.push({ type: 'table', rows });
      }
    }
    return { format, blocks, truncated };
  }
  if (format === 'pptx') {
    const slides: OfficeSlide[] = [];
    let truncated = false, characters = 0;
    // Part filenames are stable identifiers, not presentation order: moving a
    // slide does not rename it, and an archive may contain unreferenced parts.
    const presentation = namedElements(read('ppt/presentation.xml', true) ?? [], PPT_NAMESPACES, 'presentation')[0];
    const entries = namedChildren(namedChildren(presentation, PPT_NAMESPACES, 'sldIdLst')[0], PPT_NAMESPACES, 'sldId');
    if (!entries.length) throw new Error('PowerPoint slides are missing');
    const relations = new Map<string, string>();
    const relationships = namedElements(read('ppt/_rels/presentation.xml.rels', true) ?? [], PACKAGE_NAMESPACE, 'Relationships')[0];
    for (const { attributes: relation } of namedChildren(relationships, PACKAGE_NAMESPACE, 'Relationship')) {
      if (relation['@_TargetMode'] === 'External') continue;
      const target = String(relation['@_Target'] ?? '').replace(/^\//, '');
      const path = target.startsWith('ppt/') ? target : `ppt/${target}`;
      if (/^ppt\/slides\/slide\d+\.xml$/.test(path)) relations.set(relation['@_Id'], path);
    }
    if (entries.length > OFFICE_LIMITS.slides) truncated = true;
    const names = entries.slice(0, OFFICE_LIMITS.slides).map(entry => {
      const id = relationshipId(entry);
      const name = id === undefined ? undefined : relations.get(id);
      if (!name || !parts[name]) throw new Error('PowerPoint slide reference is missing or unsupported');
      return name;
    });
    // Ordered parsing keeps text runs in reading order; only DrawingML text is read.
    for (const name of names) {
      const document = read(name, true);
      if (!document) continue;
      const texts: string[] = [];
      const walk = (nodes: Node[], namespaces?: Map<string, string>): void => {
        for (const element of elements(nodes, namespaces)) {
          if (element.name === 't' && DRAWING_NAMESPACES.includes(element.namespace ?? '')) { for (const item of element.children) {
            const value = String(item['#text'] ?? '');
            characters += value.length;
            if (texts.length >= OFFICE_LIMITS.slideTexts || characters > OFFICE_LIMITS.characters) truncated = true;
            else if (value) texts.push(value);
          } }
          walk(element.children, element.namespaces);
        }
      };
      walk(document);
      slides.push({ index: slides.length + 1, texts });
    }
    return { format, slides, truncated };
  }
  const workbook = read('xl/workbook.xml')?.workbook;
  if (!workbook) throw new Error('Excel workbook is missing');
  const relations = new Map<string, string>();
  for (const relation of array(read('xl/_rels/workbook.xml.rels')?.Relationships?.Relationship)) {
    if (relation['@_TargetMode'] === 'External') continue;
    const target = String(relation['@_Target'] ?? '').replace(/^\//, '');
    const path = target.startsWith('xl/') ? target : `xl/${target}`;
    if (/^xl\/worksheets\/sheet\d+\.xml$/.test(path)) relations.set(relation['@_Id'], path);
  }
  const strings = array(read('xl/sharedStrings.xml')?.sst?.si).map(richText);
  const entries = array(workbook.sheets?.sheet);
  let count = 0, characters = 0, truncated = entries.length > OFFICE_LIMITS.sheets;
  const sheets: OfficeSheet[] = [];
  for (const entry of entries.slice(0, OFFICE_LIMITS.sheets)) {
    const path = relations.get(entry['@_r:id']);
    const worksheet = path && read(path)?.worksheet;
    if (!worksheet) continue;
    const sheet: OfficeSheet = { name: String(entry['@_name'] ?? 'Sheet'), rows: [], columns: 0, truncated: false };
    const rows = array(worksheet.sheetData?.row);
    for (const row of rows) {
      if (sheet.rows.length >= OFFICE_LIMITS.rows || count >= OFFICE_LIMITS.cells || characters >= OFFICE_LIMITS.characters) { sheet.truncated = true; break; }
      const cells: string[] = [];
      let rowNumber = Number(row['@_r']), nextColumn = 0;
      for (const cell of array(row.c)) {
        const reference = cell['@_r'];
        // Omitted coordinates follow the last physical cell, including an empty one.
        const index = reference === undefined ? nextColumn : columnIndex(String(reference));
        nextColumn = index + 1;
        if (!rowNumber && reference) rowNumber = Number(String(reference).match(/\d+$/)?.[0]);
        if (index < 0 || index >= OFFICE_LIMITS.columns || count >= OFFICE_LIMITS.cells) { sheet.truncated = true; continue; }
        let value = cellValue(cell, strings);
        if (value.length > 32_000) { value = value.slice(0, 32_000) + '…'; sheet.truncated = true; }
        characters += value.length; count++;
        if (characters > OFFICE_LIMITS.characters) { sheet.truncated = true; break; }
        cells[index] = value;
      }
      sheet.columns = Math.max(sheet.columns, cells.length);
      sheet.rows.push({ number: rowNumber || (sheet.rows.at(-1)?.number ?? 0) + 1, cells });
    }
    sheets.push(sheet); truncated ||= sheet.truncated;
  }
  if (!sheets.length) throw new Error('Excel worksheets are missing or unsupported');
  return { format, sheets, truncated };
}
