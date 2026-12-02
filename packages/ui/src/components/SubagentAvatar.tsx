/** A stable visual identity shared by the summary and the subagent workspace. */
export function SubagentAvatar({ id, size = 24 }: { id: string; size?: number }) {
	let hash = 2166136261;
	for (const character of id) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619) >>> 0;
	const colors = ['#70cdb0', '#73b2ed', '#d6b93e', '#df858b', '#ad93cd', '#60bcc6'];
	const shape = hash % 3;
	return <svg className="pd-subagent-avatar" width={size} height={size} viewBox="0 0 28 28" fill="none" style={{ color: colors[hash % colors.length], flexShrink: 0 }} aria-hidden="true" focusable="false">
		{shape === 0 ? <>
			<circle cx="14" cy="14" r="11.5" fill="currentColor" fillOpacity=".2" stroke="currentColor" />
			{Array.from({ length: 6 }, (_, i) => <ellipse key={i} cx="14" cy="8.2" rx="4.3" ry="5.8" transform={`rotate(${i * 60} 14 14)`} fill="currentColor" fillOpacity=".55" stroke="currentColor" strokeWidth=".65" />)}
			<circle cx="14" cy="14" r="3.7" fill="currentColor" />
		</> : shape === 1 ? <>
			{Array.from({ length: 5 }, (_, i) => <ellipse key={i} cx="14" cy="7.8" rx="4.5" ry="6" transform={`rotate(${i * 72} 14 14)`} fill="currentColor" fillOpacity=".75" stroke="currentColor" strokeWidth=".75" />)}
			<circle cx="14" cy="14" r="3.3" fill="currentColor" />
		</> : <>
			{[0, 90, 180, 270].map(angle => <g key={angle} transform={`rotate(${angle} 14 14)`}><rect x="3" y="3" width="10" height="10" rx="4" fill="currentColor" fillOpacity=".75" /><rect x="5" y="5" width="6" height="6" rx="2.5" stroke="currentColor" strokeWidth="1.2" /></g>)}
		</>}
	</svg>;
}
