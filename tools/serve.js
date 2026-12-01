// Local preview of the built app (docs/). Usage: node tools/serve.js [port]
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..', 'docs'), port = +process.argv[2] || 8791;
const types = {html: 'text/html; charset=utf-8', js: 'text/javascript', json: 'application/json', png: 'image/png', svg: 'image/svg+xml', webmanifest: 'application/manifest+json', css: 'text/css'};
http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html';
  const f = path.join(root, p); if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, b) => { if (e) { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, {'Content-Type': types[path.extname(f).slice(1)] || 'application/octet-stream', 'Cache-Control': 'no-store'}); res.end(b); });
}).listen(port, '127.0.0.1', () => console.log('Form Filler preview on http://localhost:' + port));
