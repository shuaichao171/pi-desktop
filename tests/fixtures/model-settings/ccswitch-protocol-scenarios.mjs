// All OS state and links are mocked in this dedicated headless renderer.
export default async function scenarios(review) {
  const link = name => 'ccswitch://v1/import?' + new URLSearchParams({ resource: 'provider', app: 'codex', name, endpoint: 'https://relay.example.invalid', apiKey: 'dummy-external-key', model: 'fixture-model' });
  const count = name => `window.__modelReview.calls.filter(c=>c.name===${JSON.stringify(name)}).length`;
  const external = '[data-model-dialog="external-ccswitch"]';
  const send = async (id, name) => { await review.evaluate(`window.__modelReview.emitCcSwitchImport(${JSON.stringify({ id, link: link(name) })})`); await review.waitFor(`Boolean(document.querySelector('${external}'))`); };
  await review.reloadWithFixture(`window.__modelReview.ccSwitchImport=${JSON.stringify({ id: 'cold-link', link: link('Cold Relay') })};`);
  await review.waitFor(`Boolean(document.querySelector('${external}'))`);
  await review.assert(`document.querySelector('${external} [data-field="provider.name"]').value==='Cold Relay' && !window.__modelReview.ccSwitchImport`, 'Cold-start import is delivered and acknowledged without saving');
  await review.assert(`${count('saveCustomProvider')}===0 && ${count('discoverProviderModels')}===0`, 'External preview never auto-imports or makes model calls');
  await review.key('Escape');
  await review.click('[data-action="discard-external-ccswitch"]');
  await review.assert(`!document.querySelector('${external}') && ${count('saveCustomProvider')}===0`, 'Discarding an external draft writes nothing');

  await review.click('.pd-settings-entry');
  await review.clickText('.pd-settings-nav button', '模型管理');
  await review.evaluate(`window.__modelReview.ccSwitchProtocol={supported:true,registered:false,isDefault:false,canRestore:false}`);
  await review.click('[data-action="add-provider"]');
  await review.waitFor('Boolean(document.querySelector("[data-action=enable-ccswitch]"))');
  await review.assert(`${count('setCcSwitchProtocolEnabled')}===0`, 'Opening settings does not register any association');
  await review.click('[data-action="enable-ccswitch"]');
  await review.assert(`${count('setCcSwitchProtocolEnabled')}===0 && Boolean(document.querySelector('[data-action="confirm-ccswitch"]'))`, 'Association change requires explicit confirmation');
  await review.click('[data-action="confirm-ccswitch"]');
  await review.waitFor('document.querySelector("[data-ccswitch-protocol]")?.textContent.includes("默认接收")');
  await review.assert(`${count('setCcSwitchProtocolEnabled')}===1`, 'Confirmed enable uses exactly one bridge operation');
  await review.click('[data-action="restore-ccswitch"]');
  await review.assert(`${count('setCcSwitchProtocolEnabled')}===2 && window.__modelReview.calls.filter(c=>c.name==='setCcSwitchProtocolEnabled').at(-1).args[0]===false`, 'Previous association has a dedicated restore action');
  await review.click('[data-action="ccswitch-defaults"]');
  await review.assert(`${count('openCcSwitchDefaultApps')}===1`, 'Windows Default Apps can be opened for protected choices');
  await review.key('Escape');

  // Hold a manual settings draft while receiving an external link: neither the
  // current category nor its draft may be overwritten by browser activity.
  await review.click('[data-action="add-provider"]');
  await review.click('[data-template="custom"]');
  await review.fill('[data-field="provider.id"]', 'keep-local-draft');
  await send('warm-link', 'Warm Relay');
  await review.assert(`document.querySelectorAll('[data-provider-editor]').length===2 && document.querySelector('[data-model-dialog="create"] [data-field="provider.id"]').value==='keep-local-draft'`, 'Warm handoff opens separately without replacing the manual draft');
  await review.evaluate('window.__modelReview.failures.saveCustomProvider="sensitive backend error dummy-external-key"');
  await review.click(`${external} [data-action="save-provider"]`);
  await review.waitFor(`document.querySelector('${external} [role="alert"]')?.textContent.includes('保存失败')`);
  await review.assert(`!document.querySelector('${external} [role="alert"]').textContent.includes('dummy-external-key') && document.querySelector('${external} [data-field="provider.apiKey"]').value==='dummy-external-key'`, 'Failed external save retains the draft and sanitizes backend errors');
  await review.evaluate('delete window.__modelReview.failures.saveCustomProvider');
  await review.click(`${external} [data-action="save-provider"]`);
  await review.waitFor(`!document.querySelector('${external}')`);
  await review.assert(`document.querySelector('[data-field="provider.id"]').value==='keep-local-draft' && window.__modelReview.snapshot.model==='gpt-review'`, 'Successful external import preserves manual draft and active session model');
  await review.key('Escape');
  await review.click('[data-action="discard-model-draft"]');

  await review.evaluate(`window.__modelReview.emitCcSwitchImport({id:'bad-link',link:'ccswitch://v1/import?resource=provider&apiKey=dummy-external-key'})`);
  await review.waitFor(`Boolean(document.querySelector('${external} [role="alert"]'))`);
  await review.assert(`!document.querySelector('${external}').textContent.includes('dummy-external-key')`, 'Invalid external links are reported without printing the raw URL');
}
