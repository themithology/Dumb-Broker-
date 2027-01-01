#!/usr/bin/env node
/**
 * postinstall — downloads the yt-dlp binary for the current platform.
 * Runs automatically on `npm install` (including Pterodactyl's auto-install).
 * No Python, no pip, no manual steps.
 *
 * On CI, skips the download — the server auto-downloads on startup and
 * CI jobs install yt-dlp via pip directly.
 */

import { spawn } from 'node:child_process';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.resolve(__dirname, '..', 'node_modules', '.bin');
const BIN_PATH = path.join(BIN_DIR, 'yt-dlp');

function getPlatform() {
  const platform = os.platform();
  const arch = os.arch();

  if (platform === 'linux' && arch === 'x64') return { name: 'yt-dlp', os: 'linux', arch: 'x86_64' };
  if (platform === 'linux' && arch === 'arm64') return { name: 'yt-dlp', os: 'linux', arch: 'aarch64' };
  if (platform === 'linux' && arch === 'arm') return { name: 'yt-dlp', os: 'linux', arch: 'armv7l' };
  if (platform === 'darwin' && arch === 'x64') return { name: 'yt-dlp', os: 'macos', arch: 'x86_64' };
  if (platform === 'darwin' && arch === 'arm64') return { name: 'yt-dlp', os: 'macos', arch: 'arm64' };
  if (platform === 'win32' && arch === 'x64') return { name: 'yt-dlp.exe', os: 'windows', arch: 'x86_64' };

  return null;
}

function download(url, dest, retries = 3) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const file = fs.createWriteStream(dest);
      const request = https.get(url, { timeout: 30000 }, (response) => {
        if (response.statusCode === 302 || response.statusCode === 301) {
          file.close();
          fs.unlinkSync(dest);
          const redirect = response.headers.location;
          if (left > 0) {
            download(redirect, dest, left - 1).then(resolve).catch((e) => {
              if (left <= 0) reject(e);
              else setTimeout(() => attempt(left - 1), 2000);
            });
          } else {
            reject(new Error('Too many redirects'));
          }
          return;
        }
        if (response.statusCode !== 200) {
          file.close();
          fs.unlinkSync(dest);
          if (left > 0) {
            setTimeout(() => attempt(left - 1), 2000);
          } else {
            reject(new Error(`HTTP ${response.statusCode}`));
          }
          return;
        }
        response.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      });
      request.on('error', (e) => {
        file.close();
        fs.unlinkSync(dest);
        if (left > 0) {
          setTimeout(() => attempt(left - 1), 2000);
        } else {
          reject(e);
        }
      });
      request.on('timeout', () => {
        request.destroy();
        if (left > 0) {
          setTimeout(() => attempt(left - 1), 2000);
        } else {
          reject(new Error('Request timeout'));
        }
      });
    };
    attempt(retries);
  });
}

async function main() {
  // Skip on CI — server auto-downloads on startup; CI installs yt-dlp via pip.
  if (process.env.CI || process.env.GITHUB_ACTIONS) {
    console.log('[postinstall] CI detected — skipping yt-dlp download (server will auto-download on startup)');
    process.exit(0);
  }

  const target = getPlatform();
  if (!target) {
    console.log(`[postinstall] Unsupported platform (${os.platform()}/${os.arch()}) — skipping yt-dlp download.`);
    console.log('[postinstall] Install yt-dlp manually: https://github.com/yt-dlp/yt-dlp/releases');
    process.exit(0);
  }

  // Check if binary already exists
  if (fs.existsSync(BIN_PATH)) {
    try {
      const result = await new Promise((resolve) => {
        const proc = spawn(BIN_PATH, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        proc.stdout.on('data', (d) => { out += d.toString(); });
        proc.on('close', (code) => resolve(code === 0 ? out.trim() : null));
        proc.on('error', () => resolve(null));
      });
      if (result) {
        console.log(`[postinstall] yt-dlp already installed (v${result}) — skipping download.`);
        return;
      }
    } catch {
      // Binary exists but doesn't work — re-download
    }
  }

  console.log(`[postinstall] Downloading yt-dlp for ${target.os}/${target.arch}...`);

  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${target.name}`;

  try {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    await download(url, BIN_PATH);
    fs.chmodSync(BIN_PATH, 0o755);
    console.log(`[postinstall] yt-dlp installed at ${BIN_PATH}`);
  } catch (e) {
    console.error(`[postinstall] Failed to download yt-dlp: ${e.message}`);
    console.log('[postinstall] You can install it manually: https://github.com/yt-dlp/yt-dlp/releases');
    // Don't fail the install — the server can still run without trailer streaming
    process.exit(0);
  }
}

main();
