import { useState } from 'react';
import { ReasoningSlider, type ReasoningChoice } from './ReasoningSlider';

/** A labelled slider for pickers that already have their own model browser. */
export function ReasoningControl({ label, modelName, description, choices, value, disabled, onChange }: {
	label: string;
	modelName?: string;
	description?: string;
	choices: readonly ReasoningChoice[];
	value: string;
	disabled?: boolean;
	onChange(value: string): void | Promise<unknown>;
}) {
	const [preview, setPreview] = useState<string | null>(null);
	const choice = choices.find((item) => item.value === (preview ?? value));
	return <div className="pd-reasoning-control">
		<div className="pd-reasoning-control-heading"><span title={modelName}>{modelName ?? label}</span><strong>{choice?.label ?? value}</strong></div>
		{choices.length > 1 && <ReasoningSlider label={label} choices={choices} value={value} disabled={disabled} onChange={onChange} onPreview={setPreview} />}
		{description && <p className="pd-reasoning-control-description">{description}</p>}
	</div>;
}
