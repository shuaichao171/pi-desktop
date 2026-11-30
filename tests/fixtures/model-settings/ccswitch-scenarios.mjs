// Dedicated headless renderer fixture: dummy links only, no desktop CUA or live browser.
export default async function ccSwitchScenarios(review) {
  const link = (extra = {}) => 'ccswitch://v1/import?' + new URLSearchParams({ resource: 'provider', app: 'codex', name: 'Review Relay', endpoint: 'https://relay.example.invalid', apiKey: 'dummy-review-key', model: 'review-model', ...extra });
  const config = Buffer.from(JSON.stringify({ config: 'model_provider="sub2api"\n[model_providers.sub2api]\nwire_api="responses"\nhttp_headers={"x-openai-actor-authorization"="local-image-extension"}' })).toString('base64');
  const script = '(() => { throw new Error("DO NOT EXECUTE"); })()';
  const valid = link({ config, usageScript: Buffer.from(script).toString('base64'), usageEnabled: 'true', usageAutoInterval: '30' });
  const count = name => `window.__modelReview.calls.filter(c=>c.name===${JSON.stringify(name)}).length`;
  const lastSave = `window.__modelReview.calls.filter(c=>c.name==='saveCustomProvider').at(-1)?.args[0]`;
  const openImport = async () => {
    await review.click('[data-action="add-provider"]');
    await review.click('[data-action="import-ccswitch"]');
    await review.waitFor('Boolean(document.querySelector("[data-ccswitch-import]"))');
  };
  await review.waitFor('window.__modelReview?.ready===true');
  await review.click('.pd-settings-entry');
  await review.clickText('.pd-settings-nav button', '模型管理');
  await review.waitFor('Boolean(document.querySelector(".pd-model-settings"))');
  await openImport();
  await review.assert(`document.querySelector('[data-field="ccswitch.link"]').type==='password'`, 'Import URL is masked by default');
  await review.fill('[data-field="ccswitch.link"]', 'https://example.invalid/?apiKey=dummy-review-key');
  await review.click('[data-action="parse-ccswitch"]');
  await review.assert('document.querySelector("[data-ccswitch-import] [role=alert]")?.textContent.includes("无效") && !document.querySelector("[role=alert]").textContent.includes("dummy-review-key")', 'Bad link errors do not expose secret input');
  await review.assert(`${count('saveCustomProvider')}===0 && ${count('discoverProviderModels')}===0`, 'Invalid parse has no writes or network discovery');
  await review.fill('[data-field="ccswitch.link"]', valid);
  await review.click('[data-action="parse-ccswitch"]');
  await review.waitFor('Boolean(document.querySelector(".pd-cc-import-review"))');
  await review.assert(`!document.querySelector('[data-ccswitch-import]') && document.querySelector('[data-field="provider.baseUrl"]').value==='https://relay.example.invalid/v1' && document.querySelector('[data-field="provider.api"]').value==='openai-responses'`, 'Parse clears link entry and prefills the protocol-correct base URL');
  await review.assert(`document.querySelector('[data-field="provider.apiKey"]').type==='password' && !document.querySelector('[data-field="ccswitch.headers"]').checked && !document.querySelector('[data-field="ccswitch.usage"]').checked`, 'Keys are masked; headers and usage scripts require explicit opt-in');
  await review.assert(`${count('saveCustomProvider')}===0 && ${count('discoverProviderModels')}===0`, 'Preview neither saves nor fetches automatically');
  await review.click('[data-field="ccswitch.revealHeaders"]');
  await review.assert(`document.querySelector('[data-field="header.value"]').type==='text' && document.querySelector('[data-field="header.value"]').value==='local-image-extension'`, 'Header values can be reviewed explicitly');
  await review.key('Escape');
  await review.waitFor(`Boolean(document.querySelector('[data-action="discard-model-draft"]'))`);
  await review.click('[data-action="discard-model-draft"]');
  await review.assert(`${count('saveCustomProvider')}===0`, 'Discarding parsed draft makes no writes');

  await openImport();
  await review.fill('[data-field="ccswitch.link"]', valid);
  await review.click('[data-action="parse-ccswitch"]');
  await review.click('[data-action="save-provider"]');
  await review.waitFor(`${count('saveCustomProvider')}===1`);
  await review.assert(`(() => {const r=${lastSave};return r.provider==='review-relay' && r.mode==='create' && r.apiKey==='dummy-review-key' && r.headers===undefined && r.usageQuery===undefined && r.models[0].id==='review-model';})()`, 'Saving without opt-in omits embedded headers and script');
  await review.waitFor('!document.querySelector(".pd-model-dialog[open]")');

  await openImport();
  await review.fill('[data-field="ccswitch.link"]', valid);
  await review.click('[data-action="parse-ccswitch"]');
  await review.assert(`document.querySelector('[data-field="provider.id"]').value==='review-relay-2'`, 'Existing provider gets a new suffixed ID, never an overwrite');
  await review.click('[data-field="ccswitch.headers"]');
  await review.click('[data-field="ccswitch.usage"]');
  await review.evaluate('window.__modelReview.failures.saveCustomProvider="Fixture save failure"');
  await review.click('[data-action="save-provider"]');
  await review.waitFor('document.querySelector(".pd-model-dialog [role=alert]")?.textContent.includes("Fixture save failure")');
  await review.assert(`document.querySelector('[data-field="provider.apiKey"]').value==='dummy-review-key' && document.querySelector('[data-field="ccswitch.usage"]').checked`, 'Save failure retains imported draft and opt-ins');
  await review.evaluate('delete window.__modelReview.failures.saveCustomProvider');
  await review.click('[data-action="save-provider"]');
  await review.waitFor('!document.querySelector(".pd-model-dialog[open]")');
  await review.assert(`(() => {const r=${lastSave};return r.provider==='review-relay-2' && r.headers['x-openai-actor-authorization']==='local-image-extension' && r.usageQuery.enabled===false && r.usageQuery.intervalMinutes===30 && r.usageQuery.script===${JSON.stringify(script)};})()`, 'Opted-in headers and disabled script share one provider save');
  await review.assert(`${count('discoverProviderModels')}===0 && ${count('testProviderUsageQuery')}===0`, 'No automatic script evaluation or model requests during import');

  await openImport();
  await review.fill('[data-field="ccswitch.link"]', valid);
  await review.click('[data-action="parse-ccswitch"]');
  await review.fill('[data-field="provider.apiKey"]', 'dummy-key-edited');
  await review.assert(`Boolean(document.querySelector('[data-import-model="review-model"]'))`, 'Editing credentials preserves the linked model');
  await review.evaluate(`window.__modelReview.discovery={models:[{id:'review-model',contextWindow:64000,maxTokens:4096,reasoning:true,input:['text','image']}],warnings:[]}`);
  await review.click('[data-action="fetch-models"]');
  await review.waitFor(`${count('discoverProviderModels')}===1`);
  await review.assert(`document.querySelector('[data-import-model="review-model"]')?.textContent.includes('64000')`, 'Explicit discovery enriches untouched imported model defaults');
  await review.click('[data-field="ccswitch.headers"]');
  await review.evaluate('window.__modelReview.discovery={models:[],warnings:[]}');
  await review.click('[data-action="fetch-models"]');
  await review.waitFor(`${count('discoverProviderModels')}===2`);
  await review.assert(`Boolean(document.querySelector('[data-import-model="review-model"]'))`, 'Linked model survives an empty discovery list');
  await review.key('Escape');
  await review.click('[data-action="discard-model-draft"]');
}
