export interface Config {
  port: number;
  /** Second listener: receives export archives from export pods. Nothing else is served there. */
  uploadPort: number;
  /** Third listener: answers visitors of apps that have no route (asleep, being built, unknown). */
  wakerPort: number;
  /** The API over TLS, for the core on another machine. Unset in dev. */
  tls: { port: number; certFile: string; keyFile: string } | undefined;
  /** Accept spec.exposure "public". It is only a mark: nothing here opens a site to the internet. */
  publicExposure: boolean;
  /** /readyz waits for the sign-in's keys. Not on a laptop, where the tests bring their own. */
  checkKeys: boolean;
  /** Builds of one rental within 24 hours. */
  buildsPerDay: number;
  /** 0: apps never sleep. */
  idleSleepMinutes: number;
  /** New apps are refused above this number. */
  maxApps: number;
  logLevel: string;
  /** First segment of object keys (dev, staging, production). */
  envName: string;
  databaseUrl: string;
  /** Unset in dev without a broker: events then wait in the outbox. */
  amqpUrl: string | undefined;
  outboxRetentionDays: number;
  /** Crispr One. Service tokens from the rental-service are checked against its keys. */
  issuer: string;
  jwksUri: string;
  /** aud of service tokens sent to rental backends. */
  audience: string;
  /** Client ids allowed to call this backend (client credentials). */
  allowedClients: string[];
  /** Node-wide pid limit (k3s pod-max-pids). Plans above it are refused. */
  maxProcesses: number;
  kube: KubeSettings;
  template: TemplateSettings;
  /** Unset: git builds are refused. Needs BUILDS_ENABLED=1: builds stay closed until a sandbox for them is proven. */
  build: BuildSettings | undefined;
  registry: RegistrySettings | undefined;
  /** Unset: exports are switched off. */
  exports: ExportSettings | undefined;
  /** Unset: plans with a database are refused. */
  studentDb: StudentDbSettings | undefined;
  usage: UsageSettings;
}

export interface KubeSettings {
  /** Unset: in-cluster (service account token and CA from the pod). Dev: the k3d API server with a hosting-backend token. */
  apiUrl: string;
  token?: string;
  tokenFile?: string;
  caFile?: string;
}

/** Cluster facts the namespace template needs. Everything a student could influence comes from the plan or the spec instead. */
export interface TemplateSettings {
  /** Rental namespaces are <prefix><rental_id>. */
  namespacePrefix: string;
  /** The backend's own namespace: holds the app-name claims. */
  systemNamespace: string;
  /** Apps are served at <app>.<appsDomain>. */
  appsDomain: string;
  ingressClass: string;
  /** Where the ingress controller runs, so the network policy lets only it in. */
  ingressNamespace: string;
  ingressPodLabels: Record<string, string>;
  dnsNamespace: string;
  dnsPodLabels: Record<string, string>;
  /** Namespace of the student database server. */
  databaseNamespace: string;
  /** gVisor or Kata RuntimeClass. Empty only in local dev (k3d has neither); the admission policy refuses that in production. */
  runtimeClass: string;
  /** Pinned Pod Security Admission version. */
  podSecurityVersion: string;
  /** Extra ranges student pods may never reach (an intranet with public addresses, the node's own public addresses). Private ranges are always denied. */
  egressDenyCidrs: string[];
  storageClass: string;
  /** Has sh and curl: runs the network gate before student code. */
  gateImage: string;
}

export interface BuildSettings {
  gateImage: string;
  namespace: string;
  gitImage: string;
  /** Runs detector.js. */
  nodeImage: string;
  buildkitImage: string;
  /** Asked before Docker Hub, whose download limit counts per address: every build pulls its base image again, and a whole network may share one address. */
  dockerHubMirror: string;
  /** Automatic updates: how often a repository is asked, and how long a commit must be the newest. */
  updateCheckSeconds: number;
  updateSettleSeconds: number;
  /** Host name of the cache for base images and packages (deploy/cache.yaml). Unset: everything comes from the internet. */
  cacheHost: string | undefined;
  skopeoImage: string;
  /** Sandbox for build pods, by default the same as for apps. RUN steps are student code. */
  runtimeClass: string;
  timeoutSeconds: number;
  maxConcurrent: number;
  cpuMillicores: number;
  memoryMib: number;
  diskGib: number;
}

export interface RegistrySettings {
  /** host:port used inside the cluster, by the push container and this backend. */
  pushHost: string;
  /** Name in image references; the nodes map it to the registry in registries.yaml. */
  pullHost: string;
  insecure: boolean;
  /** Used to delete images of deleted rentals. */
  username: string;
  password: string;
}

export interface ExportSettings {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle: boolean;
  bucket: string;
  /** Where export pods send the archive: this backend's upload listener. */
  uploadUrl: string;
  curlImage: string;
  postgresImage: string;
}

export interface StudentDbSettings {
  adminUrl: string;
  /** Host and port as seen from student pods. */
  host: string;
  port: number;
}

export interface UsageSettings {
  /** Seconds between usage samples. */
  intervalSeconds: number;
  retentionDays: number;
  kubeletPort: number;
  /** An app above this share of its CPU plan for this long is reported as suspicious (crypto mining). */
  abuseCpuShare: number;
  abuseHours: number;
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

function list(raw: string | undefined, fallback: string): string[] {
  return (raw ?? fallback).split(',').map((x) => x.trim()).filter(Boolean);
}

/** "k=v,k2=v2" */
function labels(raw: string | undefined, fallback: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of list(raw, fallback)) {
    const [k, v] = pair.split('=');
    if (!k || v === undefined) throw new Error(`bad label selector ${JSON.stringify(pair)}`);
    out[k] = v;
  }
  return out;
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number, zero = false): number {
  const v = Number(env[name] || fallback);
  if (!Number.isFinite(v) || v < 0 || (v === 0 && !zero)) throw new Error(`${name} must be a positive number`);
  return v;
}

/** Goes into BuildKit's configuration file. */
function mirror(host: string): string {
  if (!/^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._\/-]+)?$/i.test(host)) throw new Error('BUILD_DOCKER_HUB_MIRROR and BUILD_CACHE_HOST must be host names');
  return host;
}

const CIDR = /^([0-9.]+\/\d{1,2}|[0-9a-f:]+\/\d{1,3})$/i;

const LOCAL_ENVS = new Set(['dev', 'test']);
const within = (domain: string, parent: string): boolean => domain === parent || domain.endsWith(`.${parent}`);

/** Outside dev and test the backend refuses to start with anything that is only meant for a laptop, or that would put student sites beside the sign-in. */
function checkProduction(env: NodeJS.ProcessEnv, c: Config): void {
  const need = (ok: unknown, message: string): void => { if (!ok) throw new Error(`${message} (ENV_NAME is ${c.envName})`); };
  const issuer = new URL(c.issuer);
  const site = issuer.hostname.split('.').slice(-2).join('.');
  need(env.APPS_DOMAIN, 'APPS_DOMAIN is required');
  need(![site, ...list(env.PROTECTED_DOMAINS, '')].some((d) => within(c.template.appsDomain, d)), 'APPS_DOMAIN must be a domain of its own, not one shared with the sign-in');
  // Private ranges are always closed, but only the installer knows the machine's own public address.
  need(c.template.egressDenyCidrs.length, 'EGRESS_DENY_CIDRS is required: at least the public address of this machine');
  need(issuer.protocol === 'https:', 'OIDC_ISSUER must be https');
  need(c.template.runtimeClass && c.build?.runtimeClass !== '', 'RUNTIME_CLASS and BUILD_RUNTIME_CLASS must name a sandbox');
  need(c.tls, 'TLS_CERT_FILE and TLS_KEY_FILE are required');
  need(!c.exports || !/(minioadmin|changeme)/i.test(c.exports.secretKey), 'S3_SECRET_KEY is a well-known password');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const c = readConfig(env);
  if (!LOCAL_ENVS.has(c.envName)) checkProduction(env, c);
  return c;
}

function readConfig(env: NodeJS.ProcessEnv): Config {
  const issuer = need(env, 'OIDC_ISSUER').replace(/\/$/, '');
  const egressDenyCidrs = list(env.EGRESS_DENY_CIDRS, '');
  for (const c of egressDenyCidrs) if (!CIDR.test(c)) throw new Error(`EGRESS_DENY_CIDRS: bad CIDR ${c}`);
  const appsDomain = env.APPS_DOMAIN || 'apps.example.test';
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(appsDomain)) throw new Error('APPS_DOMAIN must be a domain name');
  const idleSleepMinutes = num(env, 'IDLE_SLEEP_MINUTES', 0, true);
  const runtimeClass = env.RUNTIME_CLASS ?? 'gvisor';
  if (!runtimeClass && env.ALLOW_NO_SANDBOX !== '1') throw new Error('RUNTIME_CLASS is empty: set ALLOW_NO_SANDBOX=1 (local dev only)');
  const gateImage = env.CURL_IMAGE ?? 'docker.io/curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69';
  const systemNamespace = env.SYSTEM_NAMESPACE ?? 'hosting-system';
  const registry: RegistrySettings | undefined = env.REGISTRY_PUSH_HOST
    ? {
        pushHost: env.REGISTRY_PUSH_HOST,
        pullHost: env.REGISTRY_PULL_HOST ?? env.REGISTRY_PUSH_HOST,
        insecure: env.REGISTRY_INSECURE === '1',
        username: need(env, 'REGISTRY_USERNAME'),
        password: need(env, 'REGISTRY_PASSWORD'),
      }
    : undefined;
  return {
    port: num(env, 'PORT', 8080),
    uploadPort: num(env, 'UPLOAD_PORT', 8081),
    wakerPort: num(env, 'WAKER_PORT', 8082),
    tls: env.TLS_CERT_FILE ? { port: num(env, 'TLS_PORT', 8443), certFile: env.TLS_CERT_FILE, keyFile: need(env, 'TLS_KEY_FILE') } : undefined,
    publicExposure: env.PUBLIC_EXPOSURE_ENABLED === '1',
    checkKeys: !LOCAL_ENVS.has(env.ENV_NAME ?? 'dev'),
    buildsPerDay: num(env, 'BUILDS_PER_DAY', 20),
    idleSleepMinutes,
    // Every awake app holds memory, so many apps are only possible when unused ones sleep.
    maxApps: num(env, 'MAX_APPS', idleSleepMinutes ? 400 : 50),
    logLevel: env.LOG_LEVEL ?? 'info',
    envName: env.ENV_NAME ?? 'dev',
    databaseUrl: need(env, 'DATABASE_URL'),
    amqpUrl: env.AMQP_URL || undefined,
    outboxRetentionDays: num(env, 'OUTBOX_RETENTION_DAYS', 14),
    issuer,
    jwksUri: env.OIDC_JWKS_URI || `${issuer}/jwks`,
    audience: env.RENTAL_AUDIENCE ?? 'urn:crisper:rental',
    allowedClients: list(env.ALLOWED_CLIENTS, 'rental-service'),
    maxProcesses: num(env, 'MAX_PROCESSES_NODE_LIMIT', 1024),
    kube: {
      apiUrl: (env.KUBE_API_URL ?? 'https://kubernetes.default.svc').replace(/\/$/, ''),
      token: env.KUBE_TOKEN || undefined,
      tokenFile: env.KUBE_TOKEN ? undefined : (env.KUBE_TOKEN_FILE ?? '/var/run/secrets/kubernetes.io/serviceaccount/token'),
      caFile: env.KUBE_CA_FILE ?? (env.KUBE_API_URL ? undefined : '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt'),
    },
    template: {
      namespacePrefix: env.NAMESPACE_PREFIX ?? 'rental-',
      systemNamespace,
      appsDomain,
      ingressClass: env.INGRESS_CLASS ?? 'traefik',
      ingressNamespace: env.INGRESS_NAMESPACE ?? 'kube-system',
      ingressPodLabels: labels(env.INGRESS_POD_LABELS, 'app.kubernetes.io/name=traefik'),
      dnsNamespace: env.DNS_NAMESPACE ?? 'kube-system',
      dnsPodLabels: labels(env.DNS_POD_LABELS, 'k8s-app=kube-dns'),
      databaseNamespace: env.STUDENT_DB_NAMESPACE ?? 'hosting-databases',
      runtimeClass,
      podSecurityVersion: env.POD_SECURITY_VERSION ?? 'v1.32',
      egressDenyCidrs,
      storageClass: env.STORAGE_CLASS ?? 'local-path',
      gateImage,
    },
    registry,
    build: registry && env.BUILDS_ENABLED === '1'
      ? {
          namespace: env.BUILD_NAMESPACE ?? 'hosting-builds',
          gateImage,
          gitImage: env.BUILD_GIT_IMAGE ?? 'docker.io/alpine/git:v2.54.0@sha256:6a1fdb962814ca11508ca8d1bab94375b5b7ac4e4a9a40981c29fc32c02f095d',
          nodeImage: env.BUILD_NODE_IMAGE ?? 'docker.io/library/node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384',
          dockerHubMirror: mirror(env.BUILD_DOCKER_HUB_MIRROR ?? 'mirror.gcr.io'),
          updateCheckSeconds: num(env, 'UPDATE_CHECK_SECONDS', 300),
          updateSettleSeconds: num(env, 'UPDATE_SETTLE_SECONDS', 60),
          cacheHost: env.BUILD_CACHE_HOST ? mirror(env.BUILD_CACHE_HOST) : undefined,
          buildkitImage: env.BUILD_BUILDKIT_IMAGE ?? 'docker.io/moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be',
          skopeoImage: env.BUILD_SKOPEO_IMAGE ?? 'quay.io/skopeo/stable:v1.22.2@sha256:2b7d76dde38c5924e1945348840c58786fc192201f2fd545832e58b53d26f7b8',
          runtimeClass: env.BUILD_RUNTIME_CLASS ?? runtimeClass,
          timeoutSeconds: num(env, 'BUILD_TIMEOUT_SECONDS', 900),
          maxConcurrent: num(env, 'BUILD_MAX_CONCURRENT', 2),
          cpuMillicores: num(env, 'BUILD_CPU_MILLICORES', 2000),
          memoryMib: num(env, 'BUILD_MEMORY_MIB', 2048),
          diskGib: num(env, 'BUILD_DISK_GIB', 8),
        }
      : undefined,
    exports: env.S3_ENDPOINT
      ? {
          endpoint: env.S3_ENDPOINT,
          region: env.S3_REGION ?? 'garage',
          accessKey: need(env, 'S3_ACCESS_KEY'),
          secretKey: need(env, 'S3_SECRET_KEY'),
          forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
          bucket: env.S3_EXPORTS_BUCKET ?? 'exports',
          uploadUrl: env.EXPORT_UPLOAD_URL ?? `http://hosting-backend.${systemNamespace}.svc:8081`,
          curlImage: gateImage,
          postgresImage: env.EXPORT_POSTGRES_IMAGE ?? 'docker.io/library/postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325',
        }
      : undefined,
    studentDb: env.STUDENT_DB_ADMIN_URL
      ? {
          adminUrl: env.STUDENT_DB_ADMIN_URL,
          host: env.STUDENT_DB_HOST ?? `student-postgres.${env.STUDENT_DB_NAMESPACE ?? 'hosting-databases'}.svc`,
          port: num(env, 'STUDENT_DB_PORT', 5432),
        }
      : undefined,
    usage: {
      intervalSeconds: num(env, 'USAGE_INTERVAL_SECONDS', 300),
      retentionDays: Math.max(90, num(env, 'USAGE_RETENTION_DAYS', 90)),
      kubeletPort: num(env, 'KUBELET_PORT', 10250),
      abuseCpuShare: num(env, 'ABUSE_CPU_SHARE', 0.9),
      abuseHours: num(env, 'ABUSE_HOURS', 6),
    },
  };
}
