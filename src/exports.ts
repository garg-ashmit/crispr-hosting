import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { randomBytes, randomUUID } from 'node:crypto';
import { type Readable, Transform } from 'node:stream';
import type { ExportSettings, TemplateSettings } from './config.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Export, Store } from './store.js';
import { networkGate, EXPORT_CPU, LABEL, MANAGER, NAME, type RentalRecord, exportDisk, exportMemory, namespaceName } from './template.js';

const jobName = (id: string): string => `export-${id}`;
const GIB = 1024 ** 3;

const PACK = `set -eu
set -o pipefail
cd /export
tar -czf - * | curl -sS --fail -o /dev/null -X PUT -T - -H "Authorization: Bearer $UPLOAD_TOKEN" -H 'Content-Type: application/gzip' "$UPLOAD_URL"`;

/**
 * Packs /data (read-only) and a dump of the app's database, and streams the archive to this backend with a one-time token.
 * The pod never sees storage credentials.
 */
export function exportJob(t: TemplateSettings, e: ExportSettings, r: RentalRecord, id: string, token: string): KubeObject {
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
          }] : [])],
          containers: [{
            name: 'pack',
            image: e.curlImage,
            command: ['sh', '-c', PACK],
            env: [{ name: 'UPLOAD_TOKEN', value: token }, { name: 'UPLOAD_URL', value: `${e.uploadUrl}/exports/${id}` }],
            resources: { requests: size, limits: size },
            securityContext,
            volumeMounts: [
              ...(data ? [{ name: 'data', mountPath: '/export/data', readOnly: true }] : []),
              ...(database ? [{ name: 'dump', mountPath: '/export/database', readOnly: true }] : []),
            ],
          }],
          volumes: [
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
  delete(key: string): Promise<void>;
}

export class S3Store implements ObjectStore {
  private s3: S3Client;
  constructor(private e: ExportSettings) {
    this.s3 = new S3Client({ endpoint: e.endpoint, region: e.region, forcePathStyle: e.forcePathStyle, credentials: { accessKeyId: e.accessKey, secretAccessKey: e.secretKey } });
  }
  async put(key: string, body: Readable): Promise<void> {
    // 32 MiB parts: 10,000 parts cover the largest plan. A failed upload is aborted by the library.
    await new Upload({ client: this.s3, params: { Bucket: this.e.bucket, Key: key, Body: body, ContentType: 'application/gzip' }, partSize: 32 * 1024 * 1024, queueSize: 2 }).done();
  }
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.e.bucket, Key: key }));
  }
}

export class Exports {
  constructor(private kube: Kube, private store: Store, private t: TemplateSettings, private e: ExportSettings, private objects: ObjectStore, private envName: string) {}

  private jobPath(x: Pick<Export, 'id' | 'rental_id'>): string {
    return pathFor('batch/v1', 'Job', namespaceName(this.t, x.rental_id), jobName(x.id));
  }

  private async log(x: Export): Promise<string> {
    const pods = pathFor('v1', 'Pod', namespaceName(this.t, x.rental_id));
    const pod = (await this.kube.list<KubeObject>(pods, `batch.kubernetes.io/job-name=${jobName(x.id)}`))[0];
    if (!pod) return '';
    let out = '';
    for (const c of ['network-gate', 'dump', 'pack']) out += (await this.kube.text(`${pods}/${pod.metadata.name}/log?container=${c}&tailLines=20`)) ?? '';
    return out;
  }

  async start(r: RentalRecord): Promise<Export> {
    const token = randomBytes(32).toString('hex');
    const key = `${this.envName}/hosting/${r.rental_id}/${randomUUID()}.tar.gz`;
    const { export: x, created } = await this.store.startExport(r.rental_id, r.owner_sub, key, token);
    if (!created) return x;
    try {
      await this.kube.create(exportJob(this.t, this.e, r, x.id, token));
    } catch (err) {
      await this.store.finishExport(x.id, 'failed', 'The export could not be started.');
      throw err;
    }
    return x;
  }

  /** Receives one archive. false: the token is wrong, used or expired. */
  async receive(id: string, token: string, body: Readable, limitBytes: (rentalId: string) => Promise<number>): Promise<boolean> {
    const x = await this.store.claimUpload(id, token);
    if (!x) return false;
    const limit = await limitBytes(x.rental_id);
    let bytes = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        cb(bytes > limit ? new Error('the export is larger than the plan allows') : null, chunk);
      },
    });
    body.on('error', (e) => counted.destroy(e));
    // A sender that disconnects half way must not leave a truncated archive that looks complete.
    body.on('close', () => { if (!body.readableEnded) counted.destroy(new Error('the upload was cut off')); });
    await this.objects.put(x.object_key, body.pipe(counted));
    await this.store.uploaded(id, bytes);
    return true;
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
        if (has('Complete') && x.bytes !== null) await this.store.finishExport(x.id, 'ready', 'The export is ready.');
        else if (has('Complete') || has('Failed') || (!job && Date.now() - x.created_at.getTime() > 60_000)) {
          // Admins need the reason; the job and its log are removed right after.
          onError(new Error(`export job failed: ${(await this.log(x)).slice(-1000) || 'no log'}`), x.id);
          await this.objects.delete(x.object_key);
          await this.store.finishExport(x.id, 'failed', 'The export failed. Try again.');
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

/** Upper bound of an archive: everything the plan can hold, plus tar overhead. */
export const exportLimit = (r: RentalRecord): number => Math.ceil((r.plan.storage_gib * GIB + exportDisk(r.plan) * GIB) * 1.1);
