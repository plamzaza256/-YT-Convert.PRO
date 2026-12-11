const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// High-speed In-Memory Cache (with max size guard)
const CONVERT_CACHE = new Map();
const CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_CACHE_ENTRIES = 200;
const VERCEL_MAX_PROXY_BYTES = 4 * 1024 * 1024; // 4 MB (Vercel limit is 4.5 MB)

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

function extractVideoId(inputUrl) {
    if (!inputUrl) return null;
    const clean = inputUrl.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) return clean;

    const patterns = [
        /(?:youtube\.com\/watch\?v=|youtube\.com\/embed\/|youtube\.com\/v\/|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
        /youtube\.com\/watch\?.*&v=([a-zA-Z0-9_-]{11})/,
        /youtube\.com\/live\/([a-zA-Z0-9_-]{11})/
    ];

    for (const pattern of patterns) {
        const match = clean.match(pattern);
        if (match && match[1]) return match[1];
    }
    return null;
}

function isAllowedExternalUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        const host = parsed.hostname.toLowerCase();
        if (
            host === 'localhost' ||
            host === '::1' ||
            host.startsWith('127.') ||
            host.startsWith('10.') ||
            host.startsWith('192.168.') ||
            host.startsWith('169.254.') ||
            /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

function fetchJson(targetUrl, options = {}, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        if (redirectsLeft <= 0) {
            return reject(new Error('Too many redirects'));
        }
        try {
            const parsed = new URL(targetUrl);
            const method = options.method || 'GET';
            const headers = Object.assign({
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'application/json, text/plain, */*'
            }, options.headers || {});

            const reqOptions = {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method,
                headers,
                timeout: options.timeout || 15000
            };

            const protocol = parsed.protocol === 'https:' ? https : http;
            const req = protocol.request(reqOptions, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    const nextUrl = res.headers.location.startsWith('http')
                        ? res.headers.location
                        : new URL(res.headers.location, targetUrl).href;
                    const nextOptions = { ...options };
                    if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303) {
                        nextOptions.method = 'GET';
                        delete nextOptions.body;
                    }
                    res.resume();
                    return fetchJson(nextUrl, nextOptions, redirectsLeft - 1).then(resolve).catch(reject);
                }

                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        resolve({ status: res.statusCode, data: JSON.parse(data) });
                    } catch (e) {
                        resolve({ status: res.statusCode, raw: data });
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Request timed out'));
            });

            if (options.body) {
                req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
            }
            req.end();
        } catch (e) {
            reject(e);
        }
    });
}

// Provider 1: Loader.to (video-download-api.com) - requires LOADER_API_KEY env var
async function convertViaLoaderTo(videoUrl, format, quality) {
    const apiKey = (process.env.LOADER_API_KEY || process.env.VIDEO_DOWNLOAD_API_KEY || '').trim();
    let fmt = (format || 'mp3').toLowerCase();
    if (fmt === 'mp4') {
        fmt = ['1080', '720', '480', '360'].includes(String(quality)) ? String(quality) : '720';
    } else if (fmt === 'webm') {
        fmt = 'webm';
    }

    let startUrl = `https://loader.to/ajax/download.php?format=${encodeURIComponent(fmt)}&url=${encodeURIComponent(videoUrl)}`;
    if (apiKey) {
        startUrl += `&apikey=${encodeURIComponent(apiKey)}`;
    }

    console.log(`[*] [Loader.to] เริ่มแปลง: ${fmt.toUpperCase()} (${videoUrl})`);

    const startRes = await fetchJson(startUrl, { timeout: 15000 });
    if (startRes.status === 403 || (startRes.data && startRes.data.error_code === 'api_key_required')) {
        throw new Error('Loader.to ต้องใช้ LOADER_API_KEY (กรุณาตั้งค่าใน Environment Variables)');
    }
    if (!startRes.data || !startRes.data.id) {
        throw new Error((startRes.data && startRes.data.message) || 'Loader.to ไม่ตอบสนอง');
    }

    const taskId = startRes.data.id;
    const progressUrl = startRes.data.progress_url || `https://loader.to/ajax/progress.php?id=${taskId}`;

    // Poll up to 25 times x 1.5s (~37.5s) to stay within Vercel maxDuration
    for (let i = 1; i <= 25; i++) {
        await new Promise(r => setTimeout(r, 1500));
        const pRes = await fetchJson(progressUrl, { timeout: 8000 }).catch(() => null);
        if (pRes && pRes.data) {
            if (pRes.data.download_url) {
                return pRes.data.download_url;
            }
            if (pRes.data.success === 1 && !pRes.data.download_url) {
                throw new Error(pRes.data.text || 'Loader.to แปลงไฟล์ไม่สำเร็จ');
            }
        }
    }
    throw new Error('Loader.to ประมวลผลช้าเกินกำหนด');
}

// Provider 2: Cobalt v10/v11 API (supports custom COBALT_API_URL & COBALT_API_KEY)
async function convertViaCobalt(videoUrl, format, quality) {
    const cobaltBaseUrl = (process.env.COBALT_API_URL || 'https://api.cobalt.tools').replace(/\/+$/, '');
    const cobaltApiKey = (process.env.COBALT_API_KEY || '').trim();

    console.log(`[*] [Cobalt] เริ่มดึงลิงก์ตรงจาก ${cobaltBaseUrl}...`);
    const fmt = (format || 'mp3').toLowerCase();
    const isAudio = ['mp3', 'm4a', 'wav', 'flac', 'aac'].includes(fmt);

    const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'YT-Convert-PRO/1.0'
    };
    if (cobaltApiKey) {
        headers['Authorization'] = `Api-Key ${cobaltApiKey}`;
    }

    const res = await fetchJson(`${cobaltBaseUrl}/`, {
        method: 'POST',
        headers,
        body: {
            url: videoUrl,
            downloadMode: isAudio ? 'audio' : 'auto',
            audioFormat: isAudio ? (fmt === 'm4a' ? 'best' : fmt) : 'mp3',
            audioBitrate: isAudio ? String(quality || '320') : '320',
            videoQuality: isAudio ? '720' : String(quality || '720')
        },
        timeout: 15000
    });

    if (res.data) {
        if (res.data.url) {
            return res.data.url;
        }
        if (res.data.status === 'picker' && Array.isArray(res.data.picker) && res.data.picker[0]?.url) {
            return res.data.picker[0].url;
        }
        if (res.data.status === 'error' && res.data.error?.code) {
            throw new Error(`Cobalt API: ${res.data.error.code}`);
        }
    }
    throw new Error('Cobalt API ไม่สามารถสร้างลิงก์ได้');
}

// Master Converter
async function convertVideoSmart(videoUrl, format, quality) {
    const errors = [];

    try {
        return await convertViaLoaderTo(videoUrl, format, quality);
    } catch (err1) {
        errors.push(err1.message);
        console.warn(`[!] Loader.to ล้มเหลว (${err1.message}) -> กำลังสลับไปใช้ Cobalt API...`);
    }

    const tryQuality = (quality === '1080') ? '720' : quality;
    try {
        return await convertViaCobalt(videoUrl, format, tryQuality);
    } catch (err2) {
        errors.push(err2.message);
        console.warn(`[!] Cobalt ล้มเหลว (${err2.message})`);
    }

    if (quality === '1080' && process.env.LOADER_API_KEY) {
        try {
            console.warn(`[!] กำลังพยายามลดความละเอียดลงเหลือ 720p...`);
            return await convertViaLoaderTo(videoUrl, format, '720');
        } catch (err3) {
            errors.push(err3.message);
        }
    }

    const hasMissingKey = !process.env.LOADER_API_KEY && !process.env.VIDEO_DOWNLOAD_API_KEY && !process.env.COBALT_API_KEY;
    if (hasMissingKey) {
        throw new Error('ยังไม่ได้ตั้งค่า API Key บนเซิร์ฟเวอร์ (กรุณาเพิ่ม LOADER_API_KEY หรือ COBALT_API_URL ใน Vercel Environment Variables)');
    }
    throw new Error(`เซิร์ฟเวอร์แปลงไฟล์ไม่ตอบสนอง (${errors.join(' | ')})`);
}

function buildContentDisposition(filename) {
    const clean = (filename || 'download.mp3').replace(/[\r\n"]/g, '_');
    const asciiFallback = clean.replace(/[^\x20-\x7E]/g, '_') || 'download';
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

// Stream Request Handler
function streamFileToClient(fileUrl, filename, req, res, redirectsLeft = 5) {
    if (redirectsLeft <= 0) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Too many redirects from source file server.');
    }

    if (!isAllowedExternalUrl(fileUrl)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('URL สำหรับดาวน์โหลดไฟล์ไม่ถูกต้อง');
    }

    try {
        const target = new URL(fileUrl);
        const protocol = target.protocol === 'https:' ? https : http;

        const proxyReq = protocol.get(fileUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            timeout: 25000
        }, (proxyRes) => {
            if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
                const redirectUrl = proxyRes.headers.location.startsWith('http')
                    ? proxyRes.headers.location
                    : new URL(proxyRes.headers.location, fileUrl).href;
                proxyRes.resume();
                return streamFileToClient(redirectUrl, filename, req, res, redirectsLeft - 1);
            }

            if (proxyRes.statusCode !== 200 && proxyRes.statusCode !== 206) {
                proxyRes.resume();
                res.writeHead(proxyRes.statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end('ไม่สามารถดาวน์โหลดไฟล์ได้จากเซิร์ฟเวอร์ต้นทาง');
            }

            const contentLength = parseInt(proxyRes.headers['content-length'] || '0', 10);
            // On Vercel serverless, files > 4 MB exceed the 4.5 MB response limit -> redirect directly
            if (process.env.VERCEL && contentLength > VERCEL_MAX_PROXY_BYTES) {
                proxyRes.destroy();
                res.writeHead(302, { 'Location': fileUrl });
                return res.end();
            }

            const responseHeaders = {
                'Content-Type': proxyRes.headers['content-type'] || 'application/octet-stream',
                'Content-Disposition': buildContentDisposition(filename),
                'Access-Control-Allow-Origin': '*'
            };

            if (contentLength > 0) {
                responseHeaders['Content-Length'] = String(contentLength);
            }

            res.writeHead(200, responseHeaders);
            proxyRes.pipe(res);

            proxyRes.on('error', (err) => {
                console.error('[!] Stream Error:', err.message);
                if (!res.headersSent) {
                    res.writeHead(500);
                    res.end();
                }
            });
        });

        proxyReq.on('timeout', () => {
            proxyReq.destroy();
            if (!res.headersSent) {
                res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('หมดเวลาการเชื่อมต่อเซิร์ฟเวอร์ต้นทาง');
            }
        });

        proxyReq.on('error', (err) => {
            console.error('[!] Request Proxy Error:', err.message);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('เกิดข้อผิดพลาดขณะเชื่อมต่อเพื่อดาวน์โหลดไฟล์');
            }
        });

    } catch (err) {
        if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('URL สำหรับดาวน์โหลดไฟล์ไม่ถูกต้อง');
        }
    }
}

// Create HTTP Server
const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost:' + PORT}`);
    const pathname = parsedUrl.pathname;

    // 0. API: Health / Config Check
    if (req.method === 'GET' && pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({
            ok: true,
            providers: {
                loaderConfigured: Boolean(process.env.LOADER_API_KEY || process.env.VIDEO_DOWNLOAD_API_KEY),
                cobaltUrl: process.env.COBALT_API_URL || 'https://api.cobalt.tools',
                cobaltKeyConfigured: Boolean(process.env.COBALT_API_KEY)
            }
        }));
    }

    // 1. API: Get Video Info
    if (req.method === 'GET' && pathname === '/api/info') {
        const videoUrl = parsedUrl.searchParams.get('url');
        const videoId = extractVideoId(videoUrl);
        if (!videoId) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ success: false, error: 'ลิงก์ YouTube ไม่ถูกต้อง' }));
        }

        try {
            const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
            const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
            const oRes = await fetchJson(oembedUrl);
            const oData = oRes.data || {};

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({
                success: true,
                info: {
                    id: videoId,
                    url: canonicalUrl,
                    title: oData.title || `YouTube Video (${videoId})`,
                    author: oData.author_name || 'YouTube Creator',
                    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
                }
            }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ success: false, error: err.message }));
        }
    }

    // 2. API: Convert Video/Audio
    if (req.method === 'POST' && pathname === '/api/convert') {
        let bodyStr = '';
        req.on('data', chunk => bodyStr += chunk);
        req.on('end', async () => {
            try {
                const body = JSON.parse(bodyStr || '{}');
                const { url, format = 'mp3', audioQuality = '320', videoQuality = '720', filename: requestedFilename } = body;

                const videoId = extractVideoId(url);
                if (!videoId) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ success: false, error: 'ลิงก์ YouTube ไม่ถูกต้อง' }));
                }

                const cleanFormat = String(format).toLowerCase();
                const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
                const isAudio = ['mp3', 'm4a', 'wav', 'flac', 'aac'].includes(cleanFormat);
                const quality = isAudio ? audioQuality : videoQuality;
                const cacheKey = `${videoId}_${cleanFormat}_${quality}`;

                let rawDownloadUrl = '';
                const cached = CONVERT_CACHE.get(cacheKey);
                if (cached && (Date.now() - cached.time < CACHE_TTL_MS)) {
                    console.log(`[⚡ Cache Hit] ส่งลิงก์ทันที: ${cacheKey}`);
                    rawDownloadUrl = cached.url;
                } else {
                    rawDownloadUrl = await convertVideoSmart(canonicalUrl, cleanFormat, quality);
                    if (CONVERT_CACHE.size >= MAX_CACHE_ENTRIES) {
                        const oldestKey = CONVERT_CACHE.keys().next().value;
                        CONVERT_CACHE.delete(oldestKey);
                    }
                    CONVERT_CACHE.set(cacheKey, { url: rawDownloadUrl, time: Date.now() });
                }

                const filename = requestedFilename
                    ? String(requestedFilename).replace(/[/\\?%*:|"<>]/g, '_').substring(0, 100)
                    : `youtube_${videoId}.${cleanFormat}`;
                const safeProxyUrl = `/api/download?fileUrl=${encodeURIComponent(rawDownloadUrl)}&filename=${encodeURIComponent(filename)}`;

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                return res.end(JSON.stringify({
                    success: true,
                    downloadUrl: safeProxyUrl,
                    directUrl: rawDownloadUrl,
                    format: cleanFormat.toUpperCase(),
                    videoId: videoId,
                    filename: filename
                }));

            } catch (err) {
                console.error('[!] Convert error:', err.message);
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                return res.end(JSON.stringify({
                    success: false,
                    error: err.message || 'เกิดข้อผิดพลาดในการแปลงไฟล์'
                }));
            }
        });
        return;
    }

    // 3. API: Safe Proxy File Downloader
    if (req.method === 'GET' && pathname === '/api/download') {
        const fileUrl = parsedUrl.searchParams.get('fileUrl');
        const filename = parsedUrl.searchParams.get('filename') || 'download.mp3';

        if (!fileUrl) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Missing fileUrl parameter');
        }

        streamFileToClient(fileUrl, filename, req, res);
        return;
    }

    // 4. Static Files
    let safeRelPath = 'index.html';
    try {
        const decoded = decodeURIComponent(pathname);
        safeRelPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    } catch {
        res.writeHead(400);
        return res.end('Bad Request');
    }

    const filePath = path.resolve(PUBLIC_DIR, safeRelPath);
    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403);
        return res.end('Forbidden');
    }

    fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('404 Not Found');
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';

        res.writeHead(200, { 'Content-Type': contentType });
        fs.createReadStream(filePath).pipe(res);
    });
});

if (require.main === module) {
    server.listen(PORT, () => {
        console.log(`====================================================`);
        console.log(`⚡ YT Convert PRO (Stream Proxy Fixed) รันแล้ว!`);
        console.log(`🌐 Google Chrome: http://localhost:${PORT}`);
        console.log(`====================================================`);
    });
}

module.exports = server;
