# Crispr hosting

Students paste the address of a Git repository, and their web app runs at `<app>.<your domain>`: built from source, in a sandbox of its own, on one server.

This is the backend: an HTTP API in front of [k3s](https://k3s.io) (a small Kubernetes). It has no user interface. The portal where people click, `rental-service`, is a separate project; in this repository it is called "the core".

```mermaid
flowchart LR
  P["rental-service<br/>(the portal)"] -- "HTTPS, signed token" --> B
  V["visitors"] -- "app.example.org" --> T
  subgraph M["one machine: Debian, k3s, gVisor"]
    B["this backend"] -- "one job per build" --> J["build in a sandbox<br/>(rootless BuildKit)"]
    J -- "image" --> R[("registry")]
    B -- "creates" --> A
    R --> A
    T["Traefik"] --> A
    subgraph A["one namespace per app"]
      direction TB
      W["the app<br/>in gVisor"] --- D[("its volume<br/>with a hard limit")]
    end
  end
  G["public Git repository"] --> J
```

- **No Dockerfile needed** for common Node.js, Python, Go, Java and PHP projects and plain websites.
- **Student code is treated as hostile**, while it is built and while it runs: gVisor sandbox, no root, read-only system, no way to private networks or to other apps, limits on CPU, memory, processes, disk and builds.
- **Sites sleep** when nobody visits them for 3 hours and wake at the next visit, so a small server can hold many. An open connection, such as a game over a WebSocket, keeps a site awake. Background work, such as timers and bots, stops while a site sleeps.
- Logs, environment variables, an optional PostgreSQL database per app, usage numbers for billing, exports, backup and restore.

## Try it on a laptop

The tests that need no cluster. You need Node 22 and Podman (or Docker, with `CONTAINER_ENGINE=docker`):

```sh
npm ci
dev/test-pg.sh          # a throwaway PostgreSQL in memory; "dev/test-pg.sh stop" removes it
npm test
```

The whole thing, in a virtual machine that is installed by the lines of [`RUNBOOK.txt`](RUNBOOK.txt). You need Linux with KVM, qemu, genisoimage, kubectl, jq, 10 GB of disk and 6 GB of free memory:

```sh
dev/vm-up.sh
(set -a; . dev/.secrets/backend.env; E2E=1 npm run test:cluster)     # builds real projects from GitHub, runs them and attacks them
dev/vm-down.sh
```

## How it works

One Kubernetes namespace per rental (`rental-<rental_id>`), built from `src/template.ts`:

| Object | Purpose |
| --- | --- |
| Namespace | Pod Security `restricted` (pinned version); the rental record is stored as an annotation (what should run; history is in the database) |
| ResourceQuota, LimitRange | CPU, memory, storage, pods, ephemeral storage from the plan; no NodePort, LoadBalancer or second Deployment; room for one export pod |
| NetworkPolicy | default deny; in: the ingress controller only; out: cluster DNS and ports 80 and 443 of the public internet (private, metadata and `EGRESS_DENY_CIDRS` excluded) |
| Deployment | one replica (0 when suspended or not built yet), sandbox RuntimeClass, non-root, no capabilities, read-only root, no API token, bandwidth cap |
| Service, Ingress | ClusterIP behind Traefik, TLS from the wildcard certificate |
| PVC `data` | the plan's volume at `/data`, kept when suspended |
| Secret `app-db` | connection to the app's own PostgreSQL database, when the plan has one |
| Secret `app-env` | the app's environment variables (never in annotations or logs) |

App names are claimed atomically (a ConfigMap per name in `hosting-system`), so two rentals never share a host.

| Part | Where | What it does |
| --- | --- | --- |
| Builder | `src/builds.ts`, `deploy/builds.yaml` | One Job per build: clone, find or write the Dockerfile, rootless BuildKit, push. Student code never sees the registry login. Deployed by digest |
| Ready images | `src/builds.ts` | An `image` instead of a repository: fetched in the same sandbox, at most 2 GB unpacked, and copied into our registry. Only public registries, never our own. The app keeps its copy when the public image changes |
| Cache | `deploy/cache.yaml` | nginx with at most 16 GB: base images from Docker Hub, packages of npm, pip and Go. Only builds reach it, and they cannot put anything into it. Without it they use the internet |
| Detector | `src/detector.js` | Writes a Dockerfile for repositories without one. Runs inside the build pod and only reads student files |
| Network gate | `networkGate` in `src/template.ts` | First step of every app, build and export pod: waits until the network policy is active, because k3s applies it a moment after the pod starts |
| Automatic updates | `src/updates.ts` | Asks each repository about every 5 minutes for the newest commit of the branch (`git ls-remote`, up to 60 apps in one job of the build sandbox), because GitHub cannot reach a server on a campus network. A commit that has been the newest for a minute is built. A commit that failed is not tried again. A stopped app is not asked; a sleeping one is built but not woken |
| New version | `Rentals.finishUpdate` | Starts beside the running one, which goes only when the new one has answered for 10 seconds. If it crashes or does not answer within 5 minutes, the old one stays |
| Registry | `src/registry.ts`, `deploy/registry.yaml` | Zot. The builder pushes, nodes pull, the backend deletes. The last 3 images per app are kept |
| Student databases | `src/student-db.ts`, `deploy/student-db.yaml` | One database and role per rental. Over its size: read-only; over twice its size: blocked |
| Last copy | `src/exports.ts` | `/data`, a database dump and a note with the git address and commit as `.tar.zst`, at most 2 GB, without `node_modules` and the like. Sent through the backend to the `exports` bucket with a one-time token; deleted after 7 days |
| Start from a copy | `src/restores.ts` | `restore_from`: a new app gets the files and the database of a last copy before it starts for the first time. The environment variables are not in a copy |
| Capacity | `src/capacity.ts` | How full the server is, counted by what the plans promise: `busy` from 80 %, `full` from 95 % |
| Usage | `src/usage.ts`, `src/store.ts` | Kubelet counters every 5 minutes, kept 90 days |
| Volumes | `deploy/storage.yaml` | A folder with an XFS project quota on the second disk, so no app can use more than its plan |
| Sleep | `src/activity.ts`, `Rentals.sleep` | Reads the ingress controller's request counters, and its open connections to each app from a small helper in its pod (`deploy/traefik.yaml`). An app without a visit or an open connection for `IDLE_SLEEP_MINUTES` gets no pod and no route. 180 minutes in `deploy/settings.env.example`. Without reliable numbers nothing sleeps |
| Waker | `src/waker.ts` | Answers for every student address that cannot answer itself (asleep, being built, starting, stopped, broken, unknown) with a page that reloads by itself. A visit starts a sleeping app |
| Controller | `src/controller.ts` | Every 5 seconds: builds, exports, state events, run time limits, sleep, repair, abuse detection (reports only), clean-up |
| Events | `src/outbox.ts` | `rental.state_changed` through an outbox to RabbitMQ. It only checks that the exchange exists and creates nothing on the broker |

Every image we run or build on is fixed by digest. The one list is [`images.conf`](images.conf); `dev/images.sh update` writes it into all files.

`deploy/` also holds the backend's least-privilege RBAC and the admission policies. Even with the backend's credentials nothing can be written
outside `rental-*` namespaces it created (plus build jobs), pod security cannot be weakened, and student pods must use the sandbox runtime.

## The API

For the core only: `https://<machine>:30443`, reachable only from `CORE_CIDR`. Port 8080 answers only inside the cluster's own namespace.

Every call needs a bearer token of the platform's OpenID Connect provider: audience `urn:crisper:rental`, scope `rental:backend`, client in `ALLOWED_CLIENTS`. Errors are `application/problem+json` with a `code`; the text is written so that a student can read it.

| | |
| --- | --- |
| `PUT /v1/rentals/{id}` | create or update: `owner_sub`, `plan`, `spec` = `{app, git_url, git_ref?, root_dir?, port?, env?, exposure?, auto_update?}` (or `image` instead of `git_url`), and for a new app `restore_from`: the `export_id` of a last copy of the same owner. `exposure`: `campus` (default) or `public`, which is locked: 409 `exposure_locked` |
| `GET /v1/capabilities` | `{public_exposure, reason}`: whether `public` is accepted |
| `GET /v1/capacity` | `{state: normal, busy or full, used, total}`: memory in MiB, promised to awake apps and available for apps |
| `GET .../usage` | `{state: running or paused, cpu_percent, memory_percent}`: now, in percent of the plan; `null` while there are no numbers |
| `PUT .../auto-update` | `{enabled}`: build every new commit of the branch by itself |
| `GET /v1/rentals/{id}`, `DELETE` | state, address and `update` `{auto, phase, running_commit, updated_at, checked_at, failed}` (`phase`: `downloading`, `building`, `starting` or `null`; `failed`: `{commit, reason}` or `null`); remove everything. A finished last copy stays its 7 days; `DELETE ...?permanent=true` removes it too |
| `POST .../suspend`, `.../resume`, `.../restart` | |
| `PATCH .../env` | `{set: {NAME: "value"}, unset: ["NAME"]}` |
| `GET .../logs?since=&tail=` | app output as text |
| `GET .../builds`, `.../builds/{id}/log` | |
| `POST .../builds` | deploy again (20 builds a day per app, then 429): build the newest commit, or fetch the image again; the running version stays until the new one answers |
| `POST .../export`, `GET .../exports/{id}` | start an export; see when it is ready |
| `GET /v1/usage?since=` | totals per rental; pass the returned `until` as the next `since` |

The states of an app: `pending`, `running`, `suspended`, `failed`, `deleted`. Each change is also sent as the event `rental.state_changed` ([schema](test/schemas/rental.state_changed.schema.json)).

## What a student's repository needs

A public https repository. Without a `Dockerfile` these are recognised (in the top folder, or in the folder given as `root_dir`):

| Found | Runs as |
| --- | --- |
| `index.html` (also in `public/`, `docs/`, `dist/` ...) | static website |
| `package.json` | Vite, React, Vue, Angular, Astro and other builds as a website; Next.js, Nuxt, SvelteKit (adapter-node), Remix as a server; else the `start` script |
| `requirements.txt`, `pyproject.toml`, `Pipfile`, `manage.py` or `*.py` | Django, Flask, FastAPI, Dash, Streamlit, Gradio, else `main.py` or `app.py` |
| `go.mod`, `pom.xml`, `gradlew` | the compiled program |
| `index.php` (also in `public/`) | Apache with PHP |

A `Procfile` with a `web:` line sets the start command. A `Dockerfile` wins over everything; the build log shows the one that was generated, to copy
and change. Versions follow `.nvmrc`, `engines`, `.python-version`, `requires-python` and the like.

Apps and builds reach the internet only on ports 80 and 443. A database elsewhere on another port (5432, 3306, 27017 ...) and mail servers do not work: use the
database of the plan, and a mail service with an HTTPS API.

**A ready image** instead of a repository: from a public registry, for linux/amd64, at most 2 GB unpacked, running without administrator rights.

**WebSocket** works, also for hours without a word. But a connection ends when a new version takes over, when the app is restarted and when the server is maintained, and a
sleeping app answers the first attempt with 503 and `Retry-After`. So a game client must connect again by itself: after a close or an error wait 2 seconds, then try again.
Send a small message at least every 30 minutes too: this server cuts no quiet connection, but a proxy or a network on the way may.

**Updates**: for some seconds the old and the new version run at the same time, with the same `/data` and the same database. An app that locks a file in `/data` for itself alone cannot be
updated that way: the new version does not start and the old one stays. Stop such an app, update it and start it again.

**Cookies**: other students' sites share the domain. Give a login cookie a name that starts with `__Host-` (with `Secure` and `Path=/`), so that no other site can set it.

**Faster builds** with your own Dockerfile: put `ARG npm_config_registry`, `ARG PIP_INDEX_URL PIP_TRUSTED_HOST` or `ARG GOPROXY` after `FROM`, and packages come from the
cache of the platform. Elsewhere these lines change nothing.

The app must listen on 0.0.0.0 and the port in `PORT` (8080), run as any user (it gets uid 10001) and write only to `/tmp` and `/data`. With a
database, `DATABASE_URL` is set. Environment variables exist at run time, not during the build. `templates/static-site` is an example with its own
Dockerfile.

## Tests

| | |
| --- | --- |
| `npm test` | the logic, with a real PostgreSQL and a stand-in for Kubernetes |
| `dev/test-mq.sh && npm run test:broker` | the sender of events against a real RabbitMQ, with a user that may create nothing |
| `dev/get-apiserver.sh && npm run test:apiserver` | manifests, permissions and admission policies on a real Kubernetes API server |
| `npm run test:stacks` | builds and runs a sample of every kind of project; Podman, internet, about 10 GB of images |
| `PORTAL_DIR=<folder of rental-service> npm run test:portal` | the portal's own client code against this API; skipped without that folder |
| `npm run test:cluster` | isolation: tries to break out of an app and of a build. After `dev/vm-up.sh`, or after `dev/k3d-up.sh` (lighter, but without the sandbox and volume sizes) |
| `dev/rehearse.sh` | the bad days, in the virtual machine: lost server and restore, reboot, a broken release, new passwords |

A pull request runs the short ones. `cluster` in GitHub Actions runs the long ones and is started by hand.

## What is not done

- The isolation suite and the rehearsal of the bad days are green in the virtual machine. That is not your network: run `deploy/test-isolation.sh` on your own server before you let anybody in.
- It has run for a first few sites, not yet for many users.
- A site cannot be opened to the internet from here. `exposure: public` is only a mark, and it is locked by default.
- In the sandbox, static sites, Flask, Node.js and Go have been built. The other kinds were built only outside it (`test:stacks`).
- One machine, no cluster. When it is down, all apps are down.
- Packages for Java, PHP, pnpm and newer Yarn are not in the build cache, and Dockerfiles of students use it for packages only with an `ARG` line.
- Upload of a zip file instead of a Git address is an idea, not code. Private repositories are not supported.
- Visitors of a student's app cannot sign in with the platform's account.

## Measured

In that virtual machine (Debian 13, a processor without AVX2, everything in gVisor):

| | |
| --- | --- |
| Memory of an idle app, sandbox included | static site 35 MiB, Express 45 MiB, Flask 78 MiB |
| Waking a sleeping app | 9 to 11 s from the first visit to the page (Go app) |
| Building the same project again with the packages in the cache (in k3d on a laptop) | Flask 26 s instead of 58, Express 28 s instead of 48 |
| A WebSocket or an event stream without a single byte | still open after 45 minutes (then the test ended) |
| New version on a server with room for both | no failed request (asked about 4 times a second, in k3d) |
| The same without room, or after a restart | a pause of a few seconds, with a page that says so |
| 600 sites that exist but do not run (in k3d) | k3s uses about 1.1 GiB of memory; one pass of the controller over all of them takes 6 s |
| Empty installation | about 1.6 GiB of memory with k3s and all our services |

The scheduler counts what a plan allows, not what an app uses. In a VM of 24 GiB, about 20 GiB are left for apps: about 40 awake apps of 512 MiB, or 160 of 128 MiB. A waking app
beyond that waits and says so. Pods: 250. Good to know: in gVisor an app that starts several hundred processes is ended as a whole; plans allow far fewer.

## Run it on a server

[`RUNBOOK.txt`](RUNBOOK.txt): install, update, go back, back up, restore, change passwords, what happens at each limit. Settings: [`deploy/settings.env.example`](deploy/settings.env.example); all others with their defaults: `src/config.ts`.

Builds are closed (`BUILDS_ENABLED=0`) after an installation. Open them only when `deploy/test-isolation.sh` has passed on your own machine. How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR. Students of the club wanted to show their web projects to others without paying for a server or learning to run one; the club wanted to offer that without trusting every line of their code.

## Licence

[MIT](LICENSE). The name CRISPR belongs to the club; see [NOTICE](NOTICE).
