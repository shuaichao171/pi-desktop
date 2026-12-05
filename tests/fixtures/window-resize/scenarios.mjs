// Continuous horizontal resize profiling through an owned renderer test browser.
// node tests/fixtures/model-settings/run.mjs --run --scenario=../window-resize/scenarios.mjs
function installResizeFixture(messageCount) {
  const fixture = window.__modelReview, bridge = window.piDesktop;
  const state = window.__resizeReview = { commits: 0, resizeObservers: 0, rectReads: 0, rectReaders: {}, longTasks: [] };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, inject: () => 1,
    onCommitFiberRoot: () => { state.commits++; },
    onCommitFiberUnmount: () => {},
  };
  const NativeObserver = window.ResizeObserver;
  window.ResizeObserver = class extends NativeObserver {
    constructor(callback) { super((entries, observer) => { state.resizeObservers++; callback(entries, observer); }); }
  };
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    state.rectReads++;
    const key = `${this.tagName}.${typeof this.className === 'string' ? this.className : ''}`.slice(0, 120);
    state.rectReaders[key] = (state.rectReaders[key] ?? 0) + 1;
    return rect.call(this);
  };
  const observer = new PerformanceObserver(list => { state.longTasks.push(...list.getEntries().map(entry => entry.duration)); });
  observer.observe({ type: 'longtask', buffered: false });
  state.reset = () => { state.commits = 0; state.resizeObservers = 0; state.rectReads = 0; state.rectReaders = {}; state.longTasks = []; };
  const home = fixture.snapshot.cwd;
  const projects = Array.from({ length: 12 }, (_, index) => `C:\\resize-fixture\\Project-${index + 1}`);
  const rows = Object.fromEntries([home, ...projects].map((cwd, project) => [cwd, Array.from({ length: 6 }, (_, index) => ({
    id: `project-${project}-session-${index}`, path: `${cwd}\\session-${index}.jsonl`, name: `项目 ${project} 的第 ${index + 1} 个会话：用于观察窗口宽度变化时的布局开销`,
    firstMessage: '查看项目并继续工作', modified: '2026-12-01T00:00:00Z', messageCount: 24,
  }))]));
  bridge.listWorkspaces = async () => [home, ...projects];
  bridge.listSessions = async cwd => structuredClone(rows[cwd] ?? []);
  bridge.listPinnedWorkspaces = async () => [];
  bridge.listSessionGroups = async () => [];
  const messages = Array.from({ length: messageCount }, (_, index) => ({
    id: `resize-message-${index}`, order: index, role: index % 2 === 0 ? 'user' : 'assistant', status: 'done',
    text: index % 2 === 0 ? `问题 ${index / 2 + 1}：检查窗口宽度改变后是否发生卡顿。`
      : `回答 ${Math.ceil(index / 2)}：\n\n${'这是一段正常的中文回答，包含连续排版内容与多个需要换行的句子，用于模拟项目中持续多轮的对话。'.repeat(5)}\n\n- 保持文字内容与阅读位置稳定\n- 窗口宽度变化后重新换行\n\n\`\`\`typescript\nconst message = "window resize";\nconsole.log(message);\n\`\`\``,
  }));
  Object.assign(fixture.snapshot, { messages, activities: [], runs: [], historyTotal: messages.length, status: 'idle', error: null });
}

export default async function windowResizeScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  const widths = [...Array.from({ length: 30 }, (_, index) => 1440 - index * 12), ...Array.from({ length: 30 }, (_, index) => 1092 + index * 12)];
  for (const [name, messages] of [['empty', 0], ['long', 240]]) {
    await review.viewport(1440, 1000);
    await review.reloadWithFixture(`(${installResizeFixture.toString()})(${messages})`);
    await review.waitFor('document.querySelectorAll(".pd-sidebar-group[data-project-path]").length >= 12');
    if (messages) await review.waitFor('Boolean(document.querySelector("[data-message-id=resize-message-239]"))');
    await review.evaluate('new Promise(resolve => setTimeout(resolve, 700))');
    await review.evaluate('window.__resizeReview.reset()');
    await review.profileResize(`resize-${name}`, widths, 1000);
    await review.record(`resize-${name}-counters`, '(() => { const s = window.__resizeReview; return { commits: s.commits, resizeObservers: s.resizeObservers, rectReads: s.rectReads, rectReaders: s.rectReaders, longTasks: s.longTasks, renderedMessages: document.querySelectorAll("[data-message-id]").length }; })()');
    await review.assert('document.documentElement.scrollWidth <= innerWidth', 'Horizontal resizing keeps the page within the viewport');
    await review.screenshot(`resize-${name}-final`);
  }
}
