'use strict';
// Zero-dependency server for the one page. It stops itself after UI_TINY_TTL_MS
// (default 40 minutes) so a harness run that dies before its stop step leaves nothing behind.
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.env.PORT) || 4791;
const page = fs.readFileSync(path.join(__dirname, 'index.html'));
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});
server.listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), Number(process.env.UI_TINY_TTL_MS) || 40 * 60000).unref();
