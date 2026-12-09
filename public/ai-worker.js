import {
  pipeline,
  AutoProcessor,
  AutoModelForAudioFrameClassification,
  env
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2';

// Descargar modelos directamente desde Hugging Face Hub CDN y cachearlos en el navegador
env.allowLocalModels = false;
env.useBrowserCache = true;

const SAMPLE_RATE = 16000;
const WHISPER_MODEL_ID = 'onnx-community/whisper-base';
const PYANNOTE_MODEL_ID = 'onnx-community/pyannote-segmentation-3.0';

let cachedTranscriber = null;
let cachedDiarizer = null;

function sendProgress(stage, progress, detail) {
  self.postMessage({ type: 'progress', stage, progress, detail });
}

async function detectWebGPU() {
  try {
    if (!self.navigator?.gpu) return false;
    const adapter = await self.navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

/**
 * Carga y mantiene en caché los modelos neuronales (Whisper + Pyannote 3.0) sin API Key.
 */
async function ensureModelsLoaded() {
  if (!cachedDiarizer) {
    sendProgress(
      'diarizing',
      24,
      'Cargando motor neuronal de separación de asistentes (Pyannote 3.0)...'
    );
    const processor = await AutoProcessor.from_pretrained(PYANNOTE_MODEL_ID);
    const model = await AutoModelForAudioFrameClassification.from_pretrained(PYANNOTE_MODEL_ID, {
      device: 'wasm',
      dtype: 'fp32'
    });
    cachedDiarizer = { processor, model };
  }

  if (!cachedTranscriber) {
    const hasWebGPU = await detectWebGPU();
    sendProgress(
      'diarizing',
      30,
      `Cargando motor de voz Whisper (${hasWebGPU ? 'Aceleración WebGPU' : 'WASM'})...`
    );

    let lastProgressReport = 0;
    const progress_callback = (info) => {
      if (info.status === 'progress' && typeof info.progress === 'number') {
        const now = Date.now();
        if (now - lastProgressReport > 350) {
          lastProgressReport = now;
          const pct = Math.min(39, 30 + Math.round(info.progress * 0.09));
          sendProgress(
            'diarizing',
            pct,
            `Preparando modelo neuronal de voz (${Math.round(info.progress)}%)...`
          );
        }
      }
    };

    if (hasWebGPU) {
      try {
        cachedTranscriber = await pipeline('automatic-speech-recognition', WHISPER_MODEL_ID, {
          device: 'webgpu',
          dtype: {
            encoder_model: 'fp32',
            decoder_model_merged: 'q4'
          },
          progress_callback
        });
      } catch {
        cachedTranscriber = null;
      }
    }

    if (!cachedTranscriber) {
      cachedTranscriber = await pipeline('automatic-speech-recognition', WHISPER_MODEL_ID, {
        device: 'wasm',
        dtype: 'q8',
        progress_callback
      });
    }
  }

  return { diarizer: cachedDiarizer, transcriber: cachedTranscriber };
}

/**
 * Normaliza ganancia para que micrófonos bajos en Teams o Meet se escuchen con claridad.
 */
function normalizeAudioGain(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 4) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  if (peak > 0.005 && peak < 0.85) {
    const gain = Math.min(6.0, 0.9 / peak);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.max(-1, Math.min(1, samples[i] * gain));
    }
  }
}

/**
 * Extrae una huella acústica de 18 dimensiones (Pitch F0 + bandas espectrales vocales + centroide)
 * para mantener la identidad de cada hablante consistente a lo largo de grabaciones de hasta 1 hora.
 */
function extractVoiceFingerprint(samples, startSample, endSample) {
  const len = endSample - startSample;
  const vec = new Float32Array(18);
  if (len < 1600) return vec;

  // Muestrear hasta 12 tramas con voz activa de 512 muestras (32ms)
  const frameSize = 512;
  const maxFrames = 14;
  const stride = Math.max(frameSize, Math.floor((len - frameSize) / maxFrames));
  let voicedCount = 0;
  let pitchSum = 0;
  let pitchCount = 0;
  let zcrSum = 0;

  // Bandas de frecuencia mediante energía por diferencias multi-escala y autocorrelación corta
  const bandEnergies = new Float64Array(15);

  for (let pos = startSample; pos + frameSize <= endSample && voicedCount < maxFrames; pos += stride) {
    let energy = 0;
    let zcr = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = samples[pos + i];
      energy += s * s;
      if (i > 0 && (s >= 0) !== (samples[pos + i - 1] >= 0)) zcr++;
    }
    const rms = Math.sqrt(energy / frameSize);
    if (rms < 0.018) continue; // ignorar silencio

    voicedCount++;
    zcrSum += zcr / frameSize;

    // Estimación de Pitch fundamental F0 por autocorrelación normalizada (75 Hz - 340 Hz => lags 47..213)
    let bestCorr = 0;
    let bestLag = 0;
    for (let lag = 47; lag <= 213; lag += 2) {
      let num = 0;
      let den1 = 0;
      let den2 = 0;
      for (let i = 0; i < frameSize - lag; i += 2) {
        const a = samples[pos + i];
        const b = samples[pos + i + lag];
        num += a * b;
        den1 += a * a;
        den2 += b * b;
      }
      const corr = den1 > 0 && den2 > 0 ? num / Math.sqrt(den1 * den2) : 0;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    if (bestCorr > 0.45 && bestLag > 0) {
      const f0 = SAMPLE_RATE / bestLag;
      pitchSum += f0;
      pitchCount++;
    }

    // Perfil de timbre vocal (autocorrelaciones en lags cortos 1..15 que capturan la envolvente espectral / formantes)
    for (let k = 0; k < 15; k++) {
      const lag = k + 1;
      let c = 0;
      for (let i = 0; i < frameSize - lag; i += 2) {
        c += samples[pos + i] * samples[pos + i + lag];
      }
      bandEnergies[k] += c / (energy * 0.5 + 1e-8);
    }
  }

  if (voicedCount === 0) return vec;

  const avgPitch = pitchCount > 0 ? pitchSum / pitchCount : 165;
  // Normalizar componentes a escala uniforme
  vec[0] = ((avgPitch - 165) / 85) * 1.8; // Peso alto al tono fundamental de voz
  vec[1] = (zcrSum / voicedCount - 0.12) * 4.0;
  vec[2] = pitchCount / voicedCount;
  for (let k = 0; k < 15; k++) {
    vec[3 + k] = bandEnergies[k] / voicedCount;
  }

  // Normalizar L2
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Respaldo de detección de actividad de voz (VAD por energía) si un fragmento no arroja segmentos.
 */
function fallbackEnergySegmentation(samples, offsetSec = 0) {
  const frameLen = 1600; // 0.1s
  const segments = [];
  let inSpeech = false;
  let segStart = 0;
  let silenceFrames = 0;

  for (let i = 0; i < samples.length; i += frameLen) {
    const end = Math.min(samples.length, i + frameLen);
    let sum = 0;
    for (let j = i; j < end; j++) sum += samples[j] * samples[j];
    const rms = Math.sqrt(sum / Math.max(1, end - i));

    const t = i / SAMPLE_RATE;
    if (rms > 0.015) {
      if (!inSpeech) {
        inSpeech = true;
        segStart = t;
      }
      silenceFrames = 0;
    } else if (inSpeech) {
      silenceFrames++;
      if (silenceFrames >= 7) {
        const segEnd = t - 0.3;
        if (segEnd - segStart >= 0.45) {
          segments.push({
            id: 0,
            start: offsetSec + segStart,
            end: offsetSec + segEnd,
            confidence: 0.9
          });
        }
        inSpeech = false;
        silenceFrames = 0;
      }
    }
  }

  if (inSpeech) {
    const segEnd = samples.length / SAMPLE_RATE;
    if (segEnd - segStart >= 0.45) {
      segments.push({
        id: 0,
        start: offsetSec + segStart,
        end: offsetSec + segEnd,
        confidence: 0.9
      });
    }
  }

  return segments;
}

/**
 * Ejecuta Pyannote 3.0 en ventanas deslizantes de 30s (con 6s de solapamiento)
 * y enlaza las identidades de los asistentes a lo largo de toda la hora.
 */
async function diarizeFullRecording(samples, diarizer, speakerBounds = {}) {
  const totalSec = samples.length / SAMPLE_RATE;
  const WINDOW_SEC = 30;
  const STEP_SEC = 24; // 6s de solapamiento para continuidad exacta entre ventanas
  const maxAllowedSpeakers = speakerBounds.maxSpeakers || 10;

  const globalSpeakers = []; // [{ globalId: 'A', centroid: Float32Array, weight: number }]
  const globalSegments = []; // [{ globalId, start, end, confidence }]

  const totalWindows = Math.max(1, Math.ceil(Math.max(0.1, totalSec - 6) / STEP_SEC));
  let winIdx = 0;

  for (let wStart = 0; wStart < totalSec; wStart += STEP_SEC) {
    winIdx++;
    const wEnd = Math.min(totalSec, wStart + WINDOW_SEC);
    if (wEnd - wStart < 0.6) break;

    const s0 = Math.floor(wStart * SAMPLE_RATE);
    const s1 = Math.min(samples.length, Math.floor(wEnd * SAMPLE_RATE));
    const winSlice = samples.subarray(s0, s1);

    const pct = 40 + Math.min(18, Math.round((winIdx / totalWindows) * 18));
    sendProgress(
      'diarizing',
      pct,
      `Detectando intervenciones de asistentes (minuto ${formatMin(wStart)} de ${formatMin(totalSec)})...`
    );

    let localSegs = [];
    try {
      const inputs = await diarizer.processor(winSlice);
      const { logits } = await diarizer.model(inputs);
      const raw = diarizer.processor.post_process_speaker_diarization(logits, winSlice.length)?.[0] || [];
      localSegs = raw
        .filter((seg) => seg.end - seg.start >= 0.35)
        .map((seg) => ({
          id: seg.id,
          start: wStart + seg.start,
          end: wStart + seg.end,
          confidence: seg.confidence ?? 0.92
        }));
    } catch {
      localSegs = fallbackEnergySegmentation(winSlice, wStart);
    }

    if (localSegs.length === 0) {
      localSegs = fallbackEnergySegmentation(winSlice, wStart);
    }

    // Agrupar por hablante local en esta ventana y asignar hablante global
    const distinctLocalIds = [...new Set(localSegs.map((s) => s.id))];
    const localToGlobal = new Map();
    const usedGlobalsInWindow = new Set();

    for (const lid of distinctLocalIds) {
      const lidSegs = localSegs.filter((s) => s.id === lid);

      // 1. Verificar solapamiento temporal en la franja [wStart, wStart + 6s]
      const overlapScores = new Map();
      if (wStart > 0) {
        const overlapEnd = wStart + 6.2;
        for (const ls of lidSegs) {
          if (ls.start >= overlapEnd) continue;
          const a0 = ls.start;
          const a1 = Math.min(ls.end, overlapEnd);
          for (const gs of globalSegments) {
            if (gs.end <= wStart || gs.start >= overlapEnd) continue;
            const inter = Math.max(0, Math.min(a1, gs.end) - Math.max(a0, gs.start));
            if (inter > 0) {
              overlapScores.set(gs.globalId, (overlapScores.get(gs.globalId) || 0) + inter);
            }
          }
        }
      }

      // 2. Calcular huella acústica promedio del hablante local en esta ventana
      const avgFp = new Float32Array(18);
      let fpWeight = 0;
      for (const ls of lidSegs) {
        const dur = ls.end - ls.start;
        const fp = extractVoiceFingerprint(
          samples,
          Math.floor(ls.start * SAMPLE_RATE),
          Math.min(samples.length, Math.floor(ls.end * SAMPLE_RATE))
        );
        for (let k = 0; k < 18; k++) avgFp[k] += fp[k] * dur;
        fpWeight += dur;
      }
      if (fpWeight > 0) {
        let norm = 0;
        for (let k = 0; k < 18; k++) norm += avgFp[k] * avgFp[k];
        norm = Math.sqrt(norm) || 1;
        for (let k = 0; k < 18; k++) avgFp[k] /= norm;
      }

      // Buscar la mejor coincidencia global
      let bestGlobal = null;
      let bestScore = -Infinity;

      for (const g of globalSpeakers) {
        if (usedGlobalsInWindow.has(g.globalId) && globalSpeakers.length < maxAllowedSpeakers) {
          continue;
        }
        const ovSec = overlapScores.get(g.globalId) || 0;
        const sim = cosineSimilarity(avgFp, g.centroid);
        const combined = sim + Math.min(0.55, ovSec * 0.35);
        if (combined > bestScore) {
          bestScore = combined;
          bestGlobal = g;
        }
      }

      const threshold = globalSpeakers.length >= maxAllowedSpeakers ? -2.0 : 0.76;

      if (bestGlobal && bestScore >= threshold) {
        localToGlobal.set(lid, bestGlobal.globalId);
        usedGlobalsInWindow.add(bestGlobal.globalId);
        // Actualizar centroide acústico suavemente
        const alpha = 0.25;
        let norm = 0;
        for (let k = 0; k < 18; k++) {
          bestGlobal.centroid[k] = bestGlobal.centroid[k] * (1 - alpha) + avgFp[k] * alpha;
          norm += bestGlobal.centroid[k] * bestGlobal.centroid[k];
        }
        norm = Math.sqrt(norm) || 1;
        for (let k = 0; k < 18; k++) bestGlobal.centroid[k] /= norm;
      } else {
        const newId = `SPK_${globalSpeakers.length + 1}`;
        globalSpeakers.push({
          globalId: newId,
          centroid: avgFp,
          weight: fpWeight
        });
        localToGlobal.set(lid, newId);
        usedGlobalsInWindow.add(newId);
      }
    }

    // Agregar segmentos de la parte nueva de la ventana (evitando duplicar la zona solapada previa)
    const effectiveFrom = wStart === 0 ? 0 : wStart + 3.0;
    for (const ls of localSegs) {
      if (ls.end <= effectiveFrom) continue;
      const clippedStart = Math.max(wStart === 0 ? 0 : effectiveFrom, ls.start);
      if (ls.end - clippedStart < 0.3) continue;
      globalSegments.push({
        globalId: localToGlobal.get(ls.id) || 'SPK_1',
        start: clippedStart,
        end: ls.end,
        confidence: ls.confidence
      });
    }

    if (wEnd >= totalSec) break;
  }

  return consolidateSpeakerTurns(globalSegments, samples);
}

/**
 * Une intervenciones consecutivas del mismo hablante y divide monólogos mayores a 25s
 * en pausas naturales para que Whisper transcriba con máxima exactitud y marcas por minuto.
 */
function consolidateSpeakerTurns(segments, samples) {
  if (segments.length === 0) {
    const totalSec = samples.length / SAMPLE_RATE;
    if (totalSec < 0.3) return [];
    segments = [{ globalId: 'SPK_1', start: 0, end: totalSec, confidence: 0.9 }];
  }

  segments.sort((a, b) => a.start - b.start);

  const merged = [];
  for (const s of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.globalId === s.globalId && s.start - prev.end < 1.15) {
      prev.end = Math.max(prev.end, s.end);
      prev.confidence = (prev.confidence + s.confidence) * 0.5;
    } else if (prev && s.start < prev.end) {
      // Ajustar pequeños solapamientos en cambio de turno
      const mid = (prev.end + s.start) * 0.5;
      prev.end = mid;
      if (s.end - mid >= 0.35) {
        merged.push({ ...s, start: mid });
      }
    } else {
      merged.push({ ...s });
    }
  }

  // Dividir turnos largos (> 25s) en el valle de menor energía entre 18s y 25s
  const finalTurns = [];
  const MAX_TURN_SEC = 25;

  for (const turn of merged) {
    let curStart = turn.start;
    while (turn.end - curStart > MAX_TURN_SEC + 2) {
      const searchFrom = Math.floor((curStart + 18) * SAMPLE_RATE);
      const searchTo = Math.min(samples.length - 800, Math.floor((curStart + MAX_TURN_SEC) * SAMPLE_RATE));
      let bestSample = Math.floor((curStart + 22) * SAMPLE_RATE);
      let minEnergy = Infinity;

      for (let pos = searchFrom; pos < searchTo; pos += 800) {
        let e = 0;
        for (let j = 0; j < 800; j++) e += samples[pos + j] * samples[pos + j];
        if (e < minEnergy) {
          minEnergy = e;
          bestSample = pos + 400;
        }
      }

      const splitSec = bestSample / SAMPLE_RATE;
      finalTurns.push({
        globalId: turn.globalId,
        start: Number(curStart.toFixed(2)),
        end: Number(splitSec.toFixed(2)),
        confidence: turn.confidence
      });
      curStart = splitSec;
    }

    if (turn.end - curStart >= 0.4) {
      finalTurns.push({
        globalId: turn.globalId,
        start: Number(curStart.toFixed(2)),
        end: Number(turn.end.toFixed(2)),
        confidence: turn.confidence
      });
    }
  }

  return finalTurns;
}

function formatMin(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function mapWhisperLanguage(langCode = 'es') {
  const map = {
    es: 'spanish',
    en: 'english',
    pt: 'portuguese',
    fr: 'french',
    de: 'german',
    it: 'italian'
  };
  return map[langCode] || null;
}

function isHallucination(text = '') {
  const clean = text.trim();
  if (!clean || clean.length < 2) return true;
  if (/^[\s.,?!;:\-_()[\]]+$/.test(clean)) return true;
  const lower = clean.toLowerCase();
  const patterns = [
    'subtítulos realizados por',
    'subtitulos realizados por',
    'amara.org',
    '[música]',
    '(música)',
    '[music]',
    '[aplausos]',
    '[silencio]'
  ];
  return patterns.some((p) => lower.includes(p));
}

self.addEventListener('message', async (event) => {
  const { type, audioSamples, language, speakerBounds } = event.data || {};
  if (type !== 'transcribe') return;

  try {
    if (!(audioSamples instanceof Float32Array) || audioSamples.length === 0) {
      throw new Error('No se recibieron muestras de audio válidas para transcribir.');
    }

    normalizeAudioGain(audioSamples);
    const { diarizer, transcriber } = await ensureModelsLoaded();

    // 1. Separar asistentes y marcas de tiempo en toda la grabación
    const turns = await diarizeFullRecording(audioSamples, diarizer, speakerBounds || {});

    // 2. Transcribir cada intervención con Whisper
    const whisperLang = mapWhisperLanguage(language);
    const utterances = [];

    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      const pct = 59 + Math.min(34, Math.round(((i + 1) / Math.max(1, turns.length)) * 34));
      sendProgress(
        'diarizing',
        pct,
        `Transcribiendo intervención ${i + 1} de ${turns.length} (minuto ${formatMin(turn.start)})...`
      );

      // Extraer segmento con ligero margen de 0.12s
      const pad = Math.floor(0.12 * SAMPLE_RATE);
      const i0 = Math.max(0, Math.floor(turn.start * SAMPLE_RATE) - pad);
      const i1 = Math.min(audioSamples.length, Math.ceil(turn.end * SAMPLE_RATE) + pad);
      const slice = audioSamples.slice(i0, i1);

      const opts = { task: 'transcribe' };
      if (whisperLang) opts.language = whisperLang;

      const out = await transcriber(slice, opts);
      const text = String(out?.text || '').trim();

      if (!isHallucination(text)) {
        utterances.push({
          id: `utt_${utterances.length + 1}`,
          rawSpeakerId: turn.globalId,
          startSec: turn.start,
          endSec: turn.end,
          text,
          confidence: Number((turn.confidence || 0.94).toFixed(3))
        });
      }
    }

    self.postMessage({
      type: 'complete',
      provider: 'Motor IA Integrado Sr Delta (Whisper + Pyannote)',
      language: language === 'auto' ? 'es' : language || 'es',
      durationSec: Number((audioSamples.length / SAMPLE_RATE).toFixed(2)),
      utterances
    });
  } catch (err) {
    self.postMessage({
      type: 'error',
      error: err?.message || 'Error en el motor neuronal integrado.'
    });
  }
});
