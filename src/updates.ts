import { createHash } from 'node:crypto';
import type { BuildSettings } from './config.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Spec } from './model.js';
import type { Rentals } from './rentals.js';
import type { Store, UpdateCheck } from './store.js';
import { LABEL, MANAGER, type RentalRecord, networkGate } from './template.js';

const JOB = 'build-check';
const BATCH = 60;
const PAUSE_MS = 30_000;
const HOUR = 3_600_000;
/** One missed answer is no news. */
const ERRORS_TO_TELL = 3;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const UNREACHABLE = 'The repository cannot be reached. Check that its address is right and that it is public. The running version stays online.';
const NO_BRANCH = 'The branch does not exist in the repository any more. The running version stays online.';

/**
 * Asks many repositories for their newest commit. REPOS: one line "<key> <address> <branch>" each. Prints "<key> <commit>", or "tag", "none" or "error" instead
 * of the commit. Each answer is limited in time, memory and size, so a hostile server cannot keep the others from being asked.
 */
export const CHECK = `cd /tmp
ask() {
  (ulimit -v 300000; ulimit -f 100; exec timeout 20 git ls-remote "$2" $4 > "/tmp/answer-$1" 2>/dev/null) || { echo "$1 error"; return; }
  found=none
  while read -r sha name; do
    case "$name" in "$3") found=$sha; break;; refs/tags/*) found=tag;; esac
  done < "/tmp/answer-$1"
  echo "$1 $found"
}
printf '%s\\n' "$REPOS" | {
  n=0
  while read -r key url ref; do
    if [ "$ref" = HEAD ]; then ask "$key" "$url" HEAD HEAD & else ask "$key" "$url" "refs/heads/$ref" "refs/heads/$ref refs/tags/$ref" & fi
    n=$((n + 1)); [ $((n % 10)) -ne 0 ] || wait
  done
  wait
}`;

/** Changes with the repository and the branch, so that an answer for an older setting is not used. */
export const sourceKey = (s: Spec): string => createHash('sha256').update(`${s.git_url}\n${s.git_ref ?? 'HEAD'}`).digest('hex').slice(0, 12);

/** A stopped app is not asked, nor one that is fixed to a commit. */
const asks = (r: RentalRecord): boolean => !!r.spec.auto_update && !!r.spec.git_url && !r.spec.image && r.desired === 'running' && !r.restoring && !COMMIT.test(r.spec.git_ref ?? '');

export function checkJob(b: BuildSettings, repos: RentalRecord[]): KubeObject {
  const labels = { [LABEL.managedBy]: MANAGER, [LABEL.component]: 'build' };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: JOB, namespace: b.namespace, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 240,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          ...(b.runtimeClass ? { runtimeClassName: b.runtimeClass } : {}),
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
          initContainers: [networkGate(b.gateImage)],
          containers: [{
            name: 'check',
            image: b.gitImage,
            command: ['sh', '-c', CHECK],
            env: [
              { name: 'REPOS', value: repos.map((r) => `${r.rental_id}:${sourceKey(r.spec)} ${r.spec.git_url} ${r.spec.git_ref ?? 'HEAD'}`).join('\n') },
              { name: 'GIT_TERMINAL_PROMPT', value: '0' }, { name: 'GIT_ALLOW_PROTOCOL', value: 'https' }, { name: 'HOME', value: '/tmp' },
            ],
            resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '1', memory: '512Mi', 'ephemeral-storage': '64Mi' } },
            securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
            volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
          }],
          volumes: [{ name: 'tmp', emptyDir: { sizeLimit: '32Mi' } }],
        },
      },
    },
  };
}

/**
 * Automatic updates. GitHub cannot reach a server that is only on a campus network, so this side asks: every app about every 5 minutes, many in one job, in the
 * same sandbox as a build. A new commit is built when it has been the newest for a minute; Rentals.autoBuild decides whether.
 */
export class Updates {
  private started = 0;
  constructor(private kube: Kube, private store: Store, private b: BuildSettings, private o: { everyMs: number; settleMs: number }, private random: () => number = Math.random) {}

  async step(all: RentalRecord[], rentals: Rentals, now: number, onError: (e: unknown, rentalId?: string) => void): Promise<void> {
    const apps = all.filter(asks);
    const rows = new Map((await this.store.updateChecks()).map((c) => [c.rental_id, c]));
    for (const r of apps) {
      const source = sourceKey(r.spec);
      if (rows.get(r.rental_id)?.source === source) continue;
      // Spread over the whole time from the start.
      rows.set(r.rental_id, await this.store.newUpdateCheck(r.rental_id, source, new Date(now + this.random() * this.o.everyMs)));
    }
    const due = apps.filter((r) => rows.get(r.rental_id)!.next_at.getTime() <= now);
    const at = pathFor('batch/v1', 'Job', this.b.namespace, JOB);
    const job = await this.kube.get<KubeObject & { status?: { conditions?: { type: string; status: string }[] } }>(at);
    if (job) {
      if (!job.status?.conditions?.some((c) => (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True')) return;
      const answers = await this.answers();
      await this.kube.delete(at);
      if (!answers.size) onError(new Error('the job that asks the repositories gave no answer'));
      // Nobody can be reached: that is our own line, and no reason to tell anybody that a repository is gone.
      const offline = answers.size >= 5 && [...answers.values()].every((a) => a === 'error');
      for (const r of apps) {
        const c = rows.get(r.rental_id)!;
        const answer = answers.get(`${r.rental_id}:${c.source}`);
        try {
          if (answer && !offline) await this.store.saveUpdateCheck(await this.apply(c, answer, rentals, now));
          // Not answered, for whatever reason: later, and in other company.
          else if (due.includes(r)) await this.store.saveUpdateCheck({ ...c, next_at: new Date(now + this.random() * this.o.everyMs) });
        } catch (e) {
          onError(e, r.rental_id);
        }
      }
      return;
    }
    if (!due.length || now - this.started < PAUSE_MS) return;
    this.started = now;
    due.sort((a, b) => rows.get(a.rental_id)!.next_at.getTime() - rows.get(b.rental_id)!.next_at.getTime());
    await this.kube.create(checkJob(this.b, due.slice(0, BATCH)));
  }

  private async answers(): Promise<Map<string, string>> {
    const pods = pathFor('v1', 'Pod', this.b.namespace);
    const out = new Map<string, string>();
    for (const pod of await this.kube.list(pods, `batch.kubernetes.io/job-name=${JOB}`)) {
      const text = (await this.kube.text(`${pods}/${pod.metadata.name}/log?container=check&limitBytes=65536`)) ?? '';
      for (const line of text.split('\n')) {
        const [key, answer = ''] = line.split(' ');
        if (key && (COMMIT.test(answer) || ['tag', 'none', 'error'].includes(answer))) out.set(key, answer);
      }
    }
    return out;
  }

  private async apply(c: UpdateCheck, answer: string, rentals: Rentals, now: number): Promise<UpdateCheck> {
    const inMs = (ms: number): Date => new Date(now + ms);
    const checked = { ...c, checked_at: new Date(now), errors: 0, problem: null, problem_commit: null };
    if (answer === 'tag') return { ...checked, next_at: inMs(HOUR) };
    if (answer === 'error' || answer === 'none') {
      const errors = c.errors + 1;
      const tell = answer === 'none' || errors >= ERRORS_TO_TELL;
      return { ...checked, errors, problem: tell ? (answer === 'none' ? NO_BRANCH : UNREACHABLE) : c.problem, problem_commit: null, next_at: inMs(Math.min(HOUR, this.o.everyMs * 2 ** Math.min(errors - 1, 10))) };
    }
    // Two pushes shortly after each other become one build.
    if (answer !== c.seen_commit) return { ...checked, seen_commit: answer, seen_at: new Date(now), next_at: inMs(this.o.settleMs) };
    if (now - c.seen_at!.getTime() < this.o.settleMs) return { ...checked, next_at: inMs(this.o.settleMs) };
    const r = await rentals.autoBuild(c.rental_id, c.source, answer);
    if (r.busy) return { ...checked, next_at: inMs(this.o.settleMs) };
    return { ...checked, problem: r.limit ?? null, problem_commit: r.limit ? answer : null, next_at: inMs(this.o.everyMs * (0.9 + 0.2 * this.random())) };
  }
}
