import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { ExportSettings, TemplateSettings } from './config.js';
import type { ObjectStore } from './exports.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Rentals } from './rentals.js';
import type { Restore, Store } from './store.js';
import { EXPORT_CPU, LABEL, MANAGER, NAME, type RentalRecord, exportDisk, exportMemory, namespaceName, networkGate } from './template.js';

const jobName = (id: string): string => `restore-${id}`;

/** Exit codes of the script below, with what the student should read. */
const REASONS: Record<number, string> = {
  5: 'The copy holds a database, but this plan has none. Choose a plan with a database.',
  6: 'The copy holds files, but this plan has no storage. Choose a plan with storage.',
  7: 'The copy does not fit into this plan. Choose a plan with more storage.',
};

const FETCH = `exec curl -sS --fail -o /restore/in/copy.tar.zst -H "Authorization: Bearer $DOWNLOAD_TOKEN" "$DOWNLOAD_URL"`;

// The database comes last and in one piece, so the whole job can be repeated. Tables that exist are from an earlier try: the app itself has not run yet.
const UNPACK = `set -euo pipefail
cd /restore
copy() { zstd -q -dc in/copy.tar.zst; }
copy | tar -tf - > in/names
if grep -q '^data/.' in/names; then
  [ -d data ] || { echo "there is no volume for the files"; exit 6; }
  copy | tar -xpf - --strip-components 1 -C data data 2> in/error || { tail -n 5 in/error; if grep -qiE 'no space left|quota exceeded' in/error; then exit 7; fi; exit 1; }
fi
if grep -qx 'database/dump.sql' in/names; then
  [ -n "\${DATABASE_URL:-}" ] || { echo "there is no database"; exit 5; }
  tables=$(psql -XAtq "$DATABASE_URL" -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'")
  if [ "$tables" = 0 ]; then copy | tar -xOf - database/dump.sql | psql -Xq -v ON_ERROR_STOP=1 --single-transaction "$DATABASE_URL" > /dev/null; fi
fi
echo done`;

/**
 * Fills the volume and the database of a new app from a copy made by exports.ts. The copy is the student's own data, so it is unpacked where the app will
 * run: in the sandbox, in the app's namespace, as the app's user. It comes from this backend with a one-time token; the pod never sees storage credentials.
 */
export function restoreJob(t: TemplateSettings, e: ExportSettings, r: RentalRecord, id: string, token: string): KubeObject {
  // The label "export" gives the pod the way to this backend's upload port (networkPolicies in template.ts), and nothing else.
  const labels = { [LABEL.managedBy]: MANAGER, [LABEL.rental]: r.rental_id, [LABEL.owner]: r.owner_sub, [LABEL.component]: 'export' };
  const size = { cpu: `${EXPORT_CPU}m`, memory: `${exportMemory(r.plan)}Mi`, 'ephemeral-storage': `${exportDisk(r.plan)}Gi` };
  const common = { resources: { requests: size, limits: size }, securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: { drop: ['ALL'] } } };
  const data = r.plan.storage_gib > 0;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName(id), namespace: namespaceName(t, r.rental_id), labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 3600,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          ...(t.runtimeClass ? { runtimeClassName: t.runtimeClass } : {}),
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
          initContainers: [networkGate(t.gateImage), {
            name: 'fetch',
            image: e.curlImage,
            command: ['sh', '-c', FETCH],
            env: [{ name: 'DOWNLOAD_TOKEN', value: token }, { name: 'DOWNLOAD_URL', value: `${e.uploadUrl}/restores/${id}` }],
            ...common,
            volumeMounts: [{ name: 'in', mountPath: '/restore/in' }],
          }],
          containers: [{
            name: 'unpack',
            image: e.postgresImage,
            command: ['sh', '-c', UNPACK],
            ...(r.has_database ? { envFrom: [{ secretRef: { name: NAME.database } }] } : {}),
            ...common,
            volumeMounts: [{ name: 'in', mountPath: '/restore/in' }, ...(data ? [{ name: 'data', mountPath: '/restore/data' }] : [])],
          }],
          volumes: [
            { name: 'in', emptyDir: { sizeLimit: `${exportDisk(r.plan)}Gi` } },
            ...(data ? [{ name: 'data', persistentVolumeClaim: { claimName: NAME.data } }] : []),
          ],
        },
      },
    },
  };
}

interface PodObj extends KubeObject {
  status?: { containerStatuses?: { name: string; state?: { terminated?: { exitCode?: number } } }[] };
}

export class Restores {
  constructor(private kube: Kube, private store: Store, private t: TemplateSettings, private e: ExportSettings, private objects: ObjectStore) {}

  /** Starts the job for an attempt that is in the database. The namespace, the volume claim and the database exist. */
  async start(r: RentalRecord, x: Restore): Promise<void> {
    const token = randomBytes(32).toString('hex');
    await this.store.setRestoreToken(x.id, token);
    await this.kube.create(restoreJob(this.t, this.e, r, x.id, token));
  }

  /** The copy for one job. undefined: the token is wrong or used, or the copy is gone. */
  async send(id: string, token: string): Promise<{ body: Readable; bytes: number } | undefined> {
    const x = await this.store.claimRestore(id, token);
    return x && { body: await this.objects.get(x.object_key), bytes: Number(x.bytes) };
  }

  /** Controller pass: lets an app start when its data is there, or says why it is not. */
  async step(rentals: Rentals, onError: (e: unknown, rentalId: string) => void): Promise<void> {
    for (const x of await this.store.runningRestores()) {
      const ns = namespaceName(this.t, x.rental_id);
      const at = pathFor('batch/v1', 'Job', ns, jobName(x.id));
      try {
        const job = await this.kube.get<KubeObject & { status?: { conditions?: { type: string; status: string }[] } }>(at);
        const has = (type: string): boolean => !!job?.status?.conditions?.some((c) => c.type === type && c.status === 'True');
        if (has('Complete')) {
          // The app first: a crash before the next line only repeats both.
          await rentals.restored(x.rental_id);
          await this.store.finishRestore(x.id, 'done', '');
        } else if (has('Failed') || (!job && Date.now() - x.updated_at.getTime() > 60_000)) {
          const pods = pathFor('v1', 'Pod', ns);
          const pod = (await this.kube.list<PodObj>(pods, `batch.kubernetes.io/job-name=${jobName(x.id)}`))[0];
          const reason = REASONS[pod?.status?.containerStatuses?.find((c) => c.name === 'unpack')?.state?.terminated?.exitCode ?? 0];
          if (!reason) {
            let log = '';
            if (pod) for (const c of ['network-gate', 'fetch', 'unpack']) log += (await this.kube.text(`${pods}/${pod.metadata.name}/log?container=${c}&tailLines=20`)) ?? '';
            onError(new Error(`restore job failed: ${log.slice(-1000) || 'no log'}`), x.rental_id);
          }
          await this.store.finishRestore(x.id, 'failed', reason ?? 'The copy could not be put back. Try again.');
        } else continue;
        await this.kube.delete(at);
      } catch (e) {
        onError(e, x.rental_id);
      }
    }
  }
}

