import { useLayoutEffect, useRef, useState } from 'react';
import {
	ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION,
	ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION,
	type UiAgentModel,
	type UiAgentOption,
	type UiAgentOrchestratorConfig,
	type UiAgentOrchestratorModel,
	type UiAgentOrchestratorVariant,
} from '@pidesktop/shared';
import { useT } from '../i18n';
import { Icon } from './Icons';
import { ReasoningSlider } from './ReasoningSlider';
import './modelControlPanel.css';

export function modelEffortLabel(option: UiAgentOption | null, t: (key: string) => string): string {
	const value = option?.currentValue ?? '';
	return /^(off|minimal|low|medium|high|xhigh|max)$/.test(value)
		? t(`composer.thinking.${value}`)
		: option?.values.find((item) => item.value === value)?.name ?? value;
}

export function fastModeEnabled(option: UiAgentOption | null): boolean {
	return !!option && /^(on|true|fast|priority|ultrafast)$/.test(option.currentValue);
}

export function FastIcon() {
	return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m13 2-9 12h7l-1 8 10-12h-7l1-8Z" /></svg>;
}

function isOrchestratorPresetModelId(id: string): boolean {
	return /^gemini-pro-orchestrator(?:-|$)/.test(id);
}

function findOrchestratorVariant(models: readonly UiAgentOrchestratorModel[], value: string): { model: UiAgentOrchestratorModel; variant: UiAgentOrchestratorVariant } | null {
	for (const model of models) {
		const variant = model.variants.find((item) => item.value === value);
		if (variant) return { model, variant };
	}
	return null;
}

function pickOrchestratorVariant(model: UiAgentOrchestratorModel, preferredEffort: string): UiAgentOrchestratorVariant {
	return (
		model.variants.find((variant) => variant.effort === preferredEffort)
		?? model.variants.find((variant) => variant.effort === 'high')
		?? model.variants.find((variant) => variant.effort === 'medium')
		?? model.variants.at(-1)!
	);
}

function orchestratorEffortLabel(variant: UiAgentOrchestratorVariant | undefined, fallback: string, t: (key: string) => string): string {
	const effort = variant?.effort ?? '';
	if (/^(off|minimal|low|medium|high|xhigh|max)$/.test(effort)) return t(`composer.thinking.${effort}`);
	return variant?.effortName || fallback;
}

/** Model controls use the reasoning and speed choices advertised by any connected agent. */
export function ModelControlPanel({ models, model, modelLabel, effort, speed, orchestrator = null, disabled, onChoose, onModel, onOption, onClose }: {
	models: UiAgentModel[];
	model: string;
	modelLabel: string;
	effort: UiAgentOption | null;
	speed: UiAgentOption | null;
	orchestrator?: UiAgentOrchestratorConfig | null;
	disabled: boolean;
	onChoose(action: () => Promise<void>, keepOpen: { refocus: string }): Promise<boolean>;
	onModel(id: string): Promise<void>;
	onOption(id: string, value: string): Promise<void>;
	onClose(): void;
}) {
	const { t } = useT();
	const [view, setView] = useState<'controls' | 'models' | 'speed'>('controls');
	const panel = useRef<HTMLDivElement>(null);
	const [preview, setPreview] = useState<string | null>(null);
	const [plannerPreview, setPlannerPreview] = useState<string | null>(null);
	const [executorPreview, setExecutorPreview] = useState<string | null>(null);
	const level = preview !== null && effort ? { ...effort, currentValue: preview } : effort;
	const label = modelEffortLabel(level, t);
	const speedValue = speed?.values.find((item) => item.value === speed.currentValue);
	const plannerMatched = orchestrator ? findOrchestratorVariant(orchestrator.models, orchestrator.planner.currentValue) : null;
	const activePlannerModel = plannerMatched?.model ?? orchestrator?.models[0];
	const activePlannerEffort = plannerMatched?.variant.effort ?? '';
	const plannerPreviewMatched = orchestrator ? findOrchestratorVariant(orchestrator.models, plannerPreview ?? orchestrator.planner.currentValue) : null;
	const plannerEffortText = orchestrator
		? orchestratorEffortLabel(plannerPreviewMatched?.variant, plannerPreview ?? orchestrator.planner.currentValue, t)
		: '';
	const executorMatched = orchestrator ? findOrchestratorVariant(orchestrator.models, orchestrator.executor.currentValue) : null;
	const activeExecutorModel = executorMatched?.model ?? orchestrator?.models[0];
	const activeExecutorEffort = executorMatched?.variant.effort ?? '';
	const executorIndex = orchestrator && activeExecutorModel
		? Math.max(0, orchestrator.models.findIndex((item) => item.name === activeExecutorModel.name))
		: 0;
	const executorPreviewMatched = orchestrator ? findOrchestratorVariant(orchestrator.models, executorPreview ?? orchestrator.executor.currentValue) : null;
	const executorEffortText = orchestrator
		? orchestratorEffortLabel(executorPreviewMatched?.variant, executorPreview ?? orchestrator.executor.currentValue, t)
		: '';
	const standaloneModels = orchestrator ? models.filter((item) => !isOrchestratorPresetModelId(item.id)) : [];
	useLayoutEffect(() => {
		const selected = view === 'controls' ? panel.current?.querySelector<HTMLElement>('[data-model-model]')
			: panel.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? panel.current?.querySelector<HTMLElement>('[data-picker-option]');
		selected?.focus();
		selected?.scrollIntoView({ block: 'nearest' });
	}, [view]);
	async function select(action: () => Promise<void>) {
		if (await onChoose(action, { refocus: '[data-model-model]' })) setView('controls');
	}
	function stepExecutor(delta: -1 | 1, refocus: string) {
		if (!orchestrator || disabled || orchestrator.models.length <= 1) return;
		const nextModel = orchestrator.models[(executorIndex + delta + orchestrator.models.length) % orchestrator.models.length]!;
		const nextVariant = pickOrchestratorVariant(nextModel, activeExecutorEffort);
		void onChoose(() => onOption(ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION, nextVariant.value), { refocus });
	}
	return <div ref={panel} className="pd-model-control-panel">
		{view === 'controls' ? <>
			<div className="pd-model-control-top">
				{speed ? <button type="button" data-model-speed className="pd-model-icon-button" aria-pressed={fastModeEnabled(speed)} aria-label={`${speed.name}: ${speedValue?.name ?? speed.currentValue}`} title={`${speed.name}: ${speedValue?.name ?? speed.currentValue}`} disabled={disabled} onClick={() => setView('speed')}><FastIcon /></button> : <span />}
				<div className="pd-model-control-current">
					{orchestrator
						? <>
							<span className="pd-orchestrator-role-label">{t('composer.agentOrchestratorPlanner')}</span>
							<button type="button" data-model-model disabled={disabled} onClick={() => setView('models')} aria-label={`${t('composer.agentOrchestratorPlanner')}: ${activePlannerModel?.name ?? modelLabel}`}><span>{activePlannerModel?.name ?? modelLabel}</span><Icon name="chevronRight" width="13" height="13" /></button>
						</>
						: <>
							{effort && <strong title={label}>{label}</strong>}
							<button type="button" data-model-model disabled={disabled} onClick={() => setView('models')} aria-label={`${t('composer.selectModel')}: ${modelLabel}`}><span>{modelLabel}</span><Icon name="chevronRight" width="13" height="13" /></button>
						</>}
				</div>
				<button type="button" data-model-close className="pd-model-icon-button" onClick={onClose} aria-label={t('composer.pickerClose')}><Icon name="close" width="15" height="15" /></button>
			</div>
			{orchestrator ? <>
				<div className="pd-orchestrator-effort-block" data-orchestrator-role="planner">
					<div className="pd-orchestrator-effort-head"><span>{t('composer.agentOrchestratorStrength')}</span><strong title={plannerEffortText}>{plannerEffortText}</strong></div>
					{activePlannerModel && activePlannerModel.variants.length > 1 && <ReasoningSlider key={`planner:${activePlannerModel.name}`} label={`${t('composer.agentOrchestratorPlanner')} ${t('composer.agentOrchestratorStrength')}`} value={orchestrator.planner.currentValue} disabled={disabled}
						choices={activePlannerModel.variants.map((variant) => ({ value: variant.value, label: orchestratorEffortLabel(variant, variant.value, t) }))}
						onPreview={setPlannerPreview} onChange={(value) => onChoose(() => onOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, value), { refocus: '[data-orchestrator-role="planner"] .pd-reasoning-slider' })} />}
				</div>
				<div className="pd-orchestrator-divider" aria-hidden="true" />
				<div className="pd-orchestrator-executor-row" role="group" aria-label={t('composer.agentOrchestratorExecutor')} onKeyDown={(event) => {
					if (event.nativeEvent.isComposing) return;
					if (event.key === 'ArrowLeft') { event.preventDefault(); stepExecutor(-1, '[data-orchestrator-executor-prev]'); }
					else if (event.key === 'ArrowRight') { event.preventDefault(); stepExecutor(1, '[data-orchestrator-executor-next]'); }
				}}>
					<button type="button" data-orchestrator-executor-prev className="pd-model-icon-button" disabled={disabled || orchestrator.models.length <= 1} onClick={() => stepExecutor(-1, '[data-orchestrator-executor-prev]')} aria-label={t('composer.agentOrchestratorExecutorPrev')} title={t('composer.agentOrchestratorExecutorPrev')}><Icon name="chevronLeft" width="14" height="14" /></button>
					<div className="pd-orchestrator-executor-current"><span className="pd-orchestrator-role-label">{t('composer.agentOrchestratorExecutor')}</span><span className="pd-orchestrator-executor-name" title={activeExecutorModel?.name ?? orchestrator.executor.currentValue}>{activeExecutorModel?.name ?? orchestrator.executor.currentValue}</span></div>
					<button type="button" data-orchestrator-executor-next className="pd-model-icon-button" disabled={disabled || orchestrator.models.length <= 1} onClick={() => stepExecutor(1, '[data-orchestrator-executor-next]')} aria-label={t('composer.agentOrchestratorExecutorNext')} title={t('composer.agentOrchestratorExecutorNext')}><Icon name="chevronRight" width="14" height="14" /></button>
				</div>
				<div className="pd-orchestrator-effort-block" data-orchestrator-role="executor">
					<div className="pd-orchestrator-effort-head"><span>{t('composer.agentOrchestratorStrength')}</span><strong title={executorEffortText}>{executorEffortText}</strong></div>
					{activeExecutorModel && activeExecutorModel.variants.length > 1 && <ReasoningSlider key={`executor:${activeExecutorModel.name}`} label={`${t('composer.agentOrchestratorExecutor')} ${t('composer.agentOrchestratorStrength')}`} value={orchestrator.executor.currentValue} disabled={disabled}
						choices={activeExecutorModel.variants.map((variant) => ({ value: variant.value, label: orchestratorEffortLabel(variant, variant.value, t) }))}
						onPreview={setExecutorPreview} onChange={(value) => onChoose(() => onOption(ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION, value), { refocus: '[data-orchestrator-role="executor"] .pd-reasoning-slider' })} />}
				</div>
			</> : effort && effort.values.length > 1 && <ReasoningSlider key={`${model}:${effort.id}`} label={effort.name} value={effort.currentValue} disabled={disabled}
				choices={effort.values.map((item) => ({ value: item.value, label: modelEffortLabel({ ...effort, currentValue: item.value }, t), description: item.description }))}
				onPreview={setPreview} onChange={(value) => onChoose(() => onOption(effort.id, value), { refocus: '.pd-reasoning-slider' })} />}
		</> : <>
			<div className="pd-model-list-head"><button type="button" data-model-back className="pd-model-icon-button" onClick={() => setView('controls')} aria-label={t('composer.modelControlsBack')}><Icon name="chevronLeft" width="16" height="16" /></button><strong>{view === 'models' ? t('composer.pickerTitle') : speed?.name}</strong><button type="button" data-model-close className="pd-model-icon-button" onClick={onClose} aria-label={t('composer.pickerClose')}><Icon name="close" width="15" height="15" /></button></div>
			<div className="pd-composer-thinking-options pd-model-choice-list" role="menu">
				{view === 'models' ? orchestrator ? <>
					<div className="pd-model-choice-group-heading" data-orchestrator-model-group="planner">{t('composer.agentOrchestratorPlanner')}</div>
					{orchestrator.models.map((item) => {
						const selected = item.name === activePlannerModel?.name;
						const next = pickOrchestratorVariant(item, activePlannerEffort);
						return <button key={item.name} data-picker-option data-orchestrator-model={item.name} type="button" role="menuitemradio" aria-checked={selected} disabled={disabled} onClick={() => void select(() => onOption(ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, next.value))}><span>{item.name}</span>{selected && <Icon name="check" width="16" height="16" />}</button>;
					})}
					{standaloneModels.length > 0 && <>
						<div className="pd-model-choice-group-heading" data-orchestrator-model-group="standalone">{t('composer.agentOrchestratorStandaloneModels')}</div>
						{standaloneModels.map((item) => <button key={item.id} data-picker-option data-model-id={item.id} type="button" role="menuitemradio" aria-checked={false} disabled={disabled} title={item.description} onClick={() => void select(() => onModel(item.id))}><span>{item.name}</span></button>)}
					</>}
				</> : models.length ? models.map((item) => <button key={item.id} data-picker-option data-model-id={item.id} type="button" role="menuitemradio" aria-checked={item.id === model} disabled={disabled} title={item.description} onClick={() => void select(() => onModel(item.id))}><span>{item.name}</span>{item.id === model && <Icon name="check" width="16" height="16" />}</button>) : <p className="pd-composer-agent-note">{t('composer.agentModelsPending')}</p>
					: speed?.values.map((item) => <button key={item.value} data-picker-option data-option-value={item.value} type="button" role="menuitemradio" aria-checked={item.value === speed.currentValue} disabled={disabled} onClick={() => void select(() => onOption(speed.id, item.value))}><span className="pd-composer-agent-choice"><span>{item.name}</span>{item.description && <small>{item.description}</small>}</span>{item.value === speed.currentValue && <Icon name="check" width="16" height="16" />}</button>)}
			</div>
		</>}
	</div>;
}
