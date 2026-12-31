import { readFileSync } from 'node:fs';
import type { BuildSettings, RegistrySettings } from './config.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Rentals } from './rentals.js';
import type { Build, Store } from './store.js';
import { LABEL, MANAGER, networkGate } from './template.js';

const BUILD_LABEL = 'crisper.homes/build-id';
const PUSH_SECRET = 'registry-push';
const LOG_LIMIT = 256 * 1024;
const STACK = /^[a-z-]{1,30}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

const jobName = (id: string): string => `build-${id}`;
export const repository = (rentalId: string): string => `rentals/${rentalId}`;

/** Student values arrive only as environment variables, never as script text. */
export const CLONE = `set -eu
git init -q /src/clone
cd /src/clone
git remote add origin "$GIT_URL"
echo "Fetching $GIT_URL (\${GIT_COMMIT:-$GIT_REF})"
if [ -n "$GIT_COMMIT" ]; then
  # Not every server gives a single commit.
  git fetch -q --depth 1 origin "$GIT_COMMIT" || git fetch -q --depth 50 origin "$GIT_REF"
  git checkout -q "$GIT_COMMIT"
else
  git fetch -q --depth 1 origin "$GIT_REF"
  git checkout -q FETCH_HEAD
fi
commit=$(git rev-parse HEAD)
echo "Commit $commit"
rm -rf .git
app=$(realpath "/src/clone/$ROOT_DIR" 2>/dev/null || true)
case "$app/" in /src/clone/*) ;; *) app= ;; esac
if [ ! -d "$app" ]; then echo "The folder $ROOT_DIR does not exist in the repository."; exit 3; fi
cd /src
mv "$app" /src/repo
mkdir /src/plan
printf '%s\\n' "$BUILDKIT_CONFIG" > /src/plan/buildkitd.toml
printf %s "$commit" > /dev/termination-log`;

/** Docker Hub: our cache first, then the public copy, then Docker Hub itself. In the words of BuildKit, and in those of skopeo. */
const buildkitConfig = (b: BuildSettings): string => [
  '[registry."docker.io"]', `  mirrors = [${[...(b.cacheHost ? [`${b.cacheHost}:8080`] : []), b.dockerHubMirror].map((m) => `"${m}"`).join(', ')}]`,
  ...(b.cacheHost ? [`[registry."${b.cacheHost}:8080"]`, '  http = true'] : []),
].join('\n');
const registriesConfig = (b: BuildSettings): string => [
  '[[registry]]', 'location = "docker.io"',
  ...(b.cacheHost ? ['[[registry.mirror]]', `location = "${b.cacheHost}:8080"`, 'insecure = true'] : []),
  '[[registry.mirror]]', `location = "${b.dockerHubMirror}"`,
].join('\n');

/** Where a RUN step finds the packages. A Dockerfile gets these only when it names them in an ARG line, as the generated ones do; they never reach the finished image. */
const packageArgs = (cache: string): string[] => [
  `npm_config_registry=http://${cache}:8081/`, `PIP_INDEX_URL=http://${cache}:8082/simple/`, `PIP_TRUSTED_HOST=${cache}`, `UV_DEFAULT_INDEX=http://${cache}:8082/simple/`,
  `GOPROXY=http://${cache}:8083|https://proxy.golang.org|direct`,
];

const BUILD = `set -eu
set -- build --progress=plain --frontend=dockerfile.v0 --local=context=/src/repo --local=dockerfile=/src/plan --output=type=oci,dest=/out/image.tar
if [ -n "$PACKAGE_ARGS" ]; then
  if wget -q -T 5 -O /dev/null "$CACHE_CHECK"; then for a in $PACKAGE_ARGS; do set -- "$@" "--opt=build-arg:$a"; done
  else echo "The package cache does not answer. Everything comes from the internet, which takes longer."; fi
fi
exec buildctl-daemonless.sh "$@"`;

/** The largest ready image, unpacked: what "docker images" shows. */
export const MAX_IMAGE = 2 * 1024 ** 3;
const TOO_LARGE = 3;

// Unpacked while it arrives, and measured every second: a small download can unpack to any size.
const FETCH = `set -eu
mkdir -p "$HOME/.config/containers"
printf '%s\\n' "$REGISTRIES_CONFIG" > "$HOME/.config/containers/registries.conf"
large() { echo "The image is larger than 2 GB."; exit ${TOO_LARGE}; }
size() { du -sb /out/image | cut -f1; }
echo "Looking at $IMAGE"
layers=$(skopeo inspect --no-tags --format '{{range .LayersData}}{{.Size}} {{end}}' "docker://$IMAGE")
total=0; for s in $layers; do total=$((total + s)); done
[ "$total" -le "$MAX_BYTES" ] || large
mkdir /out/image
skopeo copy --dest-decompress "docker://$IMAGE" dir:/out/image & copy=$!
while kill -0 $copy 2>/dev/null; do [ "$(size)" -le "$MAX_BYTES" ] || { kill $copy; large; }; sleep 1; done
wait $copy
[ "$(size)" -le "$MAX_BYTES" ] || large
echo "Size: $(($(size) / 1048576)) MB"`;

/** Finds the Dockerfile or writes one (detector.js). Only reads student files; what it writes is run later, in the build container. */
const DETECT = readFileSync(new URL('./detector.js', import.meta.url), 'utf8');

/**
 * One build = one Job in the builds namespace: clone, find or write the Dockerfile, then rootless BuildKit to an image archive on scratch disk, then push.
 * RUN steps of the Dockerfile are student code, so the build container has no registry credentials (only `push` mounts them, and it starts
 * after the build ended) and no cluster token. The image is deployed by the digest reported by the push.
 * A ready image takes the same way without the build: fetched and measured in the sandbox, which reaches no private address, then pushed. So the node
 * downloads only from our own registry, and the app keeps the same image when the public one changes or disappears.
 */
export function buildJob(b: BuildSettings, reg: RegistrySettings, build: Pick<Build, 'id' | 'rental_id' | 'git_url' | 'git_ref' | 'root_dir'> & { source_image?: string | null; commit_sha?: string | null }): KubeObject {
  const labels = { [LABEL.managedBy]: MANAGER, [LABEL.rental]: build.rental_id, [BUILD_LABEL]: build.id, [LABEL.component]: 'build' };
  const small = { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi', 'ephemeral-storage': `${b.diskGib}Gi` } };
  const locked = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName(build.id), namespace: b.namespace, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: b.timeoutSeconds,
      ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          ...(b.runtimeClass ? { runtimeClassName: b.runtimeClass } : {}),
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
          initContainers: build.source_image ? [
            networkGate(b.gateImage),
            {
              name: 'fetch',
              image: b.skopeoImage,
              command: ['sh', '-c', FETCH],
              env: [{ name: 'IMAGE', value: build.source_image }, { name: 'REGISTRIES_CONFIG', value: registriesConfig(b) }, { name: 'MAX_BYTES', value: String(MAX_IMAGE) }, { name: 'HOME', value: '/tmp' }],
              resources: small,
              securityContext: locked,
              volumeMounts: [{ name: 'out', mountPath: '/out' }, { name: 'tmp', mountPath: '/tmp' }],
            },
          ] : [
            networkGate(b.gateImage),
            {
              name: 'clone',
              image: b.gitImage,
              command: ['sh', '-c', CLONE],
              env: [
                { name: 'GIT_URL', value: build.git_url },
                { name: 'GIT_REF', value: build.git_ref ?? 'HEAD' },
                { name: 'GIT_COMMIT', value: build.commit_sha ?? '' },
                { name: 'ROOT_DIR', value: build.root_dir ?? '' },
                { name: 'BUILDKIT_CONFIG', value: buildkitConfig(b) },
                { name: 'GIT_TERMINAL_PROMPT', value: '0' },
                { name: 'GIT_ALLOW_PROTOCOL', value: 'https' },
                { name: 'HOME', value: '/tmp' },
              ],
              resources: small,
              securityContext: locked,
              volumeMounts: [{ name: 'src', mountPath: '/src' }, { name: 'tmp', mountPath: '/tmp' }],
            },
            {
              name: 'detect',
              image: b.nodeImage,
              command: ['node', '--input-type=module', '-e', DETECT],
              env: [{ name: 'DETECT_SOURCE', value: '/src/repo' }, { name: 'DETECT_OUT', value: '/src/plan' }, { name: 'DETECT_RESULT', value: '/dev/termination-log' }],
              resources: small,
              securityContext: locked,
              volumeMounts: [{ name: 'src', mountPath: '/src' }],
            },
            {
              name: 'build',
              image: b.buildkitImage,
              command: ['sh', '-c', BUILD],
              env: [
                { name: 'BUILDKITD_FLAGS', value: '--oci-worker-no-process-sandbox --config=/src/plan/buildkitd.toml' },
                { name: 'PACKAGE_ARGS', value: b.cacheHost ? packageArgs(b.cacheHost).join(' ') : '' },
                { name: 'CACHE_CHECK', value: b.cacheHost ? `http://${b.cacheHost}:8080/healthz` : '' },
              ],
              resources: {
                requests: { cpu: `${Math.round(b.cpuMillicores / 4)}m`, memory: `${Math.round(b.memoryMib / 2)}Mi` },
                limits: { cpu: `${b.cpuMillicores}m`, memory: `${b.memoryMib}Mi`, 'ephemeral-storage': `${b.diskGib}Gi` },
              },
              // Rootless BuildKit makes a user namespace: newuidmap needs these two capabilities and the unconfined profiles.
              // It is not privileged and never root on the node.
              securityContext: {
                allowPrivilegeEscalation: true,
                capabilities: { drop: ['ALL'], add: ['SETUID', 'SETGID'] },
                seccompProfile: { type: 'Unconfined' },
                appArmorProfile: { type: 'Unconfined' },
              },
              volumeMounts: [{ name: 'src', mountPath: '/src', readOnly: true }, { name: 'out', mountPath: '/out' }, { name: 'buildkit', mountPath: '/home/user/.local/share/buildkit' }],
            },
          ],
          containers: [{
            name: 'push',
            image: b.skopeoImage,
            command: ['skopeo'],
            args: [
              'copy', '--tmpdir=/tmp', '--authfile=/auth/config.json', ...(reg.insecure ? ['--dest-tls-verify=false'] : []), '--digestfile=/dev/termination-log',
              build.source_image ? 'dir:/out/image' : 'oci-archive:/out/image.tar', `docker://${reg.pushHost}/${repository(build.rental_id)}:${build.id}`,
            ],
            env: [{ name: 'HOME', value: '/tmp' }],
            resources: small,
            securityContext: locked,
            volumeMounts: [{ name: 'out', mountPath: '/out', readOnly: true }, { name: 'tmp', mountPath: '/tmp' }, { name: 'auth', mountPath: '/auth', readOnly: true }],
          }],
          volumes: [
            { name: 'src', emptyDir: { sizeLimit: '1Gi' } },
            { name: 'out', emptyDir: { sizeLimit: `${Math.ceil(b.diskGib / 2)}Gi` } },
            { name: 'buildkit', emptyDir: { sizeLimit: `${b.diskGib}Gi` } },
            { name: 'tmp', emptyDir: { sizeLimit: `${Math.ceil(b.diskGib / 2)}Gi` } },
            { name: 'auth', secret: { secretName: PUSH_SECRET, items: [{ key: '.dockerconfigjson', path: 'config.json' }] } },
          ],
        },
      },
    },
  };
}

interface Terminated { exitCode: number; reason?: string; message?: string }
interface PodObj extends KubeObject {
  status?: { reason?: string; initContainerStatuses?: ContainerStatus[]; containerStatuses?: ContainerStatus[] };
}
interface ContainerStatus { name: string; state?: { terminated?: Terminated; waiting?: { reason?: string } } }
interface JobObj extends KubeObject {
  status?: { conditions?: { type: string; status: string; reason?: string }[] };
}

export class Builds {
  constructor(private kube: Kube, private store: Store, private b: BuildSettings, private reg: RegistrySettings) {}

  private jobPath(id: string): string {
    return pathFor('batch/v1', 'Job', this.b.namespace, jobName(id));
  }

  private async pod(id: string): Promise<PodObj | undefined> {
    return (await this.kube.list<PodObj>(pathFor('v1', 'Pod', this.b.namespace), `${BUILD_LABEL}=${id}`))[0];
  }

  removeJob(id: string): Promise<void> {
    return this.kube.delete(this.jobPath(id));
  }

  /** Output of the containers in order. */
  async log(id: string): Promise<string> {
    const pod = await this.pod(id);
    if (!pod) return '';
    let out = '';
    for (const c of ['clone', 'detect', 'fetch', 'build', 'push']) {
      const text = await this.kube.text(`${pathFor('v1', 'Pod', this.b.namespace, pod.metadata.name)}/log?container=${c}&tailLines=5000&limitBytes=${LOG_LIMIT}`);
      if (text) out += `--- ${c}\n${text.trimEnd()}\n`;
    }
    return out.slice(-LOG_LIMIT);
  }

  /** One controller pass: finish running builds, then start queued ones while slots are free. */
  async step(rentals: Rentals, onError: (e: unknown, buildId: string) => void): Promise<void> {
    let running = 0;
    const queued: Build[] = [];
    for (const build of await this.store.openBuilds()) {
      if (build.state === 'queued') queued.push(build);
      else {
        try {
          if (!(await this.finish(build, rentals))) {
            running++;
            await this.noteStep(build);
          }
        } catch (e) {
          running++;
          onError(e, build.id);
        }
      }
    }
    for (const build of queued) {
      if (running >= this.b.maxConcurrent) break;
      try {
        // Job first: if the update is lost, the next pass creates the same Job again, which is a no-op.
        await this.kube.create(buildJob(this.b, this.reg, build));
        if (await this.store.startBuild(build.id)) running++;
        else await this.removeJob(build.id);
      } catch (e) {
        onError(e, build.id);
      }
    }
  }

  /** For the page that shows how far it is. */
  private async noteStep(build: Build): Promise<void> {
    if (build.step === 'building') return;
    const fetched = (await this.pod(build.id))?.status?.initContainerStatuses?.some((s) => (s.name === 'clone' || s.name === 'fetch') && s.state?.terminated?.exitCode === 0);
    const step = fetched ? 'building' : 'downloading';
    if (step !== build.step) await this.store.setBuildStep(build.id, step);
  }

  /** true when the build is over. */
  private async finish(build: Build, rentals: Rentals): Promise<boolean> {
    const job = await this.kube.get<JobObj>(this.jobPath(build.id));
    if (!job) {
      await this.store.finishBuild(build.id, { state: 'failed', message: 'The build was interrupted. Deploy again to retry.', log: '', transient: true });
      return true;
    }
    const ended = job.status?.conditions?.find((c) => (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True');
    if (!ended) return false;
    const pod = await this.pod(build.id);
    const statuses = [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])];
    const done = (name: string): Terminated | undefined => statuses.find((s) => s.name === name)?.state?.terminated;
    const log = await this.log(build.id);
    const digest = done('push')?.message?.trim() ?? '';
    const commit = done('clone')?.message?.trim() ?? '';
    const stack = done('detect')?.exitCode === 0 ? done('detect')?.message?.trim() : undefined;
    if (stack && STACK.test(stack)) await this.store.setBuildStack(build.id, stack);
    if (ended.type === 'Complete' && DIGEST.test(digest)) {
      const image = `${this.reg.pullHost}/${repository(build.rental_id)}@${digest}`;
      await rentals.deployBuild(build, { image, commit: COMMIT.test(commit) ? commit : undefined, log });
    } else {
      await this.store.finishBuild(build.id, { state: 'failed', message: failure(ended.reason, pod, done, !!build.source_image), log, transient: !ownFault(ended.reason, pod, done, !!build.commit_sha), ...(COMMIT.test(commit) ? { commit } : {}) });
    }
    await this.removeJob(build.id);
    return true;
  }
}

/** Whether the same commit would fail again. Not when our side was the reason, or when an automatic build could not fetch a commit that was there a minute before. */
function ownFault(reason: string | undefined, pod: PodObj | undefined, done: (name: string) => Terminated | undefined, knownCommit: boolean): boolean {
  if (reason === 'DeadlineExceeded' || pod?.status?.reason === 'Evicted') return true;
  const clone = done('clone');
  if (clone && clone.exitCode !== 0) return clone.exitCode === 3 || !knownCommit;
  return ['detect', 'fetch', 'build'].some((n) => !!done(n)?.exitCode);
}

function failure(reason: string | undefined, pod: PodObj | undefined, done: (name: string) => Terminated | undefined, ready: boolean): string {
  // Nothing of the student's has run yet: the machine is too busy, or its network rules do not work.
  if (done('network-gate')?.exitCode) return 'The build could not start. Deploy again to retry.';
  if (ready) {
    const fetched = done('fetch');
    if (pod?.status?.reason === 'Evicted' || fetched?.exitCode === TOO_LARGE) return 'The image is larger than 2 GB, which is the limit. Use a smaller variant, for example one that ends in "-slim" or "-alpine".';
    if (reason === 'DeadlineExceeded') return 'The image took too long to download and was stopped. Try again, or use a smaller one.';
    if (fetched && fetched.exitCode !== 0) return 'The image could not be downloaded. Check its address and version, that it is public, and that it exists for linux/amd64.';
    return 'The image could not be stored. Deploy again to retry.';
  }
  if (reason === 'DeadlineExceeded') return 'The build took too long and was stopped.';
  if (pod?.status?.reason === 'Evicted') return 'The build used too much disk space.';
  const clone = done('clone');
  if (clone?.exitCode === 3) return 'The app folder does not exist in the repository.';
  if (clone && clone.exitCode !== 0) return 'The repository or branch could not be downloaded. Check the address and that it is public.';
  const detect = done('detect');
  if (detect?.exitCode === 3) return detect.message?.trim() || 'It is not clear how to build this repository. Check the build log.';
  if (detect && detect.exitCode !== 0) return 'The repository could not be read. Check the build log.';
  const build = done('build');
  if (build?.reason === 'OOMKilled') return 'The build ran out of memory.';
  if (build && build.exitCode !== 0) return 'The app did not build. Check the build log.';
  return 'The built image could not be stored. Deploy again to retry.';
}
