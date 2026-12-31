import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { randomBytes, randomUUID } from 'node:crypto';
import { type Readable, Transform } from 'node:stream';
import type { ExportSettings, TemplateSettings } from './config.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Export, Store } from './store.js';
import { networkGate, EXPORT_CPU, LABEL, MANAGER, NAME, type RentalRecord, exportDisk, exportMemory, namespaceName } from './template.js';

const jobName = (id: string): string => `export-${id}`;
const GIB = 1024 ** 3;

/** The largest copy, compressed. */
export const MAX_COPY = 2 * GIB;
const NEARLY_FULL = 1.5 * GIB;
const TOO_LARGE = 3;
/** Made again by one command (npm install, pip install), and often larger than everything else. */
export const LEFT_OUT = ['node_modules', '.venv', '__pycache__', '.cache', '.npm'];

// Written to disk first: only then the size is known, and a copy that is too large is never sent.
const PACK = `set -eu
cd /export
printf '%s\\n' "$ABOUT" > about/ABOUT.txt
set -- about
for d in database data; do [ ! -d $d ] || set -- "$@" $d; done
{ tar -cf - ${LEFT_OUT.map((d) => `--exclude ${d}`).join(' ')} "$@" || echo tar > out/failed; } | { zstd -q -3 -T1 || true; } | head -c $((MAX_BYTES + 1)) > out/copy.tar.zst
[ "$(stat -c %s out/copy.tar.zst)" -le "$MAX_BYTES" ] || { echo "larger than $MAX_BYTES bytes"; exit ${TOO_LARGE}; }
[ ! -e out/failed ] || { echo "the files could not be read"; exit 1; }
zstd -q -t out/copy.tar.zst`;

const SEND = `exec curl -sS --fail -o /dev/null -X PUT -T /export/out/copy.tar.zst -H "Authorization: Bearer $UPLOAD_TOKEN" -H 'Content-Type: application/zstd' "$UPLOAD_URL"`;

/** Put into every copy, for the student who opens it months later. */
function about(r: RentalRecord, commit: string | undefined, now: Date): string {
  const { app, git_url, git_ref, root_dir, image } = r.spec;
  return [
    `Last copy of the app "${app}", made ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC.`, '',
    ...(image ? [`Image: ${image}`] : [`Code: ${git_url}`, ...(git_ref ? [`Branch or tag: ${git_ref}`] : []), ...(root_dir ? [`Folder: ${root_dir}`] : []), `Commit that was running: ${commit ?? 'none'}`]), '',
    ...(r.plan.storage_gib > 0 ? ['data/               the files of /data', `                    left out, because they can be made again: ${LEFT_OUT.join(', ')}`] : []),
    ...(r.has_database ? ['database/dump.sql   the database. To load it into an empty PostgreSQL database:  psql "$DATABASE_URL" -f database/dump.sql'] : []), '',
    'Not in this copy: the code itself (it is at the address above) and the environment variables.',
  ].join('\n');
}

/**
 * Packs /data (read-only), a dump of the app's database and a note about the code, and sends the copy to this backend with a one-time token.
 * The pod never sees storage credentials.
 */
export function exportJob(t: TemplateSettings, e: ExportSettings, r: RentalRecord, id: string, token: string, commit?: string, now = new Date()): KubeObject {
  const ns = namespaceName(t, r.rental_id);
  const labels = { [LABEL.managedBy]: MANAGER, [LABEL.rental]: r.rental_id, [LABEL.owner]: r.owner_sub, [LABEL.component]: 'export' };
  const size = { cpu: `${EXPORT_CPU}m`, memory: `${exportMemory(r.plan)}Mi`, 'ephemeral-storage': `${exportDisk(r.plan)}Gi` };
  const securityContext = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: { drop: ['ALL'] } };
  const data = r.plan.storage_gib > 0;
  const database = !!r.has_database;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName(id), namespace: ns, labels },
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
          // Here the gate also makes sure the database and this backend already accept the new pod.
          initContainers: [networkGate(t.gateImage), ...(database ? [{
            name: 'dump',
            image: e.postgresImage,
            command: ['pg_dump', '--no-owner', '--file=/export/database/dump.sql'],
            envFrom: [{ secretRef: { name: NAME.database } }],
            resources: { requests: size, limits: size },
            securityContext,
            volumeMounts: [{ name: 'dump', mountPath: '/export/database' }],
          }] : []), {
            name: 'pack',
            image: e.postgresImage,
            command: ['sh', '-c', PACK],
            env: [{ name: 'ABOUT', value: about(r, commit, now) }, { name: 'MAX_BYTES', value: String(MAX_COPY) }],
            resources: { requests: size, limits: size },
            securityContext,
            volumeMounts: [
              { name: 'out', mountPath: '/export/out' },
              { name: 'about', mountPath: '/export/about' },
              ...(data ? [{ name: 'data', mountPath: '/export/data', readOnly: true }] : []),
              ...(database ? [{ name: 'dump', mountPath: '/export/database', readOnly: true }] : []),
            ],
          }],
          containers: [{
            name: 'send',
            image: e.curlImage,
            command: ['sh', '-c', SEND],
            env: [{ name: 'UPLOAD_TOKEN', value: token }, { name: 'UPLOAD_URL', value: `${e.uploadUrl}/exports/${id}` }],
            resources: { requests: size, limits: size },
            securityContext,
            volumeMounts: [{ name: 'out', mountPath: '/export/out', readOnly: true }],
          }],
          volumes: [
            { name: 'about', emptyDir: { sizeLimit: '1Mi' } },
            { name: 'out', emptyDir: { sizeLimit: `${exportDisk(r.plan)}Gi` } },
            ...(data ? [{ name: 'data', persistentVolumeClaim: { claimName: NAME.data } }] : []),
            ...(database ? [{ name: 'dump', emptyDir: { sizeLimit: `${exportDisk(r.plan)}Gi` } }] : []),
          ],
        },
      },
    },
  };
}

export interface ObjectStore {
  put(key: string, body: Readable): Promise<void>;
  get(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
}

export class S3Store implements ObjectStore {
  private s3: S3Client;
  constructor(private e: ExportSettings) {
    this.s3 = new S3Client({ endpoint: e.endpoint, region: e.region, forcePathStyle: e.forcePathStyle, credentials: { accessKeyId: e.accessKey, secretAccessKey: e.secretKey } });
  }
  async put(key: string, body: Readable): Promise<void> {
    // A failed upload is aborted by the library.
    await new Upload({ client: this.s3, params: { Bucket: this.e.bucket, Key: key, Body: body, ContentType: 'application/zstd' }, partSize: 32 * 1024 * 1024, queueSize: 2 }).done();
  }
  async get(key: string): Promise<Readable> {
    return (await this.s3.send(new GetObjectCommand({ Bucket: this.e.bucket, Key: key }))).Body as Readable;
  }
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.e.bucket, Key: key }));
  }
}

interface PodObj extends KubeObject {
  status?: { initContainerStatuses?: { name: string; state?: { terminated?: { exitCode?: number } } }[] };
}

const gb = (bytes: number): string => (bytes / GIB).toFixed(1);

export class Exports {
  constructor(private kube: Kube, private store: Store, private t: TemplateSettings, private e: ExportSettings, private objects: ObjectStore, private envName: string) {}

  private jobPath(x: Pick<Export, 'id' | 'rental_id'>): string {
    return pathFor('batch/v1', 'Job', namespaceName(this.t, x.rental_id), jobName(x.id));
  }

  /** Why a job failed: for the admins the log, and whether the copy was too large. */
  private async reason(x: Export): Promise<{ log: string; tooLarge: boolean }> {
    const pods = pathFor('v1', 'Pod', namespaceName(this.t, x.rental_id));
    const pod = (await this.kube.list<PodObj>(pods, `batch.kubernetes.io/job-name=${jobName(x.id)}`))[0];
    if (!pod) return { log: '', tooLarge: false };
    const tooLarge = !!pod.status?.initContainerStatuses?.some((c) => c.name === 'pack' && c.state?.terminated?.exitCode === TOO_LARGE);
    let out = '';
    for (const c of ['network-gate', 'dump', 'pack', 'send']) out += (await this.kube.text(`${pods}/${pod.metadata.name}/log?container=${c}&tailLines=20`)) ?? '';
    return { log: out, tooLarge };
  }

  async start(r: RentalRecord, commit?: string): Promise<Export> {
    const token = randomBytes(32).toString('hex');
    const key = `${this.envName}/hosting/${r.rental_id}/${randomUUID()}.tar.zst`;
    const { export: x, created } = await this.store.startExport(r.rental_id, r.owner_sub, key, token);
    if (!created) return x;
    try {
      await this.kube.create(exportJob(this.t, this.e, r, x.id, token, commit));
    } catch (err) {
      await this.store.finishExport(x.id, 'failed', 'The copy could not be started.');
      throw err;
    }
    return x;
  }

  /** Receives one archive. false: the token is wrong, used or expired. */
  async receive(id: string, token: string, body: Readable, limit = MAX_COPY): Promise<boolean> {
    const x = await this.store.claimUpload(id, token);
    if (!x) return false;
    let bytes = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        cb(bytes > limit ? new Error('the copy is larger than allowed') : null, chunk);
      },
    });
    body.on('error', (e) => counted.destroy(e));
    // A sender that disconnects half way must not leave a truncated archive that looks complete.
    body.on('close', () => { if (!body.readableEnded) counted.destroy(new Error('the upload was cut off')); });
    await this.objects.put(x.object_key, body.pipe(counted));
    // Removed while it arrived ("delete permanently"): nothing may stay.
    if (!(await this.store.uploaded(id, bytes))) await this.objects.delete(x.object_key);
    return true;
  }

  /** Everything ever exported of one rental, also a copy that is being made. Safe to repeat. */
  async removeAll(rentalId: string): Promise<void> {
    for (const x of await this.store.exportsOf(rentalId)) {
      await this.store.finishExport(x.id, 'failed', 'The app was deleted.');
      if (x.object_key) await this.objects.delete(x.object_key);
      await this.store.removeExport(x.id);
    }
  }

  /** Deletes archives after their time. The row goes last, so a failed delete is tried again. */
  async expire(): Promise<void> {
    for (const x of await this.store.oldExports(EXPORT_DAYS)) {
      if (x.object_key) await this.objects.delete(x.object_key);
      await this.store.removeExport(x.id);
    }
  }

  /** Controller pass: an export is ready only when the archive arrived AND the job succeeded. */
  async step(onError: (e: unknown, exportId: string) => void): Promise<void> {
    for (const x of await this.store.runningExports()) {
      try {
        const job = await this.kube.get<KubeObject & { status?: { conditions?: { type: string; status: string }[] } }>(this.jobPath(x));
        const has = (type: string): boolean => !!job?.status?.conditions?.some((c) => c.type === type && c.status === 'True');
        if (has('Complete') && x.bytes !== null) await this.store.finishExport(x.id, 'ready', Number(x.bytes) > NEARLY_FULL ? `The copy is ready. It has ${gb(Number(x.bytes))} GB; more than 2 GB cannot be copied.` : 'The copy is ready.');
        else if (has('Complete') || has('Failed') || (!job && Date.now() - x.created_at.getTime() > 60_000)) {
          // Admins need the reason; the job and its log are removed right after.
          const { log, tooLarge } = await this.reason(x);
          if (!tooLarge) onError(new Error(`export job failed: ${log.slice(-1000) || 'no log'}`), x.id);
          // Without the storage it must still end: the core waits for it. What may be left there goes with the row after 7 days.
          await this.objects.delete(x.object_key).catch((e: unknown) => onError(e, x.id));
          await this.store.finishExport(x.id, 'failed', tooLarge ? 'The copy would be larger than 2 GB, even compressed. Delete large files you do not need, or download them from your app, then try again.' : 'The copy failed. Try again.');
        } else continue;
        await this.kube.delete(this.jobPath(x));
      } catch (e) {
        onError(e, x.id);
      }
    }
  }
}

/** Archives are kept this long. */
export const EXPORT_DAYS = 7;
