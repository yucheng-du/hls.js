const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ff = process.env.FFMPEG || 'ffmpeg';
const port = 18793,
  addr = 'http://127.0.0.1:' + port,
  backend = 'http://127.0.0.1:18792/feed/';
const folder = process.argv[2] || 'run1';
fs.mkdirSync(folder, { recursive: true });
const logfd = fs.openSync(path.join(folder, 'origin.log'), 'w'),
  started = Date.now();
let publisher,
  browser,
  server,
  phase = 'before',
  epoch = 0,
  sessionId,
  offset = 100,
  initialPublication = 0;
const cache = new Map(),
  initialSn = 2738;
let frozen = '';
const kids = [];
function proc(bin, args) {
  const child = spawn(bin, args, { stdio: ['ignore', logfd, logfd] });
  kids.push(child);
  return child;
}
function startPublisher() {
  return proc(ff, [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-re',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=25',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-g',
    '25',
    '-keyint_min',
    '25',
    '-sc_threshold',
    '0',
    '-bf',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'rtsp',
    '-rtsp_transport',
    'tcp',
    'rtsp://127.0.0.1:18791/feed',
  ]);
}
async function getSession() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(backend + 'index.m3u8', { signal: AbortSignal.timeout(1500) });
      const t = await r.text();
      const m = t.match(/video1_stream\.m3u8\?session=([\da-f-]+)/);
      if (m) return m[1];
    } catch {}
    await sleep(200);
  }
  throw new Error('origin did not produce its master');
}
const transition = (p) => {
  phase = p;
  console.log(p, Math.round((Date.now() - started) / 1000));
};
function send(res, code, mime, body) {
  res.writeHead(code, { 'content-type': mime, 'cache-control': 'no-store' });
  res.end(body);
}
function primary() {
  return (
    '#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
    [0, 1]
      .map(
        (v) =>
          '#EXT-X-STREAM-INF:BANDWIDTH=' +
          (600000 + v * 100000) +
          ',CODECS="avc1.42c00c",RESOLUTION=320x180\nfeed' +
          v +
          '/live.m3u8',
      )
      .join('\n') +
    '\n'
  );
}
async function handle(req, res) {
  try {
    const u = new URL(req.url, addr),
      p = u.pathname;
    if (p === '/') return send(res, 200, 'text/html', '<video muted playsinline></video>');
    if (p.startsWith('/bundle/')) {
      const name = p.split('/').at(-1);
      if (!['hls-1.7.4.js', 'hls-base.js', 'hls-8213.js'].includes(name))
        return send(res, 404, 'text/plain', '');
      return send(res, 200, 'application/javascript', fs.readFileSync('published/' + name));
    }
    if (p === '/master.m3u8') return send(res, 200, 'application/vnd.apple.mpegurl', primary());
    const item = p.split('/').at(-1),
      isPlaylist = item === 'live.m3u8';
    if (!/^\/feed[01]\//.test(p)) return send(res, 404, 'text/plain', '');
    if (phase === 'frozen' || phase === 'offline') {
      if (!isPlaylist)
        return cache.has(item)
          ? send(res, 200, 'video/mp4', cache.get(item))
          : send(res, 404, 'text/plain', '');
      if (phase === 'offline') return send(res, 404, 'text/plain', '');
      await sleep(350);
      return send(res, 200, 'application/vnd.apple.mpegurl', frozen);
    }
    const e = epoch,
      seqOffset = offset,
      id = sessionId;
    const dest = new URL(isPlaylist ? 'video1_stream.m3u8' : item, backend);
    dest.searchParams.set('session', id);
    for (const [k, v] of u.searchParams)
      if (k.startsWith('_HLS_'))
        dest.searchParams.set(k, k === '_HLS_msn' ? String(Math.max(0, +v - seqOffset)) : v);
    const response = await fetch(dest, { signal: AbortSignal.timeout(4500) });
    const data = Buffer.from(await response.arrayBuffer());
    if (!response.ok) return send(res, response.status, 'text/plain', '');
    if (isPlaylist) {
      const media = data
        .toString()
        .replace(/\?session=[\da-f-]+/g, '')
        .replace(
          /(#EXT-X-MEDIA-SEQUENCE:)(\d+)/,
          (a, b, n) =>
            b + (+n + seqOffset) + '\n#EXT-X-DISCONTINUITY-SEQUENCE:' + (initialSn + e),
        );
      return send(res, 200, 'application/vnd.apple.mpegurl', media);
    }
    cache.set(item, data);
    if (cache.size > 400) cache.delete(cache.keys().next().value);
    return send(res, 200, 'video/mp4', data);
  } catch (e) {
    if (!res.headersSent) send(res, 404, 'text/plain', '');
  }
}
function stopChildren() {
  for (const child of kids) if (child.exitCode === null) child.kill('SIGTERM');
}
process.once('SIGINT', () => {
  stopChildren();
  process.exit(130);
});
process.once('SIGTERM', () => {
  stopChildren();
  process.exit(143);
});
const variants = ['1.7.4', 'base', '8213'].filter((v) =>
  fs.existsSync('published/hls-' + v + '.js'),
);
async function launch(version, switched) {
  const page = await browser.newPage();
  const tag = version + (switched ? '-switch' : '-keep'),
    logs = [],
    samples = [];
  const record = (event, data) =>
    logs.push([+((Date.now() - started) / 1000).toFixed(2), phase, event, data]);
  page.on('console', (msg) => record('console', msg.text()));
  page.on('pageerror', (er) => record('pageerror', String(er)));
  page.on('request', (r) => {
    if (r.url().includes('/feed')) record('request', new URL(r.url()).pathname);
  });
  await page.goto(addr);
  await page.addScriptTag({ url: addr + '/bundle/hls-' + version + '.js' });
  await page.evaluate(() => {
    const video = document.querySelector('video');
    window.presented = 0;
    function countFrame() {
      window.presented++;
      video.requestVideoFrameCallback(countFrame);
    }
    video.requestVideoFrameCallback(countFrame);
    const h = (window.h = new Hls({
      debug: true,
      lowLatencyMode: true,
      liveSyncDuration: 1,
      liveMaxLatencyDuration: 3,
      maxLiveSyncPlaybackRate: 1.5,
      liveSyncOnStallIncrease: 0,
      manifestLoadingMaxRetry: 60,
      manifestLoadingRetryDelay: 1000,
      levelLoadingMaxRetry: 60,
      levelLoadingRetryDelay: 1000,
      startLevel: 0,
    }));
    h.on(Hls.Events.ERROR, (_, d) => console.log('HLSERR', d.details, d.fatal));
    h.attachMedia(video);
    h.loadSource('/master.m3u8');
    video.play().catch((e) => console.log(e.message));
    h.loadLevel = 0;
  });
  return { page, tag, logs, samples, switched };
}
async function snapshot(x) {
  try {
    const z = await x.page.evaluate(() => {
      const v = document.querySelector('video'),
        h = window.h,
        sc = h.streamController,
        buf = [];
      for (let k = 0; k < v.buffered.length; k++)
        buf.push([v.buffered.start(k), v.buffered.end(k)]);
      const d = h.latestLevelDetails;
      return {
        cur: v.currentTime,
        presented: window.presented,
        frames: v.getVideoPlaybackQuality().totalVideoFrames,
        dropped: v.getVideoPlaybackQuality().droppedVideoFrames,
        ready: v.readyState,
        buf,
        level: h.loadLevel,
        state: sc.state,
        next: sc.nextLoadPosition,
        prev: sc.fragPrevious && [sc.fragPrevious.sn, sc.fragPrevious.cc],
        sync: h.liveSyncPosition,
        win: d && [d.startSN, d.endSN, d.startCC, d.endCC, d.fragmentStart, d.edge],
      };
    });
    x.samples.push({ at: (Date.now() - started) / 1000, phase, ...z });
  } catch {}
}
(async () => {
  let timer;
  try {
    if (!variants.length)
      throw new Error('Copy at least one hls.js build into published/ (see README).');
    const mtx = process.env.MEDIAMTX || 'mediamtx';
    for (const [bin, flag] of [
      [ff, '-version'],
      [mtx, '--version'],
    ]) {
      const check = spawnSync(bin, [flag], { stdio: 'ignore' });
      if (check.error || check.status !== 0)
        throw new Error('Could not run ' + bin + ' ' + flag);
    }
    proc(mtx, ['origin.yml']);
    await sleep(500);
    initialPublication = Date.now();
    publisher = startPublisher();
    sessionId = await getSession();
    server = http.createServer(handle);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    browser = await chromium.launch({
      headless: true,
      channel: 'chrome',
      args: [
        '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });
    const players = await Promise.all(
      variants.flatMap((v) => [false, true].map((s) => launch(v, s))),
    );
    timer = setInterval(() => Promise.all(players.map(snapshot)), 900);
    await sleep(14000);
    for (const player of players) {
      const frames = await player.page.evaluate(() => window.presented);
      if (frames < 25) throw new Error(player.tag + ' did not present one second of video');
    }
    frozen = await (await fetch(addr + '/feed0/live.m3u8')).text();
    fs.writeFileSync(path.join(folder, 'last-before.m3u8'), frozen);
    transition('frozen');
    publisher.kill('SIGTERM');
    await sleep(30000);
    transition('offline');
    await sleep(3500);
    await Promise.all(
      players
        .filter((x) => x.switched)
        .map((x) =>
          x.page.evaluate(() => {
            const from = window.h.loadLevel;
            const to = from === 0 ? 1 : 0;
            window.h.loadLevel = to;
            console.log('Manual rendition switch', from, '->', to);
          }),
        ),
    );
    await sleep(6500);
    offset = 100 + Math.round((Date.now() - initialPublication) / 1000);
    epoch = 1;
    publisher = startPublisher();
    sessionId = await getSession();
    transition('after');
    await sleep(23000);
    for (const x of players) {
      fs.writeFileSync(path.join(folder, x.tag + '-log.json'), JSON.stringify(x.logs));
      fs.writeFileSync(path.join(folder, x.tag + '-samples.json'), JSON.stringify(x.samples));
      const a = x.samples.filter((s) => s.phase === 'after');
      const old = x.samples.filter((s) => s.phase === 'offline').at(-1);
      console.log(
        x.tag,
        'before',
        old?.cur,
        'after',
        a.at(-1)?.cur,
        'new frames',
        (a.at(-1)?.frames || 0) - (old?.frames || 0),
        'end',
        a.at(-1),
      );
    }
    const finalPlaylist = await (await fetch(addr + '/feed0/live.m3u8')).text();
    fs.writeFileSync(path.join(folder, 'last-after.m3u8'), finalPlaylist);
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    clearInterval(timer);
    stopChildren();
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections();
      server.close();
    }
  }
})();
