import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { UiAgentModel, UiAgentOption } from '@pidesktop/shared';
import { useT } from '../i18n';
import { Icon } from './Icons';
import './codexModelPanel.css';

export function codexEffortLabel(option: UiAgentOption | null, t: (key: string) => string): string {
	const value = option?.currentValue ?? '';
	return /^(off|minimal|low|medium|high|xhigh|max)$/.test(value)
		? t(`composer.thinking.${value}`)
		: option?.values.find((item) => item.value === value)?.name ?? value;
}

export function codexFastEnabled(option: UiAgentOption | null): boolean {
	return !!option && /^(on|true|fast|priority|ultrafast)$/.test(option.currentValue);
}

export function FastIcon() {
	return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m13 2-9 12h7l-1 8 10-12h-7l1-8Z" /></svg>;
}

/** Compact Codex controls use only the choices advertised by the connected agent. */
export function CodexModelPanel({ models, model, modelLabel, effort, speed, disabled, onChoose, onModel, onOption, onClose }: {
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
	const effortIndex = effort?.values.findIndex((item) => item.value === effort.currentValue) ?? -1;
	const [draft, setDraft] = useState<number | null>(null);
	const index = draft ?? Math.max(0, effortIndex);
	const level = draft === null ? effort : effort && { ...effort, currentValue: effort.values[index]?.value ?? effort.currentValue };
	const label = codexEffortLabel(level, t);
	const speedValue = speed?.values.find((item) => item.value === speed.currentValue);
	useLayoutEffect(() => {
		const selected = view === 'controls' ? panel.current?.querySelector<HTMLElement>('[data-codex-model]')
			: panel.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? panel.current?.querySelector<HTMLElement>('[data-picker-option]');
		selected?.focus();
		selected?.scrollIntoView({ block: 'nearest' });
	}, [view]);
	async function select(action: () => Promise<void>) {
		if (await onChoose(action, { refocus: '[data-codex-model]' })) setView('controls');
	}
	function commitEffort(value: number) {
		setDraft(null);
		const choice = effort?.values[value];
		if (effort && choice && choice.value !== effort.currentValue) void onChoose(() => onOption(effort.id, choice.value), { refocus: '.pd-codex-effort-slider' });
	}
	return <div ref={panel} className="pd-codex-model-panel">
		{view === 'controls' ? <>
			<div className="pd-codex-model-top">
				{speed ? <button type="button" data-codex-speed className="pd-codex-icon-button" aria-pressed={codexFastEnabled(speed)} aria-label={`${speed.name}: ${speedValue?.name ?? speed.currentValue}`} title={`${speed.name}: ${speedValue?.name ?? speed.currentValue}`} disabled={disabled} onClick={() => setView('speed')}><FastIcon /></button> : <span />}
				<div className="pd-codex-model-current">
					{effort && <strong>{label}</strong>}
					<button type="button" data-codex-model disabled={disabled} onClick={() => setView('models')} aria-label={`${t('composer.selectModel')}: ${modelLabel}`}><span>{modelLabel}</span><Icon name="chevronRight" width="13" height="13" /></button>
				</div>
				<button type="button" data-codex-close className="pd-codex-icon-button" onClick={onClose} aria-label={t('composer.pickerClose')}><Icon name="close" width="15" height="15" /></button>
			</div>
			{effort && effort.values.length > 1 && <div className="pd-codex-effort-track" style={{ '--effort-progress': `${index / (effort.values.length - 1) * 100}%` } as CSSProperties}>
				<div className="pd-codex-effort-ticks" aria-hidden="true">{effort.values.map((item) => <i key={item.value} />)}</div>
				<input className="pd-codex-effort-slider" type="range" min={0} max={effort.values.length - 1} step={1} value={index} disabled={disabled || effortIndex < 0} aria-label={effort.name} aria-valuetext={label}
					onChange={(event) => setDraft(Number(event.currentTarget.value))}
					onPointerUp={(event) => commitEffort(Number(event.currentTarget.value))}
					onPointerCancel={() => setDraft(null)}
					onKeyUp={(event) => { if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) commitEffort(Number(event.currentTarget.value)); }}
					onBlur={(event) => { if (draft !== null) commitEffort(Number(event.currentTarget.value)); }} />
			</div>}
		</> : <>
			<div className="pd-codex-list-head"><button type="button" data-codex-back className="pd-codex-icon-button" onClick={() => setView('controls')} aria-label={t('composer.codexBack')}><Icon name="chevronLeft" width="16" height="16" /></button><strong>{view === 'models' ? t('composer.pickerTitle') : speed?.name}</strong><button type="button" data-codex-close className="pd-codex-icon-button" onClick={onClose} aria-label={t('composer.pickerClose')}><Icon name="close" width="15" height="15" /></button></div>
			<div className="pd-composer-thinking-options pd-codex-choice-list" role="menu">
				{view === 'models' ? models.length ? models.map((item) => <button key={item.id} data-picker-option data-model-id={item.id} type="button" role="menuitemradio" aria-checked={item.id === model} disabled={disabled} title={item.description} onClick={() => void select(() => onModel(item.id))}><span>{item.name}</span>{item.id === model && <Icon name="check" width="16" height="16" />}</button>) : <p className="pd-composer-agent-note">{t('composer.agentModelsPending')}</p>
					: speed?.values.map((item) => <button key={item.value} data-picker-option data-option-value={item.value} type="button" role="menuitemradio" aria-checked={item.value === speed.currentValue} disabled={disabled} onClick={() => void select(() => onOption(speed.id, item.value))}><span className="pd-composer-agent-choice"><span>{item.name}</span>{item.description && <small>{item.description}</small>}</span>{item.value === speed.currentValue && <Icon name="check" width="16" height="16" />}</button>)}
			</div>
		</>}
	</div>;
}
