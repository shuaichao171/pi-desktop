import React, { memo, useMemo, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { t } from '../i18n';
import { font, radius, space, useTheme, type MobileTheme } from '../theme';
import { copyText } from './copy';
import { parseMarkdown, summarizeCodeBlock, type MarkdownBlock } from './parseMarkdown';
export { parseMarkdown, summarizeCodeBlock, type CodeBlockSummary, type MarkdownBlock } from './parseMarkdown';

/**
 * A small Markdown renderer for assistant replies: paragraphs, headings, lists, quotes, rules, fenced code
 * and tables, plus inline code, bold, italic, strikethrough and links. Anything else stays plain text.
 */

// 1 inline code · 2 bold · 3 strikethrough · 4/5 link text/url · 6 italic · 7 bare URL
const INLINE =
  /`([^`\n]+)`|\*\*(\S(?:[^\n]*?\S)??)\*\*(?!\*)|~~([^~\n]+)~~|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|\*([^*\s](?:[^*\n]*?[^*\s])?)\*|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"，。；：！？、）】])/g;

function openLink(url: string) {
  void Linking.openURL(url).catch(() => {});
}

function renderInline(text: string, theme: MobileTheme): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const pattern = new RegExp(INLINE.source, 'g');
  let last = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    // "a*b*c" or "2*3*4" is not emphasis.
    if (match[6] !== undefined && match.index > 0 && /[\w*]/.test(text[match.index - 1])) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    if (match.index > last) out.push(text.slice(last, match.index));
    key += 1;
    if (match[1] !== undefined) {
      out.push(
        <Text key={key} style={[styles.inlineCode, { backgroundColor: theme.surfaceAlt, color: theme.text }]}>
          {` ${match[1]} `}
        </Text>,
      );
    } else if (match[2] !== undefined) {
      out.push(
        <Text key={key} style={styles.bold}>
          {renderInline(match[2], theme)}
        </Text>,
      );
    } else if (match[3] !== undefined) {
      out.push(
        <Text key={key} style={styles.strike}>
          {renderInline(match[3], theme)}
        </Text>,
      );
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const url = match[5];
      out.push(
        <Text key={key} style={{ color: theme.brand }} onPress={() => openLink(url)}>
          {match[4]}
        </Text>,
      );
    } else if (match[6] !== undefined) {
      out.push(
        <Text key={key} style={styles.italic}>
          {renderInline(match[6], theme)}
        </Text>,
      );
    } else if (match[7] !== undefined) {
      const url = match[7];
      out.push(
        <Text key={key} style={{ color: theme.brand }} onPress={() => openLink(url)}>
          {url}
        </Text>,
      );
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Wide characters take about two Latin widths; used to size table columns. */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += char.charCodeAt(0) > 0x2e80 ? 2 : 1;
  return width;
}

function CodeBlock({ lang, text, theme }: { lang: string; text: string; theme: MobileTheme }) {
  const summary = useMemo(() => summarizeCodeBlock(text), [text]);
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const collapsed = userCollapsed ?? summary.defaultCollapsed;
  const label = lang.trim() || t('chat.code.plain');
  const lineMeta = summary.lineCount > 0 && (summary.lineCount > 1 || collapsed)
    ? (summary.lineCount === 1 ? t('chat.code.line') : t('chat.code.lines', { n: summary.lineCount }))
    : null;
  const toggle = () => setUserCollapsed(!collapsed);
  return (
    <Pressable onLongPress={() => copyText(text)} style={[styles.codeBlock, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <View style={[styles.codeHeader, !collapsed ? { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth } : null]}>
        <Pressable onPress={toggle} hitSlop={4} style={styles.codeHeaderToggle} accessibilityRole="button" accessibilityState={{ expanded: !collapsed }}>
          <Text style={[styles.codeLang, { color: theme.textSubtle }]} numberOfLines={1}>
            {collapsed ? '▸' : '▾'} {label}{lineMeta ? ` · ${lineMeta}` : ''}
          </Text>
          <Text style={[styles.codeActionText, { color: theme.textMuted }]}>
            {t(collapsed ? 'chat.code.expand' : 'chat.code.collapse')}
          </Text>
        </Pressable>
        <Pressable onPress={() => copyText(text)} hitSlop={6} style={styles.codeCopyButton} accessibilityRole="button">
          <Text style={[styles.codeActionText, { color: theme.textSubtle }]}>{t('chat.code.copy')}</Text>
        </Pressable>
      </View>
      {collapsed ? (
        summary.preview ? (
          <Pressable onPress={toggle} style={styles.codePreviewWrap}>
            <Text style={[styles.codePreview, { color: theme.textMuted }]} numberOfLines={1}>
              {summary.preview}
            </Text>
          </Pressable>
        ) : null
      ) : (
        <>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.codeBody}>
            <Text style={[styles.code, { color: theme.text }]}>{text || ' '}</Text>
          </ScrollView>
          {summary.defaultCollapsed ? (
            <Pressable
              onPress={toggle}
              style={[styles.codeFooterToggle, { borderTopColor: theme.border }]}
              accessibilityRole="button"
              accessibilityState={{ expanded: true }}
            >
              <Text style={[styles.codeActionText, { color: theme.textMuted }]}>{t('chat.code.collapse')} ▴</Text>
            </Pressable>
          ) : null}
        </>
      )}
    </Pressable>
  );
}

function Table({ rows, theme }: { rows: string[][]; theme: MobileTheme }) {
  const columns = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, col) => {
    const longest = Math.max(...rows.map((row) => displayWidth(row[col] ?? '')));
    return Math.min(220, Math.max(56, longest * 7.5 + 20));
  });
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View style={[styles.table, { borderColor: theme.border }]}>
        {rows.map((row, rowIndex) => (
          <View
            key={rowIndex}
            style={[
              styles.tableRow,
              { borderColor: theme.border, backgroundColor: rowIndex === 0 ? theme.surface : 'transparent' },
              rowIndex === 0 ? null : styles.tableRowBorder,
            ]}
          >
            {widths.map((width, col) => (
              <Text
                key={col}
                style={[styles.tableCell, { width, color: theme.text, fontWeight: rowIndex === 0 ? '600' : '400' }]}
              >
                {renderInline(row[col] ?? '', theme)}
              </Text>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const HEADING_SIZES = [19, 17, 16, 15, 15, 15];

function Block({ block, theme }: { block: MarkdownBlock; theme: MobileTheme }) {
  switch (block.kind) {
    case 'para':
      return <Text style={[styles.text, { color: theme.text }]}>{renderInline(block.text, theme)}</Text>;
    case 'heading':
      return (
        <Text style={[styles.heading, { color: theme.text, fontSize: HEADING_SIZES[block.level - 1] }]}>
          {renderInline(block.text, theme)}
        </Text>
      );
    case 'list':
      return (
        <View style={styles.list}>
          {block.items.map((item, index) => {
            const ordered = /\d/.test(item.marker);
            return (
              <View key={index} style={[styles.listItem, { paddingLeft: item.indent * 16 }]}>
                <Text style={[styles.text, ordered ? styles.orderedMarker : styles.bulletMarker, { color: theme.textSubtle }]}>
                  {ordered ? item.marker.replace(')', '.') : item.indent > 0 ? '◦' : '•'}
                </Text>
                <Text style={[styles.text, styles.listText, { color: theme.text }]}>{renderInline(item.text, theme)}</Text>
              </View>
            );
          })}
        </View>
      );
    case 'quote':
      return (
        <View style={[styles.quote, { borderLeftColor: theme.border }]}>
          <Text style={[styles.text, { color: theme.textSubtle }]}>{renderInline(block.text, theme)}</Text>
        </View>
      );
    case 'rule':
      return <View style={[styles.rule, { backgroundColor: theme.border }]} />;
    case 'code':
      return <CodeBlock lang={block.lang} text={block.text} theme={theme} />;
    case 'table':
      return <Table rows={block.rows} theme={theme} />;
  }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const theme = useTheme();
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <View style={styles.root}>
      {blocks.map((block, index) => (
        <Block key={index} block={block} theme={theme} />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { gap: 10 },
  text: { fontSize: font.body, lineHeight: 23 },
  heading: { fontWeight: '700', lineHeight: 25, marginTop: 4 },
  bold: { fontWeight: '700' },
  italic: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through' },
  inlineCode: { fontFamily: 'monospace', fontSize: font.small },
  list: { gap: 4 },
  listItem: { flexDirection: 'row' },
  bulletMarker: { width: 16 },
  orderedMarker: { minWidth: 22, paddingRight: 4 },
  listText: { flex: 1 },
  quote: { borderLeftWidth: 3, paddingLeft: space.md },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: space.xs },
  codeBlock: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  codeHeader: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.md, paddingVertical: 8, gap: space.sm },
  codeHeaderToggle: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  codeCopyButton: { paddingLeft: space.xs },
  codeLang: { fontSize: 12, fontWeight: '600', flexShrink: 1 },
  codeActionText: { fontSize: 11.5, fontWeight: '500' },
  codePreviewWrap: { paddingHorizontal: space.md, paddingBottom: 8 },
  codePreview: { fontFamily: 'monospace', fontSize: 11.5, lineHeight: 16 },
  codeBody: { paddingHorizontal: space.md, paddingVertical: 10 },
  code: { fontFamily: 'monospace', fontSize: 12.5, lineHeight: 19 },
  codeFooterToggle: { alignItems: 'center', paddingVertical: 7, borderTopWidth: StyleSheet.hairlineWidth },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.sm, overflow: 'hidden' },
  tableRow: { flexDirection: 'row' },
  tableRowBorder: { borderTopWidth: StyleSheet.hairlineWidth },
  tableCell: { fontSize: font.small, lineHeight: 19, paddingHorizontal: space.sm, paddingVertical: 6 },
});
