import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));

test('conversation Markdown renders local references as file actions while preserving web links and code', async () => {
  const { createElement } = await import(pathToFileURL(uiRequire.resolve('react')).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(uiRequire.resolve('react-dom/server')).href);
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve('vite')).href);
  const server = await createServer({ root: fileURLToPath(new URL('../packages/ui', import.meta.url)), configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' });
  try {
    const { ConversationMarkdown } = await server.ssrLoadModule('/src/components/ConversationMarkdown.tsx');
    const { classifyMarkdownImage } = await server.ssrLoadModule('/src/components/MarkdownImage.tsx');
    const render = source => renderToStaticMarkup(createElement(ConversationMarkdown, null, source));
    const source = [
      '[报告](<C:/output/报告 final.md>)',
      '[相对报告](<reports/最终 报告.pdf>)',
      '[本地链接](file:///C:/output/report.pdf)',
      '`src/main.ts:12:4` 和 README.md。',
      '[网页](https://example.com/report.pdf)',
      '[危险](javascript:alert)',
      '`npm run build` 与 `foo.someMethod`',
      '```ts\nconst file = "src/fenced.ts";\n```',
    ].join('\n\n');
    const html = render(source);
    assert.equal((html.match(/class="pd-result-file-link"/g) ?? []).length, 5);
    assert.match(html, /data-result-file="C:\/output\/报告 final.md"/);
    assert.match(html, /data-result-file="reports\/最终 报告.pdf"/);
    assert.match(html, /data-result-file="src\/main.ts"[^>]*><code>src\/main.ts:12:4<\/code>/);
    assert.match(html, /<a href="https:\/\/example.com\/report.pdf">网页<\/a>/);
    assert.doesNotMatch(html, /href="javascript:/);
    assert.match(html, /<code>npm run build<\/code>/);
    assert.match(html, /<code>foo.someMethod<\/code>/);
    assert.match(html, /pd-code-block/);
    assert.doesNotMatch(html, /data-result-file="src\/fenced.ts"/);
    assert.match(render('[encoded](C%3A%2Foutput%2Ffile.txt)'), /data-result-file="C:\/output\/file.txt"/);
    assert.match(render('[查看效果截图](/E:/project/out/plugin-recommendations.png)'), /class="pd-result-file-link" data-result-file="E:\/project\/out\/plugin-recommendations.png"[^>]*>查看效果截图<\/a>/);
    assert.match(render('[截图](</E:/output/截图 final.png>)'), /data-result-file="E:\/output\/截图 final.png"/);
    assert.match(render('[encoded](/E%3A%2Foutput%2Fchart.png)'), /data-result-file="E:\/output\/chart.png"/);
    assert.match(render('`/E:/project/src/main.ts:12:4`'), /data-result-file="E:\/project\/src\/main.ts"[^>]*><code>\/E:\/project\/src\/main.ts:12:4<\/code>/);
    assert.doesNotMatch(render('[bad](javascript%3Aalert)'), /pd-result-file-link|href="javascript:/);
    // CommonMark eats "\." and "\_" inside Windows paths; the raw source is restored.
    const windows = render([
      '[ci](E:\\proj\\.github\\workflows\\ci.yml)',
      '[draft](C:\\work\\_draft\\a.md)',
      '打开 E:\\proj\\.vscode\\settings.json 查看，\\*字面星号\\* 保持转义。',
      '[ref][r]\n\n[r]: D:\\repo\\.claude\\notes.md',
      '[slash](/E:\\work\\_draft\\chart.png)',
    ].join('\n\n'));
    assert.match(windows, /data-result-file="E:\\proj\\.github\\workflows\\ci.yml"/);
    assert.match(windows, /data-result-file="C:\\work\\_draft\\a.md"/);
    assert.match(windows, /data-result-file="E:\\proj\\.vscode\\settings.json"/);
    assert.match(windows, /data-result-file="D:\\repo\\.claude\\notes.md"/);
    assert.match(windows, /data-result-file="E:\\work\\_draft\\chart.png"/);
    assert.match(windows, /\*字面星号\*/);
    assert.doesNotMatch(windows, /\\\*字面星号/);
    assert.doesNotMatch(windows, /proj\.github|work_draft/);
    // Images: remote ones never load in the app; inline data images render; others fall back to text.
    const images = render('![架构图](https://example.com/a.png) ![点](data:image/png;base64,iVBORw0KGgo=) ![脚本](javascript:alert(1))');
    assert.match(images, /class="pd-md-image-link" href="https:\/\/example.com\/a.png"[^>]*>[\s\S]*架构图[\s\S]*example\.com/);
    assert.doesNotMatch(images, /<img[^>]+src="https:/);
    assert.match(images, /class="pd-md-image"[^>]*><img src="data:image\/png;base64,iVBORw0KGgo="/);
    assert.match(images, /pd-md-image-alt">\[脚本\]/);
    assert.doesNotMatch(images, /javascript:/);
    // Local image syntax must reach the file loader, not silently become [alt].
    for (const destination of [
      '/E:/project/out/automation-home-wide.png',
      '</E:/output/截图 final.png>',
      '/E%3A%2Foutput%2Fchart.png',
      '/E:\\work\\_draft\\chart.png',
      'file:///E:/output/chart.png',
      './output/chart.png',
    ]) {
      const localImage = render(`![自动化界面效果图](${destination})`);
      assert.match(localImage, /pd-md-image-alt" role="status"/, destination);
      assert.doesNotMatch(localImage, /\[自动化界面效果图\]|<img[^>]+src="(?:file:|\/E:)/, destination);
    }
    assert.equal(classifyMarkdownImage('/E:/project/out/chart.png'), 'local');
    for (const blocked of ['javascript:alert(1)', '//server/share/a.png', 'file://server/share/a.png', 'data:image/svg+xml;base64,PHN2Zz4=']) {
      assert.equal(classifyMarkdownImage(blocked), 'none', blocked);
    }
    // Tables carry the copy/CSV/preview toolbar around a scrollable table.
    const table = render('| 名称 | 值 |\n| --- | --- |\n| a | 1 |');
    assert.match(table, /class="pd-md-table"[\s\S]*role="toolbar"[\s\S]*class="pd-md-table-scroll"><table>/);
    // Ordinary escapes outside Windows paths are untouched.
    assert.match(render('价格 \\$5 与 a\\_b'), /价格 \$5 与 a_b/);
  } finally { await server.close(); }
});
