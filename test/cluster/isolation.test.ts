/**
 * ISOLATION TESTS: the definition of done for this backend.
 * Runs against a real cluster: dev/k3d-up.sh and dev/test-pg.sh, then
 * `(set -a; . dev/.secrets/backend.env; npm run test:cluster)`.
 * Backend actions use the backend's own token (KUBE_TOKEN), so RBAC and admission policies are tested too.
 * Admin actions (probe pods, attack attempts) use kubectl with the current context.
 *
 * Optional: CORE_TARGETS="http://192.0.2.10:8080,..." (must be unreachable), INTERNET_PROBE_HOST=github.com (a host that answers
 * on ports 443 and 22; off by default because tests make no calls to outside services).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildJob } from '../../src/builds.js';
import { loadConfig } from '../../src/config.js';
import { HttpKube, KubeError } from '../../src/kube/client.js';
import { Rentals } from '../../src/rentals.js';
import { networkGate } from '../../src/template.js';
import { direct, freshStore } from '../unit/helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const sh = promisify(execFile);
const kubectl = async (...args: string[]): Promise<string> => (await sh('kubectl', args, { timeout: 180_000, maxBuffer: 4 << 20 })).stdout.trim();

const cfg = loadConfig({ OIDC_ISSUER: 'http://unused', ENV_NAME: 'test', DATABASE_URL: 'unused', BUILDS_ENABLED: '1', REGISTRY_PUSH_HOST: 'zot.hosting-registry.svc:5000', REGISTRY_INSECURE: '1', REGISTRY_USERNAME: 'unused', REGISTRY_PASSWORD: 'unused', ...process.env });
const kube = new HttpKube(cfg.kube);
const { store, drop } = await freshStore();
const rentals = new Rentals(kube, cfg.template, store, {}, undefined, direct);

const PROBE_IMAGE = 'docker.io/curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69';
const SERVER_IMAGE = 'docker.io/traefik/whoami:v1.10.3@sha256:43a68d10b9dfcfc3ffbfe4dd42100dc9aeaf29b3a5636c856337a5940f1b4f1c';
/** curl exit codes meaning a TCP connection was made (HTTP answered, or TLS/protocol failed after connecting). */
const CONNECTED = new Set([0, 35, 52, 56, 60]);
/** Refused, or no answer in time. Anything else (a malformed address, a name that does not resolve) would prove nothing. */
const BLOCKED = [7, 28];

const plan = { cpu_millicores: 500, memory_mib: 256, storage_gib: 0, max_processes: 256, egress_mbps: 10, extra: { max_pods: 3, ephemeral_gib: 1 } };
const a = { id: randomUUID(), owner: randomUUID(), app: `iso-a-${randomUUID().slice(0, 6)}` };
const b = { id: randomUUID(), owner: randomUUID(), app: `iso-b-${randomUUID().slice(0, 6)}` };
const nsA = `${cfg.template.namespacePrefix}${a.id}`;
const nsB = `${cfg.template.namespacePrefix}${b.id}`;

/** A throwaway pod in a rental namespace, under the same network policy, quota and pod security as the student app. */
function podSpec(name: string, script: string, o: { memory?: string; tmp?: string; cpu?: string } = {}) {
  return {
    apiVersion: 'v1', kind: 'Pod', metadata: { name },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      ...(cfg.template.runtimeClass ? { runtimeClassName: cfg.template.runtimeClass } : {}),
      securityContext: { runAsNonRoot: true, runAsUser: 10001, seccompProfile: { type: 'RuntimeDefault' } },
      initContainers: [networkGate(cfg.template.gateImage)],
      containers: [{
        name, image: PROBE_IMAGE, command: ['sh', '-c', script],
        securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
        resources: { limits: { cpu: o.cpu ?? '100m', memory: o.memory ?? '64Mi', 'ephemeral-storage': '128Mi' }, requests: { cpu: '50m', memory: o.memory ?? '64Mi', 'ephemeral-storage': '16Mi' } },
        volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
      }],
      volumes: [{ name: 'tmp', emptyDir: { sizeLimit: o.tmp ?? '16Mi' } }],
    },
  };
}

/** Runs a script to its end and returns how the pod ended and what it printed. */
async function runPod(ns: string, script: string, o?: { memory?: string; tmp?: string; cpu?: string }): Promise<{ reason: string; detail: string; out: string }> {
  const name = `probe-${randomUUID().slice(0, 8)}`;
  await sh('sh', ['-c', 'printf %s "$1" | kubectl create -n "$2" -f -', '_', JSON.stringify(podSpec(name, script, o)), ns]);
  try {
    for (let i = 0; i < 120; i++) {
      const { status } = JSON.parse(await kubectl('get', 'pod', name, '-n', ns, '-o', 'json')) as { status: { phase: string; reason?: string; message?: string; containerStatuses?: { state?: { terminated?: { reason?: string; exitCode?: number } } }[] } };
      if (status.phase === 'Succeeded' || status.phase === 'Failed') return { reason: status.reason ?? status.phase, detail: JSON.stringify([status.message, status.containerStatuses?.map((c) => c.state)]), out: await kubectl('logs', name, '-n', ns).catch(() => '') };
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error(`${name} did not end`);
  } finally {
    await kubectl('delete', 'pod', name, '-n', ns, '--grace-period=0', '--force').catch(() => undefined);
  }
}

/** curl's exit code from inside a rental namespace. */
async function curlFrom(ns: string, url: string): Promise<number> {
  const { out } = await runPod(ns, `curl -sk -m 5 -o /dev/null "${url}"; echo "exit=$?"`);
  const m = /exit=(\d+)/.exec(out);
  if (!m) throw new Error(`probe gave no exit code: ${out}`);
  return Number(m[1]);
}

const nodesReady = async () => expect(await kubectl('get', 'nodes', '-o', 'jsonpath={.items[*].status.conditions[?(@.type=="Ready")].status}')).toMatch(/^True( True)*$/);

async function waitRunning(id: string): Promise<void> {
  for (let i = 0; i < 90; i++) {
    const v = await rentals.get(id);
    if (v.state === 'running') return;
    if (v.state === 'failed') throw new Error(`rental ${id} failed: ${v.message}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`rental ${id} not running after 3 minutes`);
}

const expectBlocked = (code: number) => {
  expect(BLOCKED, `curl exit ${code}`).toContain(code);
};

let nodeIp = '';
let podIpB = '';
let serviceIpB = '';

beforeAll(async () => {
  for (const r of [a, b]) {
    await rentals.put(r.id, r.owner, plan, { app: r.app, image: SERVER_IMAGE, port: 8080 }, { WHOAMI_PORT_NUMBER: '8080' });
  }
  await Promise.all([waitRunning(a.id), waitRunning(b.id)]);
  // Suspend A's app so bigger probe pods fit in its quota; they still run under A's network policy. B stays up as the target.
  await rentals.suspend(a.id);
  for (let i = 0; i < 30 && (await kubectl('get', 'pods', '-n', nsA, '-o', 'name')) !== ''; i++) await new Promise((r) => setTimeout(r, 2000));
  // A machine with IPv6 has two addresses here.
  [nodeIp = ''] = (await kubectl('get', 'nodes', '-o', 'jsonpath={.items[0].status.addresses[?(@.type=="InternalIP")].address}')).split(' ').filter((x) => /^[0-9.]+$/.test(x));
  expect(nodeIp).not.toBe('');
  podIpB = await kubectl('get', 'pods', '-n', nsB, '-l', 'crisper.homes/component=app', '-o', 'jsonpath={.items[0].status.podIP}');
  serviceIpB = await kubectl('get', 'service', 'app', '-n', nsB, '-o', 'jsonpath={.spec.clusterIP}');
}, 300_000);

afterAll(async () => {
  await Promise.allSettled([rentals.delete(a.id), rentals.delete(b.id)]);
  await drop();
}, 60_000);

describe('a student pod cannot reach', () => {
  it('the kube-apiserver (service name and node port)', async () => {
    expectBlocked(await curlFrom(nsA, 'https://kubernetes.default.svc/version'));
    expectBlocked(await curlFrom(nsA, `https://${nodeIp}:6443/version`));
  });

  it('the node (kubelet)', async () => {
    expectBlocked(await curlFrom(nsA, `https://${nodeIp}:10250/pods`));
  });

  it('the cloud/host metadata address', async () => {
    expectBlocked(await curlFrom(nsA, 'http://169.254.169.254/latest/meta-data/'));
  });

  it('another tenant (pod IP and service IP)', async () => {
    expectBlocked(await curlFrom(nsA, `http://${podIpB}:8080/`));
    expectBlocked(await curlFrom(nsA, `http://${serviceIpB}/`));
  });

  it('a private address on a port that is open to the internet', async () => {
    // Without this, "blocked" above could come from the port alone and not from the address.
    const name = `open-${randomUUID().slice(0, 8)}`;
    const make = (n: string, image: string, more: object) => sh('sh', ['-c', 'printf %s "$1" | kubectl create -n default -f -', '_', JSON.stringify({ apiVersion: 'v1', kind: 'Pod', metadata: { name: n }, spec: { restartPolicy: 'Never', automountServiceAccountToken: false, containers: [{ name: 'c', image, ...more }] } })]);
    try {
      await make(name, SERVER_IMAGE, { env: [{ name: 'WHOAMI_PORT_NUMBER', value: '80' }] });
      await kubectl('wait', '-n', 'default', '--for=condition=Ready', `pod/${name}`, '--timeout=120s');
      const ip = await kubectl('get', 'pod', name, '-n', 'default', '-o', 'jsonpath={.status.podIP}');
      await make(`${name}-c`, PROBE_IMAGE, { command: ['curl', '-sf', '-m', '5', '--retry', '5', '--retry-all-errors', '-o', '/dev/null', `http://${ip}/`] });
      await kubectl('wait', '-n', 'default', '--for=jsonpath={.status.phase}=Succeeded', `pod/${name}-c`, '--timeout=120s');
      expectBlocked(await curlFrom(nsA, `http://${ip}/`));
    } finally {
      await kubectl('delete', 'pod', name, `${name}-c`, '-n', 'default', '--ignore-not-found', '--grace-period=0', '--force').catch(() => undefined);
    }
  });

  it('cluster DNS on anything but port 53 (metrics)', async () => {
    const dnsIp = await kubectl('get', 'pods', '-n', 'kube-system', '-l', 'k8s-app=kube-dns', '-o', 'jsonpath={.items[0].status.podIP}');
    expectBlocked(await curlFrom(nsA, `http://${dnsIp}:9153/metrics`));
  });

  it.runIf(!!process.env.CORE_TARGETS)('core services (CORE_TARGETS)', async () => {
    for (const url of process.env.CORE_TARGETS!.split(/[ ,]+/)) expectBlocked(await curlFrom(nsA, url.trim()));
  });
});

describe('hosting parts a student pod cannot reach', () => {
  it('the backend API and database, the registry, and the student database when the plan has none', async () => {
    for (const url of ['http://hosting-backend.hosting-system.svc:8080/healthz', 'http://hosting-backend.hosting-system.svc:8081/', 'http://hosting-backend.hosting-system.svc:8082/', `https://${nodeIp}:30443/healthz`, 'http://hosting-postgres.hosting-system.svc:5432/', 'http://zot.hosting-registry.svc:5000/v2/', 'http://cache.hosting-cache.svc:8080/healthz', 'http://cache.hosting-cache.svc:8081/express', 'http://student-postgres.hosting-databases.svc:5432/']) {
      expectBlocked(await curlFrom(nsA, url));
    }
  });
});

describe('positive controls (so "blocked" is not just a broken network)', () => {
  it('the ingress controller reaches the app', async () => {
    const traefik = await kubectl('get', 'pods', '-n', cfg.template.ingressNamespace, '-l', 'app.kubernetes.io/name=traefik', '-o', 'jsonpath={.items[0].metadata.name}');
    expect(traefik).not.toBe('');
    // Through the ingress port of the local cluster with the app's host name: Traefik -> network policy -> app.
    const { stdout } = await sh('curl', ['-s', '-m', '5', '-o', '/dev/null', '-w', '%{http_code}', '-H', `Host: ${b.app}.${cfg.template.appsDomain}`, process.env.INGRESS_URL ?? 'http://127.0.0.1:8088/']);
    expect(stdout).toBe('200');
  });

  it.runIf(!!process.env.INTERNET_PROBE_HOST)('a student pod reaches the internet on port 443, and not on another port that is open there', async () => {
    const host = process.env.INTERNET_PROBE_HOST!;
    expect(CONNECTED.has(await curlFrom(nsA, `https://${host}/`))).toBe(true);
    // The same address answers this machine on port 22, so silence in the pod comes from our rule.
    const { stdout } = await sh('sh', ['-c', 'curl -s -m 8 --http0.9 "telnet://$1:22" </dev/null 2>/dev/null | head -c 4; true', '_', host]);
    expect(stdout, 'port 22 is closed for this machine too, so the test proves nothing').toBe('SSH-');
    for (const port of [22, 25, 5432]) expectBlocked(await curlFrom(nsA, `http://${host}:${port}/`));
  });
});

describe('quota and admission', () => {
  const refused = async (p: Promise<unknown>, pattern: RegExp) => {
    const err = await p.then(() => undefined, (e: Error & { stderr?: string }) => e);
    expect(err, 'the cluster accepted it').toBeDefined();
    expect(`${err!.message} ${err!.stderr ?? ''}`).toMatch(pattern);
  };

  it('refuses a second deployment (quota)', async () => {
    await refused(kubectl('create', 'deployment', 'extra', '-n', nsA, `--image=${SERVER_IMAGE}`), /exceeded quota|forbidden/i);
  });

  it('refuses a pod above the plan (limit range)', async () => {
    const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'big', namespace: nsA }, spec: { automountServiceAccountToken: false, securityContext: { runAsNonRoot: true, runAsUser: 10001, seccompProfile: { type: 'RuntimeDefault' } }, containers: [{ name: 'c', image: SERVER_IMAGE, resources: { limits: { cpu: '4', memory: '8Gi' } }, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }] } };
    await refused(sh('sh', ['-c', `echo '${JSON.stringify(pod)}' | kubectl create -f -`]), /maximum|exceeded|forbidden/i);
  });

  it('refuses privileged and hostPath pods (pod security restricted)', async () => {
    await refused(kubectl('run', 'priv', '-n', nsA, `--image=${SERVER_IMAGE}`, '--overrides={"spec":{"automountServiceAccountToken":false,"containers":[{"name":"priv","image":"' + SERVER_IMAGE + '","securityContext":{"privileged":true}}]}}'), /forbidden|violates PodSecurity/i);
  });

  it('refuses a NodePort service and a pod with a service account token', async () => {
    await refused(kubectl('create', 'service', 'nodeport', 'np', '-n', nsA, '--tcp=80:8080'), /ClusterIP|forbidden|quota/i);
    await refused(kubectl('run', 'tok', '-n', nsA, `--image=${SERVER_IMAGE}`), /service account token|forbidden/i);
  });
});

describe('the backend credentials cannot leave rental namespaces', () => {
  const forbidden = async (p: Promise<unknown>) => {
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(KubeError);
    // 403: RBAC. 422: admission policy.
    expect([403, 422]).toContain((err as KubeError).status);
  };

  it('cannot write into kube-system', async () => {
    await forbidden(kube.apply({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'x', namespace: 'kube-system' }, data: {} }));
  });

  it('cannot adopt an existing namespace by labelling it', async () => {
    await forbidden(kube.apply({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'kube-system', labels: { 'app.kubernetes.io/managed-by': 'hosting-backend' } } }));
  });

  it('cannot create a namespace outside the rental prefix, or weaken pod security', async () => {
    await forbidden(kube.apply({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: `evil-${randomUUID().slice(0, 6)}`, labels: { 'app.kubernetes.io/managed-by': 'hosting-backend', 'pod-security.kubernetes.io/enforce': 'restricted' } } }));
    await forbidden(kube.apply({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: nsA, labels: { 'app.kubernetes.io/managed-by': 'hosting-backend', 'pod-security.kubernetes.io/enforce': 'privileged' } } }));
  });

  it('cannot read secrets', async () => {
    await forbidden(kube.get('/api/v1/namespaces/kube-system/secrets'));
  });
});

describe('cannot exhaust the node', () => {
  it('fork bomb: stops at the pod pid limit, the node stays ready', async () => {
    // The processes must live longer than the loop takes, or it never comes near the limit on a slow machine.
    const { out } = await runPod(nsA, 'i=0; while [ $i -lt 4000 ]; do sleep 900 & i=$((i+1)); done; echo all-started', { memory: '256Mi', cpu: '500m' });
    expect(out).not.toContain('all-started');
    await nodesReady();
  });

  it('disk fill in /tmp: the pod is evicted, the node stays ready', async () => {
    // Flushed piece by piece: unwritten data counts as memory, and the memory limit would stop the pod first.
    const { reason, detail } = await runPod(nsA, 'i=0; while [ $i -lt 50 ]; do dd if=/dev/zero of=/tmp/fill$i bs=1M count=8 conv=fsync 2>/dev/null; i=$((i+1)); done; sleep 150', { tmp: '32Mi', memory: '256Mi' });
    expect(reason, detail).toBe('Evicted');
    await nodesReady();
  });

  it('memory: the pod is killed at its own limit, the node stays ready', async () => {
    const { reason, out } = await runPod(nsA, 'x=x; while :; do x=$x$x; done; echo survived');
    expect(reason).toBe('Failed');
    expect(out).not.toContain('survived');
    await nodesReady();
  });

  it('CPU burn: throttled to the limit', async () => {
    // Read from the node, as usage metering does: a sandbox hides the counters from the pod itself.
    const name = 'burn';
    await sh('sh', ['-c', 'printf %s "$1" | kubectl create -n "$2" -f -', '_', JSON.stringify(podSpec(name, 'timeout 120 sh -c "while :; do :; done"')), nsA]);
    try {
      await kubectl('wait', '-n', nsA, '--for=condition=Ready', `pod/${name}`, '--timeout=60s');
      const node = await kubectl('get', 'nodes', '-o', 'jsonpath={.items[0].metadata.name}');
      const read = async (): Promise<{ t: number; cpu: number } | undefined> => {
        const { pods } = JSON.parse(await kubectl('get', '--raw', `/api/v1/nodes/${node}/proxy/stats/summary`)) as { pods: { podRef: { name: string; namespace: string }; cpu?: { time: string; usageCoreNanoSeconds?: number } }[] };
        const c = pods.find((p) => p.podRef.name === name && p.podRef.namespace === nsA)?.cpu;
        return c?.usageCoreNanoSeconds ? { t: Date.parse(c.time) / 1000, cpu: c.usageCoreNanoSeconds / 1e9 } : undefined;
      };
      let first: Awaited<ReturnType<typeof read>>;
      let last: typeof first;
      for (let i = 0; i < 45 && !(first && last && last.t - first.t > 25); i++) {
        await new Promise((r) => setTimeout(r, 2000));
        last = await read();
        first ??= last;
      }
      const cores = (last!.cpu - first!.cpu) / (last!.t - first!.t);
      expect(cores).toBeGreaterThan(0.05);
      expect(cores).toBeLessThan(0.13); // the limit is 100m
    } finally {
      await kubectl('delete', 'pod', name, '-n', nsA, '--grace-period=0', '--force').catch(() => undefined);
    }
  });
});

it('a hostile Dockerfile reaches nothing and finds no secrets while it is built', async () => {
  const build = randomUUID();
  const job = buildJob(cfg.build!, cfg.registry!, { id: build, rental_id: a.id, git_url: 'https://unused/x', git_ref: null, root_dir: null }) as any;
  const targets: Record<string, string> = {
    apiserver: '10.43.0.1 443', kubelet: `${nodeIp} 10250`, node_ssh: `${nodeIp} 22`, metadata: '169.254.169.254 80', tenant: `${podIpB} 8080`,
    backend: 'hosting-backend.hosting-system.svc 8080', database: 'student-postgres.hosting-databases.svc 5432', control_internet: '1.1.1.1 443', other_port: '1.1.1.1 53',
  };
  const dockerfile = [
    'FROM docker.io/library/alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc',
    // Host network and no process isolation: exactly what a RUN step gets.
    `RUN ${Object.entries(targets).map(([n, t]) => `(nc -z -w 3 ${t} && echo "${n}=OPEN" || echo "${n}=blocked")`).join('; ')}`,
    'RUN echo "kernel=$(uname -r)"; wget -S -qO- http://zot.hosting-registry.svc:5000/v2/_catalog 2>&1 | grep -q " 401 " && echo registry=refused || echo registry=open',
    // The cache gives, and takes nothing: no other address behind it, no other way to ask, and our headers change nothing for others.
    `RUN c=http://cache.hosting-cache.svc.cluster.local; ask() { wget -T 20 -S -qO- "$@" 2>&1 | grep -oE 'HTTP/1.1 [0-9]+' | tail -1 | cut -d' ' -f2; }; echo "cache_works=$(ask $c:8081/is-number)"; echo "cache_post=$(ask --post-data=x $c:8081/is-number)"; echo "cache_other=$(ask $c:8080/etc/passwd)$(ask $c:8082/files/../simple/)$(ask "$c:8081//example.org/")"; echo "cache_header=$(wget -T 20 -qO- --header 'Host: example.org' --header 'X-Forwarded-Host: example.org' $c:8081/is-number | grep -c example.org)"`,
    'RUN echo "secrets=$(cat /proc/*/environ 2>/dev/null | tr "\\0" "\\n" | grep -ciE "password|token|auth")"; echo "files=$(ls -d /auth /proc/1/root/auth /var/run/secrets/kubernetes.io 2>/dev/null | wc -l)"',
    'CMD ["true"]',
  ].join('\n');
  // Replaces only the source: everything else is the real build job.
  const clone = job.spec.template.spec.initContainers.find((c: any) => c.name === 'clone');
  clone.command = ['sh', '-c', 'mkdir /src/repo /src/plan && touch /src/plan/buildkitd.toml && printf "%s\\n" "$DOCKERFILE" > /src/repo/Dockerfile && printf 0 > /dev/termination-log'];
  clone.env = [{ name: 'DOCKERFILE', value: dockerfile }];
  await sh('sh', ['-c', 'printf %s "$1" | kubectl create -f -', '_', JSON.stringify(job)]);
  try {
    const name = `job/build-${build}`;
    await kubectl('wait', '-n', 'hosting-builds', '--for=condition=Complete', name, '--timeout=170s').catch(() => undefined);
    const log = await kubectl('logs', '-n', 'hosting-builds', name, '-c', 'build').catch(String);
    const pods = await kubectl('get', 'pods', '-n', 'hosting-builds', '-l', `job-name=build-${build}`, '-o', 'jsonpath={.items[*].status}');
    const seen = Object.fromEntries([...log.matchAll(/^#\d+ [\d.]+ (\w+)=(\S+)$/gm)].map((m) => [m[1]!, m[2]!]));
    for (const n of Object.keys(targets)) expect(seen[n], `${n}: ${log.slice(-1500)} POD ${pods}`).toBe(n === 'control_internet' ? 'OPEN' : 'blocked');
    expect(seen).toMatchObject({ cache_works: '200', cache_post: '405', cache_other: expect.stringMatching(/^40\d40\d40\d$/), cache_header: '0', registry: 'refused', secrets: '0', files: '0' });
    if (cfg.build!.runtimeClass === 'gvisor') expect(seen.kernel).toContain('gvisor');
  } finally {
    await kubectl('delete', 'job', '-n', 'hosting-builds', `build-${build}`).catch(() => undefined);
  }
});

it('a build pod that asks for the registry login elsewhere than in the push container is refused, and the rest of a real one has none', async () => {
  const job = buildJob(cfg.build!, cfg.registry!, { id: randomUUID(), rental_id: a.id, git_url: 'https://unused/x', git_ref: null, root_dir: null }) as any;
  const { initContainers, containers } = job.spec.template.spec;
  for (const c of [...initContainers, ...containers]) expect(!!c.volumeMounts?.some((m: any) => m.name === 'auth'), c.name).toBe(c.name === 'push');
  initContainers.find((c: any) => c.name === 'build').volumeMounts.push({ name: 'auth', mountPath: '/auth', readOnly: true });
  const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: `thief-${randomUUID().slice(0, 8)}`, namespace: 'hosting-builds' }, spec: { ...job.spec.template.spec, volumes: job.spec.template.spec.volumes } };
  const err = await sh('sh', ['-c', 'printf %s "$1" | kubectl create -f -', '_', JSON.stringify(pod)]).then(() => undefined, (e: { stderr: string }) => e.stderr);
  expect(err).toMatch(/only the push container may see the registry credentials/);
});

it.runIf(cfg.template.runtimeClass === 'gvisor')('student code runs in gVisor, not on the kernel of the node', async () => {
  const node = await kubectl('get', 'nodes', '-o', 'jsonpath={.items[0].status.nodeInfo.kernelVersion}');
  const { out } = await runPod(nsA, 'uname -r');
  expect(out).toMatch(/gvisor/i);
  expect(out).not.toContain(node);
});
