// No system proxy, cookies, connection pool, or automatic redirects. Used by the
// public page reader, the Browserbase REST client and approved MCP connectors.
import dns from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

const invalid = () => Object.assign(new Error('Use a public HTTPS address without credentials or a custom port.'), {status:400});

export function publicUrl(input) {
  const raw = input instanceof URL ? input.href : input;
  if (typeof raw !== 'string' || raw.length > 4096 || !/^https:\/\/[^/]/i.test(raw) || /[\s\\\p{C}]/u.test(raw)) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.href.length > 4096 || url.port || url.username || url.password ||
      isIP(host) || !host.includes('.') || host.length > 253 ||
      host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /\.(?:localhost|local|internal|lan|home|arpa|onion|corp|localdomain)$/.test(host) ||
      host === 'accounting.mrfinancebizz.com') throw invalid();
  return url;
}

function globalAddress({address, family}) {
  if (!isIP(address) || isIP(address) !== family || address.includes('%')) return false;
  const ip = ipaddr.parse(address);
  // Limit IPv6 to global unicast. Exclude special-purpose ranges within it too.
  return ip.range() === 'unicast' && (family === 4 || ip.match(ipaddr.parse('2000::'), 3));
}

export async function publicAddress(input, signal) {
  const {hostname} = publicUrl(input);
  signal?.throwIfAborted();
  let cancel;
  let addresses;
  try {
    const lookup = dns.lookup(hostname + '.', {all:true});
    addresses = signal ? await Promise.race([lookup, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, {once:true});
    })]) : await lookup;
  } catch {
    throw new Error('Could not resolve the public address.');
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
  if (!addresses.length || !addresses.every(globalAddress)) throw invalid();
  return addresses.find(a => a.family === 4) || addresses[0];
}

export async function publicRequest(input, {
  method = 'GET', headers = {}, body, timeoutMs = 15_000, maxBytes = 1_000_000, signal,
} = {}) {
  const url = publicUrl(input);
  if (!['GET', 'POST', 'DELETE'].includes(method) ||
    Object.keys(headers).some(k => /^(host|connection|cookie|proxy-.*|transfer-encoding|content-length|upgrade|accept-encoding)$/i.test(k))) {
    throw new Error('Unsupported request.');
  }
  const limit = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  const {address, family} = await publicAddress(url, stop);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(stop.aborted ? 'Request stopped or timed out.' : 'Secure connection failed.'));
    try {
      const req = https.request(url, {
        method, signal:stop, headers:{...headers, 'Accept-Encoding':'identity'},
        // Keep original Host header, SNI and TLS verification. The actual socket
        // only gets this checked address, even if the DNS record has changed.
        agent:false, family, autoSelectFamily:false, rejectUnauthorized:true,
        lookup:(_host, _options, callback) => callback(null, address, family),
      }, res => {
        const chunks = [];
        let bytes = 0;
        const tooLarge = () => {
          reject(new Error('The response was too large.'));
          res.destroy();
        };
        res.on('error', fail);
        if (Number(res.headers['content-length']) > maxBytes) return tooLarge();
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) return tooLarge();
          chunks.push(chunk);
        });
        res.on('end', () => resolve({status:res.statusCode, headers:res.headers, text:Buffer.concat(chunks).toString('utf8')}));
      });
      req.on('error', fail);
      req.on('upgrade', (_res, socket) => { socket.destroy(); fail(); });
      req.end(body);
    } catch { fail(); }
  });
}
