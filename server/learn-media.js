// Browser video seeks ask for inclusive byte offsets. Keep the same file descriptor
// for the size check and the stream so replacing a lesson cannot mix two versions.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

function singleRange(header, size) {
  if (!header || !/^bytes=/i.test(header)) return null;
  // Multiple valid ranges require a multipart response; serving the full representation is permitted.
  if (header.includes(',')) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return false;
  const total = BigInt(size);
  if (!match[1]) {
    const suffix = BigInt(match[2]);
    if (suffix === 0n) return false;
    return { start: suffix >= total ? 0 : Number(total - suffix), end: size - 1 };
  }
  const start = BigInt(match[1]), end = match[2] ? BigInt(match[2]) : total - 1n;
  if (start >= total || end < start) return false;
  return { start: Number(start), end: end >= total ? size - 1 : Number(end) };
}

export async function streamLessonVideo(req, res, filename, headers = {}) {
  let file;
  try { file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    if (['ENOENT','ENOTDIR','ELOOP'].includes(error.code)) return false;
    throw error;
  }
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) return false;
    const size = Number(info.size);
    const etag = '"' + [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(n => n.toString(16)).join('-') + '"';
    const media = { ...headers, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', ETag: etag,
      'Cache-Control': 'no-cache, no-transform' };
    const matches = req.headers['if-none-match']?.split(',').some(v => v.trim() === '*' || v.trim().replace(/^W\//, '') === etag);
    if (matches) {
      res.writeHead(304, media);
      res.end();
      return true;
    }
    const ifRange = req.headers['if-range'];
    const range = req.method === 'GET' && (!ifRange || ifRange === etag) ? singleRange(req.headers.range, size) : null;
    if (range === false) {
      res.writeHead(416, { ...media, 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
      res.end();
      return true;
    }
    const length = range ? range.end - range.start + 1 : size;
    if (range) media['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
    res.writeHead(range ? 206 : 200, { ...media, 'Content-Length': length });
    if (req.method === 'HEAD' || !length) res.end();
    else {
      try { await pipeline(file.createReadStream(range || {}), res); }
      catch (error) {
        if (!['ECONNRESET','EPIPE','ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) throw error;
      }
    }
    return true;
  } finally { await file.close(); }
}
