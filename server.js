'use strict';

// MP3 -> FLAC / WAV converter. Local web UI, zero npm dependencies.
// Only Node built-ins are used so the folder stays portable.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const ROOT = __dirname;
const BIN = path.join(ROOT, 'bin');
const FFMPEG = path.join(BIN, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const FFPROBE = path.join(BIN, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
const TMP = path.join(os.tmpdir(), 'mp3conv');

// The server spawns processes with paths taken from requests, so every /api/*
// call must carry this token. Without it any web page you happen to have open
// could drive this server through localhost.
const TOKEN = crypto.randomBytes(16).toString('hex');
const HOST = '127.0.0.1';
const PORT_START = 8787;
const POOL = Math.max(1, Math.min(4, os.cpus().length - 1));

const jobs = new Map(); // jobId -> job

// ---------------------------------------------------------------- helpers

function jsonResponse(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function readBody(req, limit = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Файл слишком большой'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 4 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

// Run a short PowerShell snippet and return stdout. Used for the native
// file/folder dialogs, which are the only way to learn real absolute paths.
function powershell(script) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    );
  });
}

// A WinForms dialog spawned from a background process opens behind the browser
// unless it is given a topmost owner window.
const PS_OWNER = `
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Size = New-Object System.Drawing.Size(1,1)
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-2000,-2000)
$owner.Show()
$owner.Activate()
`;

async function pickFiles() {
  const out = await powershell(`
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    ${PS_OWNER}
    $d = New-Object System.Windows.Forms.OpenFileDialog
    $d.Title = 'Выберите аудиофайлы'
    $d.Filter = 'Аудио (*.mp3;*.wav;*.flac)|*.mp3;*.wav;*.flac|MP3 (*.mp3)|*.mp3|WAV (*.wav)|*.wav|FLAC (*.flac)|*.flac|Все файлы (*.*)|*.*'
    $d.Multiselect = $true
    if ($d.ShowDialog($owner) -eq 'OK') { $d.FileNames | ForEach-Object { $_ } }
    $owner.Close()
  `);
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

async function pickFolder() {
  const out = await powershell(`
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    ${PS_OWNER}
    $d = New-Object System.Windows.Forms.FolderBrowserDialog
    $d.Description = 'Куда сохранять результат'
    if ($d.ShowDialog($owner) -eq 'OK') { Write-Output $d.SelectedPath }
    $owner.Close()
  `);
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || null;
}

function ffprobeDuration(file) {
  return new Promise((resolve) => {
    execFile(
      FFPROBE,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
      { windowsHide: true },
      (err, stdout) => {
        const v = parseFloat(String(stdout).trim());
        resolve(err || !isFinite(v) || v <= 0 ? 0 : v);
      }
    );
  });
}

// A client claiming temp:true makes the server delete that file afterwards, so
// verify the path really is one of our own uploads before believing it.
function insideTmp(fp) {
  const rel = path.relative(TMP, fp);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Remove an upload together with the folder it was placed in.
async function removeUpload(fp) {
  if (!insideTmp(fp)) return;
  const dir = path.dirname(fp);
  if (insideTmp(dir)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  else await fsp.rm(fp, { force: true }).catch(() => {});
}

// Pick a name that does not exist yet: "track.flac" -> "track (2).flac".
async function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, base + ext);
  let n = 2;
  for (;;) {
    try {
      await fsp.access(candidate);
      candidate = path.join(dir, `${base} (${n})${ext}`);
      n += 1;
    } catch {
      return candidate;
    }
  }
}

function buildArgs(input, output, s) {
  const args = ['-hide_banner', '-nostdin', '-y', '-i', input, '-map', '0:a:0'];
  const keepTags = s.tags !== false;
  // FLAC and MP3 can carry cover art; WAV cannot. The optional map means files
  // without a picture stream do not fail.
  const art = keepTags && s.format !== 'wav';
  if (art) args.push('-map', '0:v?', '-c:v', 'copy', '-disposition:v', 'attached_pic');
  else args.push('-vn');

  if (s.format === 'flac') {
    args.push('-c:a', 'flac', '-compression_level', String(s.compression ?? 8));
    args.push('-sample_fmt', s.bits === 24 ? 's32' : 's16');
  } else if (s.format === 'mp3') {
    args.push('-c:a', 'libmp3lame');
    // VBR V0 averages ~245 kbps and beats CBR 320 per byte; CBR is offered
    // because some old hardware players insist on it.
    if (s.mp3q === 'v0') args.push('-q:a', '0');
    else args.push('-b:a', `${s.mp3q}k`);
    // Explorer and older players read ID3v2.3 more reliably than the 2.4
    // default. Bit depth does not apply to a lossy codec, so s.bits is ignored.
    args.push('-id3v2_version', '3');
  } else {
    args.push('-c:a', s.bits === 24 ? 'pcm_s24le' : 'pcm_s16le');
  }

  if (s.rate) args.push('-ar', String(s.rate));
  args.push('-map_metadata', keepTags ? '0' : '-1');
  // Output goes to a .part file, so the muxer must be named explicitly —
  // ffmpeg would otherwise try to infer it from the ".part" extension.
  args.push('-f', s.format === 'flac' ? 'flac' : s.format === 'mp3' ? 'mp3' : 'wav');
  args.push('-progress', 'pipe:1', '-nostats', output);
  return args;
}

// Resolves with {ok, error?} rather than throwing, so one bad file never
// derails the rest of the batch.
async function convertOne(item, s, job, onProgress) {
  const src = item.path;
  const ext = s.format === 'flac' ? '.flac' : s.format === 'mp3' ? '.mp3' : '.wav';
  const base = path.basename(src, path.extname(src));
  const dir = s.outDir || path.dirname(src);

  let finalPath;
  try {
    await fsp.mkdir(dir, { recursive: true });
    finalPath = await uniquePath(dir, base, ext);
  } catch (e) {
    return { ok: false, error: `Не удалось создать папку вывода: ${e.message}` };
  }

  // Write to .part and rename on success so a failure never leaves a
  // half-written file that looks valid.
  const partPath = finalPath + '.part';
  const duration = await ffprobeDuration(src);

  const outcome = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(FFMPEG, buildArgs(src, partPath, s), { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: `Не удалось запустить ffmpeg: ${e.message}` });
    }
    job.children.add(child);

    let stderr = '';
    let carry = '';
    let settled = false;
    const settle = (v) => {
      if (settled) return;
      settled = true;
      job.children.delete(child);
      resolve(v);
    };

    child.stdout.on('data', (chunk) => {
      carry += chunk.toString('utf8');
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() || '';
      for (const line of lines) {
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        // ffmpeg reports microseconds under both key names depending on build.
        const key = line.slice(0, eq).trim();
        if (key !== 'out_time_us' && key !== 'out_time_ms') continue;
        const us = parseInt(line.slice(eq + 1).trim(), 10);
        if (isFinite(us) && duration > 0) {
          onProgress(Math.max(0, Math.min(99, (us / 1e6 / duration) * 100)));
        }
      }
    });

    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    child.on('error', (err) => settle({ ok: false, error: `Не удалось запустить ffmpeg: ${err.message}` }));

    child.on('close', (code) => {
      if (job.cancelled) return settle({ ok: false, cancelled: true, error: 'Отменено' });
      if (code !== 0) {
        const tail = stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 300);
        return settle({ ok: false, error: tail || `ffmpeg завершился с кодом ${code}` });
      }
      settle({ ok: true });
    });
  });

  if (!outcome.ok) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    return outcome;
  }

  try {
    await fsp.rename(partPath, finalPath);
  } catch (e) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    return { ok: false, error: `Не удалось сохранить файл: ${e.message}` };
  }

  let size = 0;
  try {
    size = (await fsp.stat(finalPath)).size;
  } catch {}
  return { ok: true, output: finalPath, size };
}

async function runJob(job) {
  const { items, settings } = job;
  let next = 0;

  const worker = async () => {
    for (;;) {
      if (job.cancelled) return;
      const i = next++;
      if (i >= items.length) return;
      const item = items[i];

      job.emit({ type: 'start', index: i });
      const res = await convertOne(item, settings, job, (pct) => {
        job.emit({ type: 'progress', index: i, pct });
      });
      job.results[i] = res;
      job.emit({
        type: 'done',
        index: i,
        ok: res.ok,
        error: res.error || null,
        output: res.output || null,
        size: res.size || 0,
        cancelled: !!res.cancelled,
      });
    }
  };

  await Promise.all(Array.from({ length: Math.min(POOL, items.length) }, worker));

  // Clean up anything that was uploaded through drag & drop.
  for (const item of items) {
    if (item.temp) await removeUpload(item.path);
  }

  job.finished = true;
  job.emit({ type: 'all-done', cancelled: job.cancelled });
  setTimeout(() => jobs.delete(job.id), 120000);
}

// ---------------------------------------------------------------- routes

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/api/env' && req.method === 'GET') {
    const present = fs.existsSync(FFMPEG) && fs.existsSync(FFPROBE);
    let version = null;
    if (present) {
      version = await new Promise((resolve) => {
        execFile(FFMPEG, ['-version'], { windowsHide: true }, (err, stdout) => {
          if (err) return resolve(null);
          const m = String(stdout).match(/ffmpeg version (\S+)/);
          resolve(m ? m[1] : 'unknown');
        });
      });
    }
    return jsonResponse(res, 200, { ffmpeg: present && !!version, version, pool: POOL });
  }

  if (p === '/api/pick-files' && req.method === 'POST') {
    try {
      const files = (await pickFiles()).filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
      return jsonResponse(res, 200, { files });
    } catch (e) {
      return jsonResponse(res, 500, { error: `Не удалось открыть диалог: ${e.message}` });
    }
  }

  if (p === '/api/pick-folder' && req.method === 'POST') {
    try {
      return jsonResponse(res, 200, { folder: await pickFolder() });
    } catch (e) {
      return jsonResponse(res, 500, { error: `Не удалось открыть диалог: ${e.message}` });
    }
  }

  // Drag & drop gives bytes only, never a real path, so store them in temp.
  if (p === '/api/upload' && req.method === 'POST') {
    // HTTP headers are latin-1, so the client percent-encodes the name.
    let name = 'audio.mp3';
    try {
      name = decodeURIComponent(String(req.headers['x-filename'] || '')) || name;
    } catch {}
    const safe = path.basename(name).replace(/[\\/:*?"<>|]/g, '_') || 'audio.mp3';
    try {
      // Uniqueness goes into a per-upload subfolder, not into the file name:
      // the output name is derived from the file name, so a prefix here would
      // end up in the user's music library.
      const dir = path.join(TMP, crypto.randomBytes(6).toString('hex'));
      await fsp.mkdir(dir, { recursive: true });
      const dest = path.join(dir, safe);
      await fsp.writeFile(dest, await readBody(req));
      return jsonResponse(res, 200, { path: dest, name: safe });
    } catch (e) {
      return jsonResponse(res, 500, { error: e.message });
    }
  }

  if (p === '/api/convert' && req.method === 'POST') {
    if (!fs.existsSync(FFMPEG)) {
      return jsonResponse(res, 400, { error: 'ffmpeg не найден. Запустите setup.bat.' });
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      return jsonResponse(res, 400, { error: 'Некорректный запрос' });
    }

    const raw = Array.isArray(body.items) ? body.items : [];
    const items = [];
    for (const it of raw) {
      const fp = typeof it?.path === 'string' ? it.path : '';
      if (!fp || !path.isAbsolute(fp)) continue;
      try {
        if (!fs.statSync(fp).isFile()) continue;
      } catch {
        continue;
      }
      items.push({ path: fp, temp: !!it.temp && insideTmp(fp), name: it.name || path.basename(fp) });
    }
    if (!items.length) return jsonResponse(res, 400, { error: 'Нет файлов для конвертации' });

    const bits = body.bits === 24 ? 24 : 16;
    const rate = [44100, 48000].includes(Number(body.rate)) ? Number(body.rate) : null;
    let compression = parseInt(body.compression, 10);
    if (!isFinite(compression) || compression < 0 || compression > 12) compression = 8;
    const mp3q = ['v0', '320', '256', '192', '128'].includes(String(body.mp3q))
      ? String(body.mp3q)
      : '320';

    let outDir = null;
    if (typeof body.outDir === 'string' && body.outDir.trim() && path.isAbsolute(body.outDir)) {
      outDir = body.outDir.trim();
    }
    // Uploaded files have no source folder, so they need somewhere to land.
    if (!outDir && items.some((i) => i.temp)) {
      outDir = path.join(os.homedir(), 'Music', 'converted');
    }

    const id = crypto.randomBytes(8).toString('hex');
    const job = {
      id,
      items,
      settings: {
        format: ['flac', 'wav', 'mp3'].includes(body.format) ? body.format : 'wav',
        bits,
        rate,
        compression,
        mp3q,
        outDir,
        tags: body.tags !== false,
      },
      results: [],
      children: new Set(),
      cancelled: false,
      finished: false,
      listeners: new Set(),
      buffer: [],
      emit(ev) {
        this.buffer.push(ev);
        for (const l of this.listeners) l(ev);
      },
    };
    jobs.set(id, job);
    runJob(job).catch((e) => job.emit({ type: 'all-done', error: e.message }));
    return jsonResponse(res, 200, { jobId: id, count: items.length, outDir });
  }

  if (p === '/api/progress' && req.method === 'GET') {
    const job = jobs.get(url.searchParams.get('job') || '');
    if (!job) return jsonResponse(res, 404, { error: 'Задание не найдено' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    for (const ev of job.buffer) send(ev); // replay so nothing is missed
    if (job.finished) return res.end();

    job.listeners.add(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    const cleanup = () => {
      clearInterval(ping);
      job.listeners.delete(send);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return undefined;
  }

  if (p === '/api/cancel' && req.method === 'POST') {
    let body = {};
    try {
      body = await readJson(req);
    } catch {}
    const job = jobs.get(body.jobId || '');
    if (job) {
      job.cancelled = true;
      for (const c of job.children) c.kill();
    }
    return jsonResponse(res, 200, { ok: true });
  }

  if (p === '/api/reveal' && req.method === 'POST') {
    let body = {};
    try {
      body = await readJson(req);
    } catch {}
    const target = typeof body.path === 'string' ? body.path : '';
    if (!target || !path.isAbsolute(target) || !fs.existsSync(target)) {
      return jsonResponse(res, 400, { error: 'Папка не найдена' });
    }
    spawn('explorer.exe', [path.normalize(target)], { detached: true, stdio: 'ignore' }).unref();
    return jsonResponse(res, 200, { ok: true });
  }

  return jsonResponse(res, 404, { error: 'Не найдено' });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}`);
  } catch {
    return jsonResponse(res, 400, { error: 'Некорректный URL' });
  }

  // Reject anything not addressed to loopback: guards against DNS rebinding,
  // where a hostile domain resolves to 127.0.0.1 to reach this server.
  const host = String(req.headers.host || '');
  const hostname = host.split(':')[0];
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    return jsonResponse(res, 403, { error: 'Запрещено' });
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    try {
      const html = await fsp.readFile(path.join(ROOT, 'index.html'), 'utf8');
      const body = Buffer.from(html.replace('__TOKEN__', TOKEN), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`Не удалось прочитать index.html: ${e.message}`);
    }
  }

  if (url.pathname.startsWith('/api/')) {
    if (req.headers['x-token'] !== TOKEN) {
      return jsonResponse(res, 403, { error: 'Неверный токен' });
    }
    try {
      return await handleApi(req, res, url);
    } catch (e) {
      if (!res.headersSent) return jsonResponse(res, 500, { error: e.message });
      return res.end();
    }
  }

  return jsonResponse(res, 404, { error: 'Не найдено' });
});

// start.bat is kept ASCII-only (cmd.exe mangles Cyrillic), so this warning
// lives here instead of in the launcher.
function warnIfNoFfmpeg() {
  if (fs.existsSync(FFMPEG) && fs.existsSync(FFPROBE)) return;
  console.log('');
  console.log('  ВНИМАНИЕ: не найден bin\\ffmpeg.exe');
  console.log('  Конвертация не заработает. Запустите setup.bat (один раз, ~148 МБ).');
}

function listen(port, attempt = 0) {
  // Each attempt must drop its own listeners: a leftover 'listening' handler
  // from a busy port would later fire with that stale port and announce (and
  // open) the wrong URL.
  const onError = (err) => {
    server.removeListener('listening', onListening);
    if (err.code === 'EADDRINUSE' && attempt < 20) return listen(port + 1, attempt + 1);
    console.error(`Не удалось запустить сервер: ${err.message}`);
    process.exit(1);
  };

  const onListening = () => {
    server.removeListener('error', onError);
    server.on('error', (err) => console.error(`Ошибка сервера: ${err.message}`));

    const url = `http://${HOST}:${port}/`;
    console.log('');
    console.log('  Конвертер MP3 -> FLAC / WAV запущен.');
    console.log(`  Откройте: ${url}`);
    console.log('');
    console.log('  Закройте это окно, чтобы остановить сервер.');
    console.log('');
    warnIfNoFfmpeg();
    if (process.argv.includes('--open')) {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    }
  };

  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, HOST);
}

listen(PORT_START);

process.on('SIGINT', () => {
  for (const job of jobs.values()) {
    job.cancelled = true;
    for (const c of job.children) c.kill();
  }
  process.exit(0);
});
