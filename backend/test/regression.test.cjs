const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const express = require('express');
const axios = require('axios');
const { DatabaseService } = require('../dist/models/database');
const { plexService } = require('../dist/services/plexService');
const { createMediaRouter } = require('../dist/routes/media');
const { createLibrariesRouter } = require('../dist/routes/libraries');

async function serve(t, app) {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

const key = '/library/parts/20/123/movie.mp4';
const download = '/media/1/download?partKey=' + key;
const media = { title: 'Movie', Media: [{ Part: [{ key, file: 'movie.mp4' }] }] };

async function fixture(t) {
  const db = new DatabaseService(':memory:');
  t.after(() => db.close());
  const plex = express();
  const calls = [];
  plex.use((req, _res, next) => {
    calls.push([req.path, req.get('X-Plex-Token')]);
    next();
  });
  plex.get('/library/metadata/1', (_req, res) => {
    res.json({ MediaContainer: { Metadata: [media] } });
  });
  db.setSetting('plex_url', await serve(t, plex));
  db.setSetting('plex_token', 'owner');
  const app = express();
  app.use('/media', createMediaRouter(db));
  app.use('/libraries', createLibrariesRouter(db));
  const base = await serve(t, app);
  const user = name => db.createOrUpdatePlexUser({
    username: name, email: name + '@example.org', plexId: name, plexToken: 'plex-' + name,
  });
  const a = user('alice');
  const b = user('bob');
  const alice = db.createSession(a.id).token;
  const bob = db.createSession(b.id).token;
  const get = (path, token = alice) => fetch(base + path, {
    headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000),
  });
  return { db, plex, get, calls, a, b, alice, bob };
}

test('Plex PIN uses the profile identity across successive logins', async t => {
  const requests = [];
  t.mock.method(axios, 'get', async (url, config) => {
    requests.push([url, config.headers['X-Plex-Token']]);
    return url.endsWith('/user')
      ? { data: { id: 42, uuid: 'stable', username: 'alice' } }
      : { data: { id: Number(url.split('/').pop()), authToken: 'account' } };
  });
  for (const id of [101, 102]) {
    const result = await plexService.checkPin(id);
    assert.equal(result.user.uuid, 'stable');
    assert.equal(result.user.id, 42);
    assert.deepEqual(requests.at(-1), ['https://plex.tv/api/v2/user', 'account']);
  }
});

test('pending PIN and incomplete profile do not create an identity', async t => {
  const responses = [{}, { authToken: 'account' }, { username: 'alice' }];
  t.mock.method(axios, 'get', async () => ({ data: responses.shift() }));
  assert.equal(await plexService.checkPin(1), null);
  assert.equal(await plexService.checkPin(2), null);
  assert.equal(responses.length, 0);
});

test('expired session is rejected before contacting Plex', async t => {
  const { get, db, a, calls } = await fixture(t);
  const expired = db.createSession(a.id, -1000);
  assert.equal((await get(download, expired.token)).status, 401);
  assert.deepEqual(calls, []);
});

test('concurrent library requests keep the respective shared tokens', async t => {
  const { get, plex, alice, bob } = await fixture(t);
  plex.get('/library/sections/2/all', (req, res) => {
    res.json({ MediaContainer: { Metadata: [{ title: req.get('X-Plex-Token') }] } });
  });
  const results = await Promise.all([alice, bob].map(async token => {
    const response = await get('/libraries/2/content', token);
    return (await response.json()).content[0].title;
  }));
  assert.deepEqual(results, ['plex-alice', 'plex-bob']);
});

test('shared users see only their own history', async t => {
  const { get, db, a, b } = await fixture(t);
  db.logDownload(a.id, 'A', '1', 42);
  db.logDownload(b.id, 'B', '2', 43);
  const { history } = await (await get('/media/download-history')).json();
  assert.deepEqual(history.map(row => row.user_id), [a.id]);
  assert.equal((await get('/media/download-history/all')).status, 403);
});

test('Plex refusal is forwarded without logging a successful download', async t => {
  const { get, plex, db, a, calls } = await fixture(t);
  plex.get(key, (_req, res) => res.sendStatus(403));
  assert.equal((await get(download)).status, 403);
  assert.deepEqual(calls, [['/library/metadata/1', 'plex-alice'], [key, 'plex-alice']]);
  assert.deepEqual(db.getDownloadHistory(a.id), []);
});

for (const [kind, disabled] of [['season', 0], ['album', 'false']]) {
  test(kind + ' ZIP is refused before fetching any file if one child is restricted', async t => {
    const { get, plex, calls } = await fixture(t);
    plex.get('/library/metadata/1/children', (_req, res) => {
      res.json({ MediaContainer: { Metadata: [media, { ...media, allowSync: disabled }] } });
    });
    assert.equal((await get('/media/' + kind + '/1/download')).status, 403);
    assert.deepEqual(calls.map(([path]) => path), ['/library/metadata/1', '/library/metadata/1/children']);
  });
}

test('32 MiB download starts before EOF and retains every byte', async t => {
  const { get, plex, db, a } = await fixture(t);
  const size = 32 * 1024 * 1024;
  const expected = createHash('sha256');
  const actual = createHash('sha256');
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  async function* chunks() {
    for (let i = 0; i < 512; i++) {
      if (i === 1) await gate.promise;
      const chunk = Buffer.alloc(65536, i % 251);
      expected.update(chunk);
      yield chunk;
    }
  }
  plex.get(key, (_req, res) => {
    res.set({ 'Content-Type': 'video/mp4', 'Content-Length': String(size) });
    pipeline(Readable.from(chunks()), res).catch(err => res.destroy(err));
  });
  const response = await get(download);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(size));
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  let bytes = 0;
  for await (const chunk of response.body) {
    if (!bytes) gate.resolve();
    bytes += chunk.length;
    actual.update(chunk);
  }
  assert.equal(bytes, size);
  assert.equal(actual.digest('hex'), expected.digest('hex'));
  assert.equal(db.getDownloadHistory(a.id)[0].file_size, size);
});
