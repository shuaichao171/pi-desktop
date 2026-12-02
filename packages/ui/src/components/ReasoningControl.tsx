import { useState } from 'react';
import { ReasoningSlider, type ReasoningChoice } from './ReasoningSlider';

/** A labelled slider for pickers that already have their own model browser. */
export function ReasoningControl({ label, caption, choices, value, disabled, onChange }: {
	label: string;
	caption?: string;
	choices: readonly ReasoningChoice[];
	value: string;
	disabled?: boolean;
	onChange(value: string): void | Promise<unknown>;
}) {
	const [preview, setPreview] = useState<string | null>(null);
	const choice = choices.find((item) => item.value === (preview ?? value));
	return <div className="pd-reasoning-control">
		<div className="pd-reasoning-control-heading"><span>{label}</span><strong>{choice?.label ?? value}</strong></div>
		{caption && <small className="pd-reasoning-control-caption">{caption}</small>}
		{choices.length > 1 && <ReasoningSlider label={label} choices={choices} value={value} disabled={disabled} onChange={onChange} onPreview={setPreview} />}
	</div>;
}
