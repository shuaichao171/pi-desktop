// Prepare only: node tests/fixtures/model-settings/run.mjs --check
// Run after the renderer build: node tests/fixtures/model-settings/run.mjs --run --scenario=../ui-improvements/plugin-recommendations.mjs
// Plugin marketplace: navigation, compact rows, version-insensitive installed state, and prefilled installation.
export default async function pluginRecommendationScenarios(review) {
  await review.waitFor('window.__modelReview?.ready === true');
  await review.reducedMotion(true);
  await review.viewport(1440, 1000);
  await review.evaluate(`(() => {
    const fixture=window.__modelReview,bridge=window.piDesktop,clone=value=>structuredClone(value),cwd=fixture.snapshot.cwd;
    const pkg=(source,name,version)=>({source,scope:'user',name,description:'',version,installed:true,path:'C:/renderer-review/plugins/'+name});
    const catalog={cwd,projectTrusted:true,warnings:[],resources:[],packages:[pkg('npm:pi-subagents@0.70.0','pi-subagents','0.70.0'),pkg('npm:pi-mcp-adapter','pi-mcp-adapter','5.0.0'),pkg('npm:@ff-labs/pi-fff','@ff-labs/pi-fff','0.11.0')]};
    catalog.resources.push({path:'C:/renderer-review/plugins/pi-subagents/skills/review/SKILL.md',kind:'skills',name:'review',description:'Review a project with subagents',enabled:true,loaded:true,canToggle:true,scope:'user',source:'npm:pi-subagents@0.70.0',origin:'package'});
    for(let index=0;index<6;index++)catalog.resources.push({...catalog.resources[0],path:'C:/renderer-review/plugins/pi-subagents/skills/extra-'+index+'/SKILL.md',name:'extra-'+index});
    const state=window.__pluginRecState={refreshCalls:0,holdRefresh:false,resolveRefresh:null,revealed:[],discoverQueries:[]};
    bridge.getPluginCatalog=async()=>{
      state.refreshCalls++;
      if(state.holdRefresh) return new Promise(resolve=>{ state.resolveRefresh=()=>resolve(clone(catalog)); });
      return clone(catalog);
    };
    bridge.revealPluginPath=async req=>{ state.revealed.push(clone(req)); };
    bridge.discoverPlugins=async query=>{
      state.discoverQueries.push(query);
      return {
        total: 42,
        items: [
          { name: 'pi-subagents', description: 'Subagents workflow', version: '0.75.0', source: 'npm:pi-subagents@0.75.0', author: 'Nico Bailon' },
          { name: 'pi-extra-tool', description: 'Uninstalled community tool', version: '1.2.0', source: 'npm:pi-extra-tool@1.2.0', author: 'someone' },
        ],
      };
    };
  })()`);
  await review.click('.pd-activity-plugins');
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card").length === 9 && document.querySelectorAll(".pd-plugins-nav-package").length === 3');
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card .pd-plugin-status.is-enabled").length === 3');
  await review.assert('!document.querySelector(".pd-plugin-banner")', 'Recommendations begin with usable plugins without a promotional banner');
  await review.assert('[...document.querySelectorAll(".pd-plugins-tabs button")].map(b=>b.textContent).join("|") === "已安装|推荐|发现" && document.querySelector(".pd-plugins-tabs button.is-active")?.textContent === "推荐"', 'Marketplace opens on Recommended and keeps Installed, Recommended and Discover accessible');
  await review.assert('[...document.querySelectorAll(".pd-plugin-list-section")].filter(section=>section.querySelector(".pd-plugin-recommended-card")).length === 2', 'Recommended plugins are grouped into two browsable sections');
  await review.assert('document.querySelector(".pd-sidebar")?.getBoundingClientRect().width <= 1 && document.querySelector(".pd-plugins-nav")?.getClientRects().length > 0', 'Plugin navigation replaces the conversation sidebar');
  await review.screenshot('plugin-recommendations');
  await review.click('.pd-plugins-nav-skills');
  await review.waitFor('document.querySelectorAll(".pd-plugin-card-main").length === 1 && document.querySelector(".pd-plugin-card-title")?.textContent === "pi-subagents"');
  await review.assert('[...document.querySelectorAll(".pd-plugin-filters select")].some(select=>select.value === "skills")', 'Skills navigation filters installed capabilities');
  await review.click('.pd-plugins-nav-installed');
  await review.waitFor('document.querySelectorAll(".pd-plugin-card-main").length === 3');
  await review.assert('!document.querySelector(".pd-plugin-card .pd-plugin-status:not(.is-warning)") && !document.querySelector(".pd-plugin-card-kinds")', 'Installed cards omit repeated normal-state labels and resource-type rows');
  await review.assert('[...document.querySelectorAll(".pd-plugin-filters select")].every(select=>select.value === "all")', 'Installed navigation resets the skills filter');
  await review.click('.pd-plugin-manage');
  await review.assert('!document.querySelector(".pd-plugin-filters").hidden && document.querySelector(".pd-plugin-manage").getAttribute("aria-expanded") === "true"', 'Management reveals the scope, type and state filters');
  await review.click('.pd-plugin-manage');
  await review.assert('document.querySelector(".pd-plugin-filters").hidden && document.querySelector(".pd-plugin-manage").getAttribute("aria-expanded") === "false"', 'Management can collapse the filters again');
  // Filtered empty state resets filters instead of navigating away to Discover.
  await review.fill('.pd-plugins-search input', 'no-such-plugin-xyz');
  await review.waitFor('document.querySelector(".pd-plugin-empty button")?.textContent === "清除筛选条件"');
  await review.clickText('.pd-plugin-empty button', '清除筛选条件');
  await review.waitFor('document.querySelectorAll(".pd-plugin-card-main").length === 3 && document.querySelector(".pd-plugins-search input").value === ""');
  // Manual refresh gives immediate refreshing feedback even when the catalog is already cached.
  await review.evaluate('window.__pluginRecState.holdRefresh = true');
  await review.click('.pd-plugins-intro-actions button[aria-label="刷新列表"]');
  await review.waitFor('document.querySelector(".pd-plugins-intro-actions button.is-refreshing")?.disabled === true && document.querySelector(".pd-plugins-intro-actions button.is-refreshing")?.getAttribute("aria-busy") === "true"');
  await review.evaluate('window.__pluginRecState.holdRefresh = false; window.__pluginRecState.resolveRefresh?.()');
  await review.waitFor('!document.querySelector(".pd-plugins-intro-actions button.is-refreshing")');
  await review.click('.pd-plugins-nav-catalog');
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card").length === 9');
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card .pd-plugin-status.is-enabled").length === 3');
  await review.fill('.pd-plugins-search input', 'memory');
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card").length === 1');
  await review.click('.pd-plugin-recommended-card button[aria-label="安装 · pi-observational-memory"]');
  await review.waitFor('document.querySelector("dialog[open] .pd-plugin-install-form input")?.value === "npm:pi-observational-memory"');
  await review.screenshot('plugin-recommendation-install');
  await review.clickText('dialog[open] footer button', '取消');
  await review.fill('.pd-plugins-search input', '');
  await review.click('.pd-plugin-recommended-card button[aria-label="查看详情 · pi-subagents"]');
  await review.waitFor('document.querySelector(".pd-plugin-detail-title h1")?.textContent === "pi-subagents"');
  await review.assert('document.querySelector(".pd-plugin-resource-group h3 button").getAttribute("aria-expanded") === "false" && document.querySelector(".pd-plugin-resources").hidden', 'Large resource groups start collapsed');
  await review.click('.pd-plugin-resource-group h3 button');
  await review.assert('document.querySelector(".pd-plugin-resource-group h3 button").getAttribute("aria-expanded") === "true" && !document.querySelector(".pd-plugin-resources").hidden && document.querySelectorAll(".pd-plugin-resource").length >= 7', 'The first click expands every resource in a large group');
  await review.click('.pd-plugin-resource-group h3 button');
  await review.assert('document.querySelector(".pd-plugin-resources").hidden', 'A second click collapses the resource group again');
  await review.assert('document.querySelector(".pd-plugin-detail-actions a")?.getAttribute("href") === "https://www.npmjs.com/package/pi-subagents"', 'Detail view offers a safe external npm page link');
  await review.clickText('.pd-plugin-info-path button', '在文件夹中显示');
  await review.waitFor('window.__pluginRecState.revealed.length === 1 && window.__pluginRecState.revealed[0].path === "C:/renderer-review/plugins/pi-subagents"');
  // Switching back to Chat and returning to Plugins preserves the open detail view.
  await review.click('.pd-activity-home');
  await review.waitFor('document.querySelector(".pd-chat-view-host")?.getAttribute("hidden") === null');
  await review.assert('document.querySelector(".pd-sidebar")?.getClientRects().length > 0', 'Returning to Chat restores its conversation sidebar');
  await review.click('.pd-activity-plugins');
  await review.waitFor('document.querySelector(".pd-plugin-detail-title h1")?.textContent === "pi-subagents"');
  await review.clickText('.pd-plugins-nav-package', 'pi-mcp-adapter');
  await review.waitFor('document.querySelector(".pd-plugin-detail-title h1")?.textContent === "pi-mcp-adapter"');
  await review.click('.pd-plugins-nav-catalog');
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card").length === 9 && !document.querySelector(".pd-plugin-detail-title")');
  await review.viewport(560, 900);
  await review.waitFor('document.querySelectorAll(".pd-plugin-recommended-card").length === 9');
  await review.assert('document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(".pd-plugins-content, .pd-plugin-card")].every(element=>element.scrollWidth <= element.clientWidth + 1)', 'Compact marketplace rows fit a narrow window without horizontal overflow');
  await review.screenshot('plugin-recommendations-narrow');
  await review.click('.pd-activity-sessions');
  await review.waitFor('!document.querySelector(".pd-plugins-nav").hidden');
  await review.click('.pd-plugins-nav-skills');
  await review.waitFor('document.querySelector(".pd-plugins-nav").hidden && document.querySelector(".pd-plugins-intro h1").textContent === "技能"');
  await review.clickText('.pd-plugins-tabs button', '推荐');
  await review.evaluate("document.documentElement.dataset.theme='light'; document.documentElement.style.colorScheme='light'");
  await review.screenshot('plugin-recommendations-narrow-light');
  await review.evaluate("document.documentElement.dataset.theme='dark'; document.documentElement.style.colorScheme='dark'");
  // Searching an unmatched term in Recommended offers a one-click jump to Discover keeping the query.
  await review.viewport(1440, 1000);
  await review.fill('.pd-plugins-search input', 'extra-tool');
  await review.waitFor('document.querySelector(".pd-plugin-empty button")?.textContent.includes("在「发现」中搜索")');
  await review.click('.pd-plugin-empty button');
  await review.waitFor('document.querySelectorAll(".pd-plugin-discovery-card").length === 2');
  await review.assert('document.querySelector(".pd-plugins-search input")?.value === "extra-tool" && window.__pluginRecState.discoverQueries.at(-1) === "extra-tool" && document.querySelector(".pd-plugin-section-heading span")?.textContent.includes("2 / 42") && document.querySelectorAll(".pd-plugin-discovery-card .pd-plugin-status.is-enabled").length === 1 && [...document.querySelectorAll(".pd-plugin-discovery-card button")].some(button=>button.getAttribute("aria-label") === "查看详情 · pi-subagents") && document.querySelector(".pd-plugin-discovery-card a.pd-plugin-external-link")?.getAttribute("href") === "https://www.npmjs.com/package/pi-subagents"', 'Discover tab preserves the search query, shows total count, installed state with View details, and safe npm link');
  await review.click('.pd-plugin-discovery-card button[aria-label="安装 · pi-extra-tool"]');
  await review.waitFor('document.querySelector("dialog[open] .pd-plugin-install-form input")?.value === "npm:pi-extra-tool@1.2.0"');
  await review.clickText('dialog[open] footer button', '取消');
}
