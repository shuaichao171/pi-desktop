import { useLayoutEffect, useRef, useState } from 'react';
import type { UiAgentModel, UiAgentOption } from '@pidesktop/shared';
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

/** Model controls use the reasoning and speed choices advertised by any connected agent. */
export function ModelControlPanel({ models, model, modelLabel, effort, speed, disabled, onChoose, onModel, onOption, onClose }: {
	models: UiAgentModel[];
	model: string;
	modelLabel: string;
	effort: UiAgentOption | null;
	speed: UiAgentOption | null;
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
	const level = preview !== null && effort ? { ...effort, currentValue: preview } : effort;
	const label = modelEffortLabel(level, t);
	const speedValue = speed?.values.find((item) => item.value === speed.currentValue);
	useLayoutEffect(() => {
		const selected = view === 'controls' ? panel.current?.querySelector<HTMLElement>('[data-model-model]')
			: panel.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? panel.current?.querySelector<HTMLElement>('[data-picker-option]');
		selected?.focus();
		selected?.scrollIntoView({ block: 'nearest' });
	}, [view]);
	async function select(action: () => Promise<void>) {
		if (await onChoose(action, { refocus: '[data-model-model]' })) setView('controls');
	}
	return <div ref={panel} className="pd-model-control-panel">
		{view === 'controls' ? <>
			<div className="pd-model-control-top">
				{speed ? <button type="button" data-model-speed className="pd-model-icon-button" aria-pressed={fastModeEnabled(speed)} aria-label={`${speed.name}: ${speedValue?.name ?? speed.currentValue}`} title={`${speed.name}: ${speedValue?.name ?? speed.currentValue}`} disabled={disabled} onClick={() => setView('speed')}><FastIcon /></button> : <span />}
				<div className="pd-model-control-current">
					{effort && <strong title={label}>{label}</strong>}
					<button type="button" data-model-model disabled={disabled} onClick={() => setView('models')} aria-label={`${t('composer.selectModel')}: ${modelLabel}`}><span>{modelLabel}</span><Icon name="chevronRight" width="13" height="13" /></button>
				</div>
				<button type="button" data-model-close className="pd-model-icon-button" onClick={onClose} aria-label={t('composer.pickerClose')}><Icon name="close" width="15" height="15" /></button>
			</div>
			{effort && effort.values.length > 1 && <ReasoningSlider key={`${model}:${effort.id}`} label={effort.name} value={effort.currentValue} disabled={disabled}
				choices={effort.values.map((item) => ({ value: item.value, label: modelEffortLabel({ ...effort, currentValue: item.value }, t), description: item.description }))}
				onPreview={setPreview} onChange={(value) => onChoose(() => onOption(effort.id, value), { refocus: '.pd-reasoning-slider' })} />}
		</> : <>
			<div className="pd-model-list-head"><button type="button" data-model-back className="pd-model-icon-button" onClick={() => setView('controls')} aria-label={t('composer.modelControlsBack')}><Icon name="chevronLeft" width="16" height="16" /></button><strong>{view === 'models' ? t('composer.pickerTitle') : speed?.name}</strong><button type="button" data-model-close className="pd-model-icon-button" onClick={onClose} aria-label={t('composer.pickerClose')}><Icon name="close" width="15" height="15" /></button></div>
			<div className="pd-composer-thinking-options pd-model-choice-list" role="menu">
				{view === 'models' ? models.length ? models.map((item) => <button key={item.id} data-picker-option data-model-id={item.id} type="button" role="menuitemradio" aria-checked={item.id === model} disabled={disabled} title={item.description} onClick={() => void select(() => onModel(item.id))}><span>{item.name}</span>{item.id === model && <Icon name="check" width="16" height="16" />}</button>) : <p className="pd-composer-agent-note">{t('composer.agentModelsPending')}</p>
					: speed?.values.map((item) => <button key={item.value} data-picker-option data-option-value={item.value} type="button" role="menuitemradio" aria-checked={item.value === speed.currentValue} disabled={disabled} onClick={() => void select(() => onOption(speed.id, item.value))}><span className="pd-composer-agent-choice"><span>{item.name}</span>{item.description && <small>{item.description}</small>}</span>{item.value === speed.currentValue && <Icon name="check" width="16" height="16" />}</button>)}
			</div>
		</>}
	</div>;
}
