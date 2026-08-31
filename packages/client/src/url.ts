export const DEFAULT_WS_PATH = '/ws';

/**
 * Works out which server to talk to.
 *
 * A `?server=` query parameter wins, so one built bundle can be pointed at a
 * laptop on the venue's network without rebuilding. Otherwise the page's own
 * origin is used, which is the case that matters when the server is handing out
 * these bundles itself.
 */
export function resolveServerUrl(
  location: { protocol: string; host: string; search?: string },
  path = DEFAULT_WS_PATH,
): string {
  const search = location.search ?? '';
  const override = new URLSearchParams(search).get('server');
  if (override) return normalise(override, path);

  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${path}`;
}

function normalise(value: string, path: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return trimmed.includes(path) ? trimmed : `${stripSlash(trimmed)}${path}`;
  }
  if (trimmed.startsWith('http://')) return `ws://${stripSlash(trimmed.slice(7))}${path}`;
  if (trimmed.startsWith('https://')) return `wss://${stripSlash(trimmed.slice(8))}${path}`;
  // A bare host, e.g. "192.168.1.20:8787", which is what someone types at a venue.
  return `ws://${stripSlash(trimmed)}${path}`;
}

function stripSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}
