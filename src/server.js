require('dotenv').config();
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');

const { SPEAKER_COLORS } = require('./colors');
const {
  detectPlatform,
  formatTimestamp,
  extractAndNormalizeAudio,
  generateDemoWav
} = require('./mediaProcessor');
const {
  transcribeWithAssemblyAI,
  transcribeWithDeepgram,
  buildDemoTranscription
} = require('./transcribers');
const { buildIntegralMeetingReport } = require('./meetingAnalyzer');
const { streamMeetingPdf } = require('./pdfGenerator');

const app = express();
const PORT = process.env.PORT || 3000;

// Directorios temporales para fragmentos y audios optimizados (compatible con Render /tmp)
const BASE_TMP = path.join(os.tmpdir(), 'meetscribe-jobs');
const UPLOADS_DIR = path.join(BASE_TMP, 'uploads');
const AUDIO_DIR = path.join(BASE_TMP, 'audio');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(AUDIO_DIR, { recursive: true });

// Almacenamiento en memoria de trabajos y llaves opcionales configuradas en sesión
const jobs = new Map();
const runtimeKeys = {
  assemblyai: process.env.ASSEMBLYAI_API_KEY || '',
  deepgram: process.env.DEEPGRAM_API_KEY || ''
};

// Limpieza periódica de archivos temporales mayores a 3 horas para proteger disco en Render
setInterval(() => {
  const cutoff = Date.now() - 3 * 60 * 60 * 1000;
  for (const [id, job] of jobs.entries()) {
    if (job.createdAtMs < cutoff) {
      safeUnlink(job.audioPath);
      safeUnlink(job.rawPath);
      jobs.delete(id);
    }
  }
}, 20 * 60 * 1000).unref();

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignorar errores de borrado
  }
}

function getEffectiveProvider(preferredProvider = 'auto', headerKey = '', headerProvider = '') {
  if (headerKey && headerProvider) {
    return { provider: headerProvider.toLowerCase(), apiKey: headerKey.trim() };
  }
  const aai = (process.env.ASSEMBLYAI_API_KEY || runtimeKeys.assemblyai || '').trim();
  const dg = (process.env.DEEPGRAM_API_KEY || runtimeKeys.deepgram || '').trim();

  if (preferredProvider === 'assemblyai' && aai) return { provider: 'assemblyai', apiKey: aai };
  if (preferredProvider === 'deepgram' && dg) return { provider: 'deepgram', apiKey: dg };

  if (aai) return { provider: 'assemblyai', apiKey: aai };
  if (dg) return { provider: 'deepgram', apiKey: dg };
  return { provider: null, apiKey: null };
}

// Middlewares: habilitar aislamiento Cross-Origin credentialless para activar
// WebAssembly SIMD Multi-Hilo (SharedArrayBuffer) en todos los núcleos de CPU
app.use((req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  next();
});
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Multer para subidas directas multipart (además de subida por chunks para archivos >100MB)
const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 1500 * 1024 * 1024 } // Hasta 1.5 GB (1+ hora de video HD Teams/Meet)
});

// ============================================================================
// ENDPOINTS DE SALUD Y CONFIGURACIÓN
// ============================================================================
app.get('/api/health', (req, res) => {
  const { provider } = getEffectiveProvider();
  res.json({
    status: 'ok',
    service: 'transcriptor-sr-delta',
    brand: 'Transcriptor del Sr Delta',
    integratedEngineReady: true,
    configuredProvider: provider || 'integrated',
    hasCloudKey: Boolean(provider),
    hasAssemblyAI: Boolean((process.env.ASSEMBLYAI_API_KEY || runtimeKeys.assemblyai || '').trim()),
    hasDeepgram: Boolean((process.env.DEEPGRAM_API_KEY || runtimeKeys.deepgram || '').trim()),
    colorsPalette: SPEAKER_COLORS
  });
});

app.post('/api/config', (req, res) => {
  const { assemblyaiKey, deepgramKey } = req.body || {};
  if (typeof assemblyaiKey === 'string' && assemblyaiKey.trim()) {
    runtimeKeys.assemblyai = assemblyaiKey.trim();
  }
  if (typeof deepgramKey === 'string' && deepgramKey.trim()) {
    runtimeKeys.deepgram = deepgramKey.trim();
  }
  const { provider } = getEffectiveProvider();
  res.json({
    ok: true,
    configuredProvider: provider,
    hasAssemblyAI: Boolean((process.env.ASSEMBLYAI_API_KEY || runtimeKeys.assemblyai || '').trim()),
    hasDeepgram: Boolean((process.env.DEEPGRAM_API_KEY || runtimeKeys.deepgram || '').trim())
  });
});

// ============================================================================
// SUBIDA POR FRAGMENTOS (CHUNKS DE 5MB) PARA VIDEOS DE HASTA 1+ HORA EN RENDER
// ============================================================================
app.post(
  '/api/upload/chunk',
  express.raw({ type: 'application/octet-stream', limit: '15mb' }),
  (req, res) => {
    try {
      const uploadId = String(req.headers['x-upload-id'] || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const chunkIndex = parseInt(req.headers['x-chunk-index'] || '0', 10);
      const ext = path
        .extname(decodeURIComponent(req.headers['x-file-name'] || 'recording.mp4'))
        .replace(/[^.a-zA-Z0-9]/g, '')
        .slice(0, 10) || '.mp4';

      if (!uploadId || !Buffer.isBuffer(req.body)) {
        return res.status(400).json({ error: 'Fragmento de carga inválido.' });
      }

      const targetPath = path.join(UPLOADS_DIR, `${uploadId}${ext}`);
      if (chunkIndex === 0 && fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      fs.appendFileSync(targetPath, req.body);
      res.json({ ok: true, chunkIndex, bytesReceived: req.body.length });
    } catch (err) {
      res.status(500).json({ error: `Error al guardar fragmento: ${err.message}` });
    }
  }
);

app.post('/api/upload/complete', (req, res) => {
  try {
    const {
      uploadId,
      filename,
      title,
      language = 'es',
      provider = 'auto',
      expectedSpeakers = '',
      knownAttendees = '',
      customApiKey = '',
      customProvider = ''
    } = req.body || {};

    const cleanId = String(uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const ext =
      path
        .extname(filename || 'recording.mp4')
        .replace(/[^.a-zA-Z0-9]/g, '')
        .slice(0, 10) || '.mp4';
    const rawPath = path.join(UPLOADS_DIR, `${cleanId}${ext}`);

    if (!cleanId || !fs.existsSync(rawPath)) {
      return res.status(404).json({ error: 'No se encontró el archivo cargado en el servidor.' });
    }

    const eff = getEffectiveProvider(provider, customApiKey, customProvider);

    // Si no hay API Key externa (o el usuario usa el modo integrado por defecto),
    // preparar el audio con FFmpeg en el servidor y procesar con el Motor IA Integrado sin API Key.
    if (!eff.apiKey || provider === 'integrated') {
      const jobId = startLocalPrepJob({
        rawPath,
        originalFilename: filename || 'grabacion.mp4',
        title,
        language,
        expectedSpeakers,
        knownAttendees
      });
      return res.json({ ok: true, jobId, mode: 'integrated' });
    }

    const jobId = startTranscriptionJob({
      rawPath,
      originalFilename: filename || 'grabacion.mp4',
      title,
      language,
      providerInfo: eff,
      expectedSpeakers,
      knownAttendees
    });

    res.json({ ok: true, jobId, mode: 'cloud' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Subida directa multipart (ideal para archivos pequeños/medianos o llamadas por API)
app.post('/api/transcribe', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Debes adjuntar un archivo de audio o video.' });
    }
    const {
      title,
      language = 'es',
      provider = 'auto',
      expectedSpeakers = '',
      knownAttendees = '',
      customApiKey = '',
      customProvider = ''
    } = req.body || {};

    const eff = getEffectiveProvider(provider, customApiKey, customProvider);
    if (!eff.apiKey || provider === 'integrated') {
      const jobId = startLocalPrepJob({
        rawPath: req.file.path,
        originalFilename: req.file.originalname || 'grabacion.mp4',
        title,
        language,
        expectedSpeakers,
        knownAttendees
      });
      return res.json({ ok: true, jobId, mode: 'integrated' });
    }

    const jobId = startTranscriptionJob({
      rawPath: req.file.path,
      originalFilename: req.file.originalname || 'grabacion.mp4',
      title,
      language,
      providerInfo: eff,
      expectedSpeakers,
      knownAttendees
    });

    res.json({ ok: true, jobId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// MODO DEMO INTERACTIVO (PERMITE PROBAR FLUJO COMPLETO Y PDF EN 1 CLIC)
// ============================================================================
app.post('/api/demo', (req, res) => {
  const jobId = crypto.randomUUID();
  const wavPath = path.join(AUDIO_DIR, `${jobId}.wav`);
  generateDemoWav(wavPath, 28);

  const demoRaw = buildDemoTranscription();
  const originalFilename = 'Reunion_Seguimiento_Lanzamiento_Teams_2026.mp4';
  const report = buildIntegralMeetingReport({
    title: 'Reunión de Seguimiento y Lanzamiento (Demo Teams)',
    originalFilename,
    platform: 'Microsoft Teams',
    provider: demoRaw.provider,
    language: demoRaw.language,
    durationSec: demoRaw.durationSec,
    rawUtterances: demoRaw.utterances
  });

  const job = {
    id: jobId,
    status: 'completed',
    stage: 'completed',
    progress: 100,
    detail: 'Transcripción completada y PDF listo.',
    createdAtMs: Date.now(),
    audioPath: wavPath,
    audioMime: 'audio/wav',
    rawUtterances: demoRaw.utterances,
    report
  };

  jobs.set(jobId, job);
  res.json({ ok: true, jobId });
});

// ============================================================================
// ORQUESTADOR ASÍNCRONO DE EXTRACCIÓN DE AUDIO + DIARIZACIÓN + REPORTE
// ============================================================================
function parseSpeakerBounds(expectedSpeakers = '') {
  if (expectedSpeakers === '2') return { minSpeakers: 2, maxSpeakers: 2 };
  if (expectedSpeakers === '3-5') return { minSpeakers: 3, maxSpeakers: 5 };
  if (expectedSpeakers === '6+') return { minSpeakers: 6, maxSpeakers: 10 };
  return {};
}

/**
 * Prepara y optimiza el audio con FFmpeg en el servidor para el Motor IA Integrado (0 API Keys).
 */
function startLocalPrepJob({
  rawPath,
  originalFilename,
  title,
  language,
  expectedSpeakers,
  knownAttendees
}) {
  const jobId = crypto.randomUUID();
  const audioPath = path.join(AUDIO_DIR, `${jobId}.mp3`);
  const platform = detectPlatform(originalFilename);
  const speakerBounds = parseSpeakerBounds(expectedSpeakers);

  const job = {
    id: jobId,
    mode: 'integrated',
    status: 'processing',
    stage: 'extracting_audio',
    progress: 6,
    detail: 'Extrayendo y optimizando pista de voz con FFmpeg...',
    createdAtMs: Date.now(),
    rawPath,
    audioPath,
    audioMime: 'audio/mpeg',
    title,
    originalFilename,
    platform,
    language: language || 'es',
    speakerBounds,
    knownAttendees: String(knownAttendees || ''),
    durationSec: 0,
    rawUtterances: [],
    report: null,
    error: null
  };

  jobs.set(jobId, job);

  (async () => {
    try {
      const mediaInfo = await extractAndNormalizeAudio(rawPath, audioPath, (pct) => {
        job.stage = 'extracting_audio';
        job.progress = Math.max(6, Math.min(21, 6 + Math.round(pct * 0.15)));
        job.detail = `Optimizando pista de voz con FFmpeg (${pct}%)...`;
      });
      safeUnlink(rawPath);
      job.rawPath = null;
      job.durationSec = Number(mediaInfo.durationSec) || 0;
      job.status = 'ready_for_local_ai';
      job.stage = 'ready_for_local_ai';
      job.progress = 22;
      job.detail = 'Audio optimizado. Iniciando motor neuronal integrado Sr Delta...';
    } catch (err) {
      safeUnlink(rawPath);
      job.status = 'failed';
      job.stage = 'failed';
      job.error = err.message || 'Error al extraer audio de la grabación.';
      job.detail = job.error;
    }
  })();

  return jobId;
}

function startTranscriptionJob({
  rawPath,
  originalFilename,
  title,
  language,
  providerInfo,
  expectedSpeakers,
  knownAttendees
}) {
  const jobId = crypto.randomUUID();
  const rawExt = (path.extname(rawPath) || path.extname(originalFilename) || '.mp3').toLowerCase();
  const directAudioExts = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac']);
  const rawSize = fs.existsSync(rawPath) ? fs.statSync(rawPath).size : 0;
  const canSkipFfmpeg = directAudioExts.has(rawExt) && rawSize > 0 && rawSize <= 180 * 1024 * 1024;

  const audioExt = canSkipFfmpeg ? rawExt : '.mp3';
  const audioPath = path.join(AUDIO_DIR, `${jobId}${audioExt}`);
  const mimeMap = {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.aac': 'audio/aac'
  };
  const platform = detectPlatform(originalFilename);

  const job = {
    id: jobId,
    mode: 'cloud',
    status: 'processing',
    stage: canSkipFfmpeg ? 'uploading_api' : 'extracting_audio',
    progress: canSkipFfmpeg ? 18 : 4,
    detail: canSkipFfmpeg
      ? 'Transmitiendo pista de voz directamente al motor de alta precisión...'
      : 'Extrayendo y optimizando pista de voz de la grabación...',
    createdAtMs: Date.now(),
    rawPath,
    audioPath,
    audioMime: mimeMap[audioExt] || 'audio/mpeg',
    rawUtterances: [],
    report: null,
    error: null
  };

  jobs.set(jobId, job);

  // Ejecutar pipeline asíncrono sin bloquear HTTP
  (async () => {
    try {
      let extractedDuration = 0;
      if (canSkipFfmpeg) {
        // Mover archivo de audio directo en 0ms sin gastar CPU de Render en re-codificar!
        fs.renameSync(rawPath, audioPath);
        job.rawPath = null;
      } else {
        // Solo extraer con FFmpeg si subieron un contenedor de video crudo (.mp4 / .mkv / .mov)
        const mediaInfo = await extractAndNormalizeAudio(rawPath, audioPath, (pct) => {
          job.stage = 'extracting_audio';
          job.progress = Math.max(5, Math.min(20, 4 + Math.round(pct * 0.16)));
          job.detail = `Extrayendo pista de audio con FFmpeg (${pct}%)...`;
        });
        extractedDuration = Number(mediaInfo.durationSec) || 0;
        safeUnlink(rawPath);
        job.rawPath = null;
      }

      // 2. Diarización + Transcripción de alta precisión con Deepgram Nova-3 o AssemblyAI
      const bounds = parseSpeakerBounds(expectedSpeakers);
      const sttOptions = {
        language: language || 'es',
        ...bounds
      };

      const onStage = ({ stage, progress, detail }) => {
        job.stage = stage;
        job.progress = progress;
        job.detail = detail;
      };

      let sttResult;
      if (providerInfo.provider === 'deepgram') {
        sttResult = await transcribeWithDeepgram(audioPath, providerInfo.apiKey, sttOptions, onStage);
      } else {
        sttResult = await transcribeWithAssemblyAI(
          audioPath,
          providerInfo.apiKey,
          sttOptions,
          onStage
        );
      }

      // 3. Construir reporte integral: asistentes, colores, resumen y línea de tiempo
      job.stage = 'generating_report';
      job.progress = 94;
      job.detail = 'Asignando colores a asistentes y generando reporte integral PDF...';

      const attendeesHint = String(knownAttendees || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const finalDuration = Math.max(
        Number(sttResult.durationSec) || 0,
        extractedDuration
      );

      job.rawUtterances = sttResult.utterances;
      job.report = buildIntegralMeetingReport({
        title,
        originalFilename,
        platform,
        provider: sttResult.provider,
        language: sttResult.language,
        durationSec: finalDuration,
        rawUtterances: sttResult.utterances,
        knownAttendees: attendeesHint
      });

      job.status = 'completed';
      job.stage = 'completed';
      job.progress = 100;
      job.detail = '¡Proceso completado! Exportando PDF automáticamente...';
    } catch (err) {
      safeUnlink(rawPath);
      job.status = 'failed';
      job.stage = 'failed';
      job.error = err.message || 'Error inesperado durante la transcripción.';
      job.detail = job.error;
    }
  })();

  return jobId;
}

// ============================================================================
// CONSULTA DE ESTADO, AUDIO STREAMING, RENOMBRADO DE ASISTENTES Y EXPORTACIÓN PDF
// ============================================================================
app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Trabajo de transcripción no encontrado o expirado.' });
  }
  res.json({
    id: job.id,
    mode: job.mode || 'cloud',
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    detail: job.detail,
    language: job.language || 'es',
    speakerBounds: job.speakerBounds || {},
    error: job.error,
    report: job.report
  });
});

// Construye y devuelve el reporte integral de forma 100% SIN ESTADO (nunca falla aunque Render
// haya reiniciado el contenedor tras 15+ min de inactividad).
function buildAndStoreCompletedJob(jobIdInput, body = {}, existingJob = null) {
  const finalId = jobIdInput || crypto.randomUUID();
  const {
    utterances = [],
    durationSec = 0,
    language,
    provider,
    title,
    originalFilename,
    platform,
    knownAttendees
  } = body;

  const effOriginalName =
    originalFilename || existingJob?.originalFilename || 'Grabacion_Reunion.mp4';
  const effTitle = title || existingJob?.title || '';
  const effPlatform =
    platform || existingJob?.platform || detectPlatform(effOriginalName);
  const effLang = language || existingJob?.language || 'es';
  const rawKnown =
    knownAttendees !== undefined ? knownAttendees : existingJob?.knownAttendees || '';

  const attendeesHint = Array.isArray(rawKnown)
    ? rawKnown.map((s) => String(s).trim()).filter(Boolean)
    : String(rawKnown || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const effDuration = Math.max(
    Number(durationSec) || 0,
    Number(existingJob?.durationSec) || 0
  );

  const safeUtterances =
    Array.isArray(utterances) && utterances.length > 0
      ? utterances
      : [
          {
            id: 'utt_1',
            rawSpeakerId: 'SPK_1',
            startSec: 0,
            endSec: Math.max(1, effDuration || 1),
            text: '(No se detectó voz audible clara en la grabación)',
            confidence: 0.5
          }
        ];

  const report = buildIntegralMeetingReport({
    title: effTitle,
    originalFilename: effOriginalName,
    platform: effPlatform,
    provider: provider || 'Motor IA Integrado Sr Delta',
    language: effLang,
    durationSec: effDuration,
    rawUtterances: safeUtterances,
    knownAttendees: attendeesHint
  });

  const savedJob = {
    ...(existingJob || {}),
    id: finalId,
    mode: existingJob?.mode || 'integrated',
    status: 'completed',
    stage: 'completed',
    progress: 100,
    detail: '¡Transcripción completada! Exportando PDF automáticamente...',
    createdAtMs: existingJob?.createdAtMs || Date.now(),
    title: report.title,
    originalFilename: effOriginalName,
    platform: effPlatform,
    language: effLang,
    durationSec: report.durationSec,
    rawUtterances: safeUtterances,
    report,
    error: null
  };

  jobs.set(finalId, savedJob);
  return savedJob;
}

// Endpoint sin estado directo (nunca arroja "Trabajo no encontrado")
app.post('/api/report/complete', (req, res) => {
  try {
    const requestedId = req.body?.jobId || crypto.randomUUID();
    const existing = jobs.get(requestedId) || null;
    const saved = buildAndStoreCompletedJob(requestedId, req.body || {}, existing);
    res.json({ ok: true, jobId: saved.id, report: saved.report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Compatibilidad con /api/jobs/:id/finalize (auto-recrea el trabajo si Render se reinició)
app.post('/api/jobs/:id/finalize', (req, res) => {
  try {
    const existing = jobs.get(req.params.id) || null;
    const saved = buildAndStoreCompletedJob(req.params.id, req.body || {}, existing);
    res.json({ ok: true, jobId: saved.id, report: saved.report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Streaming de audio con soporte nativo de Range (permite saltar a cualquier minuto al instante)
app.get('/api/jobs/:id/audio', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.audioPath || !fs.existsSync(job.audioPath)) {
    return res.status(404).json({ error: 'Audio no disponible.' });
  }
  res.setHeader('Content-Type', job.audioMime || 'audio/mpeg');
  res.sendFile(job.audioPath);
});

// Actualizar nombres o colores de asistentes (también soporta reconstrucción sin estado)
app.patch('/api/jobs/:id/speakers', (req, res) => {
  const { speakers, title, fallbackReport, fallbackUtterances } = req.body || {};
  let job = jobs.get(req.params.id);

  if ((!job || !job.report) && fallbackReport) {
    const rawUtts =
      Array.isArray(fallbackUtterances) && fallbackUtterances.length > 0
        ? fallbackUtterances
        : (fallbackReport.timeline || []).map((t, i) => ({
            id: `utt_${i + 1}`,
            rawSpeakerId: t.speakerId,
            startSec: t.startSec,
            endSec: t.endSec,
            text: t.text,
            confidence: t.confidence || 0.95
          }));
    job = buildAndStoreCompletedJob(req.params.id, {
      title: fallbackReport.title,
      originalFilename: fallbackReport.originalFilename,
      platform: fallbackReport.platform,
      provider: fallbackReport.provider,
      language: (fallbackReport.language || 'es').toLowerCase(),
      durationSec: fallbackReport.durationSec,
      utterances: rawUtts
    });
  }

  if (!job || !job.report) {
    return res.status(404).json({ error: 'Transcripción no encontrada.' });
  }

  job.report = buildIntegralMeetingReport({
    title: title || job.report.title,
    originalFilename: job.report.originalFilename,
    platform: job.report.platform,
    provider: job.report.provider,
    language: job.report.language.toLowerCase(),
    durationSec: job.report.durationSec,
    rawUtterances: job.rawUtterances,
    existingSpeakers: Array.isArray(speakers) ? speakers : job.report.attendees
  });

  res.json({ ok: true, report: job.report });
});

// Generador de PDF 100% SIN ESTADO (recibe el objeto report directamente y devuelve el PDF siempre)
app.post('/api/report/pdf', async (req, res) => {
  const report = req.body?.report;
  if (!report || !Array.isArray(report.timeline)) {
    return res.status(400).json({ error: 'Datos de reporte inválidos para generar el PDF.' });
  }

  const safeSlug =
    (report.title || 'transcripcion')
      .replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60) || 'Transcripcion_Reunion';

  const asciiFilename = safeSlug.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="SrDelta_${asciiFilename}.pdf"`);

  try {
    await streamMeetingPdf(report, res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: `Error generando PDF: ${err.message}` });
    }
  }
});

// Descarga directa del PDF integral coloreado
app.get('/api/jobs/:id/pdf', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.report) {
    return res.status(404).json({ error: 'El reporte aún no está disponible.' });
  }

  const safeSlug = (job.report.title || 'transcripcion')
    .replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'Transcripcion_Reunion';

  const asciiFilename = safeSlug.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="SrDelta_${asciiFilename}.pdf"`
  );

  try {
    await streamMeetingPdf(job.report, res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: `Error generando PDF: ${err.message}` });
    }
  }
});

// Exportaciones adicionales estilo TurboScribe (TXT y SRT subtítulos)
app.get('/api/jobs/:id/export/:format', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.report) {
    return res.status(404).json({ error: 'Reporte no encontrado.' });
  }
  const rpt = job.report;
  const fmt = req.params.format.toLowerCase();
  const slug = (rpt.title || 'transcripcion')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 50);

  if (fmt === 'srt') {
    const srtBlocks = rpt.timeline.map((seg, i) => {
      const toSrtTime = (s) => {
        const ms = Math.floor(((s % 1) || 0) * 1000);
        return `${formatTimestamp(s, true)},${String(ms).padStart(3, '0')}`;
      };
      return `${i + 1}\n${toSrtTime(seg.startSec)} --> ${toSrtTime(seg.endSec)}\n[${seg.speakerName}] ${seg.text}\n`;
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${slug}.srt"`);
    return res.send(srtBlocks.join('\n'));
  }

  // Por defecto TXT estructurado
  const lines = [
    `====================================================================`,
    `Δ TRANSCRIPTOR DEL SR DELTA — REPORTE INTEGRAL (${rpt.platform})`,
    `Título: ${rpt.title}`,
    `Duración: ${rpt.durationFormatted} | Asistentes: ${rpt.attendeesCount} | Palabras: ${rpt.totalWords}`,
    `====================================================================`,
    '',
    'ASISTENTES IDENTIFICADOS:',
    ...rpt.attendees.map(
      (a) =>
        `- ${a.name} [Color: ${a.color.label} ${a.color.hex}] -> ${a.speakingTimeFormatted} (${a.participationPct}%), ${a.interventionsCount} intervenciones`
    ),
    '',
    'RESUMEN EJECUTIVO:',
    rpt.summary?.overview || '',
    '',
    'TRANSCRIPCIÓN MINUTO A MINUTO:',
    ...rpt.timeline.map((s) => `[${s.timestamp}] ${s.speakerName}: ${s.text}`)
  ];

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}.txt"`);
  res.send(lines.join('\n'));
});

app.listen(PORT, () => {
  console.log(`Transcriptor del Sr Delta activo en http://localhost:${PORT}`);
});
