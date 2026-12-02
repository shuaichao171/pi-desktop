/** Resolve document-local references without changing absolute paths or URL schemes. */
export function resolvePreviewReference(path: string, baseFilePath?: string | null): string {
	if (!baseFilePath || /^(?:[a-z][a-z\d+.-]*:|[\\/]|~[\\/])/i.test(path)) return path;
	const base = baseFilePath.replace(/\\/g, '/');
	const joined = `${base.slice(0, base.lastIndexOf('/') + 1)}${path.replace(/\\/g, '/')}`;
	const result: string[] = [];
	for (const part of joined.split('/')) {
		if (part === '.') continue;
		if (part === '..' && result.length && result.at(-1) !== '..' && result.at(-1) !== '' && !/^[a-z]:$/i.test(result.at(-1)!)) result.pop();
		else if (part !== '..' || !result.length || result.at(-1) === '..') result.push(part);
	}
	return result.join('/');
}

/** The editor bridge accepts workspace-relative paths only. */
export function previewWorkspacePath(cwd: string, path: string): string | null {
	const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
	const resolved = resolvePreviewReference(path, `${root}/_`).replace(/\\/g, '/');
	const fold = (value: string) => /^[a-z]:\//i.test(root) ? value.toLowerCase() : value;
	return fold(resolved).startsWith(`${fold(root)}/`) ? resolved.slice(root.length + 1) : null;
}
