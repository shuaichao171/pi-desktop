/** Pure structural checks shared by backup, preview and the agent's local restore. */
type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Parse ordinary JSON directly. For JSONC, copy runs between comments, never one string per character. */
function parseJsonc(input: string): unknown {
  try { return JSON.parse(input); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }

  // Bound temporary slices even when a document has a comment per item.
  const blocks: string[] = [], parts: string[] = [];
  let start = 0, quoted = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === '"') { quoted = !quoted; continue; }
    if (quoted) {
      if (char === '\\') index++;
      continue;
    }
    if (char !== '/') continue;
    const next = input[index + 1];
    if (next !== '/' && next !== '*') continue;

    // Preserve a separator so comments cannot splice two tokens together.
    if (start < index) parts.push(input.slice(start, index));
    if (parts.length === 2048) {
      blocks.push(parts.join(' '));
      parts.length = 0;
    }
    if (next === '/') {
      while (index + 1 < input.length && input[index + 1] !== '\n' && input[index + 1] !== '\r') index++;
    } else {
      const end = input.indexOf('*/', index + 2);
      if (end < 0) throw new Error('Invalid comment');
      index = end + 1;
    }
    // Coalesce adjacent comments and JSON whitespace into one separator.
    while (input[index + 1] === ' ' || input[index + 1] === '\t'
      || input[index + 1] === '\n' || input[index + 1] === '\r') index++;
    start = index + 1;
  }
  parts.push(input.slice(start));
  blocks.push(parts.join(' '));
  return JSON.parse(blocks.join(' '));
}

export function parseProviderDocumentData(raw: string): JsonObject & { providers: JsonObject } {
  if (raw.length > 8_000_000) throw new Error('Too large');
  const data = parseJsonc(raw.replace(/^\uFEFF/, ''));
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
