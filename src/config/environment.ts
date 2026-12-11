/**
 * Service addresses, resolved at startup so one image serves production and
 * staging.
 *
 * Order, highest first: runtime configuration the container writes to
 * /config.js (window.__CLOISTR_CONFIG__), then the build-time VITE_* variable.
 * There is no third step. An address in neither place throws
 * RuntimeConfigError and names itself in a banner on the page, because a
 * staging page that fell back to production would do so silently.
 * environment.test.ts pins it.
 *
 * The shared addresses are checked by @cloistr/collab-common's reader; the
 * per-service ones only Space needs are checked here, the same way.
 */

import { RuntimeConfigError, getServiceConfig } from '@cloistr/collab-common/config';

const service = getServiceConfig();

const missing: string[] = [];

/** A per-service address. A blank value counts as missing. */
function serviceUrl(id: string, buildTime?: string): string {
  const value = service.services[id] || buildTime;
  if (!value) missing.push(`services.${id}`);
  return value ?? '';
}

// Keyed 'files' to match the shared nav catalog's id for Stash.
const driveApiUrl = serviceUrl('files', import.meta.env.VITE_DRIVE_API);
const docsApiUrl = serviceUrl('docs-api', import.meta.env.VITE_DOCS_API);
const tasksUrl = serviceUrl('tasks');

if (missing.length > 0) {
  // The shared reader's banner is not exported. Same element id and look, so a
  // page never shows two. It cannot already exist: getServiceConfig() above
  // throws when it shows one.
  const el = document.createElement('div');
  el.id = 'cloistr-config-error';
  el.setAttribute('role', 'alert');
  el.style.cssText =
    'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:12px 16px;' +
    'background:#7f1d1d;color:#fff;font:14px/1.4 system-ui,sans-serif;';
  el.textContent =
    `This page is not configured: /config.js is missing ${missing.join(', ')}. ` +
    'It will not connect to any server until that is fixed.';
  document.body.appendChild(el);
  throw new RuntimeConfigError(missing);
}

export const config = {
  environment: service.environment,

  // Primary relay
  relayUrl: service.relayUrl,

  // Cloistr services
  signerUrl: service.signerUrl,

  blossomApiUrl: service.blossomUrl,

  discoveryApiUrl: import.meta.env.VITE_DISCOVERY_API ?? `${service.discoveryUrl.replace(/\/$/, '')}/api`,

  // Drive/Stash is served at stash.<domain>. drive-api.<domain> has never
  // existed.
  driveApiUrl,

  docsApiUrl,

  // Other apps Space hands off to.
  tasksUrl,

  /** This app's own public URL, for links it generates about itself. */
  appUrl: service.appUrl ?? window.location.origin,

  // Thread handoff granters (comma-separated hex pubkeys)
  threadGranters: ((import.meta.env.VITE_THREAD_GRANTERS as string | undefined) ?? '3331f3b0599a6381d65c9b90b85516161dc303d28a9111fafbb64c74d501fae4')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  // Feature flags
  enableDevTools: import.meta.env.DEV,
} as const;

// Relay list - the configured relay only for now.
// External relays can be added later via user preferences.
export const defaultRelays = [config.relayUrl] as const;
