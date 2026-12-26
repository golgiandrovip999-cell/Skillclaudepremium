import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawnSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ==========================================================
// KONFIGURASI RENDER & AUDIO OFFSET (MUDAH DIUBAH)
// ==========================================================
const FPS = 30;
const WIDTH = 1080;
const HEIGHT = 1920;
const AUDIO_OFFSET = 0.0; // Geser audio narasi dalam detik (misal 0.5 atau -0.2)
const RESUME = process.env.RESUME === '1';

const framesDir = path.join(__dirname, 'frames');
const indexHtmlPath = path.join(__dirname, 'index.html');
const sfxPath = path.join(__dirname, 'sfx.wav');
const narasiPath = path.join(__dirname, 'narasi.mp3');
const outputPath = path.join(__dirname, 'video.mp4');

if (!fs.existsSync(indexHtmlPath)) {
  console.error('[ERROR] File index.html tidak ditemukan di folder ini!');
  process.exit(1);
}

if (!fs.existsSync(framesDir)) {
  fs.mkdirSync(framesDir, { recursive: true });
}

console.log('==========================================================');
console.log(' RENDERER VIDEO ANIMASI: BAGAIMANA CARA KERJA VAKSIN');
console.log(` Resolusi: ${WIDTH}x${HEIGHT} (9:16) | FPS: ${FPS} | AUDIO_OFFSET: ${AUDIO_OFFSET}s`);
console.log(` Mode RESUME: ${RESUME ? 'AKTIF (melanjutkan frame yang ada)' : 'NONAKTIF (render dari awal)'}`);
console.log('==========================================================');

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: WIDTH, height: HEIGHT },
  deviceScaleFactor: 1
});
const page = await context.newPage();

let pageErrorOccurred = false;
page.on('pageerror', (err) => {
  console.error('\n[PAGE ERROR] Terjadi kesalahan di index.html:', err.message);
  pageErrorOccurred = true;
});
page.on('console', (msg) => {
  if (msg.type() === 'error') {
    console.error('\n[CONSOLE ERROR]', msg.text());
    pageErrorOccurred = true;
  }
});

const fileUrl = pathToFileURL(indexHtmlPath).href + '?render=1';
console.log(`Membuka halaman: ${fileUrl}`);
await page.goto(fileUrl, { waitUntil: 'networkidle' });

if (pageErrorOccurred) {
  await browser.close();
  console.error('[FATAL] Render dihentikan karena halaman mengalami error saat dimuat.');
  process.exit(1);
}

// Sembunyikan UI kontrol pemutar saat dirender ke frame video
await page.evaluate(() => {
  document.body.classList.add('render-mode');
});

const duration = await page.evaluate(() => window.DURATION || 60);
const totalFrames = Math.ceil(duration * FPS);

console.log(`Durasi animasi: ${duration} detik (${totalFrames} frame).`);
console.log('Mengekspor jalur efek suara sintetis (sfx.wav) lewat OfflineAudioContext...');

try {
  const wavBytes = await page.evaluate(async () => {
    const ab = await window.renderSfx();
    return Array.from(new Uint8Array(ab));
  });
  fs.writeFileSync(sfxPath, Buffer.from(wavBytes));
  console.log(`[OK] sfx.wav berhasil disimpan (${(wavBytes.length / 1024 / 1024).toFixed(2)} MB).`);
} catch (err) {
  console.error('[ERROR] Gagal membuat sfx.wav:', err.message);
  await browser.close();
  process.exit(1);
}

const startTime = Date.now();
let renderedCount = 0;

for (let i = 0; i < totalFrames; i++) {
  const frameName = `f${String(i).padStart(5, '0')}.jpg`;
  const framePath = path.join(framesDir, frameName);

  if (RESUME && fs.existsSync(framePath)) {
    continue;
  }

  const t = i / FPS;
  await page.evaluate((timeSec) => {
    window.renderFrame(timeSec);
  }, t);

  if (pageErrorOccurred) {
    await browser.close();
    console.error(`\n[FATAL] Error terjadi pada frame ${i} (t=${t.toFixed(3)}s). Render dihentikan.`);
    process.exit(1);
  }

  await page.screenshot({
    path: framePath,
    type: 'jpeg',
    quality: 95,
    clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT }
  });

  renderedCount++;
  const elapsedSec = (Date.now() - startTime) / 1000;
  const fpsRate = renderedCount / Math.max(0.1, elapsedSec);
  const remainingFrames = totalFrames - (i + 1);
  const etaSec = Math.round(remainingFrames / Math.max(0.01, fpsRate));
  const etaMin = Math.floor(etaSec / 60);
  const etaRemSec = etaSec % 60;
  const pct = (((i + 1) / totalFrames) * 100).toFixed(1);

  process.stdout.write(
    `\r[PROGRES] Frame ${i + 1}/${totalFrames} (${pct}%) | Kecepatan: ${fpsRate.toFixed(1)} fps | Perkiraan sisa waktu: ${etaMin}m ${etaRemSec}s   `
  );
}

console.log('\n[OK] Seluruh frame selesai dirender.');
await browser.close();

// ==========================================================
// PENGGABUNGAN FFMPEG (FRAME + NARASI.MP3 + SFX.WAV -> VIDEO.MP4)
// ==========================================================
console.log('Menjalankan FFmpeg untuk menggabungkan gambar dan audio menjadi video.mp4...');

const hasNarasi = fs.existsSync(narasiPath);
const framesPattern = path.join(framesDir, 'f%05d.jpg');
let ffmpegArgs = ['-y', '-framerate', String(FPS), '-i', framesPattern];

if (hasNarasi) {
  console.log(`[INFO] Ditemukan narasi.mp3. Menggabungkan narasi (AUDIO_OFFSET=${AUDIO_OFFSET}s) + sfx.wav (volume 0.5)...`);
  if (AUDIO_OFFSET !== 0) {
    ffmpegArgs.push('-itsoffset', String(AUDIO_OFFSET));
  }
  ffmpegArgs.push(
    '-i', narasiPath,
    '-i', sfxPath,
    '-filter_complex', '[1:a]volume=1.0[a1];[2:a]volume=0.5[a2];[a1][a2]amix=inputs=2:duration=first:normalize=0[aout]',
    '-map', '0:v:0',
    '-map', '[aout]'
  );
} else {
  console.log('[INFO] File narasi.mp3 tidak ditemukan di folder ini. Menggabungkan video dengan sfx.wav saja (volume 0.5)...');
  ffmpegArgs.push(
    '-i', sfxPath,
    '-filter_complex', '[1:a]volume=0.5[aout]',
    '-map', '0:v:0',
    '-map', '[aout]'
  );
}

ffmpegArgs.push(
  '-c:v', 'libx264',
  '-pix_fmt', 'yuv420p',
  '-r', String(FPS),
  '-c:a', 'aac',
  '-b:a', '192k',
  '-shortest',
  outputPath
);

const ffResult = spawnSync('ffmpeg', ffmpegArgs, { stdio: 'inherit' });

if (ffResult.error) {
  console.error('\n[ERROR] Gagal menjalankan FFmpeg. Pastikan FFmpeg sudah terpasang di Windows dan masuk ke PATH.');
  console.error('Detail:', ffResult.error.message);
  process.exit(1);
}

if (ffResult.status !== 0) {
  console.error(`\n[ERROR] FFmpeg berhenti dengan kode keluar ${ffResult.status}.`);
  process.exit(1);
}

console.log('==========================================================');
console.log(` [SELESAI] Video berhasil dibuat: ${outputPath}`);
console.log('==========================================================');
