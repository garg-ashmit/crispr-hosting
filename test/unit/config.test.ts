import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const good = {
  ENV_NAME: 'production', OIDC_ISSUER: 'https://one.club.example', DATABASE_URL: 'x', APPS_DOMAIN: 'student-sites.example', TLS_CERT_FILE: '/c', TLS_KEY_FILE: '/k', EGRESS_DENY_CIDRS: '198.51.100.10/32',
};

describe('in production', () => {
  it('starts with real settings; builds are closed and apps limited to 50 until sites sleep', () => {
    const c = loadConfig(good);
    expect([c.build, c.maxApps, c.idleSleepMinutes]).toEqual([undefined, 50, 0]);
    expect(loadConfig({ ...good, IDLE_SLEEP_MINUTES: '30' }).maxApps).toBe(400);
  });

  it.each([
    ['no domain for student sites', { APPS_DOMAIN: '' }],
    ['student sites under the domain of the sign-in', { APPS_DOMAIN: 'apps.club.example' }],
    ['the same, for another sign-in address', { OIDC_ISSUER: 'https://login.other.example', APPS_DOMAIN: 'apps.other.example' }],
    ['student sites under another protected domain', { PROTECTED_DOMAINS: 'college.example, x.example', APPS_DOMAIN: 'sites.college.example' }],
    ['no address of its own closed to student code', { EGRESS_DENY_CIDRS: '' }],
    ['a sign-in without https', { OIDC_ISSUER: 'http://mock-oidc:8080' }],
    ['no sandbox', { RUNTIME_CLASS: '', ALLOW_NO_SANDBOX: '1' }],
    ['no sandbox for builds', { BUILD_RUNTIME_CLASS: '', BUILDS_ENABLED: '1', REGISTRY_PUSH_HOST: 'z', REGISTRY_USERNAME: 'u', REGISTRY_PASSWORD: 'p' }],
    ['no certificate', { TLS_CERT_FILE: '' }],
    ['a cache address that is no host name', { BUILD_CACHE_HOST: 'x"\ny', BUILDS_ENABLED: '1', REGISTRY_PUSH_HOST: 'z', REGISTRY_USERNAME: 'u', REGISTRY_PASSWORD: 'p' }],
    ['a broken domain', { APPS_DOMAIN: 'x y' }],
  ])('refuses to start with %s', (_n, over) => {
    expect(() => loadConfig({ ...good, ...over })).toThrow();
  });
});
