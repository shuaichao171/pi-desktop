/** Pure structural checks shared by backup, preview and the agent's local restore. */
type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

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

export function parseProviderDocumentData(raw: string): JsonObject & { providers: JsonObject } {
  if (raw.length > 8_000_000) throw new Error('Too large');
  const data: unknown = JSON.parse(withoutComments(raw.replace(/^\uFEFF/, '')));
  if (!record(data) || !record(data.providers)) throw new Error('Invalid document');
  return data as JsonObject & { providers: JsonObject };
}

/** Settings may display a damaged entry, but cannot write the document until it is repaired. */
export function validProviderEntry(value: unknown): value is JsonObject {
  return record(value)
    && (value.models === undefined || (Array.isArray(value.models) && value.models.every(model =>
      record(model) && typeof model.id === 'string' && model.id.trim().length > 0)))
    && ['name', 'baseUrl', 'api', 'apiKey'].every(key =>
      value[key] === undefined || (typeof value[key] === 'string' && value[key].length > 0));
}

/** Counts providers, models, and credential-store entries for backup summaries. */
export function describeProviderDatabase(modelsJson: string | null, authJson: string | null): { providers: number; models: number; credentials: number } {
  const document = modelsJson === null ? { providers: {} } : parseProviderDocumentData(modelsJson);
  let providers = 0, models = 0;
  for (const config of Object.values(document.providers)) {
    if (!validProviderEntry(config)) throw new Error('Invalid provider');
    providers += 1;
    if (Array.isArray(config.models)) models += config.models.length;
  }
  let credentials = 0;
  if (authJson !== null) {
    if (authJson.length > 8_000_000) throw new Error('Too large');
    const data: unknown = JSON.parse(authJson);
    if (!record(data) || Object.entries(data).some(([provider, credential]) =>
      !provider.trim() || provider.length > 80 || !record(credential))) throw new Error('Invalid auth.json');
    credentials = Object.keys(data).length;
  }
  return { providers, models, credentials };
}

export function parseModelPrefsData(raw: string): { disabled: Record<string, string[]>; usageQueries: JsonObject } {
  const data: unknown = JSON.parse(raw);
  if (!record(data)) throw new Error('Invalid model prefs');
  const disabled = record(data.disabled) ? data.disabled : {};
  for (const ids of Object.values(disabled)) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id || id.length > 200 || /[\u0000-\u001f\u007f]/u.test(id))) throw new Error('Invalid model prefs');
  }
  return { disabled: disabled as Record<string, string[]>, usageQueries: record(data.usageQueries) ? data.usageQueries : {} };
}
