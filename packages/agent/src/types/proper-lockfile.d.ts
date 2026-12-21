declare module 'proper-lockfile' {
	export function lockSync(file: string, options?: { realpath?: boolean; stale?: number; onCompromised?: (error: Error) => void }): () => void;
}
