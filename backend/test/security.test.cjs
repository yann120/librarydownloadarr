const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { DatabaseService } = require('../dist/models/database');
const { plexService } = require('../dist/services/plexService');
const { createAuthRouter } = require('../dist/routes/auth');
const { createMediaRouter } = require('../dist/routes/media');

async function serve(t, app) {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('Plex authentication and protected downloads', async t => {
  const db = new DatabaseService(':memory:');
  t.after(() => db.close());
  const app = express();
  app.use(express.json());
  app.use('/auth', createAuthRouter(db));
  app.use('/media', createMediaRouter(db));
  const base = await serve(t, app);
  const post = (path, body, token) => fetch(base + '/auth/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  const calls = [];
  const plex = express();
  plex.get('*', (req, res) => {
    calls.push([req.originalUrl, req.headers['x-plex-token']]);
    res.type(req.path.includes('/thumb') ? 'image/jpeg' : 'video/mp4').send(Buffer.from('sample'));
  });
  db.setSetting('plex_url', await serve(t, plex));
  db.setSetting('plex_machine_id', 'home');
  const device = { provides: 'server', owned: '0', accessToken: 'shared',
    clientIdentifier: 'home', Connection: { uri: 'http://localhost' } };
  t.mock.method(plexService, 'generatePin', async () => ({ id: 5, code: 'code' }));
  t.mock.method(plexService, 'checkPin', async () => ({
    authToken: 'account', user: { uuid: 'user-id', username: 'test', email: 'test@example.org' },
  }));
  t.mock.method(plexService, 'getUserServers', async () => [device]);
  const original = db.createOrUpdatePlexUser({
    plexId: '101', username: 'old name', email: '', plexToken: 'shared',
  });
  const duplicate = db.createOrUpdatePlexUser({
    plexId: '102', username: 'old name', email: '', plexToken: 'shared',
  });
  const otherAccount = db.createOrUpdatePlexUser({
    plexId: '103', username: 'test', email: 'test@example.org', plexToken: 'different',
  });
  db.logDownload(original.id, 'Previous film', '1');
  db.logDownload(duplicate.id, 'Previous episode', '2');
  db.logDownload(otherAccount.id, 'Other account film', '3');
  const pin = await (await post('plex/pin', {})).json();
  const login = { pinId: pin.id, state: pin.state };
  await t.test('rejects unrelated servers and invalid login state', async () => {
    assert.equal(plexService.findBestServerConnection([device], 'another').serverUrl, null);
    assert.equal((await post('plex/authenticate', { pinId: pin.id })).status, 403);
  });
  const response = await post('plex/authenticate', login);
  assert.equal(response.status, 200);
  const { token, user } = await response.json();
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const get = path => fetch(base + path, { headers: { Authorization: 'Bearer ' + token } });
  await t.test('single-use PIN and no Plex credentials in profile', async () => {
    assert.equal((await post('plex/authenticate', login)).status, 403);
    assert.match(token, /^[a-f0-9]{64}$/);
    const profile = await (await get('/auth/me')).json();
    assert.deepEqual(Object.keys(profile.user).sort(), ['id', 'isAdmin', 'username']);
  });
  const part = { key: '/library/parts/20/123/file.mp4', file: 'sample.mp4', size: 6 };
  const media = { title: 'Sample', allowSync: true, Media: [{ Part: [part] }] };
  t.mock.method(plexService, 'getMediaMetadata', async () => media);
  t.mock.method(plexService, 'getEpisodes', async () => [media]);
  const download = '/media/1/download?partKey=' + part.key;
  await t.test('reconnects legacy download history using the verified Plex token', async () => {
    assert.ok([original.id, duplicate.id].includes(user.id));
    const history = await (await get('/media/download-history')).json();
    assert.deepEqual(history.history.map(row => row.media_title).sort(), ['Previous episode', 'Previous film']);
    assert.equal(db.getPlexUserByPlexId('101'), undefined);
    assert.equal(db.getPlexUserByPlexId('102'), undefined);
    assert.equal(db.getPlexUserByPlexId('103').id, otherAccount.id);

    const remaining = db.createOrUpdatePlexUser({
      plexId: '104', username: 'old name', email: '', plexToken: 'shared',
    });
    db.logDownload(remaining.id, 'Recovered film', '4');
    const job = db.createTranscodeJob({
      userId: remaining.id, ratingKey: '4', resolutionId: '720p',
      mediaTitle: 'Recovered film', filename: 'film.mp4',
    });
    const nextPin = await (await post('plex/pin', {})).json();
    const nextResponse = await post('plex/authenticate', { pinId: nextPin.id, state: nextPin.state });
    assert.equal(nextResponse.status, 200);
    assert.equal((await nextResponse.json()).user.id, user.id);
    assert.equal(db.getTranscodeJob(job.id).userId, user.id);
    assert.deepEqual(db.getDownloadHistory(user.id).map(row => row.media_title).sort(),
      ['Previous episode', 'Previous film', 'Recovered film']);
  });
  await t.test('rejects mismatched parts and disabled downloads', async () => {
    assert.equal((await get(download + 'x')).status, 403);
    media.allowSync = 'false';
    assert.equal((await get(download)).status, 403);
    assert.equal((await get('/media/season/1/download')).status, 403);
    assert.equal(calls.length, 0);
    media.allowSync = true;
  });
  await t.test('file, ZIP and image requests use Plex headers', async () => {
    assert.equal(await (await get(download)).text(), 'sample');
    const zip = await get('/media/season/1/download');
    assert.ok(Buffer.from(await zip.arrayBuffer()).includes(Buffer.from('sample.mp4')));
    const thumb = '/media/thumb/1?path=/library/metadata/1/thumb/2';
    assert.equal((await fetch(base + thumb + '&token=' + token)).status, 401);
    assert.equal(await (await fetch(base + thumb, { headers: { cookie } })).text(), 'sample');
    assert.deepEqual(calls, [[part.key + '?download=1', 'shared'],
      [part.key + '?download=1', 'shared'], ['/library/metadata/1/thumb/2', 'shared']]);
  });
  await t.test('logout revokes the session', async () => {
    assert.equal((await post('logout', {}, token)).status, 200);
    assert.equal((await get('/auth/me')).status, 401);
  });
  await t.test('changing password revokes all admin sessions', async () => {
    const credentials = { username: 'admin', password: 'Test-password-123' };
    const first = await (await post('setup', credentials)).json();
    const second = await (await post('login', credentials)).json();
    assert.ok(first.token && second.token);
    assert.equal((await post('change-password', {
      currentPassword: credentials.password, newPassword: 'New-test-password1',
    }, first.token)).status, 200);
    assert.equal(db.getSessionByToken(first.token), undefined);
    assert.equal(db.getSessionByToken(second.token), undefined);
  });
});
