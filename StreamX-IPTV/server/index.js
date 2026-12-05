
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { XMLParser } from 'fast-xml-parser';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
const PORT = process.env.PORT || 3000;

// Railway reverse proxy configuration
app.set('trust proxy', 1);

// Middleware
app.use(cors({
  origin: process.env.APP_ORIGIN || true
}));

app.use(express.json({ limit: '2mb' }));

app.use('/api', rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false
}));

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) => ['channel', 'programme'].includes(name)
});

// Validate URLs
function validUrl(raw) {
  let u;

  try {
    u = new URL(raw);
  } catch {
    throw new Error('Enter a valid URL');
  }

  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are supported');
  }

  if (u.username || u.password) {
    throw new Error('Do not embed credentials in the URL');
  }

  return u;
}

// Block private network addresses
function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);

    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }

  if (net.isIPv6(ip)) {
    return (
      ip === '::1' ||
      ip.startsWith('fc') ||
      ip.startsWith('fd') ||
      ip.startsWith('fe80:') ||
      ip === '::'
    );
  }

  return true;
}

// Safe provider request with timeout
async function safeFetch(raw, opts = {}) {
  const u = validUrl(raw);

  const records = await dns.lookup(u.hostname, {
    all: true
  }).catch(() => []);

  if (
    !records.length ||
    records.some(x => isPrivate(x.address))
  ) {
    throw new Error(
      'This host is not publicly reachable. Check the playlist host.'
    );
  }

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    15000
  );

  try {
    const r = await fetch(u, {
      ...opts,
      signal: controller.signal,
      redirect: 'manual',
      headers: {
        'user-agent': 'StreamX Player/2.0',
        ...(opts.headers || {})
      }
    });

    if (r.status >= 300 && r.status < 400) {
      throw new Error(
        'Provider redirected the request. Use a supported final URL.'
      );
    }

    if (!r.ok) {
      throw new Error(`Provider returned HTTP ${r.status}`);
    }

    return r;
  } finally {
    clearTimeout(timer);
  }
}

// Read response with a strict size limit
async function readLimitedResponse(response, maxBytes, label) {
  const contentLength = Number(
    response.headers.get('content-length')
  );

  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(
      `${label} exceeds the allowed response size (${maxBytes / 1024 / 1024} MB)`
    );
  }

  if (!response.body) {
    throw new Error(`${label} returned an empty response`);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      total += value.byteLength;

      if (total > maxBytes) {
        await reader.cancel();

        throw new Error(
          `${label} exceeds the allowed response size (${maxBytes / 1024 / 1024} MB)`
        );
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(result);
}

// Health check
app.get('/api/health', (_, res) => {
  res.json({
    ok: true,
    app: 'StreamX',
    version: '2.0.1'
  });
});

// M3U playlist endpoint
app.post('/api/playlist', async (req, res) => {
  try {
    const { url } = req.body || {};

    if (!url) {
      return res.status(400).json({
        error: 'Playlist URL is required'
      });
    }

    const r = await safeFetch(url);

    const text = await readLimitedResponse(
      r,
      15 * 1024 * 1024,
      'Playlist'
    );

    if (!text.trimStart().startsWith('#EXTM3U')) {
      throw new Error(
        'The URL did not return a valid M3U playlist'
      );
    }

    res.json({ content: text });

  } catch (e) {
    res.status(400).json({
      error: e.message || 'Unable to load playlist'
    });
  }
});

// Xtream Codes API
app.post('/api/xtream', async (req, res) => {
  try {
    const {
      server,
      username,
      password,
      action = 'get_live_streams',
      category_id,
      series_id
    } = req.body || {};

    if (!server || !username || !password) {
      return res.status(400).json({
        error: 'Server, username and password are required'
      });
    }

    const base = validUrl(server).origin;

    const supportedActions = [
      'player_api.php',
      'xmltv.php',
      'get_live_streams',
      'get_vod_streams',
      'get_series',
      'get_live_categories',
      'get_vod_categories',
      'get_series_categories',
      'get_short_epg',
      'get_series_info'
    ];

    if (!supportedActions.includes(action)) {
      return res.status(400).json({
        error: 'Unsupported provider action'
      });
    }

    let url;

    if (action === 'xmltv.php') {
      url =
        `${base}/xmltv.php?username=${encodeURIComponent(username)}` +
        `&password=${encodeURIComponent(password)}`;

    } else {
      const u = new URL('/player_api.php', base);

      u.searchParams.set('username', username);
      u.searchParams.set('password', password);

      if (action !== 'player_api.php') {
        u.searchParams.set('action', action);
      }

      if (category_id) {
        u.searchParams.set('category_id', category_id);
      }

      if (series_id) {
        u.searchParams.set('series_id', series_id);
      }

      url = u.toString();
    }

    const r = await safeFetch(url);

    // Authentication responses are kept small.
    // Catalogues have a separate, larger limit.
    const categoryActions = ['get_vod_categories', 'get_series_categories'];
    const catalogueActions = ['get_vod_streams', 'get_series'];
    const maxBytes = action === 'player_api.php' || categoryActions.includes(action)
      ? 2 * 1024 * 1024
      : catalogueActions.includes(action) && category_id
        ? 15 * 1024 * 1024
        : action === 'get_live_streams'
          ? 25 * 1024 * 1024
          : 2 * 1024 * 1024;

    const body = await readLimitedResponse(
      r,
      maxBytes,
      action === 'player_api.php'
        ? 'Authentication response'
        : categoryActions.includes(action)
          ? 'Provider category list'
          : catalogueActions.includes(action)
            ? 'Selected category catalogue'
            : 'Provider response'
    );

    let data;

    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(
        'Provider returned an invalid JSON response. Check the server URL and provider API.'
      );
    }

    if (
      !data ||
      typeof data !== 'object'
    ) {
      throw new Error('Invalid provider response');
    }

    if (action === 'player_api.php' && Array.isArray(data)) {
      throw new Error(
        'Provider returned a catalogue instead of account information'
      );
    }

    res.json({ data });

  } catch (e) {
    console.error('Xtream API error:', e.message);

    res.status(400).json({
      error: e.message || 'Provider connection failed'
    });
  }
});

// XMLTV EPG endpoint
app.post('/api/epg', async (req, res) => {
  try {
    const { url } = req.body || {};

    if (!url) {
      return res.status(400).json({
        error: 'EPG URL is required'
      });
    }

    const r = await safeFetch(url);

    const xml = await readLimitedResponse(
      r,
      35 * 1024 * 1024,
      'EPG file'
    );

    const data = parser.parse(xml);

    res.json({
      data: data.tv || data
    });

  } catch (e) {
    res.status(400).json({
      error: e.message || 'Unable to load EPG'
    });
  }
});

// Serve frontend
const __dirname = path.dirname(
  fileURLToPath(import.meta.url)
);

const dist = path.resolve(__dirname, '../dist');

app.use(express.static(dist));

app.get('*', (req, res) => {
  res.sendFile(path.join(dist, 'index.html'));
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`StreamX listening on ${PORT}`);
});
