import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { XMLParser } from 'fast-xml-parser';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const VERSION = '2.1.0';

// Railway normally uses one trusted reverse proxy. Adjust only if your
// deployment has a different, documented proxy chain.
app.set('trust proxy', 1);

const log = (level, event, details = {}) => {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'streamx',
    event,
    ...details
  };
  const line = JSON.stringify(entry);
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
};

const safeError = (error) => ({
  name: error?.name || 'Error',
  message: String(error?.message || 'Unknown error').slice(0, 500)
});

app.use((req, res, next) => {
  req.requestId = randomUUID();
  const started = Date.now();
  res.setHeader('X-Request-ID', req.requestId);

  log('INFO', 'http.request.started', {
    requestId: req.requestId,
    method: req.method,
    path: req.path,
    ip: req.ip
  });

  res.on('finish', () => {
    log(res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARN' : 'INFO',
      'http.request.completed', {
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - started
      });
  });
  next();
});

app.use(cors({ origin: process.env.APP_ORIGIN || true }));
app.use(express.json({ limit: '2mb' }));

app.use('/api', rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    log('WARN', 'api.rate_limit.exceeded', {
      requestId: req.requestId,
      path: req.path,
      ip: req.ip
    });
    res.status(429).json({
      error: 'Too many requests. Please wait and try again.',
      requestId: req.requestId
    });
  }
}));

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) => ['channel', 'programme'].includes(name)
});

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

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    return normalized === '::1' || normalized.startsWith('fc') ||
      normalized.startsWith('fd') || normalized.startsWith('fe80:') ||
      normalized === '::' || normalized.startsWith('::ffff:');
  }
  return true;
}

// Never log full URLs, query strings, usernames, passwords or stream paths.
async function safeFetch(raw, opts = {}, context = {}) {
  const u = validUrl(raw);
  const host = u.hostname;

  log('INFO', 'provider.request.started', {
    requestId: context.requestId,
    providerHost: host,
    action: context.action || 'external_fetch'
  });

  const records = await dns.lookup(host, { all: true }).catch((error) => {
    log('WARN', 'provider.dns_lookup.failed', {
      requestId: context.requestId,
      providerHost: host,
      error: safeError(error)
    });
    return [];
  });

  if (!records.length || records.some(x => isPrivate(x.address))) {
    throw new Error('This host is not publicly reachable. Check the playlist host.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(u, {
      ...opts,
      signal: controller.signal,
      redirect: 'manual',
      headers: {
        'user-agent': 'StreamX Player/2.1',
        ...(opts.headers || {})
      }
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error('Provider redirected the request. Use a supported final URL.');
    }
    if (!response.ok) {
      throw new Error(`Provider returned HTTP ${response.status}`);
    }

    log('INFO', 'provider.request.headers_received', {
      requestId: context.requestId,
      providerHost: host,
      action: context.action || 'external_fetch',
      status: response.status,
      contentType: response.headers.get('content-type') || 'unknown',
      contentLength: response.headers.get('content-length') || 'unknown'
    });
    return response;
  } catch (error) {
    log('ERROR', 'provider.request.failed', {
      requestId: context.requestId,
      providerHost: host,
      action: context.action || 'external_fetch',
      error: safeError(error)
    });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readLimitedResponse(response, maxBytes, label, context = {}) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    log('WARN', 'provider.response.rejected_size', {
      requestId: context.requestId,
      action: context.action,
      label,
      contentLength,
      maxBytes
    });
    throw new Error(`${label} exceeds the allowed response size (${maxBytes / 1024 / 1024} MB)`);
  }

  if (!response.body) throw new Error(`${label} returned an empty response`);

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
        log('WARN', 'provider.response.rejected_size', {
          requestId: context.requestId,
          action: context.action,
          label,
          bytesRead: total,
          maxBytes
        });
        throw new Error(`${label} exceeds the allowed response size (${maxBytes / 1024 / 1024} MB)`);
      }
      chunks.push(value);
    }
  } catch (error) {
    log('ERROR', 'provider.response.read_failed', {
      requestId: context.requestId,
      action: context.action,
      label,
      bytesRead: total,
      error: safeError(error)
    });
    throw error;
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  log('INFO', 'provider.response.read_completed', {
    requestId: context.requestId,
    action: context.action,
    label,
    bytes: total
  });
  return new TextDecoder().decode(result);
}

function sendError(res, req, status, event, error, extra = {}) {
  log('ERROR', event, {
    requestId: req.requestId,
    path: req.path,
    ...extra,
    error: safeError(error)
  });
  res.status(status).json({
    error: error?.message || 'Request failed',
    requestId: req.requestId
  });
}

app.get('/api/health', (req, res) => {
  log('INFO', 'health.check', { requestId: req.requestId });
  res.json({ ok: true, app: 'StreamX', version: VERSION });
});

app.post('/api/playlist', async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url) throw new Error('Playlist URL is required');

    const parsedUrl = validUrl(url);
    const response = await safeFetch(url, {}, {
      requestId: req.requestId,
      action: 'm3u_playlist'
    });
    const text = await readLimitedResponse(
      response, 15 * 1024 * 1024, 'Playlist',
      { requestId: req.requestId, action: 'm3u_playlist' }
    );

    if (!text.trimStart().startsWith('#EXTM3U')) {
      throw new Error('The URL did not return a valid M3U playlist');
    }

    log('INFO', 'playlist.loaded', {
      requestId: req.requestId,
      providerHost: parsedUrl.hostname,
      characters: text.length
    });
    res.json({ content: text, requestId: req.requestId });
  } catch (error) {
    sendError(res, req, 400, 'playlist.load.failed', error);
  }
});

app.post('/api/xtream', async (req, res) => {
  let action = 'unknown';
  let providerHost = 'unknown';
  try {
    const {
      server, username, password,
      action: requestedAction = 'get_live_streams',
      category_id, series_id
    } = req.body || {};
    action = requestedAction;

    if (!server || !username || !password) {
      throw new Error('Server, username and password are required');
    }

    const serverUrl = validUrl(server);
    providerHost = serverUrl.hostname;
    const base = serverUrl.origin;

    const supportedActions = [
      'player_api.php', 'xmltv.php', 'get_live_streams',
      'get_vod_streams', 'get_series', 'get_live_categories',
      'get_vod_categories', 'get_series_categories',
      'get_short_epg', 'get_series_info'
    ];
    if (!supportedActions.includes(action)) {
      throw new Error('Unsupported provider action');
    }

    log('INFO', 'xtream.action.started', {
      requestId: req.requestId,
      action,
      providerHost,
      hasCategoryId: Boolean(category_id),
      hasSeriesId: Boolean(series_id)
    });

    let url;
    if (action === 'xmltv.php') {
      url = `${base}/xmltv.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
    } else {
      const target = new URL('/player_api.php', base);
      target.searchParams.set('username', username);
      target.searchParams.set('password', password);
      if (action !== 'player_api.php') target.searchParams.set('action', action);
      if (category_id) target.searchParams.set('category_id', category_id);
      if (series_id) target.searchParams.set('series_id', series_id);
      url = target.toString();
    }

    const response = await safeFetch(url, {}, {
      requestId: req.requestId,
      action
    });

    const categoryActions = ['get_vod_categories', 'get_series_categories'];
    const catalogueActions = ['get_vod_streams', 'get_series'];
    const maxBytes =
      action === 'player_api.php' || categoryActions.includes(action) ? 2 * 1024 * 1024 :
      catalogueActions.includes(action) && category_id ? 15 * 1024 * 1024 :
      action === 'get_live_streams' ? 25 * 1024 * 1024 : 2 * 1024 * 1024;

    const label = action === 'player_api.php' ? 'Authentication response' :
      categoryActions.includes(action) ? 'Provider category list' :
      catalogueActions.includes(action) ? 'Selected category catalogue' :
      'Provider response';

    const body = await readLimitedResponse(response, maxBytes, label, {
      requestId: req.requestId, action
    });

    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error('Provider returned invalid JSON. Check the server URL and provider API.');
    }
    if (!data || typeof data !== 'object') throw new Error('Invalid provider response');
    if (action === 'player_api.php' && Array.isArray(data)) {
      throw new Error('Provider returned a catalogue instead of account information');
    }

    const itemCount = Array.isArray(data) ? data.length : undefined;
    log('INFO', 'xtream.action.completed', {
      requestId: req.requestId,
      action,
      providerHost,
      itemCount,
      responseBytes: Buffer.byteLength(body)
    });
    res.json({ data, requestId: req.requestId });
  } catch (error) {
    sendError(res, req, 400, 'xtream.action.failed', error, {
      action,
      providerHost
    });
  }
});

app.post('/api/epg', async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url) throw new Error('EPG URL is required');
    const parsedUrl = validUrl(url);
    const response = await safeFetch(url, {}, {
      requestId: req.requestId,
      action: 'epg'
    });
    const xml = await readLimitedResponse(
      response, 35 * 1024 * 1024, 'EPG file',
      { requestId: req.requestId, action: 'epg' }
    );
    const data = parser.parse(xml);
    const result = data.tv || data;
    log('INFO', 'epg.loaded', {
      requestId: req.requestId,
      providerHost: parsedUrl.hostname,
      programmeCount: Array.isArray(result.programme) ? result.programme.length : 0
    });
    res.json({ data: result, requestId: req.requestId });
  } catch (error) {
    sendError(res, req, 400, 'epg.load.failed', error);
  }
});

// Unknown API routes are logged distinctly before the frontend fallback.
app.use('/api', (req, res) => {
  log('WARN', 'api.route.not_found', {
    requestId: req.requestId,
    method: req.method,
    path: req.path
  });
  res.status(404).json({ error: 'API route not found', requestId: req.requestId });
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, '../dist');
app.use(express.static(dist));
app.get('*', (req, res) => {
  res.sendFile(path.join(dist, 'index.html'));
});

app.use((error, req, res, next) => {
  sendError(res, req, 500, 'server.unhandled_error', error);
});

const server = app.listen(PORT, '0.0.0.0', () => {
  log('INFO', 'server.started', {
    port: PORT,
    version: VERSION,
    node: process.version,
    environment: process.env.NODE_ENV || 'development'
  });
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('WARN', 'server.shutdown.started', { signal });
    server.close(() => {
      log('INFO', 'server.shutdown.completed', { signal });
      process.exit(0);
    });
    setTimeout(() => {
      log('ERROR', 'server.shutdown.forced', { signal });
      process.exit(1);
    }, 10000).unref();
  });
}

process.on('unhandledRejection', (reason) => {
  log('ERROR', 'process.unhandled_rejection', {
    error: safeError(reason)
  });
});
process.on('uncaughtException', (error) => {
  log('ERROR', 'process.uncaught_exception', {
    error: safeError(error)
  });
  process.exit(1);
});
