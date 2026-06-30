/**
 * HlsStream — Pure Node.js HLS Live Stream Client
 *
 * Downloads HLS segments in Node.js using authenticated HTTP requests,
 * outputs a continuous PassThrough stream of raw MPEG-TS bytes.
 *
 * Why this exists:
 *   FFmpeg's built-in HLS demuxer fetches segments directly. On VPS/cloud
 *   IPs, YouTube (and other CDNs) return 403 Forbidden because the requests
 *   lack proper browser headers and session cookies. This class handles all
 *   HTTP in Node.js — so you control the headers — then feeds raw bytes to
 *   FFmpeg for codec work only.
 *
 * Flow:
 *   HLS Master Playlist → pick variant → segment loop → PassThrough → FFmpeg stdin
 */

'use strict';

const https = require('https');
const http = require('http');
const { PassThrough } = require('stream');

class HlsStream {
    /**
     * @param {string} manifestUrl - HLS master playlist URL (.m3u8)
     * @param {object} [options]
     * @param {string} [options.cookies]   - Cookie header string (e.g. parsed from Netscape cookies.txt)
     * @param {string} [options.userAgent] - User-Agent header string
     * @param {number} [options.bufferSize] - Internal PassThrough highWaterMark in bytes (default: 131072)
     * @param {'lowest'|'highest'} [options.quality] - Variant selection strategy (default: 'lowest')
     */
    constructor(manifestUrl, options = {}) {
        this.manifestUrl = manifestUrl;
        this.cookies = options.cookies || '';
        this.userAgent = options.userAgent ||
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
        this.quality = options.quality || 'lowest';
        this.bufferSize = options.bufferSize || 1024 * 128; // 128KB

        this.output = new PassThrough({ highWaterMark: this.bufferSize });
        this.running = false;
        this.lastSequence = -1;
        this.variantUrl = null;
    }

    /**
     * Start the HLS stream.
     * Fetches the master playlist, selects a variant, then begins the segment download loop.
     *
     * @returns {Promise<PassThrough>} Readable stream of raw MPEG-TS bytes.
     */
    async start() {
        this.running = true;

        const master = await this._fetch(this.manifestUrl);
        this.variantUrl = this._selectVariant(master);

        if (!this.variantUrl) {
            throw new Error('HlsStream: no suitable variant found in master playlist');
        }

        // Run the segment loop in the background
        this._loop().catch(err => {
            if (this.running) {
                this.output.destroy(err);
            }
        });

        return this.output;
    }

    /**
     * Stop the stream and destroy the output.
     */
    stop() {
        this.running = false;
        try { this.output.destroy(); } catch (_) {}
    }

    // ─── Internal ────────────────────────────────────────────────────────────

    /**
     * Parse the master playlist and select a variant by bandwidth.
     * @param {string} masterPlaylist
     * @returns {string|null} URL of the selected variant playlist
     */
    _selectVariant(masterPlaylist) {
        const lines = masterPlaylist.split('\n');
        let selectedUrl = null;
        let selectedBandwidth = this.quality === 'lowest' ? Infinity : -Infinity;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

            const bwMatch = line.match(/BANDWIDTH=(\d+)/);
            const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
            const url = lines[i + 1]?.trim();

            if (!url || url.startsWith('#')) continue;

            const isBetter = this.quality === 'lowest'
                ? bandwidth < selectedBandwidth
                : bandwidth > selectedBandwidth;

            if (isBetter) {
                selectedUrl = url;
                selectedBandwidth = bandwidth;
            }
        }

        return selectedUrl;
    }

    /**
     * Continuously fetch the variant playlist, download new segments, and pipe to output.
     */
    async _loop() {
        let consecutiveErrors = 0;

        while (this.running) {
            try {
                const playlist = await this._fetch(this.variantUrl);
                const segments = this._parseSegments(playlist);

                // Read target segment duration for timing
                let targetDuration = 2;
                const tdMatch = playlist.match(/#EXT-X-TARGETDURATION:(\d+)/);
                if (tdMatch) targetDuration = parseInt(tdMatch[1], 10);

                let downloadedNew = false;

                for (const seg of segments) {
                    if (!this.running) break;
                    if (seg.sequence <= this.lastSequence) continue;

                    this.lastSequence = seg.sequence;
                    downloadedNew = true;
                    await this._downloadSegment(seg.url);
                }

                consecutiveErrors = 0;

                // Poll faster when new segments were found, slower when idle
                const waitMs = downloadedNew
                    ? Math.max(targetDuration * 400, 800)
                    : Math.max(targetDuration * 800, 1500);

                await this._sleep(waitMs);

            } catch (err) {
                if (!this.running) break;
                consecutiveErrors++;

                if (consecutiveErrors > 10) {
                    this.output.destroy(new Error(`HlsStream: too many consecutive errors — last: ${err.message}`));
                    break;
                }

                await this._sleep(Math.min(2000 * consecutiveErrors, 10000));
            }
        }
    }

    /**
     * Parse #EXTINF lines from a variant playlist and assign sequence numbers.
     * @param {string} playlist
     * @returns {{ sequence: number, url: string }[]}
     */
    _parseSegments(playlist) {
        const lines = playlist.split('\n');
        const segments = [];
        let mediaSequence = 0;

        const msMatch = playlist.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
        if (msMatch) mediaSequence = parseInt(msMatch[1], 10);

        let segIndex = 0;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line.startsWith('#EXTINF:')) continue;

            const url = lines[i + 1]?.trim();
            if (url && !url.startsWith('#')) {
                segments.push({ sequence: mediaSequence + segIndex, url });
                segIndex++;
            }
        }

        return segments;
    }

    /**
     * Download a single segment and pipe its bytes into the output stream.
     * Handles HTTP redirects. Does not close the output stream when done.
     * @param {string} url
     * @returns {Promise<void>}
     */
    _downloadSegment(url) {
        return new Promise((resolve, reject) => {
            const get = url.startsWith('https') ? https.get : http.get;

            const req = get(url, this._buildHeaders(), (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    this._downloadSegment(res.headers.location).then(resolve).catch(reject);
                    return;
                }

                if (res.statusCode !== 200) {
                    res.resume();
                    reject(new Error(`HlsStream: segment HTTP ${res.statusCode} for ${url}`));
                    return;
                }

                // { end: false } — do NOT close output when this segment ends
                res.pipe(this.output, { end: false });
                res.on('end', resolve);
                res.on('error', reject);
            });

            req.on('error', reject);
            req.setTimeout(15000, () => req.destroy(new Error('HlsStream: segment download timed out')));
        });
    }

    /**
     * Fetch a URL and return the response body as a string.
     * Follows redirects.
     * @param {string} url
     * @returns {Promise<string>}
     */
    _fetch(url) {
        return new Promise((resolve, reject) => {
            const get = url.startsWith('https') ? https.get : http.get;

            const req = get(url, this._buildHeaders(), (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    this._fetch(res.headers.location).then(resolve).catch(reject);
                    return;
                }

                if (res.statusCode !== 200) {
                    res.resume();
                    reject(new Error(`HlsStream: playlist HTTP ${res.statusCode} for ${url}`));
                    return;
                }

                let data = '';
                res.on('data', chunk => (data += chunk));
                res.on('end', () => resolve(data));
                res.on('error', reject);
            });

            req.on('error', reject);
            req.setTimeout(10000, () => req.destroy(new Error('HlsStream: playlist fetch timed out')));
        });
    }

    /**
     * Build HTTP request options with spoofed browser headers.
     * @returns {object}
     */
    _buildHeaders() {
        const headers = {
            'User-Agent': this.userAgent,
            'Referer': 'https://www.youtube.com/',
            'Origin': 'https://www.youtube.com',
            'Accept': '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
        };

        if (this.cookies) headers['Cookie'] = this.cookies;

        return { headers };
    }

    /**
     * @param {number} ms
     * @returns {Promise<void>}
     */
    _sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = HlsStream;
