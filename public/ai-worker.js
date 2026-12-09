import {
  pipeline,
  AutoProcessor,
  AutoModelForAudioFrameClassification,
  env
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2';

// Descargar modelos directamente desde Hugging Face CDN con caché persistente en navegador
env.allowLocalModels = false;
env.useBrowserCache = true;

// Activar multi-hilo real en todos los núcleos de CPU cuando Cross-Origin Isolation está activo
const detectedThreads = self.crossOriginIsolated
  ? Math.min(8, Math.max(2, self.navigator?.hardwareConcurrency || 4))
  : 1;

if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.numThreads = detectedThreads;
  env.backends.onnx.wasm.simd = true;
}

const SAMPLE_RATE = 16000;
const PYANNOTE_MODEL_ID = 'onnx-community/pyannote-segmentation-3.0';
const WHISPER_TURBO_ID = 'onnx-community/whisper-tiny';
const WHISPER_PRECISION_ID = 'onnx-community/whisper-base';

let cachedDiarizer = null;
const cachedTranscribers = new Map(); // key: `${modelId}_${device}`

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
 * Carga Pyannote 3.0 y el modelo Whisper óptimo según hardware y modo de velocidad.
 * - Modo Turbo (por defecto): usa WebGPU si existe, o Whisper-Tiny q8 multi-hilo en CPU (3x más rápido).
 * - Modo Precisión: usa Whisper-Base en WebGPU o WASM multi-hilo.
 */
async function ensureModelsLoaded(speedMode = 'turbo', durationSec = 0) {
  if (!cachedDiarizer) {
    sendProgress(
      'diarizing',
      14,
      'Cargando motor neuronal de separación de asistentes (Pyannote 3.0)...'
    );
    const processor = await AutoProcessor.from_pretrained(PYANNOTE_MODEL_ID);
    const model = await AutoModelForAudioFrameClassification.from_pretrained(PYANNOTE_MODEL_ID, {
      device: 'wasm',
      dtype: 'fp32'
    });
    cachedDiarizer = { processor, model };
  }

  const hasWebGPU = await detectWebGPU();
  // Si hay GPU WebGPU, whisper-base corre rapidísimo, salvo grabaciones >25 min en modo turbo donde whisper-tiny vuela
  let targetModelId;
  if (speedMode === 'precision') {
    targetModelId = WHISPER_PRECISION_ID;
  } else if (hasWebGPU && durationSec <= 1500) {
    targetModelId = WHISPER_PRECISION_ID;
  } else {
    targetModelId = WHISPER_TURBO_ID;
  }

  const cacheKey = `${targetModelId}_${hasWebGPU ? 'webgpu' : 'wasm'}`;
  if (!cachedTranscribers.has(cacheKey)) {
    const accelLabel = hasWebGPU
      ? 'Aceleración GPU WebGPU'
      : `CPU Multi-Núcleo (${detectedThreads} hilos)`;

    sendProgress(
      'diarizing',
      20,
      `Preparando motor de voz Sr Delta (${accelLabel})...`
    );

    let lastReport = 0;
    const progress_callback = (info) => {
      if (info.status === 'progress' && typeof info.progress === 'number') {
        const now = Date.now();
        if (now - lastReport > 350) {
          lastReport = now;
          const pct = Math.min(28, 20 + Math.round(info.progress * 0.08));
          sendProgress(
            'diarizing',
            pct,
            `Descargando/cargando pesos neuronales en caché (${Math.round(info.progress)}%)...`
          );
        }
      }
    };

    let transcriber = null;
    if (hasWebGPU) {
      try {
        transcriber = await pipeline('automatic-speech-recognition', targetModelId, {
          device: 'webgpu',
          dtype: {
            encoder_model: 'fp32',
            decoder_model_merged: 'q4'
          },
          progress_callback
        });
      } catch {
        transcriber = null;
      }
    }

    if (!transcriber) {
      transcriber = await pipeline('automatic-speech-recognition', targetModelId, {
        device: 'wasm',
        dtype: 'q8',
        progress_callback
      });
    }

    cachedTranscribers.set(cacheKey, {
      transcriber,
      label: `${targetModelId === WHISPER_TURBO_ID ? 'Turbo' : 'Base'} • ${hasWebGPU ? 'WebGPU' : `${detectedThreads}x WASM`}`
    });
  }

  const chosen = cachedTranscribers.get(cacheKey);
  return {
    diarizer: cachedDiarizer,
    transcriber: chosen.transcriber,
    engineLabel: chosen.label
  };
}

function normalizeAudioGain(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 8) {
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

function windowRms(samples, s0, s1) {
  const len = s1 - s0;
  if (len <= 0) return 0;
  let sum = 0;
  let count = 0;
  const step = Math.max(1, Math.floor(len / 4000));
  for (let i = s0; i < s1; i += step) {
    const v = samples[i];
    sum += v * v;
    count++;
  }
  return Math.sqrt(sum / Math.max(1, count));
}

/**
 * Huella acústica ultraligera (Pitch F0 + envolvente de timbre vocal) para enlazar asistentes entre bloques.
 */
function extractVoiceFingerprint(samples, startSample, endSample) {
  const len = endSample - startSample;
  const vec = new Float32Array(18);
  if (len < 1600) return vec;

  const frameSize = 512;
  const maxFrames = 10;
  const stride = Math.max(frameSize, Math.floor((len - frameSize) / maxFrames));
  let voicedCount = 0;
  let pitchSum = 0;
  let pitchCount = 0;
  let zcrSum = 0;
  const bandEnergies = new Float64Array(15);

  for (let pos = startSample; pos + frameSize <= endSample && voicedCount < maxFrames; pos += stride) {
    let energy = 0;
    let zcr = 0;
    for (let i = 0; i < frameSize; i += 2) {
      const s = samples[pos + i];
      energy += s * s;
      if (i > 1 && (s >= 0) !== (samples[pos + i - 2] >= 0)) zcr++;
    }
    const rms = Math.sqrt((energy * 2) / frameSize);
    if (rms < 0.016) continue;

    voicedCount++;
    zcrSum += (zcr * 2) / frameSize;

    let bestCorr = 0;
    let bestLag = 0;
    for (let lag = 48; lag <= 212; lag += 3) {
      let num = 0;
      let den1 = 0;
      let den2 = 0;
      for (let i = 0; i < frameSize - lag; i += 4) {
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
    if (bestCorr > 0.44 && bestLag > 0) {
      pitchSum += SAMPLE_RATE / bestLag;
      pitchCount++;
    }

    for (let k = 0; k < 15; k++) {
      const lag = k + 1;
      let c = 0;
      for (let i = 0; i < frameSize - lag; i += 4) {
        c += samples[pos + i] * samples[pos + i + lag];
      }
      bandEnergies[k] += c / (energy * 0.5 + 1e-8);
    }
  }

  if (voicedCount === 0) return vec;

  const avgPitch = pitchCount > 0 ? pitchSum / pitchCount : 165;
  vec[0] = ((avgPitch - 165) / 85) * 1.8;
  vec[1] = (zcrSum / voicedCount - 0.12) * 4.0;
  vec[2] = pitchCount / voicedCount;
  for (let k = 0; k < 15; k++) {
    vec[3 + k] = bandEnergies[k] / voicedCount;
  }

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

function fallbackEnergySegmentation(samples, offsetSec = 0) {
  const frameLen = 1600;
  const segments = [];
  let inSpeech = false;
  let segStart = 0;
  let silenceFrames = 0;

  for (let i = 0; i < samples.length; i += frameLen) {
    const end = Math.min(samples.length, i + frameLen);
    let sum = 0;
    for (let j = i; j < end; j += 2) sum += samples[j] * samples[j];
    const rms = Math.sqrt((sum * 2) / Math.max(1, end - i));

    const t = i / SAMPLE_RATE;
    if (rms > 0.014) {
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
 * 1. Diarización rápida en ventanas de 30s (paso de 28s, descartando silencios al instante).
 */
async function diarizeFullRecording(samples, diarizer, speakerBounds = {}) {
  const totalSec = samples.length / SAMPLE_RATE;
  const WINDOW_SEC = 30;
  const STEP_SEC = 28; // Solapamiento ligero de 2s para velocidad máxima
  const maxAllowedSpeakers = speakerBounds.maxSpeakers || 10;

  const globalSpeakers = [];
  const globalSegments = [];

  const totalWindows = Math.max(1, Math.ceil(Math.max(0.1, totalSec - 2) / STEP_SEC));
  let winIdx = 0;

  for (let wStart = 0; wStart < totalSec; wStart += STEP_SEC) {
    winIdx++;
    const wEnd = Math.min(totalSec, wStart + WINDOW_SEC);
    if (wEnd - wStart < 0.5) break;

    const s0 = Math.floor(wStart * SAMPLE_RATE);
    const s1 = Math.min(samples.length, Math.floor(wEnd * SAMPLE_RATE));

    // Descartar ventanas en completo silencio en <0.1ms sin invocar red neuronal
    if (windowRms(samples, s0, s1) < 0.006) {
      if (wEnd >= totalSec) break;
      continue;
    }

    const winSlice = samples.subarray(s0, s1);
    const pct = 29 + Math.min(14, Math.round((winIdx / totalWindows) * 14));
    sendProgress(
      'diarizing',
      pct,
      `Mapeando voces de asistentes (${formatMin(wStart)} / ${formatMin(totalSec)})...`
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

    const distinctLocalIds = [...new Set(localSegs.map((s) => s.id))];
    const localToGlobal = new Map();
    const usedGlobalsInWindow = new Set();

    for (const lid of distinctLocalIds) {
      const lidSegs = localSegs.filter((s) => s.id === lid);

      const overlapScores = new Map();
      if (wStart > 0) {
        const overlapEnd = wStart + 2.3;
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

      let bestGlobal = null;
      let bestScore = -Infinity;

      for (const g of globalSpeakers) {
        if (usedGlobalsInWindow.has(g.globalId) && globalSpeakers.length < maxAllowedSpeakers) {
          continue;
        }
        const ovSec = overlapScores.get(g.globalId) || 0;
        const sim = cosineSimilarity(avgFp, g.centroid);
        const combined = sim + Math.min(0.6, ovSec * 0.45);
        if (combined > bestScore) {
          bestScore = combined;
          bestGlobal = g;
        }
      }

      const threshold = globalSpeakers.length >= maxAllowedSpeakers ? -2.0 : 0.75;

      if (bestGlobal && bestScore >= threshold) {
        localToGlobal.set(lid, bestGlobal.globalId);
        usedGlobalsInWindow.add(bestGlobal.globalId);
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
        globalSpeakers.push({ globalId: newId, centroid: avgFp, weight: fpWeight });
        localToGlobal.set(lid, newId);
        usedGlobalsInWindow.add(newId);
      }
    }

    const effectiveFrom = wStart === 0 ? 0 : wStart + 1.0;
    for (const ls of localSegs) {
      if (ls.end <= effectiveFrom) continue;
      const clippedStart = Math.max(wStart === 0 ? 0 : effectiveFrom, ls.start);
      if (ls.end - clippedStart < 0.3) continue;
      globalSegments.push({
        globalId: localToGlobal.get(ls.id) || 'SPK_1',
        start: Number(clippedStart.toFixed(2)),
        end: Number(ls.end.toFixed(2)),
        confidence: ls.confidence
      });
    }

    if (wEnd >= totalSec) break;
  }

  if (globalSegments.length === 0 && totalSec >= 0.4) {
    globalSegments.push({ globalId: 'SPK_1', start: 0, end: totalSec, confidence: 0.9 });
  }

  globalSegments.sort((a, b) => a.start - b.start);
  return globalSegments;
}

/**
 * 2. Empaqueta los segmentos activos en bloques continuos de hasta 28 segundos (saltando silencios largos!).
 * Esto evita ejecutar el Encoder de 30s de Whisper para cada frase corta de 3 segundos -> ¡4x a 6x más rápido!
 */
function buildPackedWhisperBatches(speakerSegments, totalSec) {
  const MAX_BATCH_SEC = 28.0;
  const MAX_SILENCE_GAP_SEC = 3.0;
  const batches = [];

  let curStart = null;
  let curEnd = null;
  let curSegs = [];

  for (const seg of speakerSegments) {
    if (curStart === null) {
      curStart = Math.max(0, seg.start - 0.15);
      curEnd = Math.min(totalSec, seg.end + 0.15);
      curSegs = [seg];
      continue;
    }

    const proposedEnd = Math.min(totalSec, seg.end + 0.15);
    const gap = seg.start - curEnd;

    if (proposedEnd - curStart <= MAX_BATCH_SEC && gap <= MAX_SILENCE_GAP_SEC) {
      curEnd = Math.max(curEnd, proposedEnd);
      curSegs.push(seg);
    } else {
      // Si un mismo segmento excede 28s, partirlo en sub-ventanas de 28s
      batches.push({ startSec: curStart, endSec: curEnd, segments: curSegs });
      curStart = Math.max(0, seg.start - 0.15);
      curEnd = proposedEnd;
      curSegs = [seg];
    }

    while (curEnd - curStart > MAX_BATCH_SEC + 1.0) {
      const splitPoint = curStart + MAX_BATCH_SEC;
      batches.push({
        startSec: curStart,
        endSec: splitPoint,
        segments: curSegs.filter((x) => x.end > curStart && x.start < splitPoint)
      });
      curStart = splitPoint;
    }
  }

  if (curStart !== null && curEnd > curStart + 0.25) {
    batches.push({ startSec: curStart, endSec: curEnd, segments: curSegs });
  }

  return batches;
}

/**
 * Asigna un bloque de texto con marcas [absStart, absEnd] al hablante de Pyannote correspondiente.
 * Si el bloque cruza un cambio claro entre 2 hablantes y contiene múltiples oraciones, las reparte.
 */
function assignChunkToSpeakers(text, absStart, absEnd, batchSegments) {
  const clean = text.trim();
  if (isHallucination(clean)) return [];

  const overlaps = [];
  for (const seg of batchSegments) {
    const ov = Math.max(0, Math.min(absEnd, seg.end) - Math.max(absStart, seg.start));
    if (ov > 0) {
      overlaps.push({ seg, ov });
    }
  }

  // Si no hubo solapamiento exacto, buscar el segmento más cercano al punto medio
  if (overlaps.length === 0) {
    const mid = (absStart + absEnd) * 0.5;
    let nearest = batchSegments[0];
    let bestDist = Infinity;
    for (const seg of batchSegments) {
      const segMid = (seg.start + seg.end) * 0.5;
      const d = Math.abs(mid - segMid);
      if (d < bestDist) {
        bestDist = d;
        nearest = seg;
      }
    }
    return [
      {
        rawSpeakerId: nearest?.globalId || 'SPK_1',
        startSec: Number(absStart.toFixed(2)),
        endSec: Number(Math.max(absStart + 0.5, absEnd).toFixed(2)),
        text: clean,
        confidence: 0.94
      }
    ];
  }

  // Sumar tiempo por hablante en este chunk
  const bySpeaker = new Map();
  let firstOrder = [];
  for (const { seg, ov } of overlaps) {
    if (!bySpeaker.has(seg.globalId)) {
      bySpeaker.set(seg.globalId, { totalOv: 0, firstStart: seg.start, lastEnd: seg.end });
      firstOrder.push(seg.globalId);
    }
    const entry = bySpeaker.get(seg.globalId);
    entry.totalOv += ov;
    entry.lastEnd = Math.max(entry.lastEnd, seg.end);
  }

  // Si hay 2 hablantes distintos con presencia clara y varias oraciones, separar en el cambio de turno
  if (firstOrder.length >= 2) {
    const sentences = clean.split(/(?<=[.?!])\s+/).filter(Boolean);
    const totalOvAll = Array.from(bySpeaker.values()).reduce((acc, v) => acc + v.totalOv, 0);
    const spk1 = firstOrder[0];
    const spk2 = firstOrder[1];
    const ratio1 = bySpeaker.get(spk1).totalOv / (totalOvAll || 1);

    if (sentences.length >= 2 && ratio1 >= 0.22 && ratio1 <= 0.78) {
      const splitIdx = Math.max(1, Math.min(sentences.length - 1, Math.round(sentences.length * ratio1)));
      const text1 = sentences.slice(0, splitIdx).join(' ').trim();
      const text2 = sentences.slice(splitIdx).join(' ').trim();
      const boundarySec = Number((absStart + (absEnd - absStart) * ratio1).toFixed(2));

      const out = [];
      if (text1 && !isHallucination(text1)) {
        out.push({
          rawSpeakerId: spk1,
          startSec: Number(absStart.toFixed(2)),
          endSec: boundarySec,
          text: text1,
          confidence: 0.93
        });
      }
      if (text2 && !isHallucination(text2)) {
        out.push({
          rawSpeakerId: spk2,
          startSec: boundarySec,
          endSec: Number(Math.max(boundarySec + 0.4, absEnd).toFixed(2)),
          text: text2,
          confidence: 0.93
        });
      }
      if (out.length > 0) return out;
    }
  }

  // Hablante dominante en el segmento
  let winnerId = firstOrder[0];
  let maxOv = -1;
  for (const [spkId, info] of bySpeaker.entries()) {
    if (info.totalOv > maxOv) {
      maxOv = info.totalOv;
      winnerId = spkId;
    }
  }

  return [
    {
      rawSpeakerId: winnerId,
      startSec: Number(absStart.toFixed(2)),
      endSec: Number(Math.max(absStart + 0.5, absEnd).toFixed(2)),
      text: clean,
      confidence: 0.95
    }
  ];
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
  const { type, audioSamples, language, speakerBounds, speedMode = 'turbo' } = event.data || {};
  if (type !== 'transcribe') return;

  try {
    if (!(audioSamples instanceof Float32Array) || audioSamples.length === 0) {
      throw new Error('No se recibieron muestras de audio válidas para transcribir.');
    }

    const totalSec = audioSamples.length / SAMPLE_RATE;
    normalizeAudioGain(audioSamples);

    const { diarizer, transcriber, engineLabel } = await ensureModelsLoaded(speedMode, totalSec);

    // 1. Separar asistentes con Pyannote 3.0
    const speakerSegments = await diarizeFullRecording(audioSamples, diarizer, speakerBounds || {});

    // 2. Empaquetar en bloques activos de hasta 28s (4x-6x menos pasadas de Whisper!)
    const batches = buildPackedWhisperBatches(speakerSegments, totalSec);
    const whisperLang = mapWhisperLanguage(language);
    const utterances = [];

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      const pct = 44 + Math.min(50, Math.round(((i + 1) / Math.max(1, batches.length)) * 50));
      sendProgress(
        'diarizing',
        pct,
        `Transcribiendo bloque ${i + 1} de ${batches.length} • Minuto ${formatMin(batch.startSec)} de ${formatMin(totalSec)} (${engineLabel})...`
      );

      const i0 = Math.max(0, Math.floor(batch.startSec * SAMPLE_RATE));
      const i1 = Math.min(audioSamples.length, Math.ceil(batch.endSec * SAMPLE_RATE));
      const slice = audioSamples.subarray(i0, i1);

      const opts = {
        task: 'transcribe',
        return_timestamps: true
      };
      if (whisperLang) opts.language = whisperLang;

      const out = await transcriber(slice, opts);
      const batchDur = batch.endSec - batch.startSec;

      if (Array.isArray(out?.chunks) && out.chunks.length > 0) {
        for (const ch of out.chunks) {
          const relStart = typeof ch.timestamp?.[0] === 'number' ? ch.timestamp[0] : 0;
          const relEnd =
            typeof ch.timestamp?.[1] === 'number'
              ? ch.timestamp[1]
              : Math.min(batchDur, relStart + 4.0);
          const absStart = batch.startSec + Math.max(0, relStart);
          const absEnd = batch.startSec + Math.min(batchDur, Math.max(relStart + 0.4, relEnd));

          const assigned = assignChunkToSpeakers(ch.text || '', absStart, absEnd, batch.segments);
          for (const item of assigned) {
            utterances.push({
              id: `utt_${utterances.length + 1}`,
              ...item
            });
          }
        }
      } else if (out?.text) {
        const assigned = assignChunkToSpeakers(
          out.text,
          batch.startSec,
          batch.endSec,
          batch.segments
        );
        for (const item of assigned) {
          utterances.push({
            id: `utt_${utterances.length + 1}`,
            ...item
          });
        }
      }
    }

    self.postMessage({
      type: 'complete',
      provider: `Motor IA Sr Delta (${engineLabel})`,
      language: language === 'auto' ? 'es' : language || 'es',
      durationSec: Number(totalSec.toFixed(2)),
      utterances
    });
  } catch (err) {
    self.postMessage({
      type: 'error',
      error: err?.message || 'Error en el motor neuronal integrado.'
    });
  }
});
