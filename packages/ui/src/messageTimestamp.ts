import { formatDate } from './dateFormat.ts';

/** Display recorded times in the viewer's locale and local timezone. */
export function formatMessageTimestamp(timestamp: number | undefined, locale: string): { label: string; title: string; iso: string } | null {
	if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null;
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) return null;
	const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(date);
	const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
	return {
		label: `${weekday} ${time}`,
		title: formatDate(date, locale, { time: true, seconds: true, year: 'always' }),
		iso: date.toISOString(),
	};
}
