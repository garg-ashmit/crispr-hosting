/** Small student projects without a Dockerfile. `expect` must be in the page at `path`. stacks.test.ts builds and runs each one. */
export interface Sample { files: Record<string, string>; stack: string; path?: string; expect: string; missing?: string[]; env?: Record<string, string> }

const json = (o: object): string => JSON.stringify(o);
const VITE = { scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' }, devDependencies: { vite: '^7.0.0' } };

export const samples: Record<string, Sample> = {
  'plain website': {
    files: { 'index.html': '<h1>hello static</h1>', 'about.html': 'about page', '.env': 'SECRET=1', 'css/a.css': 'b{}' },
    stack: 'static', path: '/about', expect: 'about page', missing: ['/.env', '/nope'],
  },
  'website in public/': { files: { 'public/index.html': 'from public', 'README.md': 'x' }, stack: 'static', expect: 'from public', missing: ['/README.md'] },
  'vite single page app': {
    files: { 'package.json': json(VITE), 'index.html': '<div id="app">vite page</div><script type="module" src="/main.js"></script>', 'main.js': 'console.log(1)' },
    stack: 'vite', path: '/some/client/route', expect: 'vite page',
  },
  'express with npm start': {
    files: {
      'package.json': json({ scripts: { start: 'nodemon server.js' }, dependencies: { express: '^5.0.0' }, devDependencies: { nodemon: '^3.0.0' } }),
      'server.js': "require('express')().get('/',(q,r)=>r.send('express '+process.env.NODE_ENV+' '+process.getuid())).listen(process.env.PORT)",
    },
    stack: 'node', expect: 'express production 10001',
  },
  'typescript started through npm': {
    files: {
      'package.json': json({ type: 'module', scripts: { start: 'NODE_NO_WARNINGS=1 tsx src/index.ts' }, devDependencies: { tsx: '^4.0.0' }, engines: { node: '>=20 <23' } }),
      'src/index.ts': "import http from 'node:http';\nconst v: string = process.version;\nhttp.createServer((_q, r) => { r.end('ts ' + v); }).listen(Number(process.env.PORT));",
    },
    stack: 'node', expect: 'ts v22.',
  },
  'native module with pnpm': {
    files: {
      'package.json': json({ main: 'app.js', dependencies: { 'better-sqlite3': '^12.0.0' }, pnpm: { onlyBuiltDependencies: ['better-sqlite3'] } }), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'app.js': "const D=require('better-sqlite3');const d=new D('/tmp/x.db');require('http').createServer((q,r)=>r.end('sqlite '+d.prepare('select 41+1 a').get().a)).listen(process.env.PORT)",
    },
    stack: 'node', expect: 'sqlite 42',
  },
  'next.js': {
    files: {
      'package.json': json({ scripts: { dev: 'next dev', build: 'next build', start: 'next start -p 3000' }, dependencies: { next: '^16.0.0', react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'app/layout.js': 'export default function L({children}){return <html><body>{children}</body></html>}',
      'app/page.js': "export const dynamic='force-dynamic';\nexport default function P(){return <p>next {String(1+1)} page</p>}",
    },
    stack: 'nextjs', expect: 'next ',
  },
  flask: {
    files: { 'app.py': "from flask import Flask\napp = Flask(__name__)\n@app.get('/')\ndef i():\n    return 'flask page'\nif __name__ == '__main__':\n    app.run(debug=True)\n", 'requirements.txt': 'Flask>=3\n' },
    stack: 'flask', expect: 'flask page',
  },
  'fastapi in app/': {
    files: { 'app/main.py': "from fastapi import FastAPI\nfrom app.texts import T\napi = FastAPI(title='x')\n@api.get('/')\ndef i():\n    return {'m': T}\n", 'app/texts.py': "T = 'fast page'\n", 'requirements.txt': 'fastapi\nuvicorn[standard]\n' },
    stack: 'fastapi', expect: 'fast page',
  },
  'python project with pyproject.toml': {
    files: { 'main.py': "from starlette.applications import Starlette\nfrom starlette.responses import PlainTextResponse as P\nfrom starlette.routing import Route\napp = Starlette(routes=[Route('/', lambda r: P('starlette page'))])\n", 'pyproject.toml': '[project]\nname = "x"\nversion = "0.1.0"\nrequires-python = ">=3.12"\ndependencies = ["starlette"]\n' },
    stack: 'fastapi', expect: 'starlette page',
  },
  'django with psycopg2': {
    files: {
      'manage.py': "import os, sys\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\nfrom django.core.management import execute_from_command_line\nexecute_from_command_line(sys.argv)\n",
      'mysite/__init__.py': '', 'mysite/wsgi.py': "import os\nfrom django.core.wsgi import get_wsgi_application\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')\napplication = get_wsgi_application()\n",
      'mysite/settings.py': "SECRET_KEY = 'test'\nALLOWED_HOSTS = ['*']\nROOT_URLCONF = 'mysite.urls'\nSTATIC_URL = 'static/'\nSTATIC_ROOT = '/app/staticfiles'\nINSTALLED_APPS = ['django.contrib.staticfiles']\n",
      'mysite/urls.py': "import psycopg2\nfrom django.http import HttpResponse\nfrom django.urls import path\nurlpatterns = [path('', lambda r: HttpResponse('django page ' + psycopg2.__version__))]\n",
      'requirements.txt': 'django>=5\npsycopg2\n',
    },
    stack: 'django', expect: 'django page 2.',
  },
  'plain python': {
    files: { 'main.py': "import os\nfrom http.server import *\nclass H(BaseHTTPRequestHandler):\n    def do_GET(s):\n        s.send_response(200); s.end_headers(); s.wfile.write(b'plain python')\nHTTPServer(('', int(os.environ['PORT'])), H).serve_forever()\n" },
    stack: 'python', expect: 'plain python',
  },
  'python with a Procfile': {
    files: { 'Procfile': 'web: python -m http.server $PORT --directory files\n', 'files/index.html': 'from procfile', 'tool.py': 'x=1', 'other.py': 'x=1' },
    stack: 'python', expect: 'from procfile',
  },
  go: {
    files: {
      'go.mod': 'module x\n\ngo 1.24\n', 'cmd/web/main.go': 'package main\n\nimport ("net/http"; "os")\n\nfunc main() {\n\thttp.Handle("/", http.FileServer(http.Dir("web")))\n\thttp.ListenAndServe(":"+os.Getenv("PORT"), nil)\n}\n',
      'web/index.html': 'go page',
    },
    stack: 'go', expect: 'go page',
  },
  php: {
    files: { 'index.php': "<?php session_start(); echo 'php ' . (extension_loaded('pdo_pgsql') ? 'pg' : 'none') . ' ' . getenv('PORT');", 'db.php': "<?php function db() { return new PDO('pgsql:host=x'); }", '.env': 'SECRET=1' },
    stack: 'php', expect: 'php pg 8080', missing: ['/.env'],
  },
  'java with maven': {
    files: {
      'pom.xml': '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>x</groupId><artifactId>app</artifactId><version>1</version><properties><maven.compiler.release>21</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties><build><plugins><plugin><artifactId>maven-jar-plugin</artifactId><configuration><archive><manifest><mainClass>App</mainClass></manifest></archive></configuration></plugin></plugins></build></project>',
      'src/main/java/App.java': 'import com.sun.net.httpserver.*;\npublic class App { public static void main(String[] a) throws Exception { var s = HttpServer.create(new java.net.InetSocketAddress(Integer.getInteger("server.port")), 0); s.createContext("/", x -> { var b = "java page".getBytes(); x.sendResponseHeaders(200, b.length); x.getResponseBody().write(b); x.close(); }); s.start(); } }',
    },
    stack: 'java', expect: 'java page',
  },
  'own Dockerfile wins': {
    files: { Dockerfile: 'FROM docker.io/nginxinc/nginx-unprivileged:1.29-alpine\nCOPY page.html /usr/share/nginx/html/index.html\n', 'page.html': 'own', 'package.json': '{}' },
    stack: 'dockerfile', expect: 'own',
  },
};
