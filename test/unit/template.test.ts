import { describe, expect, it } from 'vitest';
import type { KubeObject } from '../../src/kube/client.js';
import {
  ALWAYS_DENIED_V4, deployment, ingress, limitRange, namespaceObject, namespacedObjects, networkPolicies, resourceQuota, service,
} from '../../src/template.js';
import { plan, record, settings } from './helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const podSpec = (d: KubeObject): any => (d.spec as any).template.spec;

describe('namespace', () => {
  it('enforces the restricted pod security level at a pinned version', () => {
    const ns = namespaceObject(settings, record());
    expect(ns.metadata.labels).toMatchObject({
      'pod-security.kubernetes.io/enforce': 'restricted',
      'pod-security.kubernetes.io/enforce-version': 'v1.32',
      'app.kubernetes.io/managed-by': 'hosting-backend',
    });
  });

  it('stores the record without environment values', () => {
    const r = record();
    const ns = namespaceObject(settings, r);
    expect(JSON.parse(ns.metadata.annotations!['crisper.homes/record']!)).toEqual(r);
  });
});

describe('quota and limits', () => {
  it('caps cpu, memory, storage and pods at the plan plus one export pod, and forbids node ports and load balancers', () => {
    const hard = (resourceQuota(settings, record({ plan: plan({ cpu_millicores: 750, memory_mib: 512, storage_gib: 2 }) })).spec as any).hard;
    expect(hard).toMatchObject({
      'limits.cpu': '1000m', 'limits.memory': '640Mi', 'requests.storage': '2Gi', persistentvolumeclaims: '1', pods: '4',
      'services.nodeports': '0', 'services.loadbalancers': '0', 'count/jobs.batch': '1', 'count/daemonsets.apps': '0',
    });
  });

  it('allows no volume claim when the plan has no storage', () => {
    const hard = (resourceQuota(settings, record({ plan: plan({ storage_gib: 0 }) })).spec as any).hard;
    expect(hard.persistentvolumeclaims).toBe('0');
  });

  it('gives every container default limits no larger than the plan', () => {
    const c = (limitRange(settings, record()).spec as any).limits.find((l: any) => l.type === 'Container');
    expect(c.default).toMatchObject({ cpu: '500m', memory: '256Mi' });
    expect(c.max).toMatchObject({ cpu: '500m', memory: '256Mi' });
  });
});

describe('network policy', () => {
  const nps = networkPolicies(settings, record());
  const byName = (n: string): any => nps.find((p) => p.metadata.name === n)!.spec;

  it('denies everything by default, both ways', () => {
    expect(byName('default-deny')).toEqual({ podSelector: {}, policyTypes: ['Ingress', 'Egress'] });
  });

  it('lets in only the ingress controller, only on the app port', () => {
    const rule = byName('allow-ingress-controller').ingress[0];
    expect(rule.from).toEqual([{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } } }]);
    expect(rule.ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
  });

  it('allows egress to the internet but never to private, metadata or configured ranges', () => {
    const [v4, v6] = byName('allow-internet-egress').egress[0].to.map((t: any) => t.ipBlock);
    for (const c of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '203.0.113.0/24']) expect(v4.except).toContain(c);
    for (const c of ['fc00::/7', 'fe80::/10', '2001:db8::/32']) expect(v6.except).toContain(c);
    expect(v4.except).not.toContain('2001:db8::/32');
    expect(ALWAYS_DENIED_V4).toContain('169.254.0.0/16');
  });

  it('opens only ports 80 and 443 to the internet', () => {
    const rules = byName('allow-internet-egress').egress;
    expect(rules).toHaveLength(1);
    expect(rules[0].ports).toEqual([{ protocol: 'TCP', port: 80 }, { protocol: 'TCP', port: 443 }]);
    // No other policy opens an address range.
    expect(nps.filter((p) => JSON.stringify(p).includes('ipBlock')).map((p) => p.metadata.name)).toEqual(['allow-internet-egress']);
  });

  it('allows DNS only to the cluster DNS pods on port 53', () => {
    const rule = byName('allow-dns').egress[0];
    expect(rule.to[0].podSelector.matchLabels).toEqual({ 'k8s-app': 'kube-dns' });
    expect(rule.ports.map((p: any) => p.port)).toEqual([53, 53]);
  });
});

describe('deployment', () => {
  it('runs sandboxed, non-root, without privileges, host access or an API token', () => {
    const p = podSpec(deployment(settings, record()));
    expect(p.runtimeClassName).toBe('gvisor');
    expect(p.automountServiceAccountToken).toBe(false);
    expect(p.enableServiceLinks).toBe(false);
    expect([p.hostNetwork, p.hostPID, p.hostIPC]).toEqual([false, false, false]);
    expect(p.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    const c = p.containers[0];
    expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: { drop: ['ALL'] } });
    expect(c.resources.limits).toMatchObject({ cpu: '500m', memory: '256Mi' });
    expect(p.volumes.some((v: any) => v.hostPath)).toBe(false);
  });

  it('holds the app back until the network policy works', () => {
    expect(podSpec(deployment(settings, record())).initContainers[0]).toMatchObject({ name: 'network-gate', image: 'curl:1' });
  });

  it('caps bandwidth with the plan', () => {
    const d = deployment(settings, record({ plan: plan({ egress_mbps: 25 }) }));
    expect((d.spec as any).template.metadata.annotations['kubernetes.io/egress-bandwidth']).toBe('25M');
  });

  it('scales to zero when suspended or not built yet, and keeps the volume', () => {
    const { built_image: _, ...withoutImage } = record({ spec: { app: 'x-app', git_url: 'https://git.example/x.git' } });
    expect((deployment(settings, record({ desired: 'suspended' })).spec as any).replicas).toBe(0);
    expect((deployment(settings, withoutImage).spec as any).replicas).toBe(0);
    expect((deployment(settings, record()).spec as any).replicas).toBe(1);
    expect(podSpec(deployment(settings, record({ desired: 'suspended' }))).volumes.map((v: any) => v.name)).toContain('data');
  });

  it('omits the runtime class only when none is configured (local dev)', () => {
    expect(podSpec(deployment({ ...settings, runtimeClass: '' }, record())).runtimeClassName).toBeUndefined();
  });
});

describe('routing', () => {
  it('serves the app at <app>.<apps domain> through a ClusterIP service', () => {
    const r = record();
    expect((ingress(settings, r).spec as any).rules[0].host).toBe('my-app.apps.example.test');
    expect((service(settings, r).spec as any).type).toBe('ClusterIP');
  });
});

it('applies quota, limits and network policy before the deployment', () => {
  const kinds = namespacedObjects(settings, record()).map((o) => o.kind);
  const dep = kinds.indexOf('Deployment');
  for (const k of ['ResourceQuota', 'LimitRange', 'NetworkPolicy', 'ServiceAccount']) expect(kinds.indexOf(k)).toBeLessThan(dep);
});
