// Run with --delay-lazy-ms=3000 to keep the real lazy destination pending.
export default async function lazyPages(review) {
	await review.waitFor("window.__modelReview?.ready === true && Boolean(document.querySelector('.pd-activity-plugins'))");
	await review.click('.pd-activity-plugins');
	await review.waitFor("Boolean(document.querySelector('.pd-page-host:not([hidden]) .pd-page-loading'))");
	await review.assert("document.querySelector('.pd-page-host:not([hidden]) .pd-page-loading h1').textContent === '插件'", 'Destination title stays visible while its chunk is loading');
	await review.assert("document.querySelector('.pd-page-loading-placeholder').getBoundingClientRect().height > 0", 'The pending page has a visible frame instead of a blank panel');
	await review.waitFor("getComputedStyle(document.querySelector('.pd-page-host:not([hidden]) .pd-page-loading-indicator')).visibility === 'visible'");
	await review.screenshot('lazy-page-loading');
	await review.click('.pd-activity-home');
	await review.waitFor("Boolean(document.querySelector('.pd-composer-shell')) && !document.querySelector('.pd-page-host:not([hidden]) .pd-page-loading')");
	await review.waitFor("Boolean(document.querySelector('.pd-plugins-page'))");
	await review.assert("!document.querySelector('.pd-page-host:not([hidden]) .pd-plugins-page')", 'A late plugin load does not take navigation back from chat');
	await review.click('.pd-activity-plugins');
	await review.waitFor("Boolean(document.querySelector('.pd-page-host:not([hidden]) .pd-plugins-page'))");
	await review.assert("!document.querySelector('.pd-page-loading')", 'The loading frame is removed when the destination is ready');
}
