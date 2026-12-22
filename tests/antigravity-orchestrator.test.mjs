import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const mod = await import('../packages/agent/src/acp/antigravityOrchestrator.ts');
const handoffMod = await import('../packages/agent/src/acp/handoff.ts');
const FAKE_AGENT = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url));
const uiRequire = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));

test('antigravitySettingsPath resolves default and flag overrides safely', () => {
	const home = 'C:\\Users\\tester';
	assert.equal(
		mod.antigravitySettingsPath({ args: ['acp'] }, home),
		join(home, '.gemini', 'antigravity-cli', 'settings.json'),
	);
	// Relative --gemini-dir falls back to home/.gemini just like agy acp.
	assert.equal(
		mod.antigravitySettingsPath({ args: ['acp', '--gemini-dir', '.gemini'] }, home),
		join(home, '.gemini', 'antigravity-cli', 'settings.json'),
	);
	const customGemini = mkdtempSync(join(tmpdir(), 'pi-agy-dir-'));
	try {
		assert.equal(
			mod.antigravitySettingsPath({ args: ['acp', '--gemini-dir', customGemini, '--app-data-dir=custom-cli', '--cli_dir_name', 'sub'] }, home),
			join(customGemini, 'custom-cli', 'sub', 'settings.json'),
		);
		assert.equal(
			mod.antigravitySettingsPath({ args: ['acp', '--gemini-dir', customGemini, '--app-data-dir', '../escape'] }, home),
			join(customGemini, 'antigravity-cli', 'settings.json'),
		);
	} finally {
		rmSync(customGemini, { recursive: true, force: true });
	}
});

test('writeAntigravityOrchestratorSettings preserves unrelated keys and rejects malformed JSON', () => {
	const root = mkdtempSync(join(tmpdir(), 'pi-agy-settings-'));
	try {
		const file = join(root, 'antigravity-cli', 'settings.json');
		mkdirSync(join(root, 'antigravity-cli'), { recursive: true });
		writeFileSync(file, JSON.stringify({
			model: 'Gemini 4 Neon (Low)',
			toolPermission: 'always-proceed',
			orchestrator: { planner: 'Gemini 4 Neon (XHigh)', customFlag: true },
		}, null, 2), 'utf8');

		mod.writeAntigravityOrchestratorSettings(file, { executor: 'Gemini 4 Hydrogen (Medium)' });
		const saved = JSON.parse(readFileSync(file, 'utf8'));
		assert.equal(saved.model, 'Gemini 4 Neon (Low)');
		assert.equal(saved.toolPermission, 'always-proceed');
		assert.deepEqual(saved.orchestrator, {
			planner: 'Gemini 4 Neon (XHigh)',
			executor: 'Gemini 4 Hydrogen (Medium)',
			customFlag: true,
		});
		assert.deepEqual(mod.readAntigravityOrchestratorSettings(file), {
			planner: 'Gemini 4 Neon (XHigh)',
			executor: 'Gemini 4 Hydrogen (Medium)',
		});

		writeFileSync(file, '{broken', 'utf8');
		assert.throws(() => mod.writeAntigravityOrchestratorSettings(file, { planner: 'Gemini 4 Neon (High)' }), /格式无效/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('parseAntigravityOrchestratorModels and buildAntigravityOrchestratorConfig group models and strengths', () => {
	const variantModels = [
		{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
		{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
		{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
		{ id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
		{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
		{ id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
		{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
		{ id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
	];
	const config = mod.buildAntigravityOrchestratorConfig({
		modelId: 'gemini-pro-orchestrator-neon',
		variantModels,
		settings: { planner: 'Gemini 4 Neon (XHigh)' },
	});
	assert.ok(config);
	assert.equal(config.planner.currentValue, 'Gemini 4 Neon (XHigh)');
	assert.equal(config.planner.defaultValue, 'Gemini 4 Neon (High)');
	assert.equal(config.executor.currentValue, 'Gemini 4 Hydrogen (High)');
	assert.equal(config.models.some((m) => /Orchestrator/i.test(m.name)), false);
	const neon = config.models.find((m) => m.name === 'Gemini 4 Neon');
	assert.deepEqual(neon.variants.map((v) => [v.effort, v.effortName]), [
		['low', 'Low'],
		['high', 'High'],
		['xhigh', 'Extra'],
	]);

	assert.equal(mod.buildAntigravityOrchestratorConfig({
		modelId: 'gemini-4-neon',
		variantModels,
		settings: {},
	}), null);

	assert.equal(mod.orchestratorPresetForPlanner('Gemini 4 Carbon (High)', ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator']), 'gemini-pro-orchestrator');
	assert.equal(mod.orchestratorPresetForPlanner('Claude Opus 5.5 (High)', ['gemini-pro-orchestrator-neon']), null);
	assert.equal(mod.plannerForOrchestratorPreset('gemini-pro-orchestrator', 'Gemini 4 Neon (XHigh)', config.models), 'Gemini 4 Carbon (High)');
});

test('Orchestrator config and preset mapping support unversioned Gemini display names (agy 1.6+)', () => {
	const variantModels = [
		{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
		{ id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
		{ id: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
		{ id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
		{ id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
		{ id: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)' },
		{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
		{ id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
	];
	// Stale "Gemini 4 Neon (High)" in settings.json must not fall back to models[0] (Neon) under Carbon preset.
	const carbon = mod.buildAntigravityOrchestratorConfig({
		modelId: 'gemini-pro-orchestrator',
		variantModels,
		settings: { planner: 'Gemini 4 Neon (High)' },
	});
	assert.ok(carbon);
	assert.equal(carbon.planner.currentValue, 'Gemini Carbon (High)');
	assert.equal(carbon.planner.defaultValue, 'Gemini Carbon (High)');
	assert.equal(carbon.executor.currentValue, 'Gemini Hydrogen (High)');

	const presets = ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon'];
	assert.equal(mod.orchestratorPresetForPlanner('Gemini Neon (High)', presets), 'gemini-pro-orchestrator-neon');
	assert.equal(mod.orchestratorPresetForPlanner('Gemini Carbon (Medium)', presets), 'gemini-pro-orchestrator');
	assert.equal(mod.plannerForOrchestratorPreset('gemini-pro-orchestrator-neon', 'Gemini 4 Carbon (XHigh)', carbon.models), 'Gemini Neon (XHigh)');
	assert.equal(mod.plannerForOrchestratorPreset('gemini-pro-orchestrator', 'Gemini Neon (XHigh)', carbon.models), 'Gemini Carbon (High)');
});

test('the newest generation wins when the catalog still lists an older one of the same name', () => {
	const names = ['Gemini 3.5 Carbon (High)', 'Gemini 4 Carbon (High)', 'Gemini 4 Neon (High)', 'Gemini 3.8 Flash (High)', 'Gemini 3.10 Flash (High)', 'Gemini 2.5 Flash (High)'];
	for (const list of [names, [...names].reverse()]) {
		const config = mod.buildAntigravityOrchestratorConfig({ modelId: 'gemini-pro-orchestrator', variantModels: list.map((name) => ({ id: name, name })), settings: {} });
		assert.equal(config.planner.defaultValue, 'Gemini 4 Carbon (High)');
		assert.equal(config.executor.defaultValue, 'Gemini 3.10 Flash (High)');
		assert.equal(mod.plannerForOrchestratorPreset('gemini-pro-orchestrator', 'Gemini 4 Neon (High)', config.models), 'Gemini 4 Carbon (High)');
	}
	const mixed = mod.parseAntigravityOrchestratorModels(['Gemini 4 Carbon (High)', 'Gemini Carbon (High)'].map((name) => ({ id: name, name })));
	assert.equal(mod.plannerForOrchestratorPreset('gemini-pro-orchestrator', undefined, mixed), 'Gemini Carbon (High)');
});

test('AcpConversation captures availableModels variants alongside configOptions for Antigravity Orchestrator', async (t) => {
	const { AcpConversation } = await import('../packages/agent/src/acp/conversation.ts');
	let variantModels = [];
	let models = [];
	let currentModelId = null;
	let options = [];
	const conv = new AcpConversation({
		id: 'antigravity',
		displayName: 'Antigravity',
		command: process.execPath,
		args: [FAKE_AGENT],
		env: { FAKE_ACP_SETTINGS: 'antigravity-orchestrator', FAKE_ACP_LOAD: '1' },
		enabled: true,
		builtin: true,
	}, process.cwd(), null, {
		emit: () => {},
		persist: () => {},
		requestPermission: async () => ({ outcome: 'cancelled' }),
		requestElicitation: async () => ({ action: 'cancel' }),
		onPlan: () => {},
		onCommands: () => {},
		onModels: (list, current) => { models = list; currentModelId = current; },
		onVariantModels: (list) => { variantModels = list; },
		onConfigOptions: (list) => { options = list; },
		onNativeSession: () => {},
		onExit: () => {},
		historyContext: () => null,
	});
	t.after(async () => { await conv.dispose(); });

	await conv.warmup();
	assert.equal(currentModelId, 'gemini-4-neon');
	assert.ok(models.some((m) => m.id === 'gemini-pro-orchestrator-neon'));
	assert.ok(variantModels.some((m) => m.name === 'Gemini 4 Neon (XHigh)'));
	assert.ok(options.some((o) => o.category === 'thought_level'));

	await conv.setModel('gemini-pro-orchestrator-neon');
	assert.equal(currentModelId, 'gemini-pro-orchestrator-neon');
	assert.equal(options.some((o) => o.category === 'thought_level'), false, 'thought_level disappears under Orchestrator');
	const built = mod.buildAntigravityOrchestratorConfig({
		modelId: currentModelId,
		variantModels,
		settings: { planner: 'Gemini 4 Neon (XHigh)' },
	});
	assert.equal(built?.planner.currentValue, 'Gemini 4 Neon (XHigh)');
	assert.equal(built?.executor.currentValue, 'Gemini 4 Hydrogen (High)');
});

test('resolveBranchNativeSession isolates native sessions per branch and seeds history on fork', () => {
	const msg = (id, parentId, role, text) => ({ id, parentId, type: 'message', message: { role, content: text } });
	const bind = (id, parentId, nativeSessionId) => ({
		id,
		parentId,
		type: 'custom',
		customType: handoffMod.AGENT_BINDING_CUSTOM_TYPE,
		data: { agentId: 'antigravity', nativeSessionId },
	});

	// 1. Linear conversation before fork: resumes S1 natively without resending history.
	const b0 = bind('b0', null, 'S1');
	const u1 = msg('u1', 'b0', 'user', 'first');
	const a1 = msg('a1', 'u1', 'assistant', 'reply 1');
	const u2 = msg('u2', 'a1', 'user', 'second');
	const a2 = msg('a2', 'u2', 'assistant', 'reply 2');
	const linearEntries = [b0, u1, a1, u2, a2];
	assert.deepEqual(handoffMod.resolveBranchNativeSession(linearEntries, linearEntries), {
		nativeSessionId: 'S1',
		seedHistory: false,
	});

	// 2. Backtracked to a1 while branch 1 (u2 -> a2) already advanced S1 -> must seed fresh session.
	assert.deepEqual(handoffMod.resolveBranchNativeSession(linearEntries, [b0, u1, a1]), {
		nativeSessionId: null,
		seedHistory: true,
	});

	// 3. Branch 2 sends a prompt and records S2 -> both branches resume their own native session.
	const u2Alt = msg('u2_alt', 'a1', 'user', 'alt second');
	const b2 = bind('b2', 'u2_alt', 'S2');
	const a2Alt = msg('a2_alt', 'b2', 'assistant', 'alt reply 2');
	const twoBranches = [...linearEntries, u2Alt, b2, a2Alt];
	assert.deepEqual(handoffMod.resolveBranchNativeSession(twoBranches, [b0, u1, a1, u2, a2]), {
		nativeSessionId: 'S1',
		seedHistory: false,
	});
	assert.deepEqual(handoffMod.resolveBranchNativeSession(twoBranches, [b0, u1, a1, u2Alt, b2, a2Alt]), {
		nativeSessionId: 'S2',
		seedHistory: false,
	});

	// 4. Nested fork off Branch 2 after Turn 3 advances S2 -> starts fresh native session with history.
	const u3Alt = msg('u3_alt', 'a2_alt', 'user', 'alt third');
	const a3Alt = msg('a3_alt', 'u3_alt', 'assistant', 'alt reply 3');
	const nested = [...twoBranches, u3Alt, a3Alt];
	assert.deepEqual(handoffMod.resolveBranchNativeSession(nested, [b0, u1, a1, u2Alt, b2, a2Alt]), {
		nativeSessionId: null,
		seedHistory: true,
	});

	// 5. Leaf before any conversation messages: fresh session with no history seeding needed.
	assert.deepEqual(handoffMod.resolveBranchNativeSession([bind('b0', null, null)], [bind('b0', null, null)]), {
		nativeSessionId: null,
		seedHistory: false,
	});
});

test('ComposerControls renders Orchestrator summary in model trigger and ModelControlPanel uses unified top-to-bottom layout', async () => {
	const react = uiRequire('react');
	const jsxRuntime = uiRequire('react/jsx-runtime');
	const { renderToStaticMarkup } = uiRequire('react-dom/server');
	const typescript = desktopRequire('typescript');
	const sharedRuntimes = await import('../packages/shared/src/agentRuntimes.ts');
	const { translate } = await import('../packages/ui/src/i18n.ts');
	const { selectModelProvider, groupModelsByProvider } = await import('../packages/ui/src/modelPicker.ts');
	const componentSource = (name) => typescript.transpileModule(
		readFileSync(new URL(`../packages/ui/src/components/${name}.tsx`, import.meta.url), 'utf8'),
		{ compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 } },
	).outputText;

	const chatState = {
		model: 'gemini-pro-orchestrator-neon',
		modelName: 'Orchestrator (Neon)',
		modelProvider: 'acp:antigravity',
		thinkingLevel: 'medium',
		availableThinkingLevels: [],
		contextUsage: null,
		status: 'idle',
		sessionPreparation: null,
		sessionLoading: false,
		navigationPending: false,
		sessionPath: null,
		sessionId: null,
		cwd: 'D:/work',
		bridge: null,
		messages: [],
		models: [],
		modelProviders: [],
		providerAuth: [],
		agents: [],
		refreshModels: async () => {},
		refreshModelProviders: async () => {},
		refreshProviderAuth: async () => {},
		refreshAgents: async () => {},
		selectAgent: async () => {},
		handoffToAgent: async () => {},
		setModel: async () => {},
		setThinkingLevel: async () => {},
		setAgentOption: async () => {},
		agent: {
			id: 'antigravity',
			kind: 'acp',
			displayName: 'Antigravity',
			capabilities: sharedRuntimes.ACP_AGENT_CAPABILITIES,
			models: [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }],
			currentModelId: 'gemini-pro-orchestrator-neon',
			options: [{ id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', values: [{ value: 'default', name: 'Default' }] }],
			orchestrator: {
				planner: { currentValue: 'Gemini 4 Neon (XHigh)', defaultValue: 'Gemini 4 Neon (High)' },
				executor: { currentValue: 'Gemini 4 Hydrogen (High)', defaultValue: 'Gemini 4 Hydrogen (High)' },
				models: [
					{ name: 'Gemini 4 Neon', variants: [{ value: 'Gemini 4 Neon (High)', effort: 'high', effortName: 'High' }, { value: 'Gemini 4 Neon (XHigh)', effort: 'xhigh', effortName: 'Extra' }] },
					{ name: 'Gemini 4 Hydrogen', variants: [{ value: 'Gemini 4 Hydrogen (High)', effort: 'high', effortName: 'High' }] },
				],
			},
		},
	};

	const context = {
		exports: {},
		module: { exports: {} },
		require: (specifier) => {
			if (specifier === 'react') return react;
			if (specifier === 'react/jsx-runtime') return jsxRuntime;
			if (specifier === 'react-dom') return { createPortal: (node) => node };
			if (specifier === '@pidesktop/shared') return { ...sharedRuntimes, PI_AGENT_ID: 'pi' };
			if (specifier === '../store') return { useChatStore: Object.assign((select) => select(chatState), { getState: () => chatState }) };
			if (specifier === '../i18n') return { useT: () => ({ t: (key, vars) => translate(key, vars, 'zh-CN'), locale: 'zh-CN' }) };
			if (specifier === '../modelPicker') return { groupModelsByProvider, selectModelProvider };
			if (['./ModelControlPanel', './ReasoningControl', './ReasoningSlider'].includes(specifier)) return loadComponent(specifier.slice(2));
			if (specifier === './ExitPresence') return { ExitPresence: ({ children }) => children };
			if (specifier === './HoverTooltip') return { HoverTooltip: ({ children }) => children };
			if (specifier === './Icons') return { Icon: ({ name }) => react.createElement('span', { 'data-icon': name }) };
			if (specifier === '../providerMark') return { providerInitial: () => 'A', providerMarkStyle: () => ({}) };
			if (specifier === '../modelCapabilities') return { imageCapability: () => null };
			return {};
		},
	};
	// Render helpers imported by the controls must use their real exports;
	// unknown-module empty stubs cannot stand in for executable dependencies.
	function loadComponent(name) {
		const exports = {};
		const componentContext = { ...context, exports, module: { exports } };
		vm.runInNewContext(componentSource(name), componentContext);
		return componentContext.module.exports;
	}
	const { ComposerControls } = loadComponent('ComposerControls');
	const html = renderToStaticMarkup(react.createElement(ComposerControls, { onOpenModelManagement: () => {} }));
	assert.match(html, /pd-composer-model-trigger/);
	assert.match(html, /Orchestrator \(Neon\)/);
	assert.match(html, /Neon \(XHigh\) \/ Hydrogen \(High\)/);
	assert.doesNotMatch(html, /pd-composer-agent-orchestrator-trigger/);
	assert.doesNotMatch(html, /pd-composer-agent-effort-trigger/);

	const prevOrchestrator = chatState.agent.orchestrator;
	chatState.agent.orchestrator = {
		...prevOrchestrator,
		planner: { currentValue: 'Gemini Neon (High)', defaultValue: 'Gemini Neon (High)' },
		executor: { currentValue: 'Gemini Hydrogen (High)', defaultValue: 'Gemini Hydrogen (High)' },
	};
	const unversionedHtml = renderToStaticMarkup(react.createElement(ComposerControls, { onOpenModelManagement: () => {} }));
	assert.match(unversionedHtml, /Neon \(High\) \/ Hydrogen \(High\)/);
	chatState.agent.orchestrator = prevOrchestrator;

	const { ModelControlPanel } = loadComponent('ModelControlPanel');
	const renderPanel = (orchestrator) => renderToStaticMarkup(react.createElement(ModelControlPanel, {
		models: chatState.agent.models,
		model: 'gemini-pro-orchestrator-neon',
		modelLabel: 'Orchestrator (Neon)',
		effort: null,
		speed: null,
		orchestrator,
		disabled: false,
		onChoose: async () => true,
		onModel: async () => {},
		onOption: async () => {},
		onClose: () => {},
	}));

	const singleExecutorHtml = renderPanel(chatState.agent.orchestrator);
	const plannerBtnPos = singleExecutorHtml.indexOf('data-model-model');
	const plannerSliderPos = singleExecutorHtml.indexOf('data-orchestrator-role="planner"');
	const executorPrevPos = singleExecutorHtml.indexOf('data-orchestrator-executor-prev');
	const executorNextPos = singleExecutorHtml.indexOf('data-orchestrator-executor-next');
	const executorEffortPos = singleExecutorHtml.indexOf('data-orchestrator-role="executor"');
	assert.ok(plannerBtnPos >= 0 && plannerBtnPos < plannerSliderPos, 'planner model appears above planner strength slider');
	assert.ok(plannerSliderPos < executorPrevPos && executorPrevPos < executorNextPos, 'executor prev/next switcher sits below planner strength slider');
	assert.ok(executorNextPos < executorEffortPos, 'executor strength section appears at the bottom');
	assert.equal((singleExecutorHtml.match(/role="slider"/g) ?? []).length, 1, 'only multi-variant planner shows an interactive slider when executor is fixed');
	assert.match(singleExecutorHtml, /规划模型/);
	assert.match(singleExecutorHtml, /执行模型/);
	assert.match(singleExecutorHtml, /aria-valuemax="1"/);
	assert.match(singleExecutorHtml, /aria-valuenow="1"/);
	assert.match(singleExecutorHtml, /aria-valuetext="极高"/);
	assert.match(singleExecutorHtml, /<strong[^>]*>高<\/strong>/, 'fixed-strength executor shows its label without an unusable slider');

	const multiExecutorHtml = renderPanel({
		...chatState.agent.orchestrator,
		models: [
			chatState.agent.orchestrator.models[0],
			{ name: 'Gemini 4 Hydrogen', variants: [{ value: 'Gemini 4 Hydrogen (Low)', effort: 'low', effortName: 'Low' }, { value: 'Gemini 4 Hydrogen (High)', effort: 'high', effortName: 'High' }] },
		],
	});
	assert.equal((multiExecutorHtml.match(/role="slider"/g) ?? []).length, 2, 'multi-variant planner and executor both render reasoning sliders');
});
