// Independent Node/OpenSSL probe; not CLIProxyAPI's Go client or the usage curl client.
// node pool/transport-diagnostic.mjs PROXY_PORT ORIGIN_PORT < fixture-ca.pem
// Both endpoints are IPv4 loopback. The fixed GET carries no account or credentials.
import http from 'node:http';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const host = '127.0.0.1';
const maxBody = 64 * 1024;
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;

// SSE dispatches at an empty line following a data field, not at a comment,
// the first chunk, or EOF. Track CRLF across chunks; never retain event payloads.
function eventScanner() {
  const decoder = new TextDecoder(); // strips the optional leading UTF-8 BOM across chunks
  let line = '', data = false, afterCR = false;
  return chunk => {
    for (const c of decoder.decode(chunk, { stream: true })) {
      if (afterCR && c === '\n') { afterCR = false; continue; }
      afterCR = c === '\r';
      if (c !== '\r' && c !== '\n') {
        if (line.length < 5) line += c; // only the field-name prefix matters
        continue;
      }
      if (!line && data) return true;
      if (line === 'data' || line.startsWith('data:')) data = true;
      line = '';
    }
    return false;
  };
}

export function diagnose({ proxyPort, originPort, ca, deadlineMs = 5000 }) {
  if (!port(proxyPort) || !port(originPort) || !ca?.length ||
      !Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 30000) {
    throw new Error('需要两个回环端口、测试 CA 和有效的总时限（1–30000 毫秒）');
  }
  return new Promise(resolve => {
    const start = performance.now();
    const elapsed = () => performance.now() - start;
    const ms = {};
    const report = { probe: 'independent-node-tls/http1.1', ms };
    let stage = 'proxy-tcp', finished = false, tunnel, secure, get;
    const connect = http.request({ host, port: proxyPort, method: 'CONNECT',
      path: `${host}:${originPort}`, headers: { Host: `${host}:${originPort}` }, agent: false });
    const timer = setTimeout(() => finish('deadline'), deadlineMs);
    function finish(reason) {
      if (finished) return;
      finished = true;
      ms.total = elapsed();
      clearTimeout(timer);
      get?.destroy(); secure?.destroy(); tunnel?.destroy(); connect.destroy();
      resolve({ ...report, ok: !reason, stage, ...(reason ? { reason } : {}) });
    }
    connect.once('socket', socket => socket.once('connect', () => {
      ms.proxyTcp = elapsed(); stage = 'connect';
    }));
    connect.once('error', () => finish('connection-failed'));
    connect.once('connect', (res, socket, head) => {
      tunnel = socket;
      ms.connectReply = elapsed(); report.connectStatus = res.statusCode;
      if (res.statusCode !== 200 || head.length) return finish('tunnel-rejected');
      stage = 'tls';
      try {
        secure = tls.connect({ socket, ca, servername: 'localhost', rejectUnauthorized: true,
          ALPNProtocols: ['http/1.1'] });
      } catch { return finish('tls-failed'); }
      secure.once('error', () => finish(stage === 'tls' ? 'tls-failed' : 'connection-failed'));
      secure.once('close', () => { if (stage === 'tls') finish('tls-failed'); });
      secure.once('secureConnect', () => {
        ms.tls = elapsed(); report.tlsVersion = secure.getProtocol();
        stage = 'http-headers';
        // Only decrypted origin bytes count, not the proxy's HTTP 200 or TLS records.
        secure.once('data', () => { ms.firstByte = elapsed(); });
        get = http.request({ method: 'GET', path: '/diagnostic/events', headers: {
          Host: `localhost:${originPort}`, Accept: 'text/event-stream', Connection: 'close',
        }, createConnection: () => secure });
        get.once('error', () => finish('connection-failed'));
        get.once('response', response => {
          ms.headers = elapsed(); report.httpStatus = response.statusCode;
          if (response.statusCode !== 200 || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type'] || '')) {
            return finish('unexpected-response');
          }
          stage = 'first-sse';
          let size = 0;
          const scan = eventScanner();
          response.on('data', chunk => {
            if (finished) return;
            size += chunk.length;
            if (size > maxBody) return finish('body-limit');
            if (ms.firstBodyByte === undefined) ms.firstBodyByte = elapsed();
            if (ms.firstSse === undefined && scan(chunk)) {
              ms.firstSse = elapsed(); stage = 'stream-end';
            }
          });
          response.once('error', () => finish('incomplete-stream'));
          response.once('end', () => finish(ms.firstSse === undefined ? 'no-complete-event' : null));
        });
        get.end();
      });
    });
    connect.end();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error();
    const report = await diagnose({ proxyPort: Number(process.argv[2]), originPort: Number(process.argv[3]), ca: readFileSync(0) });
    console.log(JSON.stringify(report));
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    console.error('用法：node pool/transport-diagnostic.mjs 回环代理端口 回环源站端口 < 测试CA.pem');
    process.exitCode = 2;
  }
}
