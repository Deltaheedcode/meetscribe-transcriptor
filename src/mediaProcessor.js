const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
let ffmpegPath = null;

try {
  const candidate = require('ffmpeg-static');
  ffmpegPath = candidate && fs.existsSync(candidate) ? candidate : 'ffmpeg';
} catch {
  ffmpegPath = 'ffmpeg';
}

/**
 * Detecta la plataforma de origen (Microsoft Teams o Google Meet) a partir del nombre del archivo.
 */
function detectPlatform(filename = '') {
  const lower = filename.toLowerCase();
  if (
    lower.includes('teams') ||
    lower.includes('meeting recording') ||
    lower.includes('grabación de la reunión') ||
    lower.includes('grabacion de la reunion')
  ) {
    return 'Microsoft Teams';
  }
  if (
    lower.includes('meet') ||
    /^([a-z]{3}-[a-z]{4}-[a-z]{3})/i.test(filename) ||
    lower.includes('gmt20')
  ) {
    return 'Google Meet';
  }
  return 'Teams / Meet';
}

/**
 * Formatea segundos en MM:SS o HH:MM:SS (para grabaciones de hasta 1+ hora).
 */
function formatTimestamp(seconds, forceHours = false) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hrs > 0 || forceHours) {
    return `${String(hrs).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Extrae y optimiza la pista de audio de una grabación de video o audio (hasta 1+ hora)
 * convirtiéndola a MP3 mono 16kHz 48kbps en streaming desde disco (uso mínimo de RAM en Render).
 */
function extractAndNormalizeAudio(inputPath, outputPath, onProgress) {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || 'ffmpeg';
    const args = [
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '48k',
      outputPath
    ];

    let totalDurationSec = 0;
    let stderrTail = '';

    const proc = spawn(bin, args, { windowsHide: true });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-4000);

      // Detectar duración total: Duration: 00:58:23.45
      if (!totalDurationSec) {
        const durMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (durMatch) {
          totalDurationSec =
            parseInt(durMatch[1], 10) * 3600 +
            parseInt(durMatch[2], 10) * 60 +
            parseFloat(durMatch[3]);
        }
      }

      // Detectar progreso actual: time=00:24:10.12
      const timeMatch = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (timeMatch && totalDurationSec > 0 && typeof onProgress === 'function') {
        const currentSec =
          parseInt(timeMatch[1], 10) * 3600 +
          parseInt(timeMatch[2], 10) * 60 +
          parseFloat(timeMatch[3]);
        const pct = Math.min(99, Math.round((currentSec / totalDurationSec) * 100));
        onProgress(pct, totalDurationSec);
      }
    });

    proc.on('error', (err) => {
      // Si falla ffmpeg, y el archivo ya es de audio compatible, copiar directo como respaldo
      const ext = path.extname(inputPath).toLowerCase();
      if (['.mp3', '.wav', '.m4a', '.ogg', '.webm', '.flac', '.mp4', '.mkv', '.mov'].includes(ext)) {
        try {
          fs.copyFileSync(inputPath, outputPath);
          return resolve({ durationSec: totalDurationSec || 0, usedFallback: true });
        } catch (copyErr) {
          return reject(copyErr);
        }
      }
      reject(new Error(`No se pudo iniciar FFmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(outputPath)) {
        resolve({ durationSec: totalDurationSec, usedFallback: false });
      } else {
        reject(
          new Error(
            `Error al extraer audio de la grabación (código ${code}). Verifica que el archivo contenga una pista de audio válida. Detalle: ${stderrTail.slice(-300)}`
          )
        );
      }
    });
  });
}

/**
 * Genera un archivo WAV ligero sintetizado para el modo demostración interactiva.
 */
function generateDemoWav(outputPath, durationSec = 28) {
  const sampleRate = 8000;
  const numSamples = sampleRate * durationSec;
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  // Encabezado RIFF WAV PCM 16-bit Mono
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  // Tonos suaves diferenciados por hablante con silencios naturales
  const freqs = [190, 245, 165, 220];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const segmentIdx = Math.floor(t / 7) % freqs.length;
    const localT = t % 7;
    const active = localT > 0.25 && localT < 6.5 && Math.sin(localT * 9) > -0.65;
    const envelope = active ? 0.14 : 0;
    const sample =
      Math.sin(2 * Math.PI * freqs[segmentIdx] * t) *
      (0.7 + 0.3 * Math.sin(2 * Math.PI * 3.5 * t)) *
      envelope;
    buffer.writeInt16LE(Math.max(-32767, Math.min(32767, Math.floor(sample * 32767))), 44 + i * 2);
  }

  fs.writeFileSync(outputPath, buffer);
  return outputPath;
}

module.exports = {
  detectPlatform,
  formatTimestamp,
  extractAndNormalizeAudio,
  generateDemoWav
};
