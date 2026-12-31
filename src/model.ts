/** Types and input checks of the API. The plan comes from the core's catalogue; the spec carries student input. */

export type RentalState = 'pending' | 'running' | 'suspended' | 'failed' | 'deleted';

export interface Plan {
  cpu_millicores: number;
  memory_mib: number;
  storage_gib: number;
  max_processes: number;
  egress_mbps: number;
  max_runtime_seconds?: number;
  extra?: PlanExtra;
}

export interface PlanExtra {
  /** Pod count cap in the namespace (the app plus room for a restart). */
  max_pods?: number;
  /** Scratch space: writable /tmp plus logs, enforced by the kubelet. */
  ephemeral_gib?: number;
  /** Size of the app's own PostgreSQL database. 0: none. */
  database_mib?: number;
}

export interface Spec {
  /** DNS label: the app is served at <app>.<apps domain>. */
  app: string;
  /** Source repository, built with its Dockerfile or, without one, with what detector.js makes of it. */
  git_url?: string;
  git_ref?: string;
  /** Folder of the app inside the repository. Absent: the top folder. */
  root_dir?: string;
  /** Ready public image, used instead of building: host/name:tag or host/name@digest (parseImage). Copied into our own registry before it runs (builds.ts). */
  image?: string;
  /** Port the app listens on. PORT is set to it. */
  port?: number;
  /** Who may see the site. Absent: campus. */
  exposure?: 'public';
  /** Build every new commit of the branch by itself (updates.ts). Absent in a request: as before. */
  auto_update?: boolean;
}

/** Environment variables of the app. Kept in a Secret, never in annotations or logs. */
export type AppEnv = Record<string, string>;

export interface PutBody {
  owner_sub: string;
  plan: Plan;
  spec: Spec & { env?: AppEnv };
  /** Id of a last copy: a new app starts with its files and database. */
  restore_from?: string;
}

export class InvalidInput extends Error {}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
/** Names that would look official or collide with platform hosts. */
const RESERVED_APPS = new Set(['www', 'api', 'admin', 'auth', 'login', 'mail', 'git', 'crispr', 'crisper', 'status', 'traefik', 'dashboard', 'registry',
  'one', 'crispr-one', 'rentals', 'library', 'drop', 'news', 'staff', 'games', 'minecraft', 'authbahn', 'vanika', 'account', 'signin', 'sign-in', 'password', 'help', 'support']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Set by the platform: a student cannot override them. */
const RESERVED_ENV = new Set(['PORT', 'KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT']);
/** https only (the builder has no ssh keys), and no user:password@, which would end up in the record and in build logs. */
const GIT_URL = /^https:\/\/[a-z0-9.-]+(:443)?\/[^\s'"`$;|&<>\\@]+$/i;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/;
const ROOT_DIR = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,9}$/;
const MAX_ENV_VARS = 100;
const MAX_ENV_BYTES = 64 * 1024;

function int(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new InvalidInput(`${name} must be an integer from ${min} to ${max}`);
  return v;
}

export function parsePlan(v: unknown, maxProcesses = 1024): Plan {
  if (!v || typeof v !== 'object') throw new InvalidInput('plan is required');
  const p = v as Record<string, unknown>;
  const extra = (p.extra ?? {}) as Record<string, unknown>;
  if (typeof extra !== 'object') throw new InvalidInput('plan.extra must be an object');
  return {
    cpu_millicores: int(p.cpu_millicores, 'plan.cpu_millicores', 50, 16_000),
    memory_mib: int(p.memory_mib, 'plan.memory_mib', 64, 32_768),
    storage_gib: int(p.storage_gib, 'plan.storage_gib', 0, 200),
    max_processes: int(p.max_processes, 'plan.max_processes', 16, maxProcesses),
    egress_mbps: int(p.egress_mbps, 'plan.egress_mbps', 1, 1000),
    ...(p.max_runtime_seconds !== undefined ? { max_runtime_seconds: int(p.max_runtime_seconds, 'plan.max_runtime_seconds', 60, 31_536_000) } : {}),
    extra: {
      max_pods: extra.max_pods === undefined ? 3 : int(extra.max_pods, 'plan.extra.max_pods', 1, 20),
      ephemeral_gib: extra.ephemeral_gib === undefined ? 2 : int(extra.ephemeral_gib, 'plan.extra.ephemeral_gib', 1, 50),
      database_mib: extra.database_mib === undefined ? 0 : int(extra.database_mib, 'plan.extra.database_mib', 0, 10_240),
    },
  };
}

function parseEnv(v: unknown, field: string): AppEnv {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new InvalidInput(`${field} must be an object of strings`);
  const env: AppEnv = {};
  for (const [k, val] of Object.entries(v)) {
    if (!ENV_NAME.test(k) || RESERVED_ENV.has(k)) throw new InvalidInput(`${field}: ${JSON.stringify(k).slice(0, 70)} is not an allowed variable name`);
    if (typeof val !== 'string' || val.includes('\0')) throw new InvalidInput(`${field}.${k} must be a string`);
    env[k] = val;
  }
  checkEnvSize(Object.entries(env).map(([k, val]) => k.length + Buffer.byteLength(val)));
  return env;
}

/** sizes: name plus value, in bytes, of every variable. */
export function checkEnvSize(sizes: number[]): void {
  if (sizes.length > MAX_ENV_VARS) throw new InvalidInput(`more than ${MAX_ENV_VARS} environment variables`);
  if (sizes.reduce((a, b) => a + b, 0) > MAX_ENV_BYTES) throw new InvalidInput('the environment variables are larger than 64 KiB');
}

/** PATCH /v1/rentals/{id}/env */
export function parseEnvPatch(v: unknown): { set: AppEnv; unset: string[] } {
  if (!v || typeof v !== 'object') throw new InvalidInput('JSON body required');
  const b = v as Record<string, unknown>;
  const set = b.set === undefined ? {} : parseEnv(b.set, 'set');
  const unset = b.unset ?? [];
  if (!Array.isArray(unset) || unset.length > MAX_ENV_VARS || !unset.every((n): n is string => typeof n === 'string' && ENV_NAME.test(n))) throw new InvalidInput('unset must be a list of variable names');
  if (unset.some((n) => n in set)) throw new InvalidInput('a variable cannot be set and unset at once');
  if (!Object.keys(set).length && !unset.length) throw new InvalidInput('nothing to change: give set or unset');
  return { set, unset };
}

const IMAGE_PART = /^[a-z0-9]+([._-]+[a-z0-9]+)*$/;
/** A name on the public internet: no port, no address, not one of the endings that only exist inside a network. */
const PUBLIC_HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const INNER_HOST = /\.(internal|local|localdomain|localhost|svc|cluster|lan|home|corp|intranet|arpa|test|invalid)$/;

/**
 * "nginx" -> docker.io/library/nginx:latest. Only public registries: the cluster's own one holds the images of other students, and nothing here may be used
 * to look around in the network of this server.
 */
export function parseImage(v: unknown): string {
  const bad = (why = 'spec.image is not a valid image, for example docker.io/name/app:1.0'): InvalidInput => new InvalidInput(why);
  if (typeof v !== 'string' || v.length > 300) throw bad();
  const m = /^([^@]+)(?:@(sha256:[0-9a-f]{64}))?$/.exec(v);
  if (!m) throw bad();
  const parts = m[1]!.split('/');
  let host = 'docker.io';
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) host = parts.shift()!.replace(/:443$/, '').replace(/^(index|registry-1)\.docker\.io$/, 'docker.io');
  if (!PUBLIC_HOST.test(host) || INNER_HOST.test(host)) throw bad('spec.image must come from a public registry, for example docker.io or ghcr.io');
  const [last, tag = 'latest', ...more] = parts.pop()!.split(':');
  const names = [...parts, last!];
  if (more.length || !/^\w[\w.-]{0,127}$/.test(tag) || !names.every((n) => IMAGE_PART.test(n))) throw bad();
  if (host === 'docker.io' && names.length === 1) names.unshift('library');
  return `${host}/${names.join('/')}${m[2] ? `@${m[2]}` : `:${tag}`}`;
}

export function parseSpec(v: unknown): { spec: Spec; env: AppEnv | undefined } {
  if (!v || typeof v !== 'object') throw new InvalidInput('spec is required');
  const s = v as Record<string, unknown>;
  if (typeof s.app !== 'string' || !APP.test(s.app) || s.app.includes('--')) throw new InvalidInput('spec.app must be 3 to 32 lowercase letters, digits or single hyphens, starting with a letter');
  if (RESERVED_APPS.has(s.app)) throw new InvalidInput('spec.app is a reserved name');
  if (s.git_url !== undefined && (typeof s.git_url !== 'string' || s.git_url.length > 500 || !GIT_URL.test(s.git_url))) throw new InvalidInput('spec.git_url must be an https git URL without a user name, password or port');
  if (s.git_ref !== undefined && (typeof s.git_ref !== 'string' || !GIT_REF.test(s.git_ref) || s.git_ref.includes('..'))) throw new InvalidInput('spec.git_ref is not a valid branch, tag or commit');
  if (s.root_dir !== undefined && (typeof s.root_dir !== 'string' || s.root_dir.length > 200 || !ROOT_DIR.test(s.root_dir))) throw new InvalidInput('spec.root_dir must be a folder inside the repository, for example "frontend"');
  const image = s.image === undefined ? undefined : parseImage(s.image);
  if (s.git_url === undefined && s.image === undefined) throw new InvalidInput('spec needs git_url or image');
  if (s.exposure !== undefined && s.exposure !== 'campus' && s.exposure !== 'public') throw new InvalidInput('spec.exposure must be "campus" or "public"');
  if (s.auto_update !== undefined && typeof s.auto_update !== 'boolean') throw new InvalidInput('spec.auto_update must be true or false');
  const port = s.port === undefined ? 8080 : int(s.port, 'spec.port', 1024, 65_535);

  const env = s.env === undefined ? undefined : parseEnv(s.env, 'spec.env');
  const spec: Spec = { app: s.app, port };
  if (s.git_url !== undefined) spec.git_url = s.git_url as string;
  if (s.git_ref !== undefined) spec.git_ref = s.git_ref as string;
  if (s.root_dir !== undefined) spec.root_dir = s.root_dir as string;
  if (image) spec.image = image;
  if (s.auto_update !== undefined && !image) spec.auto_update = s.auto_update as boolean;
  if (s.exposure === 'public') spec.exposure = 'public';
  return { spec, env };
}

export function parsePutBody(v: unknown, maxProcesses?: number): { ownerSub: string; plan: Plan; spec: Spec; env: AppEnv | undefined; restoreFrom: string | undefined } {
  if (!v || typeof v !== 'object') throw new InvalidInput('JSON body required');
  const b = v as Record<string, unknown>;
  if (typeof b.owner_sub !== 'string' || !UUID.test(b.owner_sub)) throw new InvalidInput('owner_sub must be a Crispr One user id (uuid)');
  if (b.restore_from !== undefined && (typeof b.restore_from !== 'string' || !UUID.test(b.restore_from))) throw new InvalidInput('restore_from must be an export id (uuid)');
  return { restoreFrom: b.restore_from as string | undefined, ownerSub: b.owner_sub, plan: parsePlan(b.plan, maxProcesses), ...parseSpec(b.spec) };
}
