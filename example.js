/**
 * example.js
 *
 * Shows how to wire HlsStream into a Discord voice bot.
 *
 * Prerequisites:
 *   npm install @discordjs/voice discord.js prism-media ffmpeg-static libsodium-wrappers youtubei.js
 *
 * Usage:
 *   DISCORD_TOKEN=... CHANNEL_ID=... GUILD_ID=... node example.js
 */

'use strict';

const {
    Client,
    GatewayIntentBits,
    Options,
} = require('discord.js');

const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    StreamType,
} = require('@discordjs/voice');

const { PassThrough } = require('stream');
const prism = require('prism-media');
const sodium = require('libsodium-wrappers');
const HlsStream = require('./src/HlsStream');

// ─── Config ──────────────────────────────────────────────────────────────────

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const VOICE_CHANNEL_ID = process.env.CHANNEL_ID;
const GUILD_ID = process.env.GUILD_ID;

// YouTube Live stream — channel /live URL or direct watch URL
const STREAM_URL = process.env.STREAM_URL || 'https://www.youtube.com/@LofiGirl/live';

// Optional: Netscape-format cookies string for authenticated requests
// (parse from cookies.txt if needed, or leave empty)
const COOKIES = process.env.YT_COOKIES || '';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Resolve a YouTube channel /live URL to a watch URL, then get its HLS manifest.
 * Uses youtubei.js (Android client) — returns hls_manifest_url from streaming_data.
 *
 * @param {string} url - Channel URL or direct watch URL
 * @returns {Promise<string>} HLS master playlist URL
 */
async function resolveHlsManifest(url) {
    const { Innertube, ClientType } = await import('youtubei.js');

    let watchUrl = url;

    // Resolve @channel/live → watch?v=...
    if (url.includes('@') && url.includes('/live')) {
        const yt = await Innertube.create();
        const resolved = await yt.resolveURL(url);
        const videoId = resolved?.payload?.videoId;
        if (!videoId) throw new Error('Could not resolve channel live URL to a video ID');
        watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    }

    // Extract video ID
    const videoId = new URL(watchUrl).searchParams.get('v') || watchUrl.split('/').pop();

    // Get HLS manifest via Android client (exposes hls_manifest_url)
    const youtube = await Innertube.create({ client_type: ClientType.ANDROID });
    const info = await youtube.getBasicInfo(videoId);
    const hlsUrl = info.streaming_data?.hls_manifest_url;

    if (!hlsUrl) throw new Error('No HLS manifest URL in streaming_data — is this a live stream?');
    return hlsUrl;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

(async () => {
    // libsodium must be ready before any voice operations
    await sodium.ready;

    const client = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
        makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings }),
    });

    client.once('ready', async () => {
        console.log(`Logged in as ${client.user.tag}`);

        // ── 1. Join voice channel ──────────────────────────────────────────
        const connection = joinVoiceChannel({
            channelId: VOICE_CHANNEL_ID,
            guildId: GUILD_ID,
            adapterCreator: client.guilds.cache.get(GUILD_ID).voiceAdapterCreator,
            selfDeaf: true,
        });

        // ── 2. Create audio player ─────────────────────────────────────────
        const player = createAudioPlayer({
            behaviors: {
                noSubscriber: NoSubscriberBehavior.Play,
                maxMissedFrames: 1500, // ~30s of silence before stopping
            },
        });

        connection.subscribe(player);

        // ── 3. Resolve HLS manifest ────────────────────────────────────────
        console.log(`Resolving stream: ${STREAM_URL}`);
        const hlsManifestUrl = await resolveHlsManifest(STREAM_URL);
        console.log('Got HLS manifest URL');

        // ── 4. Start Node.js HLS downloader ───────────────────────────────
        //    This downloads segments in Node.js with proper headers/cookies.
        //    FFmpeg never touches the network.
        const hlsStream = new HlsStream(hlsManifestUrl, {
            cookies: COOKIES,
            quality: 'lowest', // lowest bandwidth — FFmpeg drops video anyway
        });

        const rawSegmentStream = await hlsStream.start();
        console.log('HLS segment downloader started');

        // ── 5. Pipe segments → FFmpeg (codec only, no network) ─────────────
        const transcoder = new prism.FFmpeg({
            args: [
                '-i', 'pipe:0',          // read MPEG-TS from stdin
                '-analyzeduration', '0', // don't buffer to probe format
                '-loglevel', 'warning',
                '-vn',                   // drop video
                '-acodec', 'libopus',    // encode to Opus
                '-f', 'ogg',             // OGG container
                '-ar', '48000',          // Discord requires 48kHz
                '-ac', '2',              // stereo
            ],
        });

        rawSegmentStream.pipe(transcoder.process.stdin);

        transcoder.process.stderr.on('data', d => process.stderr.write(`[ffmpeg] ${d}`));

        // ── 6. Buffer FFmpeg output and create AudioResource ───────────────
        const buffer = new PassThrough({ highWaterMark: 1024 * 128 });
        transcoder.process.stdout.pipe(buffer);

        const resource = createAudioResource(buffer, {
            inputType: StreamType.OggOpus,
            inlineVolume: false,
        });

        // Pre-buffer 5 seconds before playing to avoid an immediate Idle event
        console.log('Pre-buffering (5s)...');
        setTimeout(() => {
            player.play(resource);
            console.log('Playing');
        }, 5000);

        // ── 7. Handle stream end / errors ──────────────────────────────────
        player.on(AudioPlayerStatus.Idle, () => {
            console.warn('Audio player went idle — stream ended or errored');
            // In a real bot: clear HLS cache, restart playStream()
        });

        player.on('error', err => {
            console.error('Audio player error:', err.message);
        });
    });

    client.login(DISCORD_TOKEN);
})();
