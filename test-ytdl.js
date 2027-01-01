#!/usr/bin/env node
// STANDALONE TEST ENDPOINT — not part of the project.
// Tests whether yt-dlp can download YouTube videos from this server.
//
// Routes:
//   GET /health           — server health
//   GET /info?url=<URL>   — get video info (title, duration, formats)
//   GET /download?url=<URL> — download video and stream to browser
//   GET /stream?url=<URL>  — resolve + stream (same as download)
//
// Usage:
//   node test-ytdl.js
//   Then open http://localhost:4500/download?url=https://youtu.be/dQw4w9WgXcQ

import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PORT = 4500;
const HOST = '0.0.0.0';

function send(res, status, body, type = 'application/json') {
  const headers = { 'Content-Type': type };
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    res.writeHead(status, headers);
    res.end(body);
  } else {
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  }
}

// Run yt-dlp with given args, stream stdout/stderr, resolve with exit code.
function runYtDlp(args, onLine) {
  return new Promise((resolve) => {
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      if (onLine) onLine('out', s);
    });
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      if (onLine) onLine('err', s);
    });
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Get video info (JSON) from yt-dlp.
async function getVideoInfo(url) {
  const { code, stdout, stderr } = await runYtDlp([
    '--no-warnings',
    '--no-playlist',
    '--print', '%(title)s|%(duration)s|%(upload_date)s',
    '--skip-download',
    url,
  ]);
  if (code !== 0) {
    return { error: stderr.trim() || `exit ${code}`, code };
  }
  const line = stdout.trim().split('\n').pop();
  if (!line) return { error: 'no output' };
  const [title, duration, upload_date] = line.split('|');
  return { title, duration, upload_date, ok: true };
}

// Download video and stream to response.
async function downloadVideo(url, res) {
  const proc = spawn('yt-dlp', [
    '--no-warnings',
    '--no-playlist',
    '-f', 'bv*[height<=720]+ba/b[height<=720]',
    '-o', '-',  // stdout
    '--force-keyframes-at-cuts',
    url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  proc.stdout.on('data', (chunk) => {
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'inline',
      });
    }
    res.write(chunk);
  });

  proc.on('close', (code) => {
    if (code !== 0 && !res.headersSent) {
      send(res, 500, { error: stderr.trim() || `yt-dlp exit ${code}` });
    } else {
      res.end();
    }
  });

  proc.on('error', (e) => {
    if (!res.headersSent) {
      send(res, 500, { error: e.message });
    } else {
      res.end();
    }
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;

  if (p === '/health' || p === '/') {
    return send(res, 200, { ok: true, service: 'yt-dlp test endpoint', time: new Date().toISOString() });
  }

  if (p === '/info') {
    const url = u.searchParams.get('url');
    if (!url) return send(res, 400, { error: 'missing url param' });
    const info = await getVideoInfo(url);
    return send(res, info.ok ? 200 : 400, info);
  }

  if (p === '/download' || p === '/stream') {
    const url = u.searchParams.get('url');
    if (!url) return send(res, 400, { error: 'missing url param' });
    return downloadVideo(url, res);
  }

  return send(res, 404, {
    error: 'not found',
    usage: 'GET /health  |  GET /info?url=  |  GET /download?url=',
  });
});

server.listen(PORT, HOST, () => {
  console.log(`yt-dlp test endpoint listening on ${HOST}:${PORT}`);
  console.log(`  health:  http://localhost:${PORT}/health`);
  console.log(`  info:    http://localhost:${PORT}/info?url=https://youtu.be/dQw4w9WgXcQ`);
  console.log(`  download: http://localhost:${PORT}/download?url=https://youtu.be/dQw4w9WgXcQ`);
});
