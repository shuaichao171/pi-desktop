/** Keep the effective URL private, including user info and signed query strings. */
export function displayGitUrl(url: string): string {
	return url.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/gi, '$1').replace(/[?#].*$/, '');
}

export function redactGitDetail(detail: string, url: string): string {
	// Git can print the full address in argv or a shortened version in stderr.
	return detail.split(url).join(displayGitUrl(url))
		.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, displayGitUrl);
}

/** Publish exactly one approved object to one branch, even if HEAD or the remote changes at launch. */
export async function pinnedPushArgs(
	git: (...args: string[]) => Promise<string>, remote: string, url: string, head: string, ref: string,
): Promise<string[]> {
	// Keep the remote name so Git updates its tracking refs, but replace all inherited push URLs.
	const overrides = ['-c', `remote.${remote}.pushurl=`, '-c', `remote.${remote}.pushurl=${url}`, '-c', `remote.${remote}.mirror=false`];
	// Reinstalling an already expanded address must not apply a second insteadOf rewrite.
	const executionUrl = await git(...overrides, 'remote', 'get-url', '--push', '--all', remote);
	if (executionUrl !== url) throw new Error('推送地址存在多重重写，无法锁定已确认的地址，请在终端中检查推送配置');
	return [...overrides, 'push', '--no-follow-tags', '--', remote, `${head}:${ref}`];
}
