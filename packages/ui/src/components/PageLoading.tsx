import { useT } from '../i18n';
import './pageLoading.css';

/** Keep the destination recognizable even when its lazy chunk has not arrived. */
export function PageLoading({ title, navigationOpen = false }: { title: string; navigationOpen?: boolean }) {
	const { t } = useT();
	return <div className="pd-page-loading" aria-busy="true" aria-label={title}>
		{navigationOpen && <div className="pd-page-loading-navigation" aria-hidden="true"><span /><span /><span /></div>}
		<div className="pd-page-loading-content">
			<h1>{title}</h1>
			<div className="pd-page-loading-placeholder" aria-hidden="true"><span /><span /><span /></div>
			<p className="pd-page-loading-indicator" role="status">{t('app.loadingPage')}</p>
		</div>
	</div>;
}
