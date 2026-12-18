import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { streamLessonVideo } from '../server/learn-media.js';
import { lessons } from '../public/learn/catalog.js';
import { ROOT, startServer } from './helpers.js';

async function fixture(t, content) {
  const dir = await mkdtemp(join(tmpdir(), 'nexgen-lesson-range-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'lesson.mp4');
  await writeFile(file, content);
  const server = createServer(async (req, res) => {
    try {
      if (!await streamLessonVideo(req, res, file)) { res.writeHead(404); res.end(); }
    } catch (error) { res.destroy(error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port + '/learn/lesson.mp4';
  return { file, request: (options = {}) => fetch(url, options) };
}

async function bytes(response) {
  return Buffer.from(await response.arrayBuffer());
}

test('video responses return exact inclusive byte ranges and Safari’s two-byte probe', async t => {
  const content = Buffer.from(Array.from({ length: 220000 }, (_, i) => i % 251));
  const { request } = await fixture(t, content);
  const full = await request();
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('content-length'), String(content.length));
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-range'), null);
  assert.deepEqual(await bytes(full), content);
  for (const [range, start, end] of [
    ['bytes=0-1', 0, 1], ['bytes=65532-65545', 65532, 65545],
    ['bytes=210000-', 210000, 219999], ['bytes=-3', 219997, 219999],
    ['bytes=219999-99999999999999999999', 219999, 219999],
    ['bytes=-99999999999999999999', 0, 219999],
  ]) {
    const res = await request({ headers: { range } });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + content.length);
    assert.equal(res.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(await bytes(res), content.subarray(start, end + 1));
  }
});

test('invalid and unsatisfiable single ranges return a bodyless 416', async t => {
  const { request, file } = await fixture(t, Buffer.from('12345'));
  for (const range of ['bytes=5-', 'bytes=2-1', 'bytes=-0', 'bytes=-', 'bytes=oops', 'bytes=99999999999999999999-']) {
    const res = await request({ headers: { range } });
    assert.equal(res.status, 416, range);
    assert.equal(res.headers.get('content-range'), 'bytes */5');
    assert.equal((await bytes(res)).length, 0);
  }
  for (const range of ['items=1-2', 'bytes=0-1,3-4']) {
    const res = await request({ headers: { range } });
    assert.equal(res.status, 200, range);
    assert.equal(await res.text(), '12345');
  }
  await writeFile(file, '');
  const empty = await request(), unsatisfied = await request({ headers: { range: 'bytes=0-' } });
  assert.equal(empty.status, 200);
  assert.equal((await bytes(empty)).length, 0);
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), 'bytes */0');
});

test('HEAD reports full representation, while conditional requests use its entity tag', async t => {
  const { request, file } = await fixture(t, '12345');
  const head = await request({ method: 'HEAD', headers: { range: 'bytes=0-1' } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '5');
  assert.equal(head.headers.get('content-range'), null);
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal((await bytes(head)).length, 0);
  const tag = head.headers.get('etag');
  assert.match(tag, /^"[^"]+"$/);
  const hit = await request({ headers: { 'if-none-match': 'W/' + tag } });
  assert.equal(hit.status, 304);
  assert.equal((await bytes(hit)).length, 0);
  const options = { headers: { range: 'bytes=1-2', 'if-range': tag } };
  const partial = await request(options);
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), '23');
  await writeFile(file, 'replacement');
  const stale = await request(options);
  assert.equal(stale.status, 200);
  assert.notEqual(stale.headers.get('etag'), tag);
  assert.equal(await stale.text(), 'replacement');
});

test('a seek near the end of a sparse 5 GiB file only needs the requested bytes', async t => {
  const { file, request } = await fixture(t, '');
  const size = 5 * 1024 ** 3;
  const handle = await open(file, 'r+');
  try { await handle.write(Buffer.from('END'), 0, 3, size - 3); }
  finally { await handle.close(); }
  const res = await request({ headers: { range: 'bytes=-3' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes ' + (size - 3) + '-' + (size - 1) + '/' + size);
  assert.equal(res.headers.get('content-length'), '3');
  assert.equal(await res.text(), 'END');
});

test('public lesson paths serve installed video, poster, and captions with the correct media types', async t => {
  const app = await startServer();
  t.after(() => app.stop());
  const render = (path, options = {}) => fetch(app.base + path, options);
  assert.ok(lessons.some(lesson => lesson.id === 'agents'));
  for (const lesson of lessons) {
    const base = '/learn/' + lesson.id;
    const video = await render(base + '.mp4?v=' + lesson.videoVersion, { headers: { range: 'bytes=0-15' } });
    assert.equal(video.status, 206, base);
    assert.equal(video.headers.get('content-type'), 'video/mp4');
    assert.equal(video.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await bytes(video)).subarray(4, 8).toString('ascii'), 'ftyp');
    const cover = await render(base + '.jpg'), captions = await render(base + '.vtt?v=' + lesson.captionVersion);
    assert.equal(cover.status, 200, base);
    assert.equal(cover.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual((await bytes(cover)).subarray(0, 3), Buffer.from([255, 216, 255]));
    assert.equal(captions.status, 200, base);
    assert.match(captions.headers.get('content-type'), /^text\/vtt\b/);
    const vtt = await captions.text();
    assert.match(vtt, /^WEBVTT/);
    const narration = vtt.split(/\r?\n/).filter(line => line && line !== 'WEBVTT' && !/^\d+$/.test(line) && !line.includes('-->')).join(' ');
    assert.equal(narration, lesson.steps.map(step => step.narration).join(' '), base + ' captions match the transcript');
  }
  const js = await render('/app.js', { headers: { range: 'bytes=0-1' } });
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('accept-ranges'), null);
  await js.arrayBuffer();
  for (const path of ['/start.mp4', '/learn/missing.mp4', '/learn/other/start.mp4']) {
    assert.equal((await render(path)).status, 404, path);
  }
  assert.equal((await render('/api/businesses')).status, 401);
});

test('catalog versions follow the released video and caption bytes of each lesson', async () => {
  for (const lesson of lessons) {
    for (const [extension, version] of [['mp4', lesson.videoVersion], ['vtt', lesson.captionVersion]]) {
      const file = lesson.id + '.' + extension;
      const data = await readFile(join(ROOT, 'public', 'learn', file));
      const digest = createHash('sha256').update(data).digest('hex').slice(0, 16);
      assert.equal(version, digest, 'Refresh the catalog version for ' + file);
    }
  }
});
