// Configuration from the environment. The API key is read once and kept only in
// memory; it is never printed, logged or echoed in an error.

export const SUPPORTED_LANGS = ['ru', 'en', 'zh', 'es', 'pt', 'de', 'fr', 'tr', 'ja', 'vi', 'id', 'ar', 'th'] as const;

export interface Config {
  apiKey: string;
  baseUrl: string;
  lang: string;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = (env.ACCIRA_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new ConfigError(
      'ACCIRA_API_KEY is not set. Create a key in your Accira cabinet (https://accira.store/cabinet?tab=api) and pass it in the environment of the MCP server.',
    );
  }
  if (!/^ak_[0-9a-f]{32}$/i.test(apiKey)) {
    throw new ConfigError('ACCIRA_API_KEY does not look like an Accira key (expected "ak_" followed by 32 hex characters).');
  }
  const baseUrl = (env.ACCIRA_BASE_URL ?? 'https://accira.store').trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('ACCIRA_BASE_URL is not a valid URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new ConfigError('ACCIRA_BASE_URL must use https (plain http is allowed only for localhost).');
  }
  const lang = (env.ACCIRA_LANG ?? 'en').trim().toLowerCase();
  return {
    apiKey,
    baseUrl,
    lang: (SUPPORTED_LANGS as readonly string[]).includes(lang) ? lang : 'en',
  };
}
