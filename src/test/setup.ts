import '@testing-library/jest-dom';
import { beforeEach } from 'vitest';
import { setTestRuntimeConfig } from '@cloistr/collab-common/testing';

/**
 * Space refuses to start without a complete /config.js, and a test has none.
 * Install the shared test config plus the three service addresses Space itself
 * requires. Every host is under .invalid, so an unmocked request cannot reach a
 * real server.
 *
 * Called here as well as in beforeEach because config/environment.ts reads the
 * config when it is imported, which happens before any beforeEach runs.
 */
const services = {
  files: 'https://stash.cloistr.invalid',
  tasks: 'https://tasks.cloistr.invalid',
  'docs-api': 'https://docs-api.cloistr.invalid',
};

setTestRuntimeConfig({ services });
beforeEach(() => {
  setTestRuntimeConfig({ services });
});
