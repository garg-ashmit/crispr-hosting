import type { TemplateSettings } from './config.js';
import type { KubeObject } from './kube/client.js';
import type { AppEnv, Plan, Spec } from './model.js';

/**
 * The namespace template: every object a rental namespace holds, built from the plan and spec alone.
 * Students never write manifests; they only reach this through validated fields.
 */

export const LABEL = {
  managedBy: 'app.kubernetes.io/managed-by',
  rental: 'crisper.homes/rental-id',
  owner: 'crisper.homes/owner-sub',
  app: 'crisper.homes/app',
  component: 'crisper.homes/component',
} as const;
export const MANAGER = 'hosting-backend';
/** JSON of the stored Record, on the namespace. What should run is stored in the cluster itself, so it cannot disagree with it. */
export const RECORD_ANNOTATION = 'crisper.homes/record';

export const NAME = { quota: 'rental-quota', limits: 'rental-limits', app: 'app', env: 'app-env', database: 'app-db', data: 'data' } as const;

/** Always denied for student egress, whatever the configuration: private, shared, loopback, link-local (cloud metadata), multicast. */
export const ALWAYS_DENIED_V4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '0.0.0.0/8', '224.0.0.0/4', '240.0.0.0/4'];
export const ALWAYS_DENIED_V6 = ['fc00::/7', 'fe80::/10', '::1/128', 'ff00::/8', '64:ff9b::/96'];

export type DesiredState = 'running' | 'suspended';

/** What the backend remembers about a rental (stored on the namespace, never holds env values). */
export interface RentalRecord {
  rental_id: string;
  owner_sub: string;
  plan: Plan;
  spec: Spec;
  /** The image that runs: from the last successful build, or our copy of spec.image. Pinned by digest. */
  built_image?: string;
  desired: DesiredState;
  /** Why it was suspended by this backend itself (plan run time used up). */
  suspend_reason?: string;
  /** Last start or resume: plan.max_runtime_seconds counts from here. */
  started_at?: string;
  /** Changes when pods must be replaced though the spec did not change (restart, new environment). */
  rollout?: string;
  /** Put to sleep because nobody visited it. waking: started again by a visit, not ready yet. Absent: awake. */
  idle?: 'asleep' | 'waking';
  /** A new pod is taking over. The waker answers until it is ready. */
  swapping?: boolean;
  /**
   * A new version is starting beside the running one. When it answers, the old one goes; when it does not, `image` comes back.
   * tight: they never run together, because there is no room for both, or because the app was asleep.
   */
  update?: { build: string; image: string; commit: string | null; at: string | null; since: string; tight?: boolean };
  /** Its files and database are being filled from a copy (restores.ts). It must not start before, or it would write into half of its data. */
  restoring?: boolean;
  /** The app's database and its Secret exist. */
  has_database?: boolean;
  /** The volume holds more than 1.5 GB: the student is warned that a last copy may not fit. */
  large_data?: boolean;
  created_at: string;
  updated_at: string;
}

export const namespaceName = (t: TemplateSettings, rentalId: string): string => `${t.namespacePrefix}${rentalId}`;
export const imageOf = (r: RentalRecord): string | undefined => r.built_image;
/** The app should have a pod. */
export const shouldRun = (r: RentalRecord): boolean => r.desired === 'running' && !!imageOf(r) && r.idle !== 'asleep' && !r.restoring;
/** The app has its own route. Without one the backend's waker answers for it (waker.ts), until a woken app is ready. */
export const hasRoute = (r: RentalRecord): boolean => shouldRun(r) && !r.idle && !r.swapping;
export const appHost = (t: TemplateSettings, app: string): string => `${app}.${t.appsDomain}`;

function baseLabels(r: RentalRecord): Record<string, string> {
  return { [LABEL.managedBy]: MANAGER, [LABEL.rental]: r.rental_id, [LABEL.owner]: r.owner_sub, [LABEL.app]: r.spec.app };
}

function meta(r: RentalRecord, ns: string, name: string, extra: Record<string, string> = {}) {
  return { name, namespace: ns, labels: { ...baseLabels(r), ...extra } };
}

export function namespaceObject(t: TemplateSettings, r: RentalRecord): KubeObject {
  return {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
      name: namespaceName(t, r.rental_id),
      labels: {
        ...baseLabels(r),
        'pod-security.kubernetes.io/enforce': 'restricted',
        'pod-security.kubernetes.io/enforce-version': t.podSecurityVersion,
        'pod-security.kubernetes.io/warn': 'restricted',
        'pod-security.kubernetes.io/warn-version': t.podSecurityVersion,
        'pod-security.kubernetes.io/audit': 'restricted',
        'pod-security.kubernetes.io/audit-version': t.podSecurityVersion,
      },
      annotations: { [RECORD_ANNOTATION]: JSON.stringify(r) },
    },
  };
}

/**
 * The quota is the plan plus room for one export pod, which runs next to a full-size app. Nobody but this backend can create pods here,
 * so the extra room is never available to the student.
 */
export const EXPORT_CPU = 250;
export const exportMemory = (p: Plan): number => Math.min(128, p.memory_mib);
/** An export holds the database dump and the packed copy (at most 2 GiB) on disk. */
export const exportDisk = (p: Plan): number => 3 + Math.ceil((p.extra?.database_mib ?? 0) / 1024);

const cpuRequest = (p: Plan): number => Math.max(10, Math.round(p.cpu_millicores / 4));

export function resourceQuota(t: TemplateSettings, r: RentalRecord): KubeObject {
  const p = r.plan;
  // While a new version starts beside the old one there are two app pods.
  const apps = r.update && !r.update.tight ? 2 : 1;
  return {
    apiVersion: 'v1',
    kind: 'ResourceQuota',
    metadata: meta(r, namespaceName(t, r.rental_id), NAME.quota),
    spec: {
      hard: {
        'requests.cpu': `${p.cpu_millicores * apps + EXPORT_CPU}m`,
        'limits.cpu': `${p.cpu_millicores * apps + EXPORT_CPU}m`,
        'requests.memory': `${p.memory_mib * apps + exportMemory(p)}Mi`,
        'limits.memory': `${p.memory_mib * apps + exportMemory(p)}Mi`,
        'requests.ephemeral-storage': `${(p.extra?.ephemeral_gib ?? 2) * apps + exportDisk(p)}Gi`,
        'limits.ephemeral-storage': `${(p.extra?.ephemeral_gib ?? 2) * apps + exportDisk(p)}Gi`,
        'requests.storage': `${p.storage_gib}Gi`,
        persistentvolumeclaims: p.storage_gib > 0 ? '1' : '0',
        pods: String((p.extra?.max_pods ?? 3) + 1),
        services: '1',
        'services.nodeports': '0',
        'services.loadbalancers': '0',
        'count/ingresses.networking.k8s.io': '1',
        secrets: '5',
        configmaps: '5',
        'count/jobs.batch': '1',
        'count/cronjobs.batch': '0',
        'count/deployments.apps': '1',
        'count/statefulsets.apps': '0',
        'count/daemonsets.apps': '0',
        'count/replicationcontrollers': '0',
      },
    },
  };
}

/** Defaults and ceilings for any container, so nothing in the namespace runs without limits. */
export function limitRange(t: TemplateSettings, r: RentalRecord): KubeObject {
  const p = r.plan;
  return {
    apiVersion: 'v1',
    kind: 'LimitRange',
    metadata: meta(r, namespaceName(t, r.rental_id), NAME.limits),
    spec: {
      limits: [
        {
          type: 'Container',
          default: { cpu: `${p.cpu_millicores}m`, memory: `${p.memory_mib}Mi`, 'ephemeral-storage': `${p.extra?.ephemeral_gib ?? 2}Gi` },
          defaultRequest: { cpu: `${cpuRequest(p)}m`, memory: `${p.memory_mib}Mi`, 'ephemeral-storage': '256Mi' },
          max: { cpu: `${Math.max(p.cpu_millicores, EXPORT_CPU)}m`, memory: `${p.memory_mib}Mi`, 'ephemeral-storage': `${Math.max(p.extra?.ephemeral_gib ?? 2, exportDisk(p))}Gi` },
        },
        ...(p.storage_gib > 0 ? [{ type: 'PersistentVolumeClaim', max: { storage: `${p.storage_gib}Gi` } }] : []),
      ],
    },
  };
}

/**
 * Default deny both ways, then: ingress only from the ingress controller to the app port; egress only to cluster DNS and to the
 * public internet on the web's ports (all private, link-local/metadata and configured ranges excluded, so pod, service and node addresses are
 * out too). Only the web's ports: otherwise a student app could send mail, or try passwords on other machines, from this server's address.
 */
export function networkPolicies(t: TemplateSettings, r: RentalRecord): KubeObject[] {
  const ns = namespaceName(t, r.rental_id);
  const np = (name: string, spec: Record<string, unknown>): KubeObject => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: meta(r, ns, name), spec });
  const deny4 = [...ALWAYS_DENIED_V4, ...t.egressDenyCidrs.filter((c) => !c.includes(':'))];
  const deny6 = [...ALWAYS_DENIED_V6, ...t.egressDenyCidrs.filter((c) => c.includes(':'))];
  return [
    np('default-deny', { podSelector: {}, policyTypes: ['Ingress', 'Egress'] }),
    np('allow-ingress-controller', {
      podSelector: { matchLabels: { [LABEL.component]: 'app' } },
      policyTypes: ['Ingress'],
      ingress: [{
        from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': t.ingressNamespace } }, podSelector: { matchLabels: t.ingressPodLabels } }],
        ports: [{ protocol: 'TCP', port: r.spec.port ?? 8080 }],
      }],
    }),
    np('allow-dns', {
      podSelector: {},
      policyTypes: ['Egress'],
      egress: [{
        to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': t.dnsNamespace } }, podSelector: { matchLabels: t.dnsPodLabels } }],
        ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }],
      }],
    }),
    np('allow-internet-egress', {
      podSelector: {},
      policyTypes: ['Egress'],
      egress: [{
        to: [{ ipBlock: { cidr: '0.0.0.0/0', except: deny4 } }, { ipBlock: { cidr: '::/0', except: deny6 } }],
        ports: [{ protocol: 'TCP', port: 80 }, { protocol: 'TCP', port: 443 }],
      }],
    }),
    np('allow-export-upload', {
      podSelector: { matchLabels: { [LABEL.component]: 'export' } },
      policyTypes: ['Egress'],
      egress: [{
        to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': t.systemNamespace } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'hosting-backend' } } }],
        ports: [{ protocol: 'TCP', port: 8081 }],
      }],
    }),
    ...((r.plan.extra?.database_mib ?? 0) > 0 || r.has_database ? [np('allow-student-database', {
      podSelector: {},
      policyTypes: ['Egress'],
      egress: [{
        to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': t.databaseNamespace } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'student-postgres' } } }],
        ports: [{ protocol: 'TCP', port: 5432 }],
      }],
    })] : []),
  ];
}

/** The namespace's default service account must not hand a token to pods (no route to the API server either way). */
export function defaultServiceAccount(t: TemplateSettings, r: RentalRecord): KubeObject {
  return { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(r, namespaceName(t, r.rental_id), 'default'), automountServiceAccountToken: false };
}

/** `data`, not `stringData`: stringData only ever adds keys, so a removed variable would stay. */
export function secret(t: TemplateSettings, r: RentalRecord, name: string, values: AppEnv): KubeObject {
  const data = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Buffer.from(v).toString('base64')]));
  return { apiVersion: 'v1', kind: 'Secret', metadata: meta(r, namespaceName(t, r.rental_id), name), type: 'Opaque', data };
}

export function dataVolumeClaim(t: TemplateSettings, r: RentalRecord): KubeObject | undefined {
  if (r.plan.storage_gib === 0) return undefined;
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: meta(r, namespaceName(t, r.rental_id), NAME.data),
    spec: { accessModes: ['ReadWriteOnce'], storageClassName: t.storageClass, resources: { requests: { storage: `${r.plan.storage_gib}Gi` } } },
  };
}

const GATE = `n=0; tries=0
while [ $n -lt 4 ]; do
  tries=$((tries+1)); [ $tries -gt 60 ] && { echo "network policy is not active"; exit 1; }
  blocked=1
  for url in "https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT/" "https://$NODE_IP:10250/"; do
    curl -sk -m 1 -o /dev/null "$url"; code=$?
    [ $code -eq 7 ] || [ $code -eq 28 ] || blocked=0
  done
  if [ $blocked -eq 1 ]; then n=$((n+1)); else n=0; fi
  sleep 0.3
done`;

/**
 * First init container of every pod that runs student code. k3s applies network policies a moment AFTER a pod started, and connections
 * opened in that moment stay open. The gate holds student code back until the API server and the node are both unreachable several
 * times in a row. Without working network policies it fails, so the app never starts.
 */
export function networkGate(image: string) {
  return {
    name: 'network-gate',
    image,
    command: ['sh', '-c', GATE],
    env: [{ name: 'NODE_IP', valueFrom: { fieldRef: { fieldPath: 'status.hostIP' } } }],
    resources: { requests: { cpu: '10m', memory: '32Mi', 'ephemeral-storage': '16Mi' }, limits: { cpu: '100m', memory: '32Mi', 'ephemeral-storage': '16Mi' } },
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
  };
}

/** Replicas: 1 when the app should run, else 0 (suspended or asleep: the volume stays). */
export function deployment(t: TemplateSettings, r: RentalRecord): KubeObject {
  const p = r.plan;
  const port = r.spec.port ?? 8080;
  const image = imageOf(r);
  const podLabels = { ...baseLabels(r), [LABEL.component]: 'app' };
  const mounts = [{ name: 'tmp', mountPath: '/tmp' }, ...(p.storage_gib > 0 ? [{ name: 'data', mountPath: '/data' }] : [])];
  const volumes = [
    { name: 'tmp', emptyDir: { sizeLimit: '512Mi' } },
    ...(p.storage_gib > 0 ? [{ name: 'data', persistentVolumeClaim: { claimName: NAME.data } }] : []),
  ];
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: meta(r, namespaceName(t, r.rental_id), NAME.app, { [LABEL.component]: 'app' }),
    spec: {
      replicas: shouldRun(r) ? 1 : 0,
      // Recreate: the plan is for one pod. Only a new version may start beside the old one, which goes when the new one has answered for 10 seconds.
      ...(r.update && !r.update.tight ? { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } }, minReadySeconds: 10 } : { strategy: { type: 'Recreate' } }),
      revisionHistoryLimit: 2,
      progressDeadlineSeconds: 600,
      selector: { matchLabels: { [LABEL.rental]: r.rental_id, [LABEL.component]: 'app' } },
      template: {
        metadata: {
          labels: podLabels,
          // Enforced by the CNI bandwidth plugin.
          annotations: { 'kubernetes.io/egress-bandwidth': `${p.egress_mbps}M`, 'kubernetes.io/ingress-bandwidth': `${p.egress_mbps}M`, ...(r.rollout ? { 'crisper.homes/rollout': r.rollout } : {}) },
        },
        spec: {
          ...(t.runtimeClass ? { runtimeClassName: t.runtimeClass } : {}),
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          hostNetwork: false,
          hostPID: false,
          hostIPC: false,
          terminationGracePeriodSeconds: 20,
          securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
          initContainers: [networkGate(t.gateImage)],
          containers: [{
            name: 'app',
            image: image ?? 'registry.invalid/waiting-for-build',
            imagePullPolicy: 'IfNotPresent',
            ports: [{ name: 'http', containerPort: port, protocol: 'TCP' }],
            env: [{ name: 'PORT', value: String(port) }],
            // Later entries win: a student's own DATABASE_URL overrides the platform's.
            envFrom: [{ secretRef: { name: NAME.database, optional: true } }, { secretRef: { name: NAME.env, optional: true } }],
            resources: {
              requests: { cpu: `${cpuRequest(p)}m`, memory: `${p.memory_mib}Mi`, 'ephemeral-storage': '256Mi' },
              limits: { cpu: `${p.cpu_millicores}m`, memory: `${p.memory_mib}Mi`, 'ephemeral-storage': `${p.extra?.ephemeral_gib ?? 2}Gi` },
            },
            securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: { drop: ['ALL'] } },
            readinessProbe: { tcpSocket: { port }, periodSeconds: 10, failureThreshold: 3 },
            // The route is taken away just before (Rentals.reconcile), and Traefik needs up to 2 seconds to see it. Until then the old pod still answers.
            lifecycle: { preStop: { sleep: { seconds: 4 } } },
            volumeMounts: mounts,
          }],
          volumes,
        },
      },
    },
  };
}

export function service(t: TemplateSettings, r: RentalRecord): KubeObject {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: meta(r, namespaceName(t, r.rental_id), NAME.app),
    spec: { type: 'ClusterIP', selector: { [LABEL.rental]: r.rental_id, [LABEL.component]: 'app' }, ports: [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }] },
  };
}

/** TLS comes from the ingress controller's default (wildcard) certificate for *.<apps domain>. */
export function ingress(t: TemplateSettings, r: RentalRecord): KubeObject {
  const host = appHost(t, r.spec.app);
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: meta(r, namespaceName(t, r.rental_id), NAME.app),
    spec: {
      ingressClassName: t.ingressClass,
      tls: [{ hosts: [host] }],
      rules: [{ host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: NAME.app, port: { name: 'http' } } } }] } }],
    },
  };
}

/**
 * Everything inside the namespace that is applied on every reconcile, in order: quota, limits and network policy before anything that
 * creates pods. The volume claim and the env secret are not here: the claim is created once (its size cannot shrink) and the secret
 * only changes when the core sends env.
 */
export function namespacedObjects(t: TemplateSettings, r: RentalRecord): KubeObject[] {
  return [resourceQuota(t, r), limitRange(t, r), ...networkPolicies(t, r), defaultServiceAccount(t, r), deployment(t, r), service(t, r), ...(hasRoute(r) ? [ingress(t, r)] : [])];
}
