# Reproducing a live publisher restart

This reproduces [hls.js #8202](https://github.com/video-dev/hls.js/issues/8202) with a local FFmpeg test pattern, a MediaMTX LL-HLS origin and Chrome. Each player presents at least 25 frames before the publisher stops. The relay serves the last complete playlist for 30 seconds, then returns 404 for 10 seconds. A new publisher starts at the same URL. The relay carries the media sequence forward, increments the discontinuity sequence from 2738 to 2739 and passes through MediaMTX's media and program date times.

Each build runs two players. One requests the other rendition during the 404 interval. The other makes no manual rendition change. The rendition URLs carry the same video so the codec and frame content are identical. Both players get 23 seconds after the origin returns.

![Measured playhead and playlist positions before and after the outage](timeline.png)

The [full logs](logs.zip) include all browser console messages with `debug: true`, media request paths, player state samples and the media playlists on either side of the outage. Each browser transcript starts before the publisher stops. The sample field `presented` counts `requestVideoFrameCallback` callbacks. `cur` is `video.currentTime` and `sync` is `hls.liveSyncPosition`, both in seconds.

## Run locally

The recorded run used Node 22, Google Chrome 158, FFmpeg 9.0 with libx264, and MediaMTX 1.22.0. Install the Chrome browser and make `ffmpeg` and `mediamtx` available on `PATH`, or set `FFMPEG` and `MEDIAMTX` to their executable paths. Run these commands from this directory. The three listeners bind to loopback on ports 18791–18793.

```sh
npm install --no-save --package-lock=false --prefix ./deps playwright
mkdir -p published
curl -fsSL https://cdn.jsdelivr.net/npm/hls.js@1.7.4/dist/hls.js -o published/hls-1.7.4.js
PLAYWRIGHT_PACKAGE="$PWD/deps/node_modules/playwright" node restart.cjs run
```

To compare the draft with its parent, build the full `dist/hls.js` bundle at each commit with `npm ci` and `./node_modules/.bin/rollup --config --configType full` from the hls.js repository. Copy each bundle into this directory before running the command above.

| Build | Commit | Destination |
| --- | --- | --- |
| Draft base | `df1fa1537dafd28dd8bf158a52c9a644a8bd86c4` | `published/hls-base.js` |
| Draft #8213 | `422d6026792848141c92911c53dca36cf2b4a8a1` | `published/hls-8213.js` |

The script runs every bundle it finds. It writes the per-player console and request logs, state samples, and two playlists to the output directory passed on the command line.
