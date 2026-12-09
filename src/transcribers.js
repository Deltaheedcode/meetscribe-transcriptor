const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

function detectMimeType(filePath = '') {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4',
    '.webm': 'audio/webm',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.aac': 'audio/aac'
  };
  return map[ext] || 'application/octet-stream';
}

/**
 * Petición JSON ligera con node:https sin límites de timeout cortos.
 */
function httpsJsonRequest(urlString, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;

    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers: reqHeaders,
        timeout: 300000
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const errMsg =
              parsed?.error ||
              parsed?.err_msg ||
              parsed?.message ||
              raw.slice(0, 300) ||
              `HTTP ${res.statusCode}`;
            const err = new Error(errMsg);
            err.statusCode = res.statusCode;
            err.response = parsed;
            reject(err);
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Tiempo de espera agotado al conectar con el proveedor de voz.'));
    });
    req.on('error', reject);

    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Envía un archivo de audio en streaming directo desde disco (ideal para Render 512MB RAM).
 */
function httpsStreamFile(urlString, filePath, headers = {}, onUploadProgress) {
  return new Promise((resolve, reject) => {
    const stat = fs.statSync(filePath);
    const url = new URL(urlString);

    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': stat.size
        },
        timeout: 900000 // 15 min para grabaciones largas de 1 hora
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const errMsg =
              parsed?.error ||
              parsed?.err_msg ||
              parsed?.message ||
              raw.slice(0, 300) ||
              `HTTP ${res.statusCode}`;
            const err = new Error(errMsg);
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Tiempo de espera agotado durante el envío del audio (15 min).'));
    });
    req.on('error', reject);

    let uploaded = 0;
    const readStream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    readStream.on('data', (chunk) => {
      uploaded += chunk.length;
      if (typeof onUploadProgress === 'function' && stat.size > 0) {
        onUploadProgress(Math.min(100, Math.round((uploaded / stat.size) * 100)));
      }
    });
    readStream.on('error', (err) => req.destroy(err));
    readStream.pipe(req);
  });
}

/**
 * Agrupa palabras individuales con etiqueta de hablante cuando la API no devuelve utterances.
 */
function groupWordsIntoUtterances(words = [], timeScale = 1) {
  const utterances = [];
  let current = null;

  for (const w of words) {
    const spk = String(w.speaker ?? 'A');
    const startSec = (Number(w.start) || 0) * timeScale;
    const endSec = (Number(w.end) || startSec) * timeScale;
    const wordText = w.punctuated_word || w.text || w.word || '';

    if (
      !current ||
      current.rawSpeakerId !== spk ||
      startSec - current.endSec > 2.2
    ) {
      if (current) utterances.push(current);
      current = {
        rawSpeakerId: spk,
        startSec,
        endSec,
        text: wordText,
        confidence: Number(w.confidence) || 0.92,
        _count: 1
      };
    } else {
      current.endSec = endSec;
      current.text += ` ${wordText}`;
      current.confidence += Number(w.confidence) || 0.92;
      current._count += 1;
    }
  }
  if (current) utterances.push(current);

  return utterances.map((u, idx) => ({
    id: `utt_${idx + 1}`,
    rawSpeakerId: u.rawSpeakerId,
    startSec: Number(u.startSec.toFixed(2)),
    endSec: Number(u.endSec.toFixed(2)),
    text: u.text.trim(),
    confidence: Number((u.confidence / (u._count || 1)).toFixed(3))
  }));
}

/**
 * Transcripción + Diarización con AssemblyAI (soporta grabaciones de 1+ hora).
 */
async function transcribeWithAssemblyAI(audioPath, apiKey, options = {}, onStage) {
  const notify = (stage, progress, detail) => {
    if (typeof onStage === 'function') onStage({ stage, progress, detail });
  };

  notify('uploading_api', 22, 'Subiendo audio optimizado a AssemblyAI...');
  const uploadRes = await httpsStreamFile(
    'https://api.assemblyai.com/v2/upload',
    audioPath,
    {
      authorization: apiKey,
      'content-type': 'application/octet-stream'
    },
    (pct) => {
      notify('uploading_api', 22 + Math.round(pct * 0.16), `Enviando pista de voz (${pct}%)...`);
    }
  );

  if (!uploadRes?.upload_url) {
    throw new Error('AssemblyAI no devolvió una URL de carga válida. Verifica tu API Key.');
  }

  notify('diarizing', 40, 'Iniciando separación de voces (diarización) y transcripción...');

  const body = {
    audio_url: uploadRes.upload_url,
    speaker_labels: true,
    punctuate: true,
    format_text: true
  };

  if (options.language && options.language !== 'auto') {
    body.language_code = options.language;
  } else {
    body.language_detection = true;
  }

  if (options.minSpeakers || options.maxSpeakers) {
    body.speaker_options = {};
    if (options.minSpeakers) {
      body.speaker_options.min_speakers_expected = Number(options.minSpeakers);
    }
    if (options.maxSpeakers) {
      body.speaker_options.max_speakers_expected = Number(options.maxSpeakers);
    }
  }

  const job = await httpsJsonRequest('https://api.assemblyai.com/v2/transcript', {
    method: 'POST',
    headers: { authorization: apiKey },
    body
  });

  if (!job?.id) {
    throw new Error('No se pudo crear la tarea de transcripción en AssemblyAI.');
  }

  const startedAt = Date.now();
  let pollCount = 0;

  while (true) {
    await new Promise((r) => setTimeout(r, 2500));
    pollCount++;

    const statusRes = await httpsJsonRequest(
      `https://api.assemblyai.com/v2/transcript/${job.id}`,
      {
        method: 'GET',
        headers: { authorization: apiKey }
      }
    );

    if (statusRes.status === 'completed') {
      notify('analyzing', 90, 'Procesando asistentes y marcas de tiempo...');

      let utterances = [];
      if (Array.isArray(statusRes.utterances) && statusRes.utterances.length > 0) {
        utterances = statusRes.utterances.map((u, idx) => ({
          id: `utt_${idx + 1}`,
          rawSpeakerId: String(u.speaker || 'A'),
          startSec: Number(((Number(u.start) || 0) / 1000).toFixed(2)),
          endSec: Number(((Number(u.end) || 0) / 1000).toFixed(2)),
          text: (u.text || '').trim(),
          confidence: Number(u.confidence) || 0.95
        }));
      } else if (Array.isArray(statusRes.words) && statusRes.words.length > 0) {
        utterances = groupWordsIntoUtterances(statusRes.words, 0.001);
      } else if (statusRes.text) {
        utterances = [
          {
            id: 'utt_1',
            rawSpeakerId: 'A',
            startSec: 0,
            endSec: Number(statusRes.audio_duration) || 0,
            text: statusRes.text.trim(),
            confidence: Number(statusRes.confidence) || 0.95
          }
        ];
      }

      return {
        provider: 'AssemblyAI',
        language: statusRes.language_code || options.language || 'es',
        durationSec: Number(statusRes.audio_duration) || 0,
        utterances: utterances.filter((u) => u.text.length > 0)
      };
    }

    if (statusRes.status === 'error') {
      throw new Error(`AssemblyAI reportó un error: ${statusRes.error || 'Fallo desconocido'}`);
    }

    const simulatedProgress = Math.min(88, 42 + Math.floor(46 * (1 - Math.exp(-pollCount / 14))));
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    const label =
      statusRes.status === 'queued'
        ? `En cola de procesamiento (${elapsedSec}s)...`
        : `Identificando hablantes y transcribiendo audio (${elapsedSec}s)...`;
    notify('diarizing', simulatedProgress, label);

    if (Date.now() - startedAt > 35 * 60 * 1000) {
      throw new Error('La transcripción excedió el tiempo máximo de espera (35 minutos).');
    }
  }
}

/**
 * Transcripción + Diarización ultrarrápida con Deepgram Nova-3 / Nova-2.
 */
async function transcribeWithDeepgram(audioPath, apiKey, options = {}, onStage) {
  const notify = (stage, progress, detail) => {
    if (typeof onStage === 'function') onStage({ stage, progress, detail });
  };

  const runModel = async (modelName) => {
    const params = new URLSearchParams({
      model: modelName,
      diarize: 'true',
      utterances: 'true',
      smart_format: 'true',
      punctuate: 'true',
      utt_split: '0.9'
    });

    if (options.language && options.language !== 'auto') {
      params.set('language', options.language);
    } else {
      params.set('detect_language', 'true');
    }

    const url = `https://api.deepgram.com/v1/listen?${params.toString()}`;
    return httpsStreamFile(
      url,
      audioPath,
      {
        Authorization: `Token ${apiKey}`,
        'Content-Type': detectMimeType(audioPath)
      },
      (pct) => {
        notify(
          'diarizing',
          22 + Math.round(pct * 0.58),
          pct < 100
            ? `Transmitiendo audio a Deepgram (${pct}%)...`
            : 'Separando voces de asistentes y transcribiendo...'
        );
      }
    );
  };

  notify('uploading_api', 22, 'Conectando con motor Deepgram Nova...');
  let res;
  try {
    res = await runModel('nova-3');
  } catch (err) {
    if (err.statusCode === 400) {
      res = await runModel('nova-2');
    } else {
      throw err;
    }
  }

  notify('analyzing', 88, 'Estructurando intervenciones minuto a minuto...');

  const channel = res?.results?.channels?.[0];
  const alt = channel?.alternatives?.[0];
  const detectedLang = channel?.detected_language || options.language || 'es';
  const durationSec = Number(res?.metadata?.duration) || 0;

  let utterances = [];
  if (Array.isArray(res?.results?.utterances) && res.results.utterances.length > 0) {
    utterances = res.results.utterances.map((u, idx) => ({
      id: `utt_${idx + 1}`,
      rawSpeakerId: String(u.speaker ?? 0),
      startSec: Number((Number(u.start) || 0).toFixed(2)),
      endSec: Number((Number(u.end) || 0).toFixed(2)),
      text: (u.transcript || '').trim(),
      confidence: Number(u.confidence) || 0.95
    }));
  } else if (Array.isArray(alt?.words) && alt.words.length > 0) {
    utterances = groupWordsIntoUtterances(alt.words, 1);
  } else if (alt?.transcript) {
    utterances = [
      {
        id: 'utt_1',
        rawSpeakerId: '0',
        startSec: 0,
        endSec: durationSec,
        text: alt.transcript.trim(),
        confidence: Number(alt.confidence) || 0.95
      }
    ];
  }

  return {
    provider: 'Deepgram Nova',
    language: detectedLang,
    durationSec,
    utterances: utterances.filter((u) => u.text.length > 0)
  };
}

/**
 * Datos realistas de reunión Teams/Meet para el modo demostración en 1 clic.
 */
function buildDemoTranscription() {
  return {
    provider: 'Modo Demo Interactivo',
    language: 'es',
    durationSec: 28,
    utterances: [
      {
        id: 'utt_1',
        rawSpeakerId: 'A',
        startSec: 0.4,
        endSec: 6.8,
        text: 'Buenos días equipo, soy Laura Méndez. Iniciamos esta sesión en Microsoft Teams para revisar el lanzamiento del portal de clientes y confirmar las fechas de entrega.',
        confidence: 0.99
      },
      {
        id: 'utt_2',
        rawSpeakerId: 'B',
        startSec: 7.2,
        endSec: 13.9,
        text: 'Hola Laura, les habla Carlos Ruiz desde ingeniería. Ya completamos las pruebas de carga con archivos de hasta una hora y la latencia bajó un cuarenta por ciento. Adelante Sofía.',
        confidence: 0.98
      },
      {
        id: 'utt_3',
        rawSpeakerId: 'C',
        startSec: 14.3,
        endSec: 21.1,
        text: 'Gracias Carlos. Por parte de diseño validamos la exportación automática a PDF con código de colores por asistente. Vamos a entregar los manuales finales este jueves.',
        confidence: 0.98
      },
      {
        id: 'utt_4',
        rawSpeakerId: 'A',
        startSec: 21.5,
        endSec: 27.8,
        text: 'Excelente avance. Quedamos en desplegar la versión de producción en Render hoy mismo y compartir el reporte PDF con dirección. Muchas gracias a todos.',
        confidence: 0.99
      }
    ]
  };
}

module.exports = {
  transcribeWithAssemblyAI,
  transcribeWithDeepgram,
  buildDemoTranscription
};
