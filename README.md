# discord-hls-stream

Pure Node.js HLS segment downloader for Discord voice bots.

Solves a specific, annoying problem: **FFmpeg's built-in HLS client gets 403'd by YouTube on VPS/cloud IPs.** This downloads HLS segments in Node.js — where you control the headers and cookies — then feeds raw bytes to FFmpeg for codec work only. FFmpeg never touches the network.

---

## The Problem

The standard approach for streaming YouTube audio into Discord:

```js
// This breaks on any VPS. FFmpeg fetches HLS segments without cookies.
// YouTube sees a datacenter IP + no session → 403 Forbidden → dead stream.
const stream = ytdl(url, { filter: 'audioonly' });
const resource = createAudioResource(stream);
player.play(resource);
```

On your local machine this works fine. On a VPS — DigitalOcean, Hetzner, AWS, whatever — it fails immediately or within seconds because YouTube's CDN rejects unauthenticated requests from datacenter IP ranges.

## The Fix

Split the job in two:

```
YouTube CDN
   │  Node.js HTTPS — with cookies, User-Agent, Referer, Origin
   ▼
HlsStream  ──── raw MPEG-TS bytes ────▶  FFmpeg stdin
                                              │
                                              │  codec only, no network
                                              ▼
                                         FFmpeg stdout ──▶ Discord voice
```

- **Node.js** handles all HTTP. You pass in whatever headers and cookies you need.
- **FFmpeg** only transcodes. It reads from stdin, writes to stdout. Never makes a request.

---

## How HLS Works (briefly)

YouTube Live doesn't serve a single audio file. It uses HLS:

- A **master playlist** (`.m3u8`) lists available quality variants (144p, 360p, 720p...)
- Each variant has a **variant playlist** — another `.m3u8` that lists short `.ts` segment files
- Each segment is ~2 seconds of MPEG Transport Stream data
- The variant playlist is refreshed every few seconds as new segments are added

A player has to loop forever: fetch updated playlist → find new segments → download in sequence → play.

`HlsStream` does exactly this in Node.js and pipes the bytes out as a continuous stream.

---

## Installation

```bash
npm install discord-hls-stream
```

Required peer dependencies (install these in your bot):

```bash
npm install @discordjs/voice discord.js prism-media ffmpeg-static libsodium-wrappers
```

To resolve YouTube Live HLS manifest URLs (recommended):

```bash
npm install youtubei.js
```

---

## Usage

### Basic

```js
const HlsStream = require('discord-hls-stream');
const prism = require('prism-media');
const { PassThrough } = require('stream');
const { createAudioResource, StreamType } = require('@discordjs/voice');

// 1. Get your HLS manifest URL (the .m3u8 master playlist)
//    For YouTube Live, use youtubei.js with the Android client — see below
const hlsManifestUrl = '...';

// 2. Create the segment downloader
const hlsStream = new HlsStream(hlsManifestUrl, {
    cookies: 'YOUR_YOUTUBE_COOKIE_STRING', // optional but needed on VPS
    quality: 'lowest',                      // lowest bandwidth — FFmpeg drops video anyway
});

// 3. Start — returns a PassThrough of raw MPEG-TS bytes
const rawSegments = await hlsStream.start();

// 4. Pipe into FFmpeg (codec only)
const transcoder = new prism.FFmpeg({
    args: [
        '-i', 'pipe:0',
        '-analyzeduration', '0',
        '-loglevel', 'warning',
        '-vn',
        '-acodec', 'libopus',
        '-f', 'ogg',
        '-ar', '48000',
        '-ac', '2',
    ],
});

rawSegments.pipe(transcoder.process.stdin);

// 5. Create Discord AudioResource from FFmpeg stdout
const buffer = new PassThrough({ highWaterMark: 1024 * 128 });
transcoder.process.stdout.pipe(buffer);

const resource = createAudioResource(buffer, {
    inputType: StreamType.OggOpus,
    inlineVolume: false,
});

// 6. Pre-buffer then play
setTimeout(() => player.play(resource), 5000);
```

### Resolving YouTube Live URLs

YouTube channel URLs (`/@ChannelName/live`) need to be resolved to a watch URL, then you need to extract the HLS manifest URL. Use `youtubei.js` with the Android client — it exposes `hls_manifest_url` directly:

```js
const { Innertube, ClientType } = await import('youtubei.js');

async function getHlsManifest(channelOrWatchUrl) {
    let watchUrl = channelOrWatchUrl;

    // Resolve @channel/live → watch?v=...
    if (channelOrWatchUrl.includes('@') && channelOrWatchUrl.includes('/live')) {
        const yt = await Innertube.create();
        const resolved = await yt.resolveURL(channelOrWatchUrl);
        const videoId = resolved?.payload?.videoId;
        watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    }

    const videoId = new URL(watchUrl).searchParams.get('v');

    // Android client exposes hls_manifest_url in streaming_data
    const youtube = await Innertube.create({ client_type: ClientType.ANDROID });
    const info = await youtube.getBasicInfo(videoId);

    return info.streaming_data?.hls_manifest_url;
}
```

**Why the Android client?** The Android YouTube API returns `hls_manifest_url` directly in `streaming_data`. The web client wraps it differently. The Android client is also treated as a legitimate mobile app, so it's less aggressively bot-detected than headless web requests.

---

## API

### `new HlsStream(manifestUrl, options?)`

| Option | Type | Default | Description |
|---|---|---|---|
| `cookies` | `string` | `''` | Cookie header string. Use Netscape format cookies exported from your browser. |
| `userAgent` | `string` | Chrome 120 UA | User-Agent header. |
| `quality` | `'lowest'` \| `'highest'` | `'lowest'` | Variant selection. Use `lowest` — FFmpeg drops the video stream anyway. |
| `bufferSize` | `number` | `131072` | `highWaterMark` for the internal PassThrough in bytes. |

### `hlsStream.start()` → `Promise<PassThrough>`

Fetches the master playlist, selects a variant, starts the segment download loop. Returns a `PassThrough` stream of continuous raw MPEG-TS bytes.

### `hlsStream.stop()`

Stops the segment loop and destroys the output stream.

---

## Cookies

On a VPS, YouTube's CDN will 403 segment requests without a valid session cookie. Export cookies from a browser that has a logged-in (or at least verified non-bot) YouTube session.

**With yt-dlp:**

```bash
yt-dlp --cookies-from-browser chrome --cookies cookies.txt --skip-download "https://www.youtube.com"
```

**Parse the Netscape cookies.txt into a header string:**

```js
const fs = require('fs');

function parseCookies(filePath) {
    return fs.readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(l => l && !l.startsWith('#'))
        .map(l => l.split('\t'))
        .filter(p => p.length >= 7)
        .map(p => `${p[5]}=${p[6]}`)
        .join('; ');
}

const cookies = parseCookies('./cookies.txt');
const hls = new HlsStream(manifestUrl, { cookies });
```

---

## Why `-analyzeduration 0`

By default, FFmpeg buffers several seconds of input to probe the stream format before starting to decode. For live streams this adds unnecessary startup latency. Setting `-analyzeduration 0` forces FFmpeg to start processing immediately.

## Why `{ end: false }` in segment piping

When you pipe a Node.js Readable into a Writable, the default behavior is to call `.end()` on the Writable when the Readable ends. Each HLS segment is a separate Readable. Without `{ end: false }`, the output stream would close after the first segment. `HlsStream` uses `res.pipe(this.output, { end: false })` so the output stays open across all segments.

## Why `StreamType.OggOpus`

Telling `@discordjs/voice` the exact format of your audio resource skips its internal format detection and any redundant processing steps. The output of the FFmpeg args above is OGG Opus — declaring that explicitly is a small but free performance win.

---

## Full Example

See [`example.js`](./example.js) for a complete working Discord bot.

```bash
DISCORD_TOKEN=... CHANNEL_ID=... GUILD_ID=... node example.js
```

---

## Troubleshooting

**403 on segment download**
Your cookies are missing, expired, or invalid. Re-export from a browser. On some VPS regions even valid cookies get 403'd — try the iOS YouTube client path: `yt-dlp --extractor-args youtube:player_client=ios`.

**No HLS manifest URL**
The URL you're passing is either not a live stream, or the Android client failed. Check that the stream is currently live. Try passing a direct `watch?v=` URL first to rule out resolution issues.

**FFmpeg closes immediately**
Usually means it received no valid input. Make sure `rawSegments` is producing data before FFmpeg starts. The 5-second pre-buffer in the example exists for this reason.

**Audio player goes Idle immediately**
The pipeline isn't producing data fast enough. Increase the pre-buffer timeout, or check that the segment download loop is running without errors (add error logging to `hlsStream.output`).

---

## License

MIT
