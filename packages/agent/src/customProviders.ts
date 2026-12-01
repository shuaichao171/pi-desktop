import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { UiCustomProviderModel, UiDiscoverProviderModelsRequest, UiProviderApi, UiProviderHeaders, UiProviderReadOnlyReason, UiSaveCustomProviderRequest, UiSaveProviderModelsRequest, UiThinkingLevel } from '@pidesktop/shared';
import { normalizeUsageQueryConfig, type UiUsageQueryConfig } from '../../shared/src/managementFeatures.ts';

type JsonObject = Record<string, unknown>;
/** `invalid` lists entries Pi's schema would reject; they stay readable but block every write. */
export interface ProviderDocument { raw: string | null; data: JsonObject & { providers: Record<string, JsonObject> }; invalid: string[] }
export const CUSTOM_PROVIDER_APIS: readonly UiProviderApi[] = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const record = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: object, key: string): boolean => Object.hasOwn(value, key);
const emptyCredentials = { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} };
let builtinIds: Promise<Set<string>> | undefined;

export function getBuiltinProviderIds(): Promise<Set<string>> {
	return builtinIds ??= ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, allowModelNetwork: false, credentials: emptyCredentials })
		.then((runtime) => new Set(runtime.getProviders().map((provider) => provider.id)));
}

/** AuthStorage interprets templates too: UI secrets must remain literal values. */
export function literalApiKey(key: string): string {
	const escaped = key.replaceAll('$', () => '$$');
	return escaped.startsWith('!') ? `$${escaped}` : escaped;
}

/** JSONC comments are accepted by Pi; strings and their escapes remain intact. */
function withoutComments(input: string): string {
	let result = ''; let quoted = false; let escaped = false;
	for (let index = 0; index < input.length; index += 1) {
		const char = input[index]!;
		if (quoted) {
			result += char;
			if (escaped) escaped = false;
			else if (char === '\\') escaped = true;
			else if (char === '"') quoted = false;
		} else if (char === '"') { quoted = true; result += char; }
		else if (char === '/' && input[index + 1] === '/') {
			while (index < input.length && input[index] !== '\n') index += 1;
			result += '\n';
		} else if (char === '/' && input[index + 1] === '*') {
			index += 2;
			while (index < input.length && !(input[index] === '*' && input[index + 1] === '/')) index += 1;
			if (index >= input.length) throw new Error('Invalid comment');
			index += 1; result += ' ';
		} else result += char;
	}
	return result;
}

export async function readProviderDocument(path: string): Promise<ProviderDocument> {
	let raw: string;
	try { raw = await readFile(path, 'utf8'); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { raw: null, data: { providers: {} }, invalid: [] };
		throw new Error('无法读取 models.json，未修改供应商配置');
	}
	try {
		return parseProviderDocumentText(raw);
	} catch { throw new Error('models.json 格式无效，请先修复原配置；未覆盖文件'); }
}

/** Pi rejects the whole file for one bad entry, so any write would be silently ignored. */
export function assertWritableDocument(document: ProviderDocument): void {
	if (document.invalid.length) throw new Error(`models.json 中供应商 ${document.invalid.join('、')} 的配置格式无效，请先修复原配置后再修改`);
}

/** Validates models.json text (JSONC-tolerant) without touching the file. */
export function parseProviderDocumentText(raw: string): ProviderDocument {
	if (raw.length > 8_000_000) throw new Error('Too large');
	const data: unknown = JSON.parse(withoutComments(raw.replace(/^﻿/, '')));
	if (!record(data) || !record(data.providers)) throw new Error('Invalid document');
	// One malformed entry must not hide every other provider from settings.
	const invalid = Object.entries(data.providers as JsonObject).filter(([, provider]) => !record(provider)
		|| (provider.models !== undefined && (!Array.isArray(provider.models) || provider.models.some((model) => !record(model) || typeof model.id !== 'string' || !model.id.trim())))
		|| ['name', 'baseUrl', 'api', 'apiKey'].some((key) => provider[key] !== undefined && (typeof provider[key] !== 'string' || !provider[key]))).map(([id]) => id);
	return { raw, data: data as ProviderDocument['data'], invalid };
}

/** Counts providers, models, and credential-store entries for backup summaries. */
export function describeProviderDatabase(modelsJson: string | null, authJson: string | null): { providers: number; models: number; credentials: number } {
	const document = modelsJson === null ? { data: { providers: {} } } : parseProviderDocumentText(modelsJson);
	let providers = 0, models = 0;
	for (const config of Object.values(document.data.providers)) {
		providers += 1;
		if (Array.isArray(config.models)) models += config.models.length;
	}
	let credentials = 0;
	if (authJson !== null) {
		if (authJson.length > 8_000_000) throw new Error('Too large');
		const data: unknown = JSON.parse(authJson);
		if (!record(data) || Object.entries(data).some(([provider, credential]) =>
			typeof provider !== 'string' || !provider.trim() || provider.length > 80 || !record(credential))) throw new Error('Invalid auth.json');
		credentials = Object.keys(data).length;
	}
	return { providers, models, credentials };
}

export function safeProviderUrl(value: unknown): string | null {
	if (typeof value !== 'string' || value.length > 2048) return null;
	try {
		const url = new URL(value);
		return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? value : null;
	} catch { return null; }
}

/** The first models.json feature the connection editor cannot round-trip, or null when it can. */
export function connectionReadOnlyReason(config: JsonObject): UiProviderReadOnlyReason | null {
	if (config.oauth) return 'oauth';
	if (config.modelOverrides) return 'model-overrides';
	if (typeof config.api !== 'string' || !CUSTOM_PROVIDER_APIS.includes(config.api as UiProviderApi)) return 'unsupported-api';
	if (safeProviderUrl(config.baseUrl) === null) return 'unsafe-url';
	if (!Array.isArray(config.models) || config.models.length === 0) return 'no-models';
	if (!config.models.every((model) => record(model) && typeof model.id === 'string' && !own(model, 'api') && !own(model, 'baseUrl'))) return 'model-endpoint';
	return null;
}

export function isEditableProvider(config: JsonObject): boolean {
	return connectionReadOnlyReason(config) === null;
}

function text(value: unknown, label: string, maximum: number): string {
	if (typeof value !== 'string' || !value.trim() || value.trim().length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label}无效`);
	return value.trim();
}

export function validateProviderId(value: unknown): string {
	const id = text(value, '供应商 ID', 80);
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(id) || ['constructor', 'prototype', '__proto__'].includes(id)) throw new Error('供应商 ID 仅支持字母、数字、点、下划线和短横线');
	return id;
}

export function validateProviderHeaders(value: unknown): UiProviderHeaders {
	if (!record(value) || Object.keys(value).length > 64) throw new Error('最多设置 64 个请求头');
	const result: UiProviderHeaders = {};
	const names = new Set<string>();
	let size = 0;
	for (const [name, header] of Object.entries(value)) {
		const lower = name.toLowerCase();
		if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/iu.test(name) || name.length > 256 || names.has(lower)
			|| /^(?:host|connection|content-length|transfer-encoding|proxy-authorization|proxy-connection|upgrade|trailer|te)$/iu.test(name)) throw new Error('请求头名称无效、重复或不可自定义');
		if (header !== null && (typeof header !== 'string' || header.length > 16384 || /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(header))) throw new Error('请求头值无效');
		try { if (header !== null) new Headers({ [name]: header }); } catch { throw new Error('请求头值无效'); }
		size += name.length + (header?.length ?? 0);
		if (size > 32768) throw new Error('请求头总长度不能超过 32 KB');
		names.add(lower);
		Object.defineProperty(result, name, { value: header, enumerable: true, writable: true, configurable: true });
	}
	return result;
}

/** Keep stored expressions opaque; new values must never become Pi shell/env templates. */
export function mergeProviderHeaders(previous: unknown, headers: UiProviderHeaders): Record<string, string> {
	const stored = record(previous) ? previous : {};
	return Object.fromEntries(Object.entries(headers).map(([name, value]) => {
		if (value !== null) return [name, literalApiKey(value)];
		const key = Object.keys(stored).find((item) => item.toLowerCase() === name.toLowerCase());
		if (!key || typeof stored[key] !== 'string') throw new Error('要保留的请求头已不存在，请刷新后重试');
		return [name, stored[key]];
	}));
}

export function validateDiscoveryRequest(value: unknown): UiDiscoverProviderModelsRequest {
	if (!record(value) || Object.keys(value).some((key) => !['provider', 'baseUrl', 'api', 'apiKey', 'headers', 'useSystemProxy'].includes(key))) throw new Error('获取模型的参数无效');
	const provider = value.provider === undefined ? undefined : validateProviderId(value.provider);
	const baseUrl = value.baseUrl === undefined ? undefined : text(value.baseUrl, '供应商 URL', 2048);
	if ((!provider && !baseUrl) || (baseUrl && !safeProviderUrl(baseUrl))) throw new Error('请先配置有效的供应商 URL');
	if ((baseUrl && value.api === undefined) || (value.api !== undefined && !CUSTOM_PROVIDER_APIS.includes(value.api as UiProviderApi))) throw new Error('请选择支持的对话协议');
	if (value.apiKey !== undefined && (typeof value.apiKey !== 'string' || !value.apiKey.trim() || value.apiKey.length > 16384 || /[\u0000-\u001f\u007f]/u.test(value.apiKey))) throw new Error('API Key 无效');
	if (value.useSystemProxy !== undefined && typeof value.useSystemProxy !== 'boolean') throw new Error('代理设置无效');
	return { ...(provider ? { provider } : {}), ...(baseUrl ? { baseUrl } : {}), ...(value.api ? { api: value.api as UiProviderApi } : {}),
		...(value.apiKey === undefined ? {} : { apiKey: (value.apiKey as string).trim() }),
		...(value.headers === undefined ? {} : { headers: validateProviderHeaders(value.headers) }),
		...(value.useSystemProxy === undefined ? {} : { useSystemProxy: value.useSystemProxy }) };
}

export function validateProviderRequest(value: unknown): UiSaveCustomProviderRequest {
	if (!record(value) || Object.keys(value).some((key) => !['provider', 'name', 'baseUrl', 'api', 'apiKey', 'models', 'mode', 'headers', 'useSystemProxy', 'usageQuery'].includes(key))) throw new Error('供应商参数无效');
	const provider = validateProviderId(value.provider);
	const baseUrl = text(value.baseUrl, '供应商 URL', 2048);
	if (!safeProviderUrl(baseUrl)) throw new Error('URL 只支持 HTTP/HTTPS，不能包含用户名、密码、查询参数或片段');
	if (!CUSTOM_PROVIDER_APIS.includes(value.api as UiProviderApi)) throw new Error('不支持此对话协议');
	if (value.mode !== undefined && value.mode !== 'create' && value.mode !== 'update') throw new Error('供应商保存模式无效');
	if (value.apiKey !== undefined && (typeof value.apiKey !== 'string' || !value.apiKey.trim() || value.apiKey.length > 16_384 || /[\u0000-\u001f\u007f]/u.test(value.apiKey))) throw new Error('API Key 无效');
	if (value.useSystemProxy !== undefined && typeof value.useSystemProxy !== 'boolean') throw new Error('代理设置无效');
	const headers = value.headers === undefined ? undefined : validateProviderHeaders(value.headers);
	// Imported scripts stay disabled; enabling is a separate, deliberate usage-settings action.
	let usageQuery: UiUsageQueryConfig | undefined;
	if (value.usageQuery !== undefined) {
		const source = record(value.usageQuery) ? value.usageQuery : {};
		const normalized = normalizeUsageQueryConfig(source);
		if (value.mode !== 'create' || source.enabled !== false || source.template !== 'general' || !normalized?.script?.trim()
			|| source.script !== normalized.script || Object.keys(source).some(key => !['enabled', 'template', 'script', 'intervalMinutes'].includes(key))
			|| (source.intervalMinutes !== undefined && source.intervalMinutes !== normalized.intervalMinutes)) throw new Error('导入的用量查询配置无效');
		usageQuery = normalized;
	}
	if (!Array.isArray(value.models) || value.models.length < 1 || value.models.length > 1000) throw new Error('请配置 1–1000 个模型');
	const models = validateModels(value.models);
	for (const model of models) checkModelLimits(model, value.api);
	return { provider, name: value.name === undefined ? provider : text(value.name, '供应商名称', 200), baseUrl, api: value.api as UiProviderApi,
		models, ...(headers === undefined ? {} : { headers }), ...(value.useSystemProxy === undefined ? {} : { useSystemProxy: value.useSystemProxy }),
		...(usageQuery === undefined ? {} : { usageQuery }),
		...(value.apiKey === undefined ? {} : { apiKey: (value.apiKey as string).trim() }), ...(value.mode === undefined ? {} : { mode: value.mode }) };
}

type ValidatedModel = Required<Omit<UiCustomProviderModel, 'thinkingLevelMap'>> & Pick<UiCustomProviderModel, 'thinkingLevelMap'>;

function validateModels(values: unknown[]): ValidatedModel[] {
	const ids = new Set<string>();
	return values.map((model) => {
		if (!record(model) || Object.keys(model).some((key) => !['id', 'name', 'reasoning', 'input', 'contextWindow', 'maxTokens', 'thinkingLevelMap'].includes(key))) throw new Error('模型参数无效');
		const id = text(model.id, '模型 ID', 200);
		if (ids.has(id)) throw new Error('同一供应商不能包含重复模型 ID');
		ids.add(id);
		if (model.reasoning !== undefined && typeof model.reasoning !== 'boolean') throw new Error('模型思考能力参数无效');
		if (model.thinkingLevelMap !== undefined && (!record(model.thinkingLevelMap) || Object.entries(model.thinkingLevelMap).some(([key, mapped]) =>
			!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(key) || (mapped !== null && (typeof mapped !== 'string' || !mapped.trim() || mapped.length > 80 || /[\u0000-\u001f\u007f]/u.test(mapped)))))) throw new Error('模型思考强度映射无效');
		const input = model.input ?? ['text'];
		if (!Array.isArray(input) || !input.includes('text') || input.length > 2 || new Set(input).size !== input.length || input.some((item) => item !== 'text' && item !== 'image')) throw new Error('模型输入必须包含文本，可额外支持图片');
		const contextWindow = model.contextWindow ?? 128000;
		const maxTokens = model.maxTokens ?? Math.min(16384, Number(contextWindow));
		if (!Number.isSafeInteger(contextWindow) || Number(contextWindow) <= 0 || Number(contextWindow) > 100_000_000
			|| !Number.isSafeInteger(maxTokens) || Number(maxTokens) <= 0 || Number(maxTokens) > 100_000_000) throw new Error('模型 token 限额无效；非 Gemini 模型的输出限额不能超过上下文容量');
		return { id, name: model.name === undefined ? id : text(model.name, '模型名称', 200), reasoning: model.reasoning ?? false,
			input: input as ('text' | 'image')[], contextWindow: Number(contextWindow), maxTokens: Number(maxTokens),
			...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: { ...model.thinkingLevelMap } as Partial<Record<UiThinkingLevel, string | null>> }) };
	});
}

/** Gemini reports output separately from context; every other protocol shares the window. */
function checkModelLimits(model: ValidatedModel, api: unknown): void {
	if (api !== 'google-generative-ai' && model.maxTokens > model.contextWindow) throw new Error('模型 token 限额无效；非 Gemini 模型的输出限额不能超过上下文容量');
}

export type ProviderModelsChange = Omit<Required<UiSaveProviderModelsRequest>, 'upsert'> & { upsert: ValidatedModel[] };

export function validateProviderModelsRequest(value: unknown): ProviderModelsChange {
	if (!record(value) || Object.keys(value).some((key) => !['provider', 'upsert', 'remove'].includes(key))) throw new Error('模型参数无效');
	const provider = validateProviderId(value.provider);
	const upsert = value.upsert ?? [];
	const remove = value.remove ?? [];
	if (!Array.isArray(upsert) || !Array.isArray(remove) || upsert.length + remove.length < 1 || upsert.length > 1000 || remove.length > 1000) throw new Error('请提供 1–1000 个要修改的模型');
	const removed = remove.map((id) => text(id, '模型 ID', 200));
	const models = validateModels(upsert);
	if (new Set(removed).size !== removed.length || models.some((model) => removed.includes(model.id))) throw new Error('同一模型不能同时修改和删除');
	return { provider, upsert: models, remove: removed };
}

/**
 * Rewrites only the provider's `models` array: connection fields, overrides and
 * unmanaged model keys (cost, compat, per-model endpoints) are kept verbatim.
 * `fallbackApi` is the catalog protocol used when neither entry nor provider names one.
 */
export function mergeProviderModels(document: ProviderDocument, request: ProviderModelsChange, fallbackApi: string | null): ProviderDocument['data'] {
	const previous = own(document.data.providers, request.provider) ? document.data.providers[request.provider]! : {};
	const next = (Array.isArray(previous.models) ? previous.models : []).filter(record);
	for (const id of request.remove) if (!next.some((model) => model.id === id)) throw new Error('要删除的模型不在配置文件中，请刷新后重试');
	const models = next.filter((model) => !request.remove.includes(model.id as string));
	for (const model of request.upsert) {
		const index = models.findIndex((item) => item.id === model.id);
		const stored = index >= 0 ? models[index] : undefined;
		checkModelLimits(model, stored?.api ?? previous.api ?? fallbackApi);
		// A new entry on a provider without its own `api` would otherwise inherit
		// whichever builtin model Pi picks as defaults; pin the protocol it was found with.
		const entry = stored ? { ...stored, ...model } : { ...model, ...(previous.api === undefined && fallbackApi ? { api: fallbackApi } : {}) };
		if (stored) models[index] = entry; else models.push(entry);
	}
	const { models: _replaced, ...rest } = previous;
	const config: JsonObject = models.length ? { ...rest, models } : rest;
	const providers = { ...document.data.providers, [request.provider]: config };
	// Dropping the last overlay field restores the untouched builtin provider.
	if (!Object.keys(config).length) delete providers[request.provider];
	return { ...document.data, providers };
}

export function mergeProvider(document: ProviderDocument, request: UiSaveCustomProviderRequest): ProviderDocument['data'] {
	const previous = own(document.data.providers, request.provider) ? document.data.providers[request.provider]! : {};
	const previousModels = new Map((Array.isArray(previous.models) ? previous.models : []).filter(record).map((model) => [model.id, model]));
	return { ...document.data, providers: { ...document.data.providers, [request.provider]: {
		...previous, name: request.name, baseUrl: request.baseUrl, api: request.api,
		...(request.headers === undefined ? {} : { headers: mergeProviderHeaders(previous.headers, request.headers) }),
		...(request.useSystemProxy === undefined ? {} : { desktopUseSystemProxy: request.useSystemProxy }),
		...(request.usageQuery === undefined ? {} : { desktopUsageQuery: request.usageQuery }),
		models: request.models.map((model) => ({ ...previousModels.get(model.id), ...model })),
	} } };
}

/** Targeted write of the usage-query settings; every other entry field stays untouched. */
export function mergeProviderUsageQuery(document: ProviderDocument, provider: string, config: UiUsageQueryConfig | null): ProviderDocument['data'] {
	if (!own(document.data.providers, provider)) throw new Error('供应商没有本地配置，无法保存用量查询');
	const previous = document.data.providers[provider]!;
	const entry: JsonObject = { ...previous };
	if (config === null) delete entry.desktopUsageQuery;
	else {
		// An omitted accessToken/userId means "keep the stored value" (apiKey-style
		// round-trip: the dialog never reads secrets back); an empty string clears it.
		const previousQuery = record(previous.desktopUsageQuery) ? previous.desktopUsageQuery : undefined;
		const previousToken = typeof previousQuery?.accessToken === 'string' ? previousQuery.accessToken : undefined;
		const previousUserId = typeof previousQuery?.userId === 'string' ? previousQuery.userId : undefined;
		entry.desktopUsageQuery = { ...config,
			...(config.accessToken === undefined && previousToken !== undefined ? { accessToken: previousToken } : {}),
			...(config.userId === undefined && previousUserId !== undefined ? { userId: previousUserId } : {}) };
	}
	return { ...document.data, providers: { ...document.data.providers, [provider]: entry } };
}

export async function validateProviderWithSdk(directory: string, provider: string, config: JsonObject): Promise<void> {
	await mkdir(directory, { recursive: true });
	const path = join(directory, `.models-validate-${randomUUID()}.json`);
	try {
		await writeFile(path, JSON.stringify({ providers: { [provider]: config } }), { flag: 'wx', mode: 0o600 });
		const runtime = await ModelRuntime.create({ modelsPath: path, refreshOnCreate: false, allowModelNetwork: false, credentials: emptyCredentials });
		if (runtime.getError() || !runtime.getProvider(provider) || runtime.getModels(provider).length === 0) throw new Error('供应商配置未通过 Pi 校验');
	} catch { throw new Error('供应商配置未通过 Pi 校验，请检查模型和协议参数'); }
	finally { await unlink(path).catch(() => {}); }
}

async function atomicWrite(path: string, raw: string): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try { await writeFile(temporary, raw, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); }
	finally { await unlink(temporary).catch(() => {}); }
}

export async function commitProviderDocument(path: string, previous: ProviderDocument, data: ProviderDocument['data']): Promise<() => Promise<void>> {
	await mkdir(dirname(path), { recursive: true });
	const current = await readProviderDocument(path);
	if (current.raw !== previous.raw) throw new Error('models.json 已被其他程序修改，请刷新后重试');
	const written = JSON.stringify(data, null, 2) + '\n';
	if (previous.raw !== null) await atomicWrite(`${path}.pi-desktop-backup`, previous.raw);
	await atomicWrite(path, written);
	return async () => {
		const latest = await readProviderDocument(path);
		if (latest.raw !== written) throw new Error('配置已被其他程序修改，未覆盖后续更改');
		if (previous.raw === null) await unlink(path);
		else await atomicWrite(path, previous.raw);
	};
}

/** Desktop-only model visibility preferences: models hidden from pickers, kept out of models.json. */
export interface ModelPrefsDocument { disabled: Record<string, string[]> }

/** The three files that make up the desktop provider database. */
export interface ProviderBackupFiles { modelsJson: string; authJson: string | null; modelPrefsJson: string | null }

/**
 * Validates a downloaded cloud backup and installs it atomically: current files
 * are saved to *.pi-desktop-backup first, and a failed write rolls everything
 * back so a partial restore never replaces the local database.
 */
export async function restoreProviderBackupFiles(directory: string, files: ProviderBackupFiles): Promise<{ providers: number; models: number; credentials: number }> {
	const summary = (() => {
		try { return describeProviderDatabase(files.modelsJson, files.authJson); }
		catch { throw new Error('备份中的 models.json 或 auth.json 格式无效，已取消恢复'); }
	})();
	if (files.modelPrefsJson !== null) {
		try { parseModelPrefsFile(files.modelPrefsJson); }
		catch { throw new Error('备份中的 model-prefs.json 格式无效，已取消恢复'); }
	}
	const modelsPath = join(directory, 'models.json');
	const authPath = join(directory, 'auth.json');
	const prefsPath = join(directory, 'model-prefs.json');
	await mkdir(directory, { recursive: true });
	const readOptional = async (path: string): Promise<string | null> => {
		try { return await readFile(path, 'utf8'); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
	};
	const [previousModels, previousAuth, previousPrefs] = await Promise.all([readOptional(modelsPath), readOptional(authPath), readOptional(prefsPath)]);
	const removeIfPresent = async (path: string, previous: string | null): Promise<void> => {
		if (previous === null) { await unlink(path).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
	};
	try {
		// Back up the outgoing database first so users can always undo a restore.
		if (previousModels !== null) await atomicWrite(`${modelsPath}.pi-desktop-backup`, previousModels);
		if (previousAuth !== null) await atomicWrite(`${authPath}.pi-desktop-backup`, previousAuth);
		if (previousPrefs !== null) await atomicWrite(`${prefsPath}.pi-desktop-backup`, previousPrefs);
		if (files.authJson === null) await removeIfPresent(authPath, previousAuth);
		else await atomicWrite(authPath, files.authJson);
		if (files.modelPrefsJson === null) await removeIfPresent(prefsPath, previousPrefs);
		else await atomicWrite(prefsPath, files.modelPrefsJson);
		await atomicWrite(modelsPath, files.modelsJson);
	} catch {
		// Put the local database back so a failed restore never wins.
		const rollback = async (path: string, previous: string | null): Promise<void> => {
			try { if (previous === null) await unlink(path).catch(() => {}); else await atomicWrite(path, previous); } catch { /* keep going; the backup copy still exists */ }
		};
		await rollback(modelsPath, previousModels);
		await rollback(authPath, previousAuth);
		await rollback(prefsPath, previousPrefs);
		throw new Error('恢复备份失败，本地配置已恢复原状');
	}
	cachedDisabledModels = {};
	cachedUsageQueryPrefs = {};
	cachedModelPrefsPath = null;
	return summary;
}

let cachedDisabledModels: Record<string, string[]> = {};
let cachedUsageQueryPrefs: Record<string, UiUsageQueryConfig> = {};
let cachedModelPrefsPath: string | null = null;

interface ModelPrefsFile { disabled: Record<string, string[]>; usageQueries: Record<string, UiUsageQueryConfig> }

function parseModelPrefsFile(raw: string): ModelPrefsFile {
	const data: unknown = JSON.parse(raw);
	if (!record(data)) throw new Error('Invalid model prefs');
	const disabled: Record<string, string[]> = {};
	for (const [provider, ids] of Object.entries(record(data.disabled) ? data.disabled : {})) {
		if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id || id.length > 200 || /[\u0000-\u001f\u007f]/u.test(id))) throw new Error('Invalid model prefs');
		const unique = [...new Set(ids)].filter(() => { try { validateProviderId(provider); return true; } catch { return false; } });
		if (unique.length) disabled[provider] = unique;
	}
	// Usage-query prefs ride in the same file; entries Pi does not know are kept as-is.
	const usageQueries: Record<string, UiUsageQueryConfig> = {};
	for (const [provider, value] of Object.entries(record(data.usageQueries) ? data.usageQueries : {})) {
		try { validateProviderId(provider); } catch { continue; }
		const config = normalizeUsageQueryConfig(value);
		if (config) usageQueries[provider] = config;
	}
	return { disabled, usageQueries };
}

/** Sync snapshot for listModels filtering; empty until the first load completes. */
export function getCachedDisabledModels(): Record<string, string[]> {
	return cachedDisabledModels;
}

export async function loadModelPrefsFile(agentDirectory: string): Promise<ModelPrefsFile> {
	const path = join(agentDirectory, 'model-prefs.json');
	let prefs: ModelPrefsFile;
	if (cachedModelPrefsPath === path) prefs = { disabled: cachedDisabledModels, usageQueries: cachedUsageQueryPrefs };
	else {
		try { prefs = parseModelPrefsFile(await readFile(path, 'utf8')); }
		catch {
			// Missing or corrupt prefs never block the catalog; the next toggle rewrites the file.
			prefs = { disabled: {}, usageQueries: {} };
		}
		cachedModelPrefsPath = path;
		cachedDisabledModels = prefs.disabled;
		cachedUsageQueryPrefs = prefs.usageQueries;
	}
	return prefs;
}

async function writeModelPrefs(agentDirectory: string, prefs: ModelPrefsFile): Promise<void> {
	const path = join(agentDirectory, 'model-prefs.json');
	await mkdir(agentDirectory, { recursive: true });
	await atomicWrite(path, JSON.stringify({ disabled: prefs.disabled, usageQueries: prefs.usageQueries }, null, 2) + '\n');
	cachedModelPrefsPath = path;
	cachedDisabledModels = prefs.disabled;
	cachedUsageQueryPrefs = prefs.usageQueries;
}

export async function loadModelPrefs(agentDirectory: string): Promise<Record<string, string[]>> {
	return (await loadModelPrefsFile(agentDirectory)).disabled;
}

/** Usage-query configs for providers without a models.json entry (official/builtin providers). */
export async function loadUsageQueryPrefs(agentDirectory: string): Promise<Record<string, UiUsageQueryConfig>> {
	return (await loadModelPrefsFile(agentDirectory)).usageQueries;
}

export async function setModelDisabled(agentDirectory: string, provider: string, modelId: string, disabled: boolean): Promise<Record<string, string[]>> {
	const prefs = await loadModelPrefsFile(agentDirectory);
	const next: Record<string, string[]> = { ...prefs.disabled };
	const ids = new Set(next[provider] ?? []);
	if (disabled) ids.add(modelId);
	else ids.delete(modelId);
	if (ids.size) next[provider] = [...ids];
	else delete next[provider];
	await writeModelPrefs(agentDirectory, { disabled: next, usageQueries: prefs.usageQueries });
	return next;
}

/** Targeted write of a usage-query pref; the disabled map is preserved verbatim. */
export async function setUsageQueryPref(agentDirectory: string, provider: string, config: UiUsageQueryConfig | null): Promise<void> {
	const prefs = await loadModelPrefsFile(agentDirectory);
	const usageQueries = { ...prefs.usageQueries };
	if (config === null) delete usageQueries[provider];
	else usageQueries[provider] = config;
	await writeModelPrefs(agentDirectory, { disabled: prefs.disabled, usageQueries });
}

/** Clears one provider's hidden-model list; the rest of the prefs file is untouched. */
export async function clearDisabledModelsForProvider(agentDirectory: string, provider: string): Promise<void> {
	const prefs = await loadModelPrefsFile(agentDirectory);
	if (!prefs.disabled[provider]) return;
	const disabled = { ...prefs.disabled };
	delete disabled[provider];
	await writeModelPrefs(agentDirectory, { disabled, usageQueries: prefs.usageQueries });
}
