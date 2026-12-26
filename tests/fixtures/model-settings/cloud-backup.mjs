// A complete preview can legitimately have no timestamp or Last-Modified header.
export default async function cloudBackup(review) {
  await review.reloadWithFixture(`
    Object.assign(window.__modelReview.cloudSync, { configured: true, config: {
      kind: 'webdav', autoSync: true, remotePath: 'backup.json',
      webdav: { url: 'https://example.invalid/dav', username: 'fixture', hasPassword: true },
    } });
    window.piDesktop.inspectCloudSyncBackup = async () => ({
      revision: 'preview', uploadedAt: null, size: 2048, providers: 2, models: 3, credentials: 0, appVersion: null,
    });
    window.piDesktop.restoreCloudSyncBackup = async revision => {
      window.__modelReview.restored = revision;
      return { uploadedAt: null, providers: 2, models: 3, credentials: 0 };
    };
  `);
  await review.click('.pd-settings-entry');
  await review.clickText('.pd-settings-nav button', '云备份');
  await review.click('.pd-cloud-sync summary');
  await review.click('[data-action=cloud-sync-download]');
  await review.waitFor('Boolean(document.querySelector("[data-action=cloud-sync-restore]:enabled"))');
  await review.assert('!document.querySelector(".pd-cloud-sync-remote-time") && !window.__modelReview.restored', 'Preview waits for confirmation without inventing a date');
  await review.screenshot('undated-backup');
  const path = '.pd-cloud-sync input[placeholder="providers-backup.json"]';
  await review.fill(path, 'other.json');
  await review.assert('document.querySelector("[data-action=cloud-sync-upload]").disabled && document.querySelector("[data-action=cloud-sync-download]").disabled && !document.querySelector(".pd-cloud-sync-remote")', 'An unsaved destination cannot transfer a different backup');
  await review.screenshot('unsaved-destination');
  await review.fill(path, 'backup.json');
  await review.click('[data-action=cloud-sync-restore]');
  await review.waitFor('window.__modelReview.restored === "preview" && !document.querySelector(".pd-cloud-sync-remote")');
}
