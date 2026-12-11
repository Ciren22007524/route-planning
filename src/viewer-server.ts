import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const files = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ['/actuals-demo.csv', ['examples/delivery-actuals.csv', 'text/csv; charset=utf-8']],
  ['/actuals-demo-version.json', ['examples/actual-version.json', 'application/json; charset=utf-8']],
  ['/demo.json', ['cases/large.json', 'application/json; charset=utf-8']],
  ['/node_modules/fflate/esm/browser.js', ['node_modules/fflate/esm/browser.js', 'text/javascript; charset=utf-8']],
]);
const modules = [
  'actual-csv', 'actuals', 'browser', 'browser-dispatch', 'browser-model', 'calibrate', 'csv', 'delay', 'diagnose', 'diff', 'exact', 'heuristics', 'history', 'input',
  'random', 'replan', 'revise', 'route', 'preflight', 'slack', 'solve', 'validate', 'version-body',
];
for (const name of modules) files.set('/modules/' + name + '.js', ['dist/' + name + '.js', 'text/javascript; charset=utf-8']);

export function createViewerServer() {
  return createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const path = request.url?.split('?', 1)[0] ?? '';
    const entry = files.get(path);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    } else if (!entry) {
      response.writeHead(404).end();
    } else {
      try {
        const data = await readFile(new URL('../' + entry[0], import.meta.url));
        response.writeHead(200, { 'Content-Type': entry[1], 'Content-Length': data.length, 'Cache-Control': 'no-store' });
        response.end(request.method === 'HEAD' ? undefined : data);
      } catch {
        response.writeHead(500).end('Viewer asset missing. Run npm run build from the project directory.');
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || process.argv.length > 3) {
    process.stderr.write('Usage: node dist/viewer-server.js [port]\n');
    process.exitCode = 2;
  } else {
    const host = process.env.ROUTE_VIEWER_HOST ?? '127.0.0.1';
    const server = createViewerServer();
    server.on('error', error => {
      process.stderr.write(error.message + '\n');
      process.exitCode = 1;
    });
    server.listen(port, host, () => {
      const address = server.address();
      if (address && typeof address === 'object') process.stdout.write('http://' + host + ':' + address.port + '\n');
    });
  }
}
