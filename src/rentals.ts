import type { TemplateSettings } from './config.js';
import { type Kube, type KubeObject, objectPath, pathFor } from './kube/client.js';
import { type AppEnv, InvalidInput, type Plan, type RentalState, type Spec, checkEnvSize } from './model.js';
import type { Build, Export, Restore, Store } from './store.js';
import {
  type DesiredState, type RentalRecord, LABEL, MANAGER, NAME, RECORD_ANNOTATION,
  appHost, dataVolumeClaim, deployment, hasRoute, imageOf, ingress, limitRange, namespaceName, namespaceObject, namespacedObjects, resourceQuota, secret, shouldRun,
} from './template.js';
import { sourceKey } from './updates.js';
import type { WakeResult } from './waker.js';

export class NotFound extends Error {}
/** 409 with a problem code the core can act on. */
export class Conflict extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** 429. retryAt: when it makes sense to try again. */
export class TooMany extends Error {
  constructor(message: string, public retryAt: Date) {
    super(message);
  }
}

/** Common response shape of all backends of the platform, not only this one. */
export interface RentalView {
  rental_id: string;
  backend: 'hosting';
  state: RentalState;
  message: string;
  created_at: string;
  updated_at: string;
  endpoints: { kind: 'https'; url: string }[];
  /** Only in GET and PUT .../auto-update. */
  update?: UpdateView;
}

/** The version that runs, and the one that is coming. */
export interface UpdateView {
  auto: boolean;
  phase: null | 'downloading' | 'building' | 'starting';
  running_commit: string | null;
  updated_at: string | null;
  checked_at: string | null;
  /** commit null: the repository itself is the problem. */
  failed: null | { commit: string | null; reason: string };
}

interface NamespaceObj extends KubeObject {
  status?: { phase?: string };
}
interface DeploymentObj extends KubeObject {
  spec?: { replicas?: number; template?: { metadata?: { annotations?: Record<string, string> }; spec?: { containers: { image?: string; ports?: { containerPort: number }[] }[] } } };
  status?: { observedGeneration?: number; replicas?: number; updatedReplicas?: number; availableReplicas?: number; conditions?: { type: string; status: string; reason?: string }[] };
}
interface PodObj extends KubeObject {
  spec?: { containers: { image?: string }[] };
  status?: { conditions?: { type: string; status: string; reason?: string }[]; containerStatuses?: { state?: { waiting?: { reason?: string }; terminated?: { reason?: string } }; lastState?: { terminated?: { message?: string } }; restartCount?: number }[] };
}

/** Container waiting reasons that will not fix themselves, with what the student should read. */
const FAILURES: Record<string, string> = {
  CrashLoopBackOff: 'The app keeps crashing after it starts. Check its logs.',
  ImagePullBackOff: 'The app image could not be downloaded.',
  ErrImagePull: 'The app image could not be downloaded.',
  InvalidImageName: 'The app image name is not valid.',
  CreateContainerConfigError: 'The app configuration is not valid.',
  RunContainerError: 'The app could not be started.',
};

const LARGE_DATA = 'Its files use more than 1.5 GB. A last copy can hold at most 2 GB after compression, so keep a copy of large files yourself.';

const noRoom = (p: PodObj): boolean => !!p.status?.conditions?.some((c) => c.type === 'PodScheduled' && c.status === 'False' && c.reason === 'Unschedulable');

const claimName = (app: string): string => `app-${app}`;

/** Parts that exist only when configured. */
export interface Parts {
  builds?: { removeJob(id: string): Promise<void>; log(id: string): Promise<string> };
  registry?: { prune(repository: string, keep?: string[]): Promise<void> };
  studentDb?: { provision(rentalId: string): Promise<AppEnv>; drop(rentalId: string): Promise<void>; allowLogin(rentalId: string): Promise<void> };
  exports?: { start(r: RentalRecord, commit?: string): Promise<Export>; removeAll(rentalId: string): Promise<void> };
  restores?: { start(r: RentalRecord, x: Restore): Promise<void> };
  /** Takes a last usage sample before pods disappear. */
  sample?: (r: RentalRecord) => Promise<void>;
}

export interface Limits {
  buildsPerDay: number;
  maxApps: number;
  /** Sites may be marked as visible on the internet. The mark opens nothing: there is no such route in this service. */
  publicExposure?: boolean;
  /** Only for tests: spec.image runs as it is, neither copied nor measured. */
  directImages?: boolean;
}

export const EXPOSURE_LOCKED = 'Sites cannot be opened to the internet yet. They are visible on the campus network.';

const repository = (rentalId: string): string => `rentals/${rentalId}`;
const KEEP_IMAGES = 3;
/** A new version must answer within this time (it may download its image and prepare its database first). */
const START_MS = 5 * 60_000;
/** An automatic build that fails for reasons of ours is repeated, but not for ever. */
const MAX_TRIES = 3;
const LOG_LIMIT = 1024 * 1024;

/**
 * Lifecycle of rentals on the cluster. The namespace (labels plus the record annotation) says what should run, so every operation
 * re-reads it and re-applies the template. The database keeps events, builds and what remains after deletion. All operations are safe
 * to repeat, and changes to one rental never overlap (Store.withRental).
 */
export class Rentals {
  constructor(private kube: Kube, private t: TemplateSettings, private store: Store, private parts: Parts = {}, private now: () => Date = () => new Date(), private limits: Limits = { buildsPerDay: 20, maxApps: 50 }) {}

  private nsPath(rentalId: string): string {
    return pathFor('v1', 'Namespace', undefined, namespaceName(this.t, rentalId));
  }

  private parse(ns: NamespaceObj): RentalRecord | undefined {
    const raw = ns.metadata.annotations?.[RECORD_ANNOTATION];
    if (ns.metadata.labels?.[LABEL.managedBy] !== MANAGER || !raw) return undefined;
    const record = JSON.parse(raw) as RentalRecord;
    // Only namespaces this backend made count: a same-named namespace from elsewhere is never touched.
    return ns.metadata.labels[LABEL.rental] === record.rental_id && ns.metadata.name === namespaceName(this.t, record.rental_id) ? record : undefined;
  }

  private async load(rentalId: string): Promise<{ ns: NamespaceObj; record: RentalRecord } | undefined> {
    const ns = await this.kube.get<NamespaceObj>(this.nsPath(rentalId));
    const record = ns && this.parse(ns);
    return ns && record ? { ns, record } : undefined;
  }

  /** The rental, or NotFound. Refuses rentals that are being removed. */
  private async live(rentalId: string): Promise<RentalRecord> {
    const existing = await this.load(rentalId);
    if (!existing) throw new NotFound();
    if (existing.ns.status?.phase === 'Terminating') throw new Conflict('deleting', 'This rental is being deleted');
    return existing.record;
  }

  /** All rentals that are not being removed. */
  async all(): Promise<RentalRecord[]> {
    const list = await this.kube.list<NamespaceObj>(pathFor('v1', 'Namespace'), `${LABEL.managedBy}=${MANAGER}`);
    return list.filter((ns) => ns.status?.phase !== 'Terminating').map((ns) => this.parse(ns)).filter((r) => r !== undefined);
  }

  /** Atomic first-come claim of an app name (a ConfigMap per name in the system namespace), so two rentals never share a host. */
  private async claim(app: string, rentalId: string): Promise<void> {
    const obj: KubeObject = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: claimName(app), namespace: this.t.systemNamespace, labels: { [LABEL.managedBy]: MANAGER, [LABEL.rental]: rentalId, [LABEL.app]: app } },
      data: { rental_id: rentalId },
    };
    if (await this.kube.create(obj)) return;
    const existing = await this.kube.get<KubeObject & { data?: { rental_id?: string } }>(objectPath(obj));
    if (existing?.data?.rental_id === rentalId) return;
    if (!existing) return this.claim(app, rentalId); // released in between: try again
    throw new Conflict('app_taken', `The name ${app} is already used by another app`);
  }

  /** Removes the rental's name claims, except the one for `keep`. */
  private async release(rentalId: string, keep?: string): Promise<void> {
    const claims = await this.kube.list<KubeObject>(pathFor('v1', 'ConfigMap', this.t.systemNamespace), `${LABEL.managedBy}=${MANAGER},${LABEL.rental}=${rentalId}`);
    for (const c of claims) if (c.metadata.name !== (keep && claimName(keep))) await this.kube.delete(objectPath({ ...c, apiVersion: 'v1', kind: 'ConfigMap' }));
  }

  private async reconcile(r: RentalRecord, env?: AppEnv, keepRoute = !!r.update && !r.update.tight): Promise<void> {
    const record: RentalRecord = !keepRoute && hasRoute(r) && (await this.replacesPod(r)) ? { ...r, swapping: true } : r;
    await this.kube.apply(namespaceObject(this.t, record));
    const objects = namespacedObjects(this.t, record);
    // Quota, limits, network policy and service account first, so nothing ever runs without them.
    const deployIndex = objects.findIndex((o) => o.kind === 'Deployment');
    for (const o of objects.slice(0, deployIndex)) await this.kube.apply(o);
    const pvc = dataVolumeClaim(this.t, record);
    // Look first: with the quota used up by the existing claim, creating it again answers 403 (quota) instead of 409 (exists).
    if (pvc && !(await this.kube.get(objectPath(pvc)))) await this.kube.create(pvc);
    if ((record.plan.extra?.database_mib ?? 0) > 0 && !record.has_database) {
      await this.kube.replace(secret(this.t, record, NAME.database, await this.parts.studentDb!.provision(record.rental_id)));
      // Only now: a crash before this line sets a new password next time, so Secret and server never disagree.
      record.has_database = true;
      await this.kube.apply(namespaceObject(this.t, record));
    }
    if (env) await this.kube.replace(secret(this.t, record, NAME.env, env));
    // The route goes before the pod: with a route to a pod that is ending, Traefik answers with its bare "no available server".
    if (!hasRoute(record)) await this.kube.delete(objectPath(ingress(this.t, record)));
    for (const o of objects.slice(deployIndex)) await this.kube.apply(o);
  }

  /** A running pod is about to be replaced by one with another image, port or start time. */
  private async replacesPod(record: RentalRecord): Promise<boolean> {
    const old = await this.deploymentOf(record);
    if (!old?.spec?.replicas) return false;
    const key = (d: DeploymentObj): string => JSON.stringify([d.spec?.template?.spec?.containers[0]?.image, d.spec?.template?.spec?.containers[0]?.ports?.[0]?.containerPort, d.spec?.template?.metadata?.annotations?.['crisper.homes/rollout']]);
    return key(old) !== key(deployment(this.t, record) as DeploymentObj);
  }

  /** Current view, announced as rental.state_changed when it changed. */
  private async announce(record: RentalRecord): Promise<RentalView> {
    const view = await this.view(record);
    await this.store.recordState({ rentalId: record.rental_id, ownerSub: record.owner_sub, app: record.spec.app }, view.state, view.message);
    return view;
  }

  /** The copy a new app is to be filled from; undefined when there is nothing (more) to do. Decided before anything changes. */
  private async checkRestore(rentalId: string, ownerSub: string, from: string, old: RentalRecord | undefined): Promise<Export | undefined> {
    const before = await this.store.restore(rentalId);
    // The same request again. Only a failed try is repeated: afterwards the app has newer data.
    if (old && before?.export_id === from && before.state !== 'failed') return undefined;
    const x = await this.store.exportById(from);
    if (!x || x.owner_sub !== ownerSub || (x.state !== 'ready' && x.state !== 'empty')) throw new Conflict('copy_unavailable', 'This copy does not exist any more');
    if (x.state === 'empty') return undefined;
    if (old && before?.export_id !== from) throw new Conflict('not_new', 'Only a new app can be filled from a copy');
    if (!this.parts.restores) throw new Conflict('exports_unavailable', 'The storage for copies is not configured on this server');
    return x;
  }

  /** PUT: create, or update plan and spec. Keeps a suspended rental suspended. */
  put(rentalId: string, ownerSub: string, plan: Plan, spec: Spec, env: AppEnv | undefined, restoreFrom?: string): Promise<RentalView> {
    return this.store.withRental(rentalId, async () => {
      if (await this.store.getTombstone(rentalId)) throw new Conflict('rental_deleted', 'This rental was deleted');
      if (spec.exposure === 'public' && !this.limits.publicExposure) throw new Conflict('exposure_locked', EXPOSURE_LOCKED);
      const direct = !!spec.image && !!this.limits.directImages;
      if (!direct && !this.parts.builds) throw new InvalidInput('building from git and using images is not configured on this server');
      if ((plan.extra?.database_mib ?? 0) > 0 && !this.parts.studentDb) throw new InvalidInput('databases are not configured on this server');
      const existing = await this.load(rentalId);
      if (existing?.ns.status?.phase === 'Terminating') throw new Conflict('deleting', 'This rental is being deleted');
      const old = existing?.record;
      if (spec.auto_update === undefined && old?.spec.auto_update !== undefined && !spec.image) spec = { ...spec, auto_update: old.spec.auto_update };
      if (old && old.owner_sub !== ownerSub) throw new Conflict('owner_mismatch', 'owner_sub differs from the rental owner');
      if (old && old.plan.storage_gib !== plan.storage_gib) throw new Conflict('storage_change', 'Changing the storage size of an existing rental is not supported yet');
      if (!old && (await this.all()).length >= this.limits.maxApps) throw new Conflict('server_full', 'There is no room for another app right now. Try again later');
      const copy = restoreFrom && (await this.checkRestore(rentalId, ownerSub, restoreFrom, old));
      const build = !direct && (await this.needsBuild(rentalId, spec));
      if (build) await this.checkBuilds(rentalId);
      await this.claim(spec.app, rentalId);
      const ts = this.now().toISOString();
      const { idle: _, ...kept } = old ?? {};
      const record: RentalRecord = {
        ...kept,
        rental_id: rentalId,
        owner_sub: ownerSub,
        plan,
        spec,
        desired: old?.desired ?? 'running',
        created_at: old?.created_at ?? ts,
        updated_at: ts,
        started_at: old?.started_at ?? ts,
        // Pods read their environment only at start.
        ...(env && old ? { rollout: ts } : {}),
        ...(direct ? { built_image: spec.image! } : {}),
        ...(copy ? { restoring: true } : {}),
      };
      // Before the namespace: if this is interrupted, the same request again continues.
      const restore = copy && (await this.store.newRestore(rentalId, copy.id));
      await this.reconcile(record, env);
      await this.release(rentalId, spec.app);
      if (restore) await this.parts.restores!.start(record, restore);
      if (build) await this.queue(rentalId, spec);
      return this.announce(record);
    });
  }

  private async checkBuilds(rentalId: string): Promise<void> {
    const { count, nextAt } = await this.store.recentBuilds(rentalId);
    if (count >= this.limits.buildsPerDay) throw new TooMany(`This app was built ${count} times in the last 24 hours, which is the limit. The next build is possible at ${nextAt!.toISOString().slice(11, 16)} UTC`, nextAt!);
  }

  private async queue(rentalId: string, spec: Spec, commit?: string): Promise<string> {
    const { id, replaced } = await this.store.queueBuild(rentalId, spec.image ? { image: spec.image } : { git_url: spec.git_url, git_ref: spec.git_ref, root_dir: spec.root_dir, ...(commit ? { commit } : {}) });
    for (const old of replaced) await this.parts.builds!.removeJob(old);
    return id;
  }

  /** Builds the newest commit of the same source, or fetches the image again. The running version stays up during the build, and for good when the build fails. */
  rebuild(rentalId: string): Promise<Build> {
    return this.store.withRental(rentalId, async () => {
      const record = await this.live(rentalId);
      if (!this.parts.builds) throw new Conflict('builds_unavailable', 'Building from git is not configured on this server');
      const last = await this.store.latestBuild(rentalId);
      // Pressing the button twice must not start over; a build that already fetched the code would miss a newer commit, so that one is replaced.
      if (last?.state === 'queued') return last;
      await this.checkBuilds(rentalId);
      const id = await this.queue(rentalId, record.spec);
      await this.announce(record);
      return (await this.store.build(rentalId, id))!;
    });
  }

  /** Switches automatic updates on or off. The app itself is not touched. */
  setAutoUpdate(rentalId: string, enabled: boolean): Promise<RentalView> {
    return this.store.withRental(rentalId, async () => {
      const old = await this.live(rentalId);
      if (!old.spec.git_url || old.spec.image) throw new Conflict('no_repository', 'This app does not come from a repository');
      const record: RentalRecord = { ...old, spec: { ...old.spec, auto_update: enabled } };
      await this.kube.apply(namespaceObject(this.t, record));
      if (!enabled) await this.store.removeUpdateCheck(rentalId);
      else if (!old.spec.auto_update) await this.store.newUpdateCheck(rentalId, sourceKey(record.spec), this.now());
      return { ...(await this.view(record)), update: await this.updateView(record) };
    });
  }

  /** Builds a commit found in the repository, unless it runs, was tried in vain, or something else is going on. limit: why it has to wait. */
  autoBuild(rentalId: string, source: string, commit: string): Promise<{ busy?: boolean; limit?: string }> {
    return this.store.withRental(rentalId, async () => {
      const existing = await this.load(rentalId);
      const record = existing?.record;
      if (!record || existing.ns.status?.phase === 'Terminating' || !record.spec.auto_update || !record.spec.git_url || record.desired !== 'running' || sourceKey(record.spec) !== source) return {};
      const last = await this.store.latestBuild(rentalId);
      if (last?.state === 'queued' || last?.state === 'running' || (record.update && record.idle !== 'asleep')) return { busy: true };
      const running = await this.store.lastSuccess(rentalId);
      if (running?.commit_sha === commit && record.built_image) return {};
      const { git_url, git_ref = null, root_dir = null } = record.spec;
      const tried = await this.store.failures({ rental_id: rentalId, git_url, git_ref, root_dir }, commit);
      if (tried.own || tried.all >= MAX_TRIES) return {};
      try {
        await this.checkBuilds(rentalId);
      } catch (e) {
        if (e instanceof TooMany) return { limit: `${e.message}. The newest version is built then.` };
        throw e;
      }
      await this.queue(rentalId, record.spec, commit);
      await this.announce(record);
      return {};
    });
  }

  private async updateView(record: RentalRecord): Promise<UpdateView> {
    const id = record.rental_id;
    const [last, success, check] = [await this.store.latestBuild(id), await this.store.lastSuccess(id), await this.store.updateCheck(id)];
    // An app that sleeps has its new version, though it has not proved itself yet.
    const before = record.idle === 'asleep' ? undefined : record.update;
    const starting = before || (last?.state === 'succeeded' && shouldRun(record) && !record.idle && (await this.view(record)).state === 'pending');
    const open = last?.state === 'queued' || last?.state === 'running';
    return {
      auto: !!record.spec.auto_update,
      phase: open ? (last.step ?? 'downloading') : starting ? 'starting' : null,
      running_commit: before ? before.commit : (record.built_image && success?.commit_sha) || null,
      updated_at: before ? before.at : (record.built_image && success?.finished_at?.toISOString()) || null,
      checked_at: check?.checked_at?.toISOString() ?? null,
      failed: check?.problem ? { commit: check.problem_commit, reason: check.problem } : last?.state === 'failed' ? { commit: last.commit_sha, reason: last.message } : null,
    };
  }

  /**
   * A new version was started beside the running one: finishes when it answers, or brings the old one back. Only then the build counts as failed, so
   * the same commit is not tried again.
   */
  private finishUpdate(rentalId: string): Promise<void> {
    return this.store.withRental(rentalId, async () => {
      const { update, ...record } = await this.live(rentalId);
      if (!update || record.idle === 'asleep') return;
      const s = (await this.deploymentOf(record))?.status;
      const up = (await this.available(record)) && s?.replicas === 1 && s.updatedReplicas === 1;
      if (up || !shouldRun(record)) {
        const { swapping: _, idle: _idle, ...done } = record;
        await this.reconcile(done, undefined, true);
        await this.announce(done);
        return;
      }
      const pods = (await this.kube.list<PodObj>(pathFor('v1', 'Pod', namespaceName(this.t, rentalId)), `${LABEL.component}=app`)).filter((p) => p.spec?.containers[0]?.image === record.built_image);
      if (!update.tight && pods.some(noRoom)) {
        // Both do not fit. The old one makes room, and still comes back when the new one does not start.
        await this.reconcile({ ...record, swapping: true, update: { ...update, tight: true, since: this.now().toISOString() } });
        return;
      }
      let reason: string | undefined;
      let transient = false;
      for (const pod of pods) {
        const waiting = pod.status?.containerStatuses?.map((c) => c.state?.waiting?.reason).find((w) => w && FAILURES[w]);
        if (!waiting) continue;
        reason = (await this.crashReason(record, pod)) ?? FAILURES[waiting]!;
        transient = /Image/.test(waiting);
      }
      if (!reason && this.now().getTime() - Math.max(Date.parse(update.since), Date.parse(record.updated_at)) > START_MS) reason = 'The new version did not answer in time. Check that it listens on 0.0.0.0 and on the PORT variable.';
      if (!reason) return;
      await this.store.startFailed(update.build, reason, transient);
      const { swapping: _, idle: _idle, ...old } = { ...record, built_image: update.image, updated_at: this.now().toISOString() };
      await this.reconcile(old, undefined, !update.tight);
      await this.announce(old);
    });
  }

  /** A repeated PUT does not build again; a new source, or a retry after a failure, does. */
  private async needsBuild(rentalId: string, spec: Spec): Promise<boolean> {
    const last = await this.store.latestBuild(rentalId);
    if (!last || last.state === 'failed' || last.source_image !== (spec.image ?? null)) return true;
    return !spec.image && (last.git_url !== spec.git_url || last.git_ref !== (spec.git_ref ?? null) || last.root_dir !== (spec.root_dir ?? null));
  }

  /** Called by the controller when an image is pushed. */
  deployBuild(build: Build, r: { image: string; commit: string | undefined; log: string }): Promise<void> {
    return this.store.withRental(build.rental_id, async () => {
      const existing = await this.load(build.rental_id);
      const done = { state: 'succeeded' as const, message: 'Built and deployed.', image: r.image, log: r.log, ...(r.commit ? { commit: r.commit } : {}) };
      if (!existing || existing.ns.status?.phase === 'Terminating') return void (await this.store.finishBuild(build.id, { ...done, state: 'failed', message: 'The rental was deleted.' }));
      // Deploy first: if this fails the build stays open and the next pass repeats it.
      const latest = await this.store.latestBuild(build.rental_id);
      if (latest?.id !== build.id) return;
      // Nobody asked for an automatic build, so it does not wake the app.
      const { idle, ...kept } = existing.record;
      const old = existing.record;
      const running = await this.store.lastSuccess(build.rental_id);
      const ts = this.now().toISOString();
      const beside = old.built_image && old.built_image !== r.image && old.desired === 'running' && (!!idle || (hasRoute(old) && (await this.available(old))));
      const update = old.update ? { ...old.update, build: build.id, since: ts } : beside ? { build: build.id, image: old.built_image!, commit: running?.commit_sha ?? null, at: running?.finished_at?.toISOString() ?? null, since: ts, ...(idle ? { tight: true } : {}) } : undefined;
      const record: RentalRecord = { ...kept, ...(idle && build.automatic ? { idle } : {}), ...(update ? { update } : {}), built_image: r.image, updated_at: ts };
      await this.reconcile(record);
      await this.store.finishBuild(build.id, done);
      const keep = (await this.store.builds(build.rental_id)).filter((b) => b.state === 'succeeded').slice(0, KEEP_IMAGES).map((b) => b.id);
      // Old images only waste disk; a registry hiccup must not fail the deploy. The next build prunes again.
      await this.parts.registry?.prune(repository(build.rental_id), keep).catch(() => undefined);
      await this.announce(record);
    });
  }

  /** Called by the controller when files and database are there. */
  restored(rentalId: string): Promise<void> {
    return this.store.withRental(rentalId, async () => {
      const existing = await this.load(rentalId);
      if (!existing || existing.ns.status?.phase === 'Terminating' || !existing.record.restoring) return;
      const { restoring: _, ...record } = existing.record;
      await this.reconcile(record);
      await this.announce(record);
    });
  }

  private setDesired(rentalId: string, desired: DesiredState, reason?: string): Promise<RentalView> {
    return this.store.withRental(rentalId, async () => {
      const { suspend_reason, idle: _, ...old } = await this.live(rentalId);
      const changed = old.desired !== desired;
      if (changed && desired === 'suspended') await this.parts.sample?.(old);
      const ts = this.now().toISOString();
      // Re-applied even when already in that state: repeating repairs drift.
      const record: RentalRecord = {
        ...old,
        desired,
        ...(changed ? { updated_at: ts } : {}),
        ...(changed && desired === 'running' ? { started_at: ts } : {}),
        ...(desired === 'suspended' && (changed ? reason : suspend_reason) ? { suspend_reason: (changed ? reason : suspend_reason)! } : {}),
      };
      await this.reconcile(record);
      return this.announce(record);
    });
  }

  suspend(rentalId: string, reason?: string): Promise<RentalView> {
    return this.setDesired(rentalId, 'suspended', reason);
  }

  resume(rentalId: string): Promise<RentalView> {
    return this.setDesired(rentalId, 'running');
  }

  /** New pods with the same image, data and settings. */
  restart(rentalId: string): Promise<RentalView> {
    return this.store.withRental(rentalId, async () => {
      const { idle: _, ...old } = await this.live(rentalId);
      if (old.desired === 'suspended') throw new Conflict('suspended', 'The app is stopped. Resume it instead');
      const ts = this.now().toISOString();
      const record = { ...old, rollout: ts, updated_at: ts };
      await this.reconcile(record);
      return this.announce(record);
    });
  }

  patchEnv(rentalId: string, set: AppEnv, unset: string[]): Promise<RentalView> {
    return this.store.withRental(rentalId, async () => {
      const { idle: _, ...old } = await this.live(rentalId);
      const empty = secret(this.t, old, NAME.env, {});
      // Creates the Secret when the app had no variables yet; an existing one is left alone.
      await this.kube.create(empty);
      const data: Record<string, string | null> = { ...(secret(this.t, old, NAME.env, set).data as Record<string, string>) };
      for (const name of unset) data[name] = null;
      // This backend may not read Secrets; a dry run shows the size the result would have.
      const after = await this.kube.patch<{ data?: Record<string, string> }>(objectPath(empty), { data }, true);
      checkEnvSize(Object.entries(after.data ?? {}).map(([k, v]) => k.length + Buffer.byteLength(v, 'base64')));
      await this.kube.patch(objectPath(empty), { data });
      const ts = this.now().toISOString();
      const record = { ...old, rollout: ts, updated_at: ts };
      await this.reconcile(record);
      return this.announce(record);
    });
  }

  /**
   * Removes the namespace (volume included), database, images and name claims, also those left by a PUT that failed half way.
   * A finished last copy stays its 7 days, unless `permanent` is set ("delete permanently").
   */
  delete(rentalId: string, permanent = false): Promise<{ rental_id: string; state: 'deleted' }> {
    return this.store.withRental(rentalId, async () => {
      const deleted = { rental_id: rentalId, state: 'deleted' as const };
      const removeCopies = async () => {
        if (!permanent) return;
        if (this.parts.exports) await this.parts.exports.removeAll(rentalId);
        else if (await this.store.hasCopies(rentalId)) throw new Conflict('exports_unavailable', 'The copies cannot be removed: the storage for exports is switched off');
      };
      if (await this.store.getTombstone(rentalId)) {
        await removeCopies();
        return deleted;
      }
      const existing = await this.load(rentalId);
      const known = await this.store.known(rentalId);
      if (existing) {
        if (existing.ns.status?.phase !== 'Terminating') await this.parts.sample?.(existing.record);
        await this.kube.delete(this.nsPath(rentalId));
      }
      await this.release(rentalId);
      if (!existing && !known) return deleted;
      for (const id of await this.store.cancelBuilds(rentalId, 'The rental was deleted.')) await this.parts.builds?.removeJob(id);
      await this.parts.studentDb?.drop(rentalId);
      await this.parts.registry?.prune(repository(rentalId));
      await removeCopies();
      // Last: until everything is gone a repeated DELETE runs all steps again.
      await this.store.tombstone({
        rentalId,
        ownerSub: existing?.record.owner_sub ?? known!.owner_sub,
        app: existing?.record.spec.app ?? known!.app,
        createdAt: existing ? new Date(existing.record.created_at) : known!.created_at,
      }, 'The app and its data were removed.');
      return deleted;
    });
  }

  startExport(rentalId: string): Promise<Export> {
    return this.store.withRental(rentalId, async () => {
      const record = await this.live(rentalId);
      if (record.restoring) throw new Conflict('restoring', 'The data of this app is still being put back');
      if (record.plan.storage_gib === 0 && !record.has_database) return this.store.emptyExport(rentalId, record.owner_sub, 'This app has no stored data.');
      if (!this.parts.exports) throw new Conflict('exports_unavailable', 'Exports are not configured on this server');
      if (record.has_database) await this.parts.studentDb?.allowLogin(rentalId);
      // An app made by an older version has a quota without room for the packed copy.
      await this.kube.apply(resourceQuota(this.t, record));
      await this.kube.apply(limitRange(this.t, record));
      const built = record.spec.image ? undefined : (await this.store.builds(rentalId)).find((b) => b.state === 'succeeded');
      return this.parts.exports.start(record, built?.commit_sha ?? undefined);
    });
  }

  async getExport(rentalId: string, id: string): Promise<Export> {
    const x = await this.store.export(rentalId, id);
    if (!x) throw new NotFound();
    return x;
  }

  record(rentalId: string): Promise<RentalRecord> {
    return this.live(rentalId);
  }

  /** Recent output of the app; the previous run's output when the current one has none yet (crash loop). */
  async logs(rentalId: string, o: { since?: Date | undefined; tail: number }): Promise<string> {
    await this.live(rentalId);
    const pods = await this.kube.list<PodObj>(pathFor('v1', 'Pod', namespaceName(this.t, rentalId)), `${LABEL.component}=app`);
    pods.sort((a, b) => String(b.metadata.creationTimestamp).localeCompare(String(a.metadata.creationTimestamp)));
    if (!pods[0]) return '';
    const base = `${pathFor('v1', 'Pod', namespaceName(this.t, rentalId), pods[0].metadata.name)}/log?container=app&timestamps=true&tailLines=${o.tail}&limitBytes=${LOG_LIMIT}`
      + (o.since ? `&sinceTime=${encodeURIComponent(o.since.toISOString())}` : '');
    return (await this.kube.text(base)) || (await this.kube.text(`${base}&previous=true`)) || '';
  }

  async listBuilds(rentalId: string): Promise<Build[]> {
    if (!(await this.load(rentalId)) && !(await this.store.known(rentalId))) throw new NotFound();
    return this.store.builds(rentalId);
  }

  async buildLog(rentalId: string, buildId: string): Promise<string> {
    const b = await this.store.build(rentalId, buildId);
    if (!b) throw new NotFound();
    return b.log ?? (b.state === 'running' ? ((await this.parts.builds?.log(b.id)) ?? '') : '');
  }

  async get(rentalId: string): Promise<RentalView> {
    const gone = await this.store.getTombstone(rentalId);
    if (gone) {
      return {
        rental_id: rentalId, backend: 'hosting', state: 'deleted', message: 'The app and its data were removed.',
        created_at: gone.rental_created_at.toISOString(), updated_at: gone.created_at.toISOString(), endpoints: [],
      };
    }
    const existing = await this.load(rentalId);
    if (!existing) throw new NotFound();
    if (existing.ns.status?.phase === 'Terminating') return this.shape(existing.record, 'deleted', 'The app and its data are being removed.');
    return { ...(await this.view(existing.record)), update: await this.updateView(existing.record) };
  }

  /** Stops the pod of an app nobody visits. Its data, address and settings stay; the next visit starts it (wake). */
  sleep(rentalId: string): Promise<boolean> {
    return this.store.withRental(rentalId, async () => {
      const old = await this.live(rentalId);
      // Only an app that works: a broken one must keep showing its error.
      if (!shouldRun(old) || old.idle || old.update || !(await this.available(old))) return false;
      await this.parts.sample?.(old);
      const record: RentalRecord = { ...old, idle: 'asleep' };
      await this.reconcile(record);
      await this.announce(record);
      return true;
    });
  }

  /** A visitor came to a site that cannot answer itself. Starts the app if it is asleep. */
  async wake(app: string): Promise<WakeResult> {
    const claim = await this.kube.get<KubeObject & { data?: { rental_id?: string } }>(pathFor('v1', 'ConfigMap', this.t.systemNamespace, claimName(app)));
    const found = claim?.data?.rental_id && (await this.load(claim.data.rental_id));
    if (!found || found.ns.status?.phase === 'Terminating' || found.record.spec.app !== app) return 'unknown';
    const { record } = found;
    if (record.desired === 'suspended') return 'stopped';
    if (record.restoring) return (await this.view(record)).state === 'failed' ? 'broken' : 'starting';
    if (!imageOf(record)) return (await this.store.latestBuild(record.rental_id))?.state === 'failed' ? 'build_failed' : 'building';
    // A first start, a new version taking over, or a crash: the ingress controller has no route to a pod that answers.
    if (record.update) await this.finishUpdate(record.rental_id);
    else if (record.swapping) await this.finishStart(record.rental_id);
    if (!record.idle) return (await this.view(record)).state === 'failed' ? 'broken' : 'starting';
    if (record.idle === 'asleep') {
      await this.store.withRental(record.rental_id, async () => {
        const now = await this.live(record.rental_id);
        if (now.idle !== 'asleep') return;
        const next: RentalRecord = { ...now, idle: 'waking', ...(now.update ? { update: { ...now.update, since: this.now().toISOString() } } : {}) };
        await this.reconcile(next);
        await this.announce(next);
      });
    } else await this.finishStart(record.rental_id);
    return 'waking';
  }

  /** Gives a woken or replaced app its route back when it is ready, or when it does not start: then everybody sees the usual error. */
  private finishStart(rentalId: string): Promise<void> {
    return this.store.withRental(rentalId, async () => {
      const { idle, swapping, ...record } = await this.live(rentalId);
      if (record.update) return; // finishUpdate decides
      if (idle === 'asleep' || (!idle && !swapping)) return;
      if (!(await this.available(record)) && (await this.view(record)).state !== 'failed') return;
      await this.reconcile(record);
      await this.announce(record);
    });
  }

  /** Remembers that a volume is nearly too large for a last copy. A gap between on and off, so a size near the limit does not flip it. */
  async noteSize(old: RentalRecord, usedBytes: number): Promise<void> {
    const large = usedBytes > (old.large_data ? 1.4 : 1.5) * 1024 ** 3;
    if (!this.parts.exports || large === !!old.large_data) return;
    await this.store.withRental(old.rental_id, async () => {
      const { large_data: _, ...record } = await this.live(old.rental_id);
      await this.kube.apply(namespaceObject(this.t, { ...record, ...(large ? { large_data: true } : {}) }));
    });
  }

  private async deploymentOf(record: RentalRecord): Promise<DeploymentObj | undefined> {
    return this.kube.get<DeploymentObj>(pathFor('apps/v1', 'Deployment', namespaceName(this.t, record.rental_id), NAME.app));
  }

  private async available(record: RentalRecord): Promise<boolean> {
    const d = await this.deploymentOf(record);
    const s = d?.status;
    // Not the pod of the version before, whose numbers stay for a moment after a change.
    return !!s && (s.availableReplicas ?? 0) >= 1 && (s.updatedReplicas ?? 1) >= 1 && (s.observedGeneration ?? Infinity) >= ((d.metadata.generation as number | undefined) ?? 0);
  }

  /** Controller pass for one rental: run time limit, a woken app, repair, then announce what changed on the cluster. */
  async sync(record: RentalRecord): Promise<void> {
    const max = record.plan.max_runtime_seconds;
    if (record.desired === 'running' && max && record.started_at && this.now().getTime() - Date.parse(record.started_at) > max * 1000) {
      await this.suspend(record.rental_id, 'The app was stopped because its maximum run time is over. Its data is kept.');
      return;
    }
    if (record.update) await this.finishUpdate(record.rental_id);
    else if (record.idle === 'waking' || record.swapping) await this.finishStart(record.rental_id);
    await this.store.withRental(record.rental_id, async () => {
      const existing = await this.load(record.rental_id);
      if (!existing || existing.ns.status?.phase === 'Terminating') return;
      // A create that was interrupted, or a restored backup, which holds only the namespaces, secrets and volume claims.
      if (!(await this.deploymentOf(existing.record))) await this.reconcile(existing.record);
      await this.announce(existing.record);
    });
  }

  /** Why it crashes, when its last output says so. The output decides only between our own texts: it is never shown here. */
  private async crashReason(record: RentalRecord, pod: PodObj): Promise<string | undefined> {
    const base = `${pathFor('v1', 'Pod', namespaceName(this.t, record.rental_id), pod.metadata.name)}/log?container=app&tailLines=50&limitBytes=16384`;
    const said = [...(pod.status?.containerStatuses ?? []).map((c) => c.lastState?.terminated?.message ?? ''), (await this.kube.text(`${base}&previous=true`)) || (await this.kube.text(base)) || ''].join('\n');
    const rights = /permission denied(?! (for|to) )|operation not permitted|\bEACCES\b|\bEPERM\b|\b(as|be) (root|superuser)\b|root privileges/i.test(said);
    const readOnly = /read-only file ?system|\bEROFS\b/i.test(said);
    if (!rights && !readOnly) return undefined;
    if (record.spec.image) return 'This image needs administrator rights, which apps do not have here. Use a variant that runs without them (often called "unprivileged" or "rootless"), on a port above 1023, and that writes only to /data and /tmp.';
    return readOnly ? 'The app writes to a folder that is read-only here. Only /data and /tmp can be written. Check its logs.' : 'The app needs administrator rights, which apps do not have here. Use a port above 1023, and write only to /data and /tmp. Check its logs.';
  }

  private shape(record: RentalRecord, state: RentalState, message: string): RentalView {
    return {
      rental_id: record.rental_id,
      backend: 'hosting',
      state,
      message,
      created_at: record.created_at,
      updated_at: record.updated_at,
      endpoints: state === 'deleted' ? [] : [{ kind: 'https', url: `https://${appHost(this.t, record.spec.app)}` }],
    };
  }

  private async view(record: RentalRecord): Promise<RentalView> {
    const view = (state: RentalState, message: string): RentalView => this.shape(record, state, message);
    if (record.desired === 'suspended') return view('suspended', record.suspend_reason ?? 'The app is stopped. Its data is kept.');
    const restore = record.restoring && (await this.store.restore(record.rental_id));
    if (restore && restore.state === 'failed') return view('failed', restore.message);
    if (!imageOf(record)) {
      const build = await this.store.latestBuild(record.rental_id);
      if (build?.state === 'failed') return view('failed', record.spec.image ? build.message : `The build failed. ${build.message}`);
      return view('pending', record.spec.image ? 'The image is being fetched.' : 'The app is being built.');
    }
    if (record.restoring) return view('pending', 'Your files and database are being put back.');
    // For the student both are "running": the app answers at its address. Usage counts only the seconds it really runs.
    if (record.idle === 'asleep') return view('running', 'The app is asleep because nobody visited it. The next visit starts it. Background work is paused until then.');
    const nsName = namespaceName(this.t, record.rental_id);
    const dep = await this.deploymentOf(record);
    if ((dep?.status?.availableReplicas ?? 0) >= 1) return view('running', record.large_data ? `The app is running. ${LARGE_DATA}` : 'The app is running.');
    const pods = await this.kube.list<PodObj>(pathFor('v1', 'Pod', nsName), `${LABEL.component}=app`);
    if (record.idle !== 'waking' && pods.some(noRoom)) {
      return view('pending', 'The server is full right now. The app starts as soon as there is room.');
    }
    for (const pod of pods) {
      for (const c of pod.status?.containerStatuses ?? []) {
        const reason = c.state?.waiting?.reason;
        if (reason && FAILURES[reason]) return view('failed', (await this.crashReason(record, pod)) ?? FAILURES[reason]);
      }
    }
    if (dep?.status?.conditions?.some((c) => c.type === 'Progressing' && c.status === 'False' && c.reason === 'ProgressDeadlineExceeded')) {
      return view('failed', 'The app did not become ready in time. Check that it listens on the PORT variable.');
    }
    return record.idle === 'waking' ? view('running', 'The app is waking up.') : view('pending', 'The app is starting.');
  }
}
