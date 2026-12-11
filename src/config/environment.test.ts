/**
 * Space's service addresses come from runtime configuration (the image's
 * /config.js), so one image serves production and staging.
 *
 * Space never guesses an address. With one missing it refuses to start and says
 * which, because a staging page that quietly fell back to production would read
 * and write real users' data.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

async function loadWith(runtime: Record<string, unknown> | undefined) {
  vi.resetModules();
  if (runtime) window.__CLOISTR_CONFIG__ = runtime;
  else delete window.__CLOISTR_CONFIG__;
  return (await import('./environment')).config;
}

const banner = () => document.getElementById('cloistr-config-error');

afterEach(() => {
  delete window.__CLOISTR_CONFIG__;
  banner()?.remove();
});

describe('config with no runtime configuration', () => {
  it('refuses to start and says so on the page, rather than using production', async () => {
    await expect(loadWith(undefined)).rejects.toMatchObject({
      name: 'RuntimeConfigError',
      keys: ['relayUrl', 'blossomUrl', 'discoveryUrl', 'signerUrl', 'environment'],
    });
    expect(banner()?.textContent).toContain('relayUrl');
  });
});

describe('config with staging runtime configuration', () => {
  const staging = {
    environment: 'staging',
    relayUrl: 'wss://relay.staging.cloistr.xyz',
    signerUrl: 'https://signer.staging.cloistr.xyz',
    blossomUrl: 'https://files.staging.cloistr.xyz',
    discoveryUrl: 'https://discover.staging.cloistr.xyz',
    appUrl: 'https://space.staging.cloistr.xyz',
    services: {
      files: 'https://stash.staging.cloistr.xyz',
      tasks: 'https://tasks.staging.cloistr.xyz',
      docs: 'https://docs.staging.cloistr.xyz',
      'docs-api': 'https://docs-api.staging.cloistr.xyz',
    },
  };

  it('takes every address from the runtime configuration', async () => {
    const config = await loadWith(staging);
    expect(config.environment).toBe('staging');
    expect(config.relayUrl).toBe(staging.relayUrl);
    expect(config.signerUrl).toBe(staging.signerUrl);
    expect(config.blossomApiUrl).toBe(staging.blossomUrl);
    expect(config.discoveryApiUrl).toBe('https://discover.staging.cloistr.xyz/api');
    expect(config.appUrl).toBe(staging.appUrl);
    expect(config.driveApiUrl).toBe(staging.services.files);
    expect(config.tasksUrl).toBe(staging.services.tasks);
    expect(config.docsApiUrl).toBe(staging.services['docs-api']);
  });

  it('leaves no production host anywhere in the resolved config', async () => {
    const config = await loadWith(staging);
    const all = JSON.stringify({ ...config, defaultRelays: (await import('./environment')).defaultRelays });
    const prodHosts = all.match(/[a-z0-9-]+\.cloistr\.xyz/g)!.filter((h) => !h.endsWith('.staging.cloistr.xyz') && h !== 'staging.cloistr.xyz');
    expect(prodHosts).toEqual([]);
  });

  it('treats an empty shared address as missing, and refuses', async () => {
    await expect(loadWith({ ...staging, relayUrl: '' })).rejects.toMatchObject({
      name: 'RuntimeConfigError',
      keys: ['relayUrl'],
    });
  });

  it.each(['files', 'docs-api', 'tasks'])(
    'refuses, naming it on the page, when the %s address is empty or absent',
    async (id) => {
      const without: Record<string, string> = { ...staging.services };
      delete without[id];
      for (const services of [{ ...staging.services, [id]: '' }, without]) {
        banner()?.remove();
        await expect(loadWith({ ...staging, services })).rejects.toMatchObject({
          name: 'RuntimeConfigError',
          keys: [`services.${id}`],
        });
        expect(banner()?.textContent).toContain(`services.${id}`);
      }
    },
  );

  it('names every missing service address at once', async () => {
    await expect(loadWith({ ...staging, services: {} })).rejects.toMatchObject({
      keys: ['services.files', 'services.docs-api', 'services.tasks'],
    });
  });
});
