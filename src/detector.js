// @ts-check
/**
 * Works out how to build a repository that has no Dockerfile, and writes one. This text runs as it is inside the build pod
 * (`node -e`, see builds.ts), so it uses nothing but Node itself. It only READS the student's files; everything it writes goes to the plan
 * folder. What a generated Dockerfile runs is still student code and stays in the sandboxed build container.
 * Kubernetes rewrites a dollar sign followed by "(" or by another dollar sign in commands: never write those here (tested).
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{ stack: string, dockerfile: string, ignore: string, notes: string[] }} Plan
 * @typedef {{ dir: string, notes: string[], procfile: string | undefined }} Ctx
 */

/** Shown to the student as it is. */
export class CannotBuild extends Error {}

const NODE_VERSIONS = [24, 22, 26, 20]; // the first one that fits wins
const PYTHON_VERSIONS = ['3.13', '3.12', '3.14', '3.11', '3.10'];
const JAVA_VERSIONS = [21, 25];
const MAX_FILE = 5 * 1024 * 1024;
const HELP = 'Add a Dockerfile to the top folder to build anything else.';

/** Text of a regular file inside the repository. undefined: missing, too large, or a link that leaves the repository. @param {string} dir @param {string} name */
function read(dir, name) {
  try {
    const real = fs.realpathSync(path.join(dir, name));
    const root = fs.realpathSync(dir);
    if (!real.startsWith(root + path.sep)) return undefined;
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_FILE) return undefined;
    const b = fs.readFileSync(real);
    // "pip freeze > requirements.txt" in Windows PowerShell writes UTF-16.
    if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
    return b.toString('utf8').replace(/^﻿/, '');
  } catch {
    return undefined;
  }
}
/** @param {string} dir @param {string} name */
const has = (dir, name) => read(dir, name) !== undefined;
/** @param {string} dir */
function list(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}
/** @param {string} dir */
const folders = (dir) => list(dir).filter((e) => e.isDirectory() && !/^(node_modules|venv|env|vendor|target|__pycache__)$/.test(e.name)).map((e) => e.name);

/** Does the major version fit an npm range such as ">=18 <23", "^20.1 || 22.x"? Unknown syntax fits. @param {string} range @param {number} major */
export function fits(range, major) {
  return range.split('||').some((part) => {
    const span = /^\s*v?(\d+)[\d.x*]*\s+-\s+v?(\d+)/.exec(part);
    if (span) return major >= Number(span[1]) && major <= Number(span[2]);
    return [...part.matchAll(/(>=|<=|>|<|\^|~|=)?\s*v?(\d+)((?:\.[\dx*]+)*)/g)].every(([, op, m, rest]) => {
      const n = Number(m);
      if (op === '>=') return major >= n;
      if (op === '>') return /[1-9]/.test(rest ?? '') || !rest ? major >= n + (rest ? 0 : 1) : major >= n;
      if (op === '<=') return major <= n;
      if (op === '<') return /[1-9]/.test(rest ?? '') ? major <= n : major < n;
      return major === n;
    });
  });
}

/** One shell command as the container's start command. @param {string} command */
const cmd = (command) => `CMD ${JSON.stringify(['sh', '-c', command])}`;
/** A file written by the Dockerfile itself. @param {string} target @param {string} text */
const file = (target, text) => `COPY <<'CRISPR_EOF' ${target}\n${text.trimEnd()}\nCRISPR_EOF`;
const USER = '# The platform runs every app as this user, with a read-only file system except /tmp and /data.\nUSER 10001';
/** @param {string[]} packages */
const apt = (packages) => (packages.length ? [`RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(' ')} && rm -rf /var/lib/apt/lists/*`] : []);

/** The platform fills these in with its own cache of the packages; anywhere else they stay unset and change nothing. @param {string} names */
const cache = (names) => `ARG ${names}`;

/** @param {string} notFound */
const nginxConf = (notFound) => `worker_processes 1;
pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 512; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  access_log /dev/stdout;
  client_body_temp_path /tmp/client;
  proxy_temp_path /tmp/proxy;
  fastcgi_temp_path /tmp/fastcgi;
  uwsgi_temp_path /tmp/uwsgi;
  scgi_temp_path /tmp/scgi;
  sendfile on;
  server_tokens off;
  absolute_redirect off;
  gzip on;
  gzip_types text/css application/javascript application/json image/svg+xml;
  server {
    listen __PORT__;
    root /site;
    index index.html;
    error_page 404 /404.html;
    location ~ /\\.(?!well-known) { return 404; }
    location / { try_files $uri $uri/ $uri.html ${notFound}; }
  }
}`;

/** The last stage of every static site: nginx serving /site. @param {string} copy @param {boolean} spa */
const nginxStage = (copy, spa) => [
  'FROM docker.io/nginxinc/nginx-unprivileged:1.29-alpine',
  copy,
  // A single page app handles its own addresses: unknown ones get index.html.
  file('/etc/nginx/site.conf', nginxConf(spa ? '/index.html' : '=404')),
  USER,
  cmd('sed "s/__PORT__/${PORT:-8080}/" /etc/nginx/site.conf > /tmp/site.conf && exec nginx -c /tmp/site.conf -g "daemon off;"'),
];

/** @param {Ctx} c @returns {Plan | undefined} */
function staticSite(c) {
  const dir = ['.', 'public', 'site', 'dist', 'build', 'docs', 'www', 'html', 'src'].find((d) => has(c.dir, path.join(d, 'index.html')));
  if (!dir) return undefined;
  return { stack: 'static', dockerfile: nginxStage(`COPY ${dir} /site`, false).join('\n'), ignore: '**/.*\n!**/.well-known\nREADME.md\nProcfile\n', notes: c.notes };
}

/** @param {Ctx} c @returns {Plan | undefined} */
function node(c) {
  const raw = read(c.dir, 'package.json');
  if (raw === undefined) return undefined;
  /** @type {any} */
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch {
    throw new CannotBuild('package.json is not valid JSON.');
  }
  if (!pkg || typeof pkg !== 'object') throw new CannotBuild('package.json is not valid JSON.');
  /** @type {Record<string, unknown>} */
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  /** @param {string} n */
  const dep = (n) => Object.hasOwn(deps, n);
  /** @param {string} n */
  const script = (n) => (typeof pkg.scripts?.[n] === 'string' && pkg.scripts[n].trim() ? pkg.scripts[n].trim() : '');

  const wanted = String(read(c.dir, '.nvmrc') ?? read(c.dir, '.node-version') ?? pkg.engines?.node ?? '').trim();
  const version = NODE_VERSIONS.find((v) => fits(wanted, v)) ?? NODE_VERSIONS[0];
  if (!fits(wanted, Number(version))) c.notes.push(`Node ${wanted.slice(0, 40)} is not available here. Using Node ${version}.`);

  const lock = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json'].find((f) => has(c.dir, f));
  const lockText = lock ? (read(c.dir, lock) ?? '') : '';
  const manager = /^(npm|yarn|pnpm)@(\d+[\w.-]*)/.exec(String(pkg.packageManager ?? ''));
  let install = lock ? 'npm ci --no-audit --no-fund || npm install --no-audit --no-fund' : 'npm install --no-audit --no-fund';
  if (lock === 'pnpm-lock.yaml') {
    const format = Number(/lockfileVersion:\s*'?(\d+)/.exec(lockText)?.[1] ?? 9);
    const pnpm = manager?.[1] === 'pnpm' ? manager[2] : format >= 9 ? '10' : format >= 6 ? '8' : '7';
    install = `npm install -g pnpm@${pnpm} && (pnpm install --frozen-lockfile || pnpm install --no-frozen-lockfile)`;
  } else if (lock === 'yarn.lock') {
    install = lockText.includes('__metadata:')
      ? 'npm install -g --force corepack && corepack enable && yarn install'
      // This lock file holds full addresses, so the cache has to be written into them. The checksums beside them stay and are still checked.
      : '(command -v yarn || npm install -g yarn) && if [ -n "$npm_config_registry" ]; then sed -i -E "s#https://registry[.](yarnpkg[.]com|npmjs[.]org)/#$npm_config_registry#" yarn.lock; fi && yarn install';
  }
  if (!lock) c.notes.push('There is no lock file, so every build may pick newer packages. Commit package-lock.json to avoid surprises.');

  const native = /node-gyp|prebuild-install|node-addon-api|bcrypt@|"nan"/.test(lockText) || ['bcrypt', 'better-sqlite3', 'sqlite3', 'canvas', 'argon2'].some(dep);
  const packages = [
    ...(native ? ['python3', 'make', 'g++'] : []),
    ...(dep('prisma') || dep('@prisma/client') ? ['openssl'] : []),
    ...(/git\+|github:|git@/.test(raw + lockText) ? ['git', 'ca-certificates'] : []),
  ];

  const start = script('start');
  const devServer = /(^|&&|\s)(vite(?!\s+preview)|react-scripts start|ng serve|astro (dev|preview)|vue-cli-service serve|webpack(-dev-server|\s+(serve|-w|--watch))|parcel|gatsby develop|vite preview|live-server|http-server|serve)(\s|$)/.test(start) && !/\bnode\s/.test(start);
  const build = script('build');
  /** @param {string} re */
  const config = (re) => list(c.dir).filter((e) => new RegExp(re).test(e.name)).map((e) => read(c.dir, e.name) ?? '').join('\n');

  /** @type {string | undefined} */
  let run = c.procfile;
  /** @type {'server' | 'static' | undefined} */
  let kind = run ? 'server' : undefined;
  let spa = false;
  let name = 'node';
  if (!run) {
    if (dep('next')) {
      name = 'nextjs';
      if (/output\s*:\s*['"]export['"]/.test(config('^next\\.config\\.'))) kind = 'static';
      else if (!/\bnode\s/.test(start)) run = 'mkdir -p /tmp/next-cache && exec node_modules/.bin/next start -H 0.0.0.0 -p "$PORT"';
    } else if (dep('nuxt')) {
      name = 'nuxt';
      if (/nuxt\s+generate/.test(build)) kind = 'static';
      else run = 'exec node .output/server/index.mjs';
    } else if (dep('@sveltejs/kit')) {
      name = 'sveltekit';
      if (dep('@sveltejs/adapter-static')) { kind = 'static'; spa = true; }
      else if (dep('@sveltejs/adapter-node')) run = 'exec node build';
      else throw new CannotBuild('This SvelteKit project needs @sveltejs/adapter-node (or adapter-static) in svelte.config.js to run on its own server.');
    } else if (dep('astro')) {
      name = 'astro';
      if (dep('@astrojs/node')) run = 'exec node ./dist/server/entry.mjs';
      else kind = 'static';
    } else if (dep('@remix-run/serve')) {
      name = 'remix';
      run = start && !devServer ? undefined : 'exec node_modules/.bin/remix-serve build/server/index.js';
    } else if (build && (!start || devServer)) {
      kind = 'static';
      spa = ['vite', 'react-scripts', '@angular/core', '@vue/cli-service', 'react', 'vue', 'svelte'].some(dep);
      name = dep('vite') ? 'vite' : dep('react-scripts') ? 'create-react-app' : dep('@angular/core') ? 'angular' : 'node-static';
    }
    if (run) kind = 'server';
  }
  if (!kind) {
    kind = 'server';
    // Without npm in between, the app gets the stop signal and there is no second process.
    const direct = /^(?:node|nodemon)\s+[^&|;<>$`]+$/.test(start) && !script('prestart') ? start.replace(/^nodemon\b/, 'node') : '';
    const main = [typeof pkg.main === 'string' ? pkg.main : '', 'server.js', 'index.js', 'app.js', 'main.js', 'server.mjs', 'index.mjs', 'src/server.js', 'src/index.js', 'src/app.js']
      .find((f) => /^[\w./-]+$/.test(f) && (has(c.dir, f) || has(c.dir, `${f}.js`)));
    if (start && !devServer) run = direct ? `exec ${direct}` : 'exec npm start';
    else if (main) run = `exec node ${main}`;
    else {
      const site = staticSite(c);
      if (site) return site;
      throw new CannotBuild('package.json has no "start" script, so it is not clear how to run the app. Add one, for example "start": "node server.js".');
    }
  }

  const lines = [
    `FROM docker.io/library/node:${version}-bookworm-slim${kind === 'static' ? ' AS build' : ''}`,
    'WORKDIR /app',
    ...apt(packages),
    'ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1 ASTRO_TELEMETRY_DISABLED=1',
    'COPY . .',
    cache('npm_config_registry'),
    `RUN ${install}`,
    ...(build ? ['RUN npm run build'] : []),
  ];
  if (kind === 'static') {
    const out = 'for d in build/client out dist build public .output/public _site; do for i in "$d" "$d/browser" "$d"/*/browser "$d"/*; do if [ -f "$i/index.html" ]; then cp -r "$i" /site; echo "Website files: $i"; exit 0; fi; done; done; echo "The build made no index.html (looked in dist, build, out and public)."; exit 1';
    lines.push(`RUN ${out}`, '', ...nginxStage('COPY --from=build /site /site', spa));
  } else {
    if (name === 'nextjs') lines.push('RUN rm -rf .next/cache && ln -s /tmp/next-cache .next/cache');
    lines.push('ENV NODE_ENV=production HOST=0.0.0.0 HOME=/tmp npm_config_cache=/tmp/.npm npm_config_update_notifier=false', USER, cmd(String(run)));
  }
  return { stack: name, dockerfile: lines.join('\n'), ignore: '**/node_modules\n', notes: c.notes };
}

/** @param {Ctx} c @returns {Plan | undefined} */
function python(c) {
  const requirements = read(c.dir, 'requirements.txt');
  const pyproject = read(c.dir, 'pyproject.toml');
  const pipfile = read(c.dir, 'Pipfile');
  const scripts = list(c.dir).filter((e) => e.isFile() && e.name.endsWith('.py')).map((e) => e.name);
  if (requirements === undefined && pyproject === undefined && pipfile === undefined && !scripts.length) return undefined;

  const wanted = /3\.\d+/.exec(read(c.dir, '.python-version') ?? read(c.dir, 'runtime.txt') ?? /requires-python\s*=\s*"[^"\d]*(3\.\d+)/.exec(pyproject ?? '')?.[1] ?? '')?.[0];
  const minimum = !has(c.dir, '.python-version') && !has(c.dir, 'runtime.txt'); // requires-python = ">=3.10" is only a lower limit
  /** @param {string} v */
  const minor = (v) => Number(v.split('.')[1]);
  const version = (wanted && PYTHON_VERSIONS.find((v) => (minimum ? minor(v) >= minor(wanted) : v === wanted))) || PYTHON_VERSIONS[0];
  if (wanted && !minimum && version !== wanted) c.notes.push(`Python ${wanted} is not available here. Using Python ${version}.`);

  const all = `${requirements ?? ''}\n${pyproject ?? ''}\n${pipfile ?? ''}`.toLowerCase();
  /** @param {string} n */
  const dep = (n) => new RegExp(`(^|["'\\s])${n}(?![\\w-])`, 'm').test(all);
  /** @type {string[]} */
  const packages = [];
  if (dep('psycopg2')) packages.push('gcc', 'libc6-dev', 'libpq-dev');
  if (dep('mysqlclient')) packages.push('gcc', 'libc6-dev', 'pkg-config', 'default-libmysqlclient-dev');
  if (/git\+https/.test(all)) packages.push('git');

  /** @type {string[]} */
  const install = [];
  if (requirements !== undefined) install.push('pip install -r requirements.txt');
  else if (has(c.dir, 'uv.lock')) install.push('pip install uv && uv export --frozen --no-dev --no-emit-project -o /tmp/requirements.txt && pip install -r /tmp/requirements.txt');
  else if (has(c.dir, 'poetry.lock') || /\[tool\.poetry\]/.test(pyproject ?? '')) install.push('pip install poetry && poetry config virtualenvs.create false && poetry install --only main --no-root');
  else if (pyproject !== undefined && /\[project\]/.test(pyproject)) install.push('pip install uv && uv pip install --system -r pyproject.toml');
  else if (pipfile !== undefined) install.push(`pip install pipenv && pipenv install --system ${has(c.dir, 'Pipfile.lock') ? '--deploy' : '--skip-lock'}`);
  else c.notes.push('There is no requirements.txt, so no packages are installed.');

  let run = c.procfile;
  let name = 'python';
  /** @type {string[]} */
  const after = [];
  const gunicorn = 'exec gunicorn --bind "0.0.0.0:$PORT" --workers 1 --threads 8 --worker-tmp-dir /tmp --access-logfile -';
  /** @param {string} pkg */
  const ensure = (pkg) => { if (!dep(pkg)) install.push(`pip install ${pkg}`); };

  if (has(c.dir, 'manage.py')) {
    name = 'django';
    const project = folders(c.dir).find((d) => /^\w+$/.test(d) && has(c.dir, `${d}/wsgi.py`));
    if (!run) {
      if (!project) throw new CannotBuild('This looks like a Django project, but no folder with a wsgi.py was found.');
      run = `${gunicorn} ${project}.wsgi`;
      ensure('gunicorn');
    }
    after.push('RUN python manage.py collectstatic --noinput || echo "collectstatic did not run; styles and images may be missing."');
    c.notes.push('Django: database migrations are not run for you. To run them at every start, add a Procfile: web: python manage.py migrate && gunicorn ...');
  }
  if (!run) {
    const candidates = ['main.py', 'app.py', 'wsgi.py', 'server.py', 'api.py', 'run.py', 'index.py', ...scripts,
      ...['app', 'src', 'api', 'backend'].flatMap((d) => ['main.py', 'app.py', '__init__.py', 'server.py'].map((f) => `${d}/${f}`))];
    const files = [...new Set(candidates)].map((f) => ({ f, text: read(c.dir, f) })).filter((x) => x.text !== undefined && /^[\w/.-]+$/.test(x.f));
    /** Import name, and the folder to start in. @param {string} f */
    const module = (f) => {
      const [dir, base] = f.includes('/') ? f.split('/') : ['', f];
      const stem = String(base).replace(/\.py$/, '');
      if (!dir) return { at: '', name: stem };
      const dotted = has(c.dir, `${dir}/__init__.py`) || files.some((x) => new RegExp(`^\\s*(from|import)\\s+${dir}\\b`, 'm').test(x.text ?? ''));
      if (stem === '__init__') return { at: '', name: String(dir) };
      return dotted ? { at: '', name: `${dir}.${stem}` } : { at: String(dir), name: stem };
    };
    for (const { f, text = '' } of files) {
      const m = module(f);
      const fast = /^(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:fastapi\.)?(?:FastAPI|Starlette)\(/m.exec(text);
      const dash = /\bdash\b/.test(text) ? /^(\w+)\s*=\s*\w+\.server\b/m.exec(text) : null;
      const flask = /^(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:flask\.)?Flask\(/m.exec(text) ?? dash ?? (/\bflask\b/i.test(text) ? /^(app|application)\s*=\s*\w+\(/m.exec(text) : null);
      const factory = /^def (create_app|make_app)\(\s*(\w+\s*(:[^,)]*)?=[^,)]*)?\)/m.exec(text);
      if (fast) {
        name = 'fastapi';
        ensure('uvicorn');
        run = `exec uvicorn ${m.at ? `--app-dir ${m.at} ` : ''}${m.name}:${fast[1]} --host 0.0.0.0 --port "$PORT"`;
      } else if (flask || (factory && /flask/i.test(text))) {
        name = dash ? 'dash' : 'flask';
        ensure('gunicorn');
        run = `${gunicorn} ${m.at ? `--chdir ${m.at} ` : ''}'${m.name}:${flask ? flask[1] : `${factory?.[1]}()`}'`;
      } else if (/^\s*(import|from)\s+streamlit\b/m.test(text)) {
        name = 'streamlit';
        run = `exec streamlit run ${f} --server.address 0.0.0.0 --server.port "$PORT" --server.headless true`;
      } else if (/^\s*(import|from)\s+gradio\b/m.test(text)) {
        name = 'gradio';
        run = `GRADIO_SERVER_NAME=0.0.0.0 GRADIO_SERVER_PORT="$PORT" exec python ${f}`;
      }
      if (run) break;
    }
    if (!run) {
      const main = files.find((x) => ['main.py', 'app.py', 'server.py', 'run.py', 'index.py'].includes(x.f))?.f ?? (scripts.length === 1 ? scripts[0] : undefined);
      if (!main || !/^[\w.-]+$/.test(main)) throw new CannotBuild('It is not clear which Python file starts the app. Name it main.py or app.py, or add a Procfile with a line such as: web: python my_file.py');
      run = `exec python ${main}`;
      c.notes.push(`Starting ${main}. It must listen on 0.0.0.0 and on the port in the PORT variable.`);
    }
  }
  return {
    stack: name,
    dockerfile: [
      `FROM docker.io/library/python:${version}-slim-bookworm`,
      'WORKDIR /app',
      ...apt([...new Set(packages)]),
      'ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore',
      'COPY . .',
      cache('PIP_INDEX_URL PIP_TRUSTED_HOST UV_DEFAULT_INDEX'),
      ...install.map((i) => `RUN ${i}`),
      ...after,
      'ENV HOME=/tmp MPLCONFIGDIR=/tmp/matplotlib',
      USER,
      cmd(run),
    ].join('\n'),
    ignore: '**/__pycache__\n**/venv\n**/.venv\n**/env/bin\n**/node_modules\n',
    notes: c.notes,
  };
}

/** @param {Ctx} c @returns {Plan | undefined} */
function go(c) {
  if (!has(c.dir, 'go.mod')) return undefined;
  /** @param {string} d */
  const isMain = (d) => list(path.join(c.dir, d)).some((e) => e.name.endsWith('.go') && !e.name.endsWith('_test.go') && /^package main\b/m.test(read(c.dir, path.join(d, e.name)) ?? ''));
  const mains = ['.', ...folders(path.join(c.dir, 'cmd')).map((d) => `cmd/${d}`), ...folders(c.dir)].filter((d) => /^[\w./-]+$/.test(d) && isMain(d));
  if (!mains[0]) throw new CannotBuild('No "package main" was found in the top folder or in cmd/.');
  if (mains[0] !== '.' && mains.length > 1) c.notes.push(`There are several programs. Building ${mains[0]}.`);
  return {
    stack: 'go',
    dockerfile: [
      'FROM docker.io/library/golang:1.26-bookworm AS build',
      'WORKDIR /src',
      'COPY . .',
      cache('GOPROXY'),
      `RUN CGO_ENABLED=0 go build ${has(c.dir, 'vendor/modules.txt') ? '' : '-mod=mod '}-o /out/server ${mains[0] === '.' ? '.' : `./${mains[0]}`}`,
      '',
      'FROM docker.io/library/debian:bookworm-slim',
      'WORKDIR /app',
      'COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/',
      'COPY --from=build /out/server /usr/local/bin/server',
      '# Templates and other files the program reads.',
      'COPY . .',
      'ENV HOME=/tmp',
      USER,
      cmd(c.procfile ?? 'exec server'),
    ].join('\n'),
    ignore: '',
    notes: c.notes,
  };
}

/** @param {Ctx} c @returns {Plan | undefined} */
function java(c) {
  const pom = read(c.dir, 'pom.xml');
  const gradle = read(c.dir, 'build.gradle') ?? read(c.dir, 'build.gradle.kts');
  if (pom === undefined && gradle === undefined) return undefined;
  if (pom === undefined && !has(c.dir, 'gradlew')) throw new CannotBuild('This Gradle project has no gradlew file. Run "gradle wrapper" and commit the files it makes.');
  const wanted = Number(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.target|release)>\s*(\d+)/.exec(pom ?? '')?.[1] ?? /(?:JavaLanguageVersion\.of\(|JavaVersion\.VERSION_)(\d+)/.exec(gradle ?? '')?.[1] ?? 0);
  const version = JAVA_VERSIONS.find((v) => v >= wanted);
  if (!version) throw new CannotBuild(`Java ${wanted} is not available here. The newest is Java ${Math.max(...JAVA_VERSIONS)}.`);
  const jar = 'for j in target/*.jar build/libs/*.jar; do case "$j" in *-plain.jar|*-sources.jar|*-javadoc.jar|*/original-*|*\\**) ;; *) cp "$j" /app.jar; echo "Program: $j"; exit 0;; esac; done; echo "The build made no jar file."; exit 1';
  return {
    stack: 'java',
    dockerfile: [
      pom !== undefined ? `FROM docker.io/library/maven:3.9-eclipse-temurin-${version} AS build` : `FROM docker.io/library/eclipse-temurin:${version}-jdk AS build`,
      'WORKDIR /src',
      'COPY . .',
      pom !== undefined ? 'RUN mvn -B -q -DskipTests package' : 'RUN sh ./gradlew --no-daemon assemble',
      `RUN ${jar}`,
      '',
      `FROM docker.io/library/eclipse-temurin:${version}-jre`,
      'WORKDIR /app',
      'COPY --from=build /app.jar /app/app.jar',
      'ENV HOME=/tmp',
      USER,
      cmd(c.procfile ?? 'exec java -XX:MaxRAMPercentage=70 -Djava.io.tmpdir=/tmp -Dserver.port="$PORT" -jar /app/app.jar'),
    ].join('\n'),
    ignore: 'target\nbuild\n.gradle\n',
    notes: c.notes,
  };
}

/** @param {Ctx} c @returns {Plan | undefined} */
function php(c) {
  const root = ['public', '.', 'web', 'htdocs'].find((d) => has(c.dir, path.join(d, 'index.php')));
  if (!root) return undefined;
  const composer = read(c.dir, 'composer.json');
  /** Text of PHP files up to two folders deep, to see which database it talks to. */
  const sources = ['.', ...folders(c.dir), ...folders(c.dir).flatMap((d) => folders(path.join(c.dir, d)).map((e) => `${d}/${e}`))].slice(0, 200)
    .flatMap((d) => list(path.join(c.dir, d)).filter((e) => e.name.endsWith('.php')).map((e) => read(c.dir, path.join(d, e.name)) ?? '')).join('\n');
  const laravel = has(c.dir, 'artisan');
  const mysql = /mysqli|mysql:/.test(sources);
  const pgsql = laravel || /pgsql|pg_connect/.test(sources);
  if (mysql) c.notes.push('This app uses MySQL. The platform only offers PostgreSQL databases, so MySQL must be hosted elsewhere.');
  if (laravel) c.notes.push('Laravel: set APP_KEY, and VIEW_COMPILED_PATH=/tmp, in the environment variables. Only /tmp and /data can be written.');
  const extensions = [...(mysql ? ['mysqli', 'pdo_mysql'] : []), ...(pgsql ? ['pgsql', 'pdo_pgsql'] : [])];
  const packages = [...(pgsql ? ['libpq-dev'] : []), ...(composer ? ['unzip', 'git'] : [])];
  return {
    stack: laravel ? 'laravel' : 'php',
    dockerfile: [
      'FROM docker.io/library/php:8.4-apache-bookworm',
      ...apt(packages),
      ...(extensions.length ? [`RUN docker-php-ext-install ${extensions.join(' ')}`] : []),
      ...(composer ? ['COPY --from=docker.io/library/composer:2 /usr/bin/composer /usr/local/bin/composer'] : []),
      'WORKDIR /var/www/html',
      'COPY . .',
      ...(composer ? ['RUN COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --optimize-autoloader --no-interaction'] : []),
      `RUN a2enmod rewrite && sed -i 's#Listen 80$#Listen \${PORT}#' /etc/apache2/ports.conf \\`,
      ` && sed -i -e 's#\\*:80#*:\${PORT}#' -e 's#/var/www/html#/var/www/html${root === '.' ? '' : `/${root}`}#' /etc/apache2/sites-available/000-default.conf \\`,
      ` && printf 'ServerName localhost\\nServerTokens Prod\\n<LocationMatch "/\\\\.(?!well-known)">\\nRequire all denied\\n</LocationMatch>\\n<Directory /var/www/html/vendor>\\nRequire all denied\\n</Directory>\\n' >> /etc/apache2/apache2.conf`,
      'ENV PORT=8080 HOME=/tmp APACHE_RUN_DIR=/tmp APACHE_LOCK_DIR=/tmp APACHE_PID_FILE=/tmp/apache2.pid',
      USER,
      cmd(c.procfile ?? 'exec apache2-foreground'),
    ].join('\n'),
    ignore: 'vendor\n**/node_modules\n',
    notes: c.notes,
  };
}

/** @param {string} dir @returns {Plan} */
export function detect(dir) {
  const own = read(dir, 'Dockerfile');
  // The repository's own .dockerignore stays in force: BuildKit reads it from the source folder.
  if (own !== undefined) return { stack: 'dockerfile', dockerfile: own, ignore: read(dir, 'Dockerfile.dockerignore') ?? '', notes: [] };
  const web = /^web:[ \t]*(.+)$/m.exec(read(dir, 'Procfile') ?? '')?.[1]?.trim();
  /** @type {Ctx} */
  const c = { dir, notes: [], procfile: web || undefined };
  const plan = node(c) ?? go(c) ?? java(c) ?? (has(dir, 'manage.py') ? python(c) : undefined) ?? php(c)
    ?? (['requirements.txt', 'pyproject.toml', 'Pipfile'].some((f) => has(dir, f)) ? python(c) : undefined) ?? staticSite(c) ?? python(c);
  if (plan) {
    return {
      ...plan,
      dockerfile: `# Made by CRISPR hosting (${plan.stack}). Copy it into your repository as "Dockerfile" to change it.\n${plan.dockerfile}\n`,
      ignore: `${read(dir, '.dockerignore') ?? ''}\n.git\n${plan.ignore}`,
    };
  }
  const known = ['Dockerfile', 'package.json', 'requirements.txt', 'pyproject.toml', 'go.mod', 'pom.xml', 'index.php', 'index.html', 'manage.py'];
  const inside = folders(dir).filter((d) => known.some((f) => has(dir, `${d}/${f}`)));
  if (inside.length) throw new CannotBuild(`There is no app in the top folder, but there is one in: ${inside.slice(0, 5).join(', ')}. Choose that folder as the app folder.`);
  const page = list(dir).find((e) => /\.html?$/i.test(e.name));
  if (page) throw new CannotBuild(`The start page must be named index.html (found ${page.name.slice(0, 60)}).`);
  throw new CannotBuild(`This repository has no app that can be recognised (Node.js, Python, Go, Java, PHP or a website with index.html). ${HELP}`);
}

/** @param {string} dir @param {string} out @param {string} result */
function main(dir, out, result) {
  try {
    const plan = detect(dir);
    fs.writeFileSync(path.join(out, 'Dockerfile'), plan.dockerfile);
    if (plan.ignore) fs.writeFileSync(path.join(out, 'Dockerfile.dockerignore'), plan.ignore);
    if (plan.stack === 'dockerfile') console.log('Using the Dockerfile of the repository.');
    else console.log(`Found: ${plan.stack}. There is no Dockerfile, so this one is used:\n\n${plan.dockerfile}`);
    for (const n of plan.notes) console.log(`NOTE: ${n}`);
    fs.writeFileSync(result, plan.stack);
  } catch (e) {
    if (!(e instanceof CannotBuild)) throw e;
    console.log(e.message);
    fs.writeFileSync(result, e.message.slice(0, 500));
    process.exitCode = 3;
  }
}

if (process.env.DETECT_SOURCE) main(process.env.DETECT_SOURCE, String(process.env.DETECT_OUT), String(process.env.DETECT_RESULT));
