import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import './reasoningSlider.css';

export interface ReasoningChoice { value: string; label: string; description?: string }

interface ReasoningSliderProps {
	choices: readonly ReasoningChoice[];
	value: string;
	label: string;
	disabled?: boolean;
	onChange(value: string): void | Promise<unknown>;
	onPreview?(value: string | null): void;
	className?: string;
}

interface Gesture { pointerId: number; offset: number }
const clamp = (value: number, max = 1) => Math.max(0, Math.min(max, value));

/** Controlled discrete settings with continuous pointer feedback and one commit per gesture. */
export function ReasoningSlider({ choices, value, label, disabled = false, onChange, onPreview, className = '' }: ReasoningSliderProps) {
	const root = useRef<HTMLDivElement>(null);
	const rail = useRef<HTMLDivElement>(null);
	const gesture = useRef<Gesture | null>(null);
	const request = useRef(0);
	const preview = useRef<string | null>(null);
	const pending = useRef<{ value: string; baseline: string } | null>(null);
	const wheel = useRef({ delta: 0, time: 0 });
	const [draft, setDraft] = useState<number | null>(null);
	const [pendingValue, setPendingValue] = useState<string | null>(null);
	const [hovered, setHovered] = useState(false);
	const [reducedMotion, setReducedMotion] = useState(() => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches);
	const index = choices.findIndex((choice) => choice.value === value);
	const unavailable = disabled || choices.length < 2;
	const needsRecovery = index < 0;
	const blocked = unavailable || pendingValue !== null;
	const max = Math.max(0, choices.length - 1);
	const pendingIndex = pendingValue === null ? -1 : choices.findIndex((choice) => choice.value === pendingValue);
	const displayedIndex = Math.round(draft ?? (pendingIndex < 0 ? Math.max(0, index) : pendingIndex));
	const selected = choices[displayedIndex];
	// Content identity matters: parents commonly recreate their arrays on every render.
	const choicesKey = JSON.stringify(choices);
	const latest = useRef({ choices, value, unavailable, onChange, onPreview });
	latest.current = { choices, value, unavailable, onChange, onPreview };
	const motion = useRef({ position: max > 0 ? Math.max(index, 0) / max : 0, velocity: 0, scale: 1, scaleVelocity: 0, frame: 0, last: 0 });

	function publishPreview(next: string | null) {
		if (preview.current === next) return;
		preview.current = next;
		latest.current.onPreview?.(next);
	}
	function releaseCapture() {
		const active = gesture.current;
		gesture.current = null;
		if (active && root.current?.hasPointerCapture(active.pointerId)) root.current.releasePointerCapture(active.pointerId);
	}
	function cancelGesture() {
		releaseCapture();
		setDraft(null);
		publishPreview(null);
	}

	useEffect(() => {
		const query = matchMedia('(prefers-reduced-motion: reduce)');
		const update = () => setReducedMotion(query.matches);
		query.addEventListener('change', update);
		return () => query.removeEventListener('change', update);
	}, []);

	const previous = useRef({ choicesKey, value, disabled });
	useLayoutEffect(() => {
		const before = previous.current;
		previous.current = { choicesKey, value, disabled };
		if (before.choicesKey !== choicesKey || before.value !== value || (disabled && !before.disabled)) {
			if (gesture.current) cancelGesture();
			wheel.current = { delta: 0, time: 0 };
			// A normal acknowledgement belongs to the current request. Unrelated changes cancel it.
			if (pending.current && (before.choicesKey !== choicesKey || (value !== pending.current.value && value !== pending.current.baseline))) {
				request.current += 1;
				pending.current = null;
				setPendingValue(null);
				publishPreview(null);
			}
		}
	}, [choicesKey, value, disabled]);

	useLayoutEffect(() => {
		const state = motion.current;
		const target = max > 0 ? clamp((draft ?? (pendingIndex < 0 ? Math.max(0, index) : pendingIndex)) / max) : 0;
		const targetScale = !unavailable && (hovered || gesture.current !== null) ? 32 / 28 : 1;
		const paint = () => {
			root.current?.style.setProperty('--reasoning-position', `${state.position * 100}%`);
			root.current?.style.setProperty('--reasoning-offset', `${13 - state.position * 26}px`);
			root.current?.style.setProperty('--reasoning-scale', String(state.scale));
		};
		cancelAnimationFrame(state.frame);
		if (gesture.current || reducedMotion) { state.position = target; state.velocity = 0; }
		if (reducedMotion) { state.scale = targetScale; state.scaleVelocity = 0; paint(); return; }
		paint();
		state.last = performance.now();
		const tick = (time: number) => {
			const elapsed = Math.min((time - state.last) / 1000, .032);
			state.last = time;
			const steps = Math.max(1, Math.ceil(elapsed / .008));
			const dt = elapsed / steps;
			for (let step = 0; step < steps; step++) {
				if (!gesture.current) {
					state.velocity += ((target - state.position) * 420 - state.velocity * 38) * dt;
					state.position = clamp(state.position + state.velocity * dt);
				}
				state.scaleVelocity += ((targetScale - state.scale) * (targetScale > 1 ? 420 : 220) - state.scaleVelocity * (targetScale > 1 ? 38 : 26)) * dt;
				state.scale += state.scaleVelocity * dt;
			}
			const settled = Math.abs(state.position - target) < .0001 && Math.abs(state.velocity) < .001 && Math.abs(state.scale - targetScale) < .0001 && Math.abs(state.scaleVelocity) < .001;
			if (settled) { state.position = target; state.scale = targetScale; state.velocity = 0; state.scaleVelocity = 0; }
			paint();
			state.frame = settled ? 0 : requestAnimationFrame(tick);
		};
		state.frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(state.frame);
	}, [draft, pendingIndex, index, max, unavailable, hovered, reducedMotion]);

	useEffect(() => () => {
		request.current += 1;
		cancelAnimationFrame(motion.current.frame);
		releaseCapture();
		if (preview.current !== null) latest.current.onPreview?.(null);
	}, []);

	async function commit(nextIndex: number) {
		const state = latest.current;
		const choice = state.choices[clamp(Math.round(nextIndex), state.choices.length - 1)];
		if (state.unavailable || pending.current || !choice || choice.value === state.value) { publishPreview(null); return; }
		const revision = ++request.current;
		pending.current = { value: choice.value, baseline: state.value };
		setPendingValue(choice.value);
		publishPreview(choice.value);
		try {
			// Parents report errors; both false results and rejection restore the acknowledged value.
			await state.onChange(choice.value);
		} catch { /* Keep the parent's acknowledged value after failure. */ }
		finally {
			if (request.current === revision) {
				pending.current = null;
				setPendingValue(null);
				publishPreview(null);
			}
		}
	}

	function pointerPosition(clientX: number, offset: number) {
		const box = rail.current!.getBoundingClientRect();
		return clamp((clientX - box.left - 13 - offset) / Math.max(1, box.width - 26)) * max;
	}
	function previewPosition(position: number) {
		setDraft(position);
		publishPreview(choices[Math.round(position)]?.value ?? null);
	}
	function onPointerDown(event: PointerEvent<HTMLDivElement>) {
		if (blocked || needsRecovery || event.button !== 0 || !event.isPrimary || gesture.current) return;
		event.preventDefault();
		event.stopPropagation();
		event.currentTarget.focus({ preventScroll: true });
		const box = rail.current!.getBoundingClientRect();
		const onThumb = event.target instanceof Element && event.target.closest('[data-slider-thumb]');
		const offset = onThumb ? event.clientX - box.left - 13 - motion.current.position * (box.width - 26) : 0;
		gesture.current = { pointerId: event.pointerId, offset };
		event.currentTarget.setPointerCapture(event.pointerId);
		previewPosition(pointerPosition(event.clientX, offset));
	}
	function onPointerMove(event: PointerEvent<HTMLDivElement>) {
		const active = gesture.current;
		if (!active || active.pointerId !== event.pointerId) return;
		if (event.buttons === 0) { cancelGesture(); return; }
		event.preventDefault();
		event.stopPropagation();
		previewPosition(pointerPosition(event.clientX, active.offset));
	}
	function onPointerUp(event: PointerEvent<HTMLDivElement>) {
		const active = gesture.current;
		if (!active || active.pointerId !== event.pointerId) return;
		event.preventDefault();
		event.stopPropagation();
		const selectedIndex = pointerPosition(event.clientX, active.offset);
		releaseCapture();
		setDraft(null);
		void commit(selectedIndex);
	}
	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (event.key === 'Escape' && gesture.current) { event.preventDefault(); event.stopPropagation(); cancelGesture(); return; }
		if (blocked || needsRecovery || gesture.current) return;
		const next = event.key === 'Home' ? 0 : event.key === 'End' ? max
			: ['ArrowLeft', 'ArrowDown', 'PageDown'].includes(event.key) ? index - (event.key === 'PageDown' ? 10 : 1)
				: ['ArrowRight', 'ArrowUp', 'PageUp'].includes(event.key) ? index + (event.key === 'PageUp' ? 10 : 1) : null;
		if (next === null) return;
		event.preventDefault();
		event.stopPropagation();
		void commit(clamp(next, max));
	}
	const wheelHandler = useRef<(event: WheelEvent) => void>(() => {});
	wheelHandler.current = (event) => {
		if (latest.current.unavailable || index < 0 || pending.current || gesture.current || event.ctrlKey) return;
		const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : -event.deltaY;
		const amount = event.deltaMode === 0 ? delta : 30 * Math.sign(delta);
		if (amount === 0) return;
		event.preventDefault();
		event.stopPropagation();
		const state = wheel.current;
		if (event.timeStamp - state.time > 160 || Math.sign(amount) !== Math.sign(state.delta)) state.delta = 0;
		state.time = event.timeStamp;
		state.delta += amount;
		if (Math.abs(state.delta) < 30) return;
		const direction = Math.sign(state.delta);
		state.delta -= direction * 30;
		const next = clamp(index + direction, max);
		if (next === index) state.delta = 0;
		else void commit(next);
	};
	useEffect(() => {
		const element = root.current;
		const listener = (event: WheelEvent) => wheelHandler.current(event);
		element?.addEventListener('wheel', listener, { passive: false });
		return () => element?.removeEventListener('wheel', listener);
	}, []);

	return <div ref={root} className={`${needsRecovery ? 'pd-reasoning-recovery' : 'pd-reasoning-slider'} ${className}`.trim()} role={needsRecovery ? 'group' : 'slider'} tabIndex={needsRecovery ? undefined : unavailable ? -1 : 0} aria-label={needsRecovery ? `${label}: ${value}` : label} aria-orientation={needsRecovery ? undefined : 'horizontal'} aria-valuemin={needsRecovery ? undefined : 0} aria-valuemax={needsRecovery ? undefined : max} aria-valuenow={needsRecovery ? undefined : displayedIndex} aria-valuetext={needsRecovery ? undefined : selected?.label ?? value} aria-disabled={blocked} aria-busy={pendingValue !== null} title={needsRecovery ? undefined : selected?.description} data-dragging={draft !== null} data-reduced-motion={reducedMotion}
		onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={cancelGesture} onLostPointerCapture={() => { if (gesture.current) cancelGesture(); }} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)} onKeyDown={onKeyDown} onBlur={() => { if (gesture.current) cancelGesture(); wheel.current = { delta: 0, time: 0 }; }}>
		{needsRecovery ? choices.map((choice, choiceIndex) => <button key={choice.value} type="button" data-reasoning-value={choice.value} disabled={blocked} title={choice.description} onClick={() => void commit(choiceIndex)}>{choice.label}</button>) : <div ref={rail} className="pd-reasoning-slider-rail">
			<div className="pd-reasoning-slider-track" aria-hidden="true"><span className="pd-reasoning-slider-fill" /></div>
			<div className="pd-reasoning-slider-ticks" aria-hidden="true">{choices.map((choice, choiceIndex) => <i key={choice.value} data-selected={choiceIndex <= displayedIndex} style={{ left: `calc(${max > 0 ? choiceIndex / max * 100 : 0}% + ${13 - (max > 0 ? choiceIndex / max : 0) * 26}px)` }} />)}</div>
			<div className="pd-reasoning-slider-thumb" data-slider-thumb aria-hidden="true"><span /></div>
		</div>}
	</div>;
}
