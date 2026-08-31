import { describe, expect, it } from 'vitest';
import { resolveServerUrl } from './url.js';

describe('resolveServerUrl', () => {
  it('follows the page origin by default', () => {
    expect(resolveServerUrl({ protocol: 'http:', host: 'localhost:8787' })).toBe(
      'ws://localhost:8787/ws',
    );
  });

  it('uses a secure socket on a secure page, which a phone will insist on', () => {
    expect(resolveServerUrl({ protocol: 'https:', host: 'show.example' })).toBe(
      'wss://show.example/ws',
    );
  });

  it('lets one built bundle be pointed at a laptop on the venue network', () => {
    const at = (server: string) =>
      resolveServerUrl({ protocol: 'https:', host: 'cdn.example', search: `?server=${server}` });

    expect(at('192.168.1.20:8787')).toBe('ws://192.168.1.20:8787/ws');
    expect(at('http://192.168.1.20:8787')).toBe('ws://192.168.1.20:8787/ws');
    expect(at('https://show.example')).toBe('wss://show.example/ws');
    expect(at('ws://192.168.1.20:8787/ws')).toBe('ws://192.168.1.20:8787/ws');
  });

  it('does not double the path when the override already has it', () => {
    expect(
      resolveServerUrl({ protocol: 'http:', host: 'x', search: '?server=ws://host:1/ws' }),
    ).toBe('ws://host:1/ws');
  });

  it('accepts a custom path', () => {
    expect(resolveServerUrl({ protocol: 'http:', host: 'h:1' }, '/socket')).toBe('ws://h:1/socket');
  });
});
