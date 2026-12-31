import { openWorkbenchTool } from './open-workbench-tool.mjs';
// Prepared without launching UI. The root runs this in its isolated renderer.
export default async function workbenchFeatures(review) {
  await review.reducedMotion(true);
  await review.waitFor('window.__modelReview?.ready===true');
  await review.viewport(1440, 1000);
  await review.evaluate(`(() => {
    const fixture=window.__modelReview, cwd=fixture.snapshot.cwd;
    const state={scopes:[],generated:[],commits:[],previews:0,pushes:0,prs:0,acks:[],terminal:null};
    const mock=(name,fn)=>{window.piDesktop[name]=async(...args)=>{fixture.calls.push({name,args:structuredClone(args)});return fn(...args);};};
    mock('listWorkspaceEntries',()=>[]);
    mock('getWorkspaceGitStatus',()=>({isRepository:true,branch:'codex/review',entries:[{path:'partial.ts',status:'MM'}],truncated:false}));
    mock('getWorkspaceGitGraph',()=>[]);
    mock('getWorkspaceCommitPreview',request=>{state.scopes.push(request.scope);return {id:'preview-'+request.scope,cwd,scope:request.scope,branch:'codex/review',head:'a'.repeat(40),files:[{path:request.scope==='stagedOnly'?'partial-index.ts':'full-worktree.ts',status:'M'}],additions:request.scope==='stagedOnly'?12:51,deletions:request.scope==='stagedOnly'?3:14,context:request.scope==='stagedOnly'?'INDEX_CONTENT_ONLY':'ALL_CONTENT',createdAt:new Date().toISOString(),truncated:false};});
    mock('generateCommitMessage',context=>{state.generated.push(context);return 'Commit approved index';});
    mock('commitWorkspacePreview',request=>{state.commits.push(request);return 'abcdef123456';});
    mock('getFileCheckpoint',()=>({id:'checkpoint',version:'v1',cwd,sessionId:fixture.snapshot.sessionId,completedAt:new Date().toISOString(),restored:false,files:[
      {path:'ready.txt',kind:'modified',status:'ready',diff:'--- a/ready.txt\\n+++ b/ready.txt\\n-old\\n+replacement'},
      {path:'manual.txt',kind:'modified',status:'conflict',reason:'回合后文件已改变，不能覆盖当前内容'},
      {path:'image.png',kind:'modified',status:'uncovered',reason:'二进制文件未覆盖'},
    ]}));
    mock('rewindFileCheckpoint',()=>{throw new Error('Conflicting checkpoint must never submit');});
    mock('listTaskWorktrees',()=>[{id:'tree-1',project:cwd,cwd:'C:/fixture/worktrees/task-one',branch:'codex/task-one',ref:'HEAD',commit:'b'.repeat(40),createdAt:new Date().toISOString(),sessionPath:'C:/fixture/task-one.jsonl'}]);
    mock('getGitDeliveryPreview',()=>({id:'delivery-'+(++state.previews),cwd,savedPr:state.prs ? 'https://github.com/example/review/pull/17' : undefined,branch:'codex/review',head:'c'.repeat(40),upstream:null,ghAvailable:true,remotes:[{name:'origin',url:'https://github.com/example/review.git',github:true}]}));
    mock('pushWorkspaceBranch',()=>{if(++state.pushes===1)throw new Error('Mock non-fast-forward; fetch and inspect');return {branch:'codex/review',head:'c'.repeat(40),remote:'origin'};});
    mock('createWorkspaceDraftPr',()=>{state.prs++;return {branch:'codex/review',head:'c'.repeat(40),remote:'origin',url:'https://github.com/example/review/pull/17',existing:true};});
    mock('getWorkspaceTerminal',()=>state.terminal);
    window.piDesktop.onWorkspaceTerminalEvent=()=>()=>{};
    mock('openWorkspaceTerminal',()=>state.terminal={id:'terminal-1',cwd,shell:'mock interactive shell',running:true,output:'PTY 中文输出\\r\\n$ ',sequence:1,truncated:false});
    mock('acknowledgeWorkspaceTerminal',request=>state.acks.push(request));
    mock('resizeWorkspaceTerminal',()=>{});mock('writeWorkspaceTerminal',()=>{});
    mock('closeWorkspaceTerminal',()=>{state.terminal=null;});
    window.__workbenchFeatures=state;
  })()`);
  await review.click('.pd-chat-header-more');
  await review.evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(button=>/提交|Commit/.test(button.textContent)).click()`);
  await review.waitFor('Boolean(document.querySelector(".pd-commit-include-unstaged input:not(:disabled)"))');
  await review.click('.pd-commit-include-unstaged input');
  await review.waitFor('document.querySelector(".pd-commit-diff-additions")?.textContent === "+12"');
  await review.assert('document.querySelector("#pd-commit-message").value === "" && document.querySelector("[data-action=commit]").disabled === false', 'Blank messages remain submittable after changing scope');
  await review.screenshot('commit-staged-only-preview');
  // An empty message is generated from the exact scoped preview during submission.
  await review.click('.pd-commit-actions [data-action="commit"]');
  await review.waitFor('window.__workbenchFeatures.commits.length===1');
  await review.assert('window.__workbenchFeatures.generated[0]==="INDEX_CONTENT_ONLY"','Generated message uses staged-only content');
  await review.assert('window.__workbenchFeatures.commits[0].id==="preview-stagedOnly"','Commit consumes the exact preview identity');
  await review.waitFor('!document.querySelector(".pd-commit-dialog")');

  await openWorkbenchTool(review, 'git');
  await review.click('[data-feature=checkpoint]');
  await review.waitFor('document.querySelector(".pd-feature-dialog")?.textContent.includes("manual.txt")');
  await review.assert('[...document.querySelectorAll(".pd-feature-dialog button")].find(button=>button.textContent.includes("确认撤销")).disabled','External edits block destructive checkpoint rewind');
  await review.assert('document.querySelector(".pd-feature-dialog").getBoundingClientRect().left>300 && document.querySelector(".pd-feature-dialog").getBoundingClientRect().top>100','Native feature dialog is centered despite global margin reset');
  await review.screenshot('checkpoint-conflict-preview');
  await review.assert('!document.querySelector(".pd-checkpoint-tier .pd-workbench-reader")','Collapsed files do not build diff readers');
  await review.click('.pd-checkpoint-tier.is-safe summary');
  await review.waitFor('document.querySelector(".pd-checkpoint-tier details[open] .pd-workbench-reader-body")?.textContent.includes("replacement")');
  await review.assert('document.querySelectorAll(".pd-checkpoint-tier .pd-workbench-reader").length===1','Only the selected diff mounts a reader');
  await review.fill('.pd-checkpoint-tier .pd-workbench-reader-find input', 'replacement');
  await review.waitFor('document.querySelector(".pd-checkpoint-tier .pd-workbench-reader-tools [role=status]")?.textContent==="1/1"');
  await review.screenshot('checkpoint-expanded-diff');
  await review.click('.pd-checkpoint-tier.is-safe summary');
  await review.waitFor('!document.querySelector(".pd-checkpoint-tier .pd-workbench-reader")');
  await review.key('Escape');
  await review.assert('document.activeElement?.getAttribute("data-feature")==="checkpoint"','Native modal restores checkpoint trigger focus');
  await review.click('[data-feature=worktree]');
  await review.waitFor('document.querySelector(".pd-feature-worktree")?.textContent.includes("codex/task-one")');
  await review.screenshot('managed-worktree-list');
  await review.key('Escape');
  const delivery = async () => {
    await review.click('[data-feature=delivery]');
    await review.waitFor('Boolean(document.querySelector(".pd-feature-dialog select"))');
  };
  const push = '.pd-operation-notice[data-operation-id^="git-delivery-push:"]';
  const pr = '.pd-operation-notice[data-operation-id^="git-delivery-pr:"]';
  await delivery();
  await review.clickText('.pd-feature-dialog button', '普通推送并设置上游');
  await review.waitFor(`!document.querySelector(".pd-feature-dialog") && document.querySelector('${push}.is-error[role=alert]')?.textContent.includes("non-fast-forward")`);
  await review.assert(`!document.querySelector('${push}.is-success') && window.__workbenchFeatures.pushes===1 && window.__workbenchFeatures.prs===0`, 'Failed background push never shows success or creates a PR');
  await review.click(push + ' .pd-operation-notice-retry');
  await review.waitFor(`document.querySelector('${push}.is-success')?.textContent.includes("已将 cccccccccccc 推送至 origin/codex/review")`);
  await delivery();
  await review.fill('.pd-feature-dialog form label:nth-child(2) input','Review approved changes');
  await review.click('.pd-feature-dialog form button[type=submit]');
  await review.waitFor(`!document.querySelector(".pd-feature-dialog") && document.querySelector('${pr}.is-success')?.textContent.includes("https://github.com/example/review/pull/17")`);
  await review.assert(`document.querySelector('${pr}').textContent.includes('现有 PR') && document.querySelector('${pr} .pd-operation-notice-retry')?.textContent === '打开 PR'`, 'A background draft request exposes the existing PR and an explicit open action');
  await delivery();
  await review.waitFor('document.querySelector(".pd-feature-dialog a")?.href==="https://github.com/example/review/pull/17"');
  await review.assert('window.__workbenchFeatures.pushes===2 && window.__workbenchFeatures.prs===1','Push and draft PR remain separate explicit mock actions');
  await review.assert(`(() => {
    const calls = window.__modelReview.calls;
    const pushes = calls.filter(call => call.name === 'pushWorkspaceBranch').map(call => call.args[0]);
    const draft = calls.find(call => call.name === 'createWorkspaceDraftPr').args[0];
    return pushes.length === 2 && pushes.every(request => request.id === 'delivery-1' && request.remote === 'origin')
      && draft.id === 'delivery-2' && draft.remote === 'origin' && draft.base === 'main' && draft.title === 'Review approved changes';
  })()`, 'Retry preserves the original delivery preview while the separate PR uses the newly opened preview and chosen title');
  await review.screenshot('delivery-existing-pr');
  await review.viewport(760,900);
  await review.screenshot('delivery-compact');
  await review.viewport(1440,1000);
  await review.key('Escape');
  await openWorkbenchTool(review, 'terminal');
  await review.click('.pd-terminal-pane .pd-feature-toolbar button:first-of-type');
  await review.waitFor('document.querySelector(".pd-terminal-pane")?.textContent.includes("mock interactive shell") && window.__workbenchFeatures.acks.length>0');
  await openWorkbenchTool(review, 'git');
  await openWorkbenchTool(review, 'terminal');
  await review.assert('window.__modelReview.calls.filter(call=>call.name==="openWorkspaceTerminal").length===1 && Boolean(document.querySelector(".xterm"))','Tab switch retains terminal without starting another process');
  await review.screenshot('interactive-terminal-retained');
  await review.click('.pd-terminal-pane .pd-feature-toolbar button:first-of-type');
  await review.waitFor('window.__workbenchFeatures.terminal===null');
}

if(process.argv.includes('--check')) {
  let count=0;const compile=expression=>{new Function(expression);count++;};
  await workbenchFeatures({evaluate:async x=>compile(x),waitFor:async x=>compile(x),assert:async x=>compile(x),click:async()=>{},clickText:async()=>{},screenshot:async()=>{},viewport:async()=>{},fill:async()=>{},key:async()=>{},reducedMotion:async()=>{}});
  console.log(`Prepared ${count} feature expressions; no browser launched.`);
}
