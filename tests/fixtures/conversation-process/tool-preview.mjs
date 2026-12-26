// node tests/fixtures/model-settings/run.mjs --run --scenario=../conversation-process/tool-preview.mjs
export default async function toolPreview(review) {
  await review.reducedMotion(true);
  await review.waitFor('window.__modelReview?.ready === true');
  await review.viewport(1080, 760);
  await review.evaluate(`(() => {
    const { snapshot, emitAgent } = window.__modelReview;
    const runId = 'preview-run';
    const tool = {
      id: 'fixture-log', runId, order: 1, tool: 'mcp_build_log', title: '获取构建记录', status: 'done',
      detail: 'Build started\\nChecking 1,248 files…\\n\\n…\\n\\nTests passed\\nBuild completed.',
      detailTruncated: true, outputArchived: true,
    };
    Object.assign(snapshot, { status: 'idle', historyTotal: 3, activities: [tool],
      runs: [{ id: runId, startedAt: 1000, finishedAt: 5000, status: 'completed' }],
      messages: [
        { id: 'q', role: 'user', text: '查看构建记录。', order: 0, runId, status: 'done' },
        { id: 'a', role: 'assistant', text: '构建已完成。', order: 2, runId, status: 'done' },
      ] });
    window.piDesktop.getSessionOutput = async request => {
      window.__outputRequest = request;
      return { entryId: 'entry-log', tool: tool.tool, partial: false, offset: 0, text: 'Build started\\nMiddle marker\\nBuild completed.' };
    };
    emitAgent({ ...structuredClone(snapshot), type: 'ready' });
    emitAgent({ type: 'status', status: 'idle' });
  })()`);
  await review.waitFor('!!document.querySelector(".pd-turn-summary")');
  await review.click('.pd-turn-summary');
  await review.click('.pd-activity-head');
  await review.waitFor('document.querySelector(".pd-activity-note")?.textContent.includes("首尾预览")');
  await review.assert('!document.querySelector(".pd-activity-detail").textContent.includes("48000")', 'Archived output has its own notice');
  await review.screenshot('archived-preview');
  await review.click('.pd-activity-output-actions button:first-child');
  await review.waitFor('document.querySelector(".pd-record-reader")?.textContent.includes("Middle marker")');
  await review.assert('window.__outputRequest.toolCallId === "fixture-log"', 'The preview opens the same tool output');
  await review.screenshot('archived-full');
}
