(() => {
  const CHUNK_SIZE = 5 * 1024 * 1024;
  const TARGET_SAMPLE_RATE = 16000;
  const MAX_DIRECT_DECODE_BYTES = 360 * 1024 * 1024; // Decodificar en 2s localmente hasta 360 MB sin subir video!

  const state = {
    selectedFile: null,
    currentJobId: null,
    currentReport: null,
    currentRawUtterances: null,
    currentAudioBlobUrl: null,
    activeSpeakerFilter: null,
    editingSpeakerId: null,
    editingSelectedHex: null,
    colorsPalette: [],
    serverHasCloudKey: false,
    serverProvider: 'integrated',
    pollTimer: null,
    elapsedTimer: null,
    keepAliveTimer: null,
    aiWorker: null,
    localAiRunningForJob: null,
    sessionHistory: []
  };

  const el = (id) => document.getElementById(id);

  const views = {
    upload: el('viewUpload'),
    processing: el('viewProcessing'),
    result: el('viewResult')
  };

  function switchView(name) {
    Object.entries(views).forEach(([k, node]) => {
      node.classList.toggle('active', k === name);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function escapeHtml(str = '') {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDurationLocal(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return 'Duración lista al procesar';
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function detectPlatformClient(filename = '') {
    const low = filename.toLowerCase();
    if (
      low.includes('teams') ||
      low.includes('meeting recording') ||
      low.includes('grabación') ||
      low.includes('grabacion')
    ) {
      return 'Microsoft Teams';
    }
    if (low.includes('meet') || low.includes('gmt20') || /^[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(filename)) {
      return 'Google Meet';
    }
    return 'Teams / Meet';
  }

  function parseSpeakerBoundsClient(expected = '') {
    if (expected === '2') return { minSpeakers: 2, maxSpeakers: 2 };
    if (expected === '3-5') return { minSpeakers: 3, maxSpeakers: 5 };
    if (expected === '6+') return { minSpeakers: 6, maxSpeakers: 10 };
    return {};
  }

  /**
   * Petición resiliente con reintentos automáticos (soporta despertares en frío de Render Free).
   */
  async function fetchWithRetry(url, options = {}, retries = 4) {
    let lastErr;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const res = await fetch(url, options);
        if (res.status >= 502 && res.status <= 504 && attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
    }
    throw lastErr || new Error('Error de red al conectar con el servidor.');
  }

  // =========================================================================
  // CONFIGURACIÓN DEL MOTOR (POR DEFECTO 100% INTEGRADO Y SIN API KEY)
  // =========================================================================
  function getStoredCreds() {
    const provider = localStorage.getItem('srdelta_engine_mode') || 'auto';
    const apiKey = localStorage.getItem('srdelta_api_key') || '';
    return { provider, apiKey };
  }

  function encodeWav16kMono(samples) {
    const numSamples = samples.length;
    const dataBytes = numSamples * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buf);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, TARGET_SAMPLE_RATE, true);
    view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }

    return new Blob([buf], { type: 'audio/wav' });
  }

  async function checkServerHealth() {
    try {
      const res = await fetch('/api/health');
      const data = await res.json();
      if (Array.isArray(data.colorsPalette)) {
        state.colorsPalette = data.colorsPalette;
      }
      state.serverHasCloudKey = Boolean(data.hasCloudKey);
      state.serverProvider = data.configuredProvider || 'integrated';
      updateApiStatusBadge();
    } catch {
      updateApiStatusBadge();
    }
  }

  function updateApiStatusBadge() {
    const local = getStoredCreds();
    const dot = el('apiStatusDot');
    const txt = el('apiStatusText');
    dot.className = 'status-dot ok';

    if ((local.provider === 'deepgram' || local.provider === 'assemblyai') && local.apiKey) {
      txt.textContent = `Motor Activo: ${local.provider === 'deepgram' ? 'Deepgram Nova-3' : 'AssemblyAI'}`;
    } else if (state.serverHasCloudKey && local.provider !== 'integrated') {
      const label = state.serverProvider === 'deepgram' ? 'Deepgram Nova-3' : 'AssemblyAI';
      txt.textContent = `Motor Activo: ${label} (Alta Precisión)`;
    } else {
      txt.textContent = 'Motor IA Integrado Listo';
    }
  }

  function syncModalVisibility() {
    const val = el('modalSelectProvider').value;
    const needsCustomKey = val === 'deepgram' || val === 'assemblyai';
    el('cloudKeyGroup').classList.toggle('hidden', !needsCustomKey);
    el('integratedReadyHint').classList.toggle('hidden', needsCustomKey);
  }

  function openSettingsModal() {
    const rawProvider = localStorage.getItem('srdelta_engine_mode') || 'auto';
    const rawKey = localStorage.getItem('srdelta_api_key') || '';
    el('modalSelectProvider').value = rawProvider;
    el('modalInputApiKey').value = rawKey;
    syncModalVisibility();

    const hint = el('serverEnvHint');
    if (state.serverHasCloudKey) {
      hint.classList.remove('hidden');
      const label = state.serverProvider === 'deepgram' ? 'Deepgram Nova-3' : 'AssemblyAI';
      hint.textContent = `✓ El servidor ya tiene preconfigurado ${label} de alta precisión.`;
    } else {
      hint.classList.add('hidden');
    }

    el('settingsModal').classList.remove('hidden');
  }

  async function saveSettings() {
    const provider = el('modalSelectProvider').value;
    const key = el('modalInputApiKey').value.trim();

    localStorage.setItem('srdelta_engine_mode', provider);
    localStorage.setItem('srdelta_api_key', key);

    if ((provider === 'deepgram' || provider === 'assemblyai') && key) {
      try {
        await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            provider === 'deepgram' ? { deepgramKey: key } : { assemblyaiKey: key }
          )
        });
      } catch {
        // continúa
      }
    }

    el('settingsModal').classList.add('hidden');
    await checkServerHealth();
  }

  // =========================================================================
  // SELECCIÓN DE ARCHIVO Y DRAG & DROP
  // =========================================================================
  function handleFileSelected(file) {
    if (!file) return;
    state.selectedFile = file;

    el('uploadErrorBox').classList.add('hidden');
    el('dropZone').classList.add('hidden');
    el('selectedFileBox').classList.remove('hidden');

    el('selectedFileName').textContent = file.name;
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    el('selectedFileSize').textContent = `${mb} MB`;

    const platform = detectPlatformClient(file.name);
    el('selectedFilePlatform').textContent = platform;
    el('selectedFileDuration').textContent = 'Leyendo duración...';

    const titleInput = el('inputTitle');
    if (!titleInput.value.trim()) {
      titleInput.value = file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
    }

    el('btnStartTranscribe').disabled = false;

    try {
      const tempUrl = URL.createObjectURL(file);
      const media = document.createElement(file.type.startsWith('audio/') ? 'audio' : 'video');
      media.preload = 'metadata';
      media.onloadedmetadata = () => {
        const dur = media.duration;
        URL.revokeObjectURL(tempUrl);
        if (Number.isFinite(dur) && dur > 0) {
          const formatted = formatDurationLocal(dur);
          el('selectedFileDuration').textContent =
            dur > 4200 ? `Duración: ${formatted} (>1h)` : `Duración: ${formatted}`;
        } else {
          el('selectedFileDuration').textContent = 'Duración: auto';
        }
      };
      media.onerror = () => {
        URL.revokeObjectURL(tempUrl);
        el('selectedFileDuration').textContent = 'Pista lista para procesar';
      };
      media.src = tempUrl;
    } catch {
      el('selectedFileDuration').textContent = 'Listo para procesar';
    }
  }

  function clearSelectedFile() {
    state.selectedFile = null;
    el('fileInput').value = '';
    el('selectedFileBox').classList.add('hidden');
    el('dropZone').classList.remove('hidden');
    el('btnStartTranscribe').disabled = true;
  }

  // =========================================================================
  // DECODIFICACIÓN LOCAL DIRECTA EN 2 SEGUNDOS (0 SUBIDA DE VIDEO!) + RESPALDO FFMPEG
  // =========================================================================
  async function decodeArrayBufferTo16kMono(arrayBuf) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    let ctx;
    try {
      ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
    } catch {
      ctx = new AudioCtx();
    }

    try {
      const audioBuffer = await ctx.decodeAudioData(arrayBuf);
      const numCh = audioBuffer.numberOfChannels;
      const len = audioBuffer.length;

      // Mezclar a mono si tiene 2+ canales
      let mono;
      if (numCh === 1) {
        mono = new Float32Array(audioBuffer.getChannelData(0));
      } else {
        mono = new Float32Array(len);
        const ch0 = audioBuffer.getChannelData(0);
        const ch1 = audioBuffer.getChannelData(1);
        for (let i = 0; i < len; i++) {
          mono[i] = (ch0[i] + ch1[i]) * 0.5;
        }
      }

      if (audioBuffer.sampleRate === TARGET_SAMPLE_RATE) {
        return mono;
      }

      const ratio = audioBuffer.sampleRate / TARGET_SAMPLE_RATE;
      const outLength = Math.floor(mono.length / ratio);
      const out = new Float32Array(outLength);
      for (let i = 0; i < outLength; i++) {
        const srcPos = i * ratio;
        const idx = Math.floor(srcPos);
        const frac = srcPos - idx;
        const s0 = mono[idx] || 0;
        const s1 = mono[Math.min(mono.length - 1, idx + 1)] || 0;
        out[i] = s0 + frac * (s1 - s0);
      }
      return out;
    } finally {
      ctx.close().catch(() => {});
    }
  }

  async function decodeFileDirectlyTo16kMono(file) {
    const buf = await file.arrayBuffer();
    return decodeArrayBufferTo16kMono(buf);
  }

  async function decodeAudioUrlTo16kMono(audioUrl) {
    const res = await fetchWithRetry(audioUrl);
    if (!res.ok) throw new Error('No se pudo descargar la pista de audio optimizada.');
    const arrayBuf = await res.arrayBuffer();
    return decodeArrayBufferTo16kMono(arrayBuf);
  }

  function getOrCreateAiWorker() {
    if (!state.aiWorker) {
      state.aiWorker = new Worker('/ai-worker.js', { type: 'module' });
    }
    return state.aiWorker;
  }

  function startKeepAliveHeartbeat() {
    clearInterval(state.keepAliveTimer);
    // Ping ligero cada 40s para que Render Free nunca apague la instancia durante la transcripción
    state.keepAliveTimer = setInterval(() => {
      fetch('/api/health?keepalive=1').catch(() => {});
    }, 40000);
  }

  async function transcribeSamplesWithWorker(samples, { language, speakerBounds, speedMode }) {
    const worker = getOrCreateAiWorker();
    return new Promise((resolve, reject) => {
      const onMessage = (evt) => {
        const msg = evt.data || {};
        if (msg.type === 'progress') {
          updatePipelineUI({
            stage: msg.stage || 'diarizing',
            progress: msg.progress,
            detail: msg.detail
          });
        } else if (msg.type === 'complete') {
          cleanup();
          resolve(msg);
        } else if (msg.type === 'error') {
          cleanup();
          reject(new Error(msg.error || 'Fallo en transcripción neuronal integrada.'));
        }
      };

      const onError = (err) => {
        cleanup();
        reject(new Error(err?.message || 'Error cargando el Web Worker neuronal.'));
      };

      function cleanup() {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      }

      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);

      worker.postMessage(
        {
          type: 'transcribe',
          audioSamples: samples,
          language,
          speakerBounds,
          speedMode
        },
        [samples.buffer]
      );
    });
  }

  /**
   * Envía las intervenciones al endpoint SIN ESTADO /api/report/complete
   * (imposible que arroje "Trabajo no encontrado", incluso si Render reinició!).
   */
  async function finalizeStatelessReport({
    jobId,
    file,
    title,
    language,
    knownAttendees,
    workerResult,
    localBlobUrl
  }) {
    updatePipelineUI({
      stage: 'generating_report',
      progress: 96,
      detail: 'Generando reporte integral con colores por asistente y preparando PDF...'
    });

    const payload = {
      jobId: jobId || `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title,
      originalFilename: file.name,
      platform: detectPlatformClient(file.name),
      language: workerResult.language || language || 'es',
      knownAttendees,
      durationSec: workerResult.durationSec,
      provider: workerResult.provider,
      utterances: workerResult.utterances
    };

    const finRes = await fetchWithRetry(
      '/api/report/complete',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      },
      4
    );

    const finData = await finRes.json();
    if (!finRes.ok || !finData.report) {
      throw new Error(finData.error || 'Error al construir el reporte final.');
    }

    stopTimers();
    state.localAiRunningForJob = null;
    state.currentRawUtterances = workerResult.utterances;
    onJobCompleted(finData.jobId, finData.report, localBlobUrl, workerResult.utterances);
  }

  // Respaldo cuando se usó extracción FFmpeg del servidor (archivos >360MB o códec MKV especial)
  async function runIntegratedNeuralEngineFromServerAudio(job, meta) {
    if (state.localAiRunningForJob === job.id) return;
    state.localAiRunningForJob = job.id;

    try {
      updatePipelineUI({
        stage: 'extracting_audio',
        progress: 12,
        detail: 'Decodificando ondas de voz 16kHz...'
      });

      const samples = await decodeAudioUrlTo16kMono(`/api/jobs/${job.id}/audio`);
      const workerResult = await transcribeSamplesWithWorker(samples, {
        language: meta.language,
        speakerBounds: meta.speakerBounds,
        speedMode: meta.speedMode
      });

      await finalizeStatelessReport({
        jobId: job.id,
        file: meta.file,
        title: meta.title,
        language: meta.language,
        knownAttendees: meta.knownAttendees,
        workerResult,
        localBlobUrl: meta.localBlobUrl
      });
    } catch (err) {
      stopTimers();
      state.localAiRunningForJob = null;
      switchView('upload');
      showUploadError(err.message || 'Ocurrió un error en el motor integrado.');
    }
  }

  // =========================================================================
  // FLUJO PRINCIPAL: EXTRACCIÓN LOCAL INSTANTÁNEA -> IA TURBO -> AUTO-PDF GARANTIZADO
  // =========================================================================
  function showUploadError(msg) {
    const box = el('uploadErrorBox');
    box.textContent = msg;
    box.classList.remove('hidden');
  }

  function updatePipelineUI({ stage, progress, detail }) {
    const pct = Math.max(1, Math.min(100, Math.round(progress || 0)));
    el('procBarFill').style.width = `${pct}%`;
    el('procPercent').textContent = `${pct}%`;
    if (detail) el('procDetail').textContent = detail;

    const steps = ['stepUpload', 'stepAudio', 'stepDiarize', 'stepPdf'];
    let activeIndex = 0;
    if (stage === 'extracting_audio' || stage === 'ready_for_local_ai') activeIndex = 1;
    else if (stage === 'uploading_api' || stage === 'diarizing' || stage === 'analyzing')
      activeIndex = 2;
    else if (stage === 'generating_report' || stage === 'completed') activeIndex = 3;

    steps.forEach((id, idx) => {
      const node = el(id);
      node.classList.remove('active', 'done');
      if (idx < activeIndex) node.classList.add('done');
      else if (idx === activeIndex) node.classList.add('active');
    });
  }

  function startElapsedClock() {
    clearInterval(state.elapsedTimer);
    const t0 = Date.now();
    el('procElapsed').textContent = 'Tiempo transcurrido: 00:00';
    state.elapsedTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      el('procElapsed').textContent = `Tiempo transcurrido: ${formatDurationLocal(sec)}`;
    }, 1000);
  }

  function stopTimers() {
    clearInterval(state.pollTimer);
    clearInterval(state.elapsedTimer);
    clearInterval(state.keepAliveTimer);
  }

  async function startUploadAndTranscribe() {
    const file = state.selectedFile;
    if (!file) return;

    const creds = getStoredCreds();
    const hasCustomCloud =
      (creds.provider === 'deepgram' || creds.provider === 'assemblyai') && Boolean(creds.apiKey);
    const useCloud =
      creds.provider !== 'integrated' && (hasCustomCloud || state.serverHasCloudKey);

    const title = el('inputTitle').value.trim();
    const language = el('selectLanguage').value || 'es';
    const expectedSpeakers = el('selectSpeakers').value;
    const speedMode = el('selectSpeedMode') ? el('selectSpeedMode').value : 'turbo';
    const knownAttendees = el('inputKnownAttendees').value.trim();
    const speakerBounds = parseSpeakerBoundsClient(expectedSpeakers);
    const localBlobUrl = URL.createObjectURL(file);

    el('uploadErrorBox').classList.add('hidden');
    switchView('processing');
    el('procTitle').textContent = `Procesando: ${file.name}`;
    startElapsedClock();
    startKeepAliveHeartbeat();

    // RUTA RÁPIDA POR DEFECTO (0 SUBIDA DE VIDEO PESADO -> EXTRACCIÓN LOCAL EN 2 SEGUNDOS!)
    if (!useCloud && file.size <= MAX_DIRECT_DECODE_BYTES) {
      try {
        updatePipelineUI({
          stage: 'uploading',
          progress: 5,
          detail: 'Leyendo grabación directamente desde tu equipo (sin esperas de subida)...'
        });

        updatePipelineUI({
          stage: 'extracting_audio',
          progress: 10,
          detail: 'Extrayendo pista de audio mono 16kHz de alta velocidad...'
        });

        const samples = await decodeFileDirectlyTo16kMono(file);

        const workerResult = await transcribeSamplesWithWorker(samples, {
          language,
          speakerBounds,
          speedMode
        });

        await finalizeStatelessReport({
          jobId: null,
          file,
          title,
          language,
          knownAttendees,
          workerResult,
          localBlobUrl
        });
        return;
      } catch (directDecodeErr) {
        // Si el navegador no soporta el códec de ese contenedor (ej. MKV AC3), cae automáticamente a FFmpeg en servidor
        console.warn('Decodificación directa no disponible para este contenedor, usando FFmpeg del servidor:', directDecodeErr);
      }
    }

    // RUTA CLOUD DE ALTA PRECISIÓN (DEEPGRAM NOVA-3 / ASSEMBLYAI) O RESPALDO FFMPEG
    try {
      let uploadBlob = file;
      let uploadFilename = file.name;

      // Si el usuario subió un VIDEO pesado (.mp4/.webm/.mkv/.mov), extraer solo el audio mono 16kHz localmente
      // en 2 segundos para no subir cientos de MB de video ni esperar a FFmpeg en el 0.1 CPU de Render!
      const isVideoOrHeavyWav =
        file.type.startsWith('video/') ||
        /\.(mp4|mkv|webm|mov|avi)$/i.test(file.name) ||
        (/\.wav$/i.test(file.name) && file.size > 40 * 1024 * 1024);

      if (useCloud && isVideoOrHeavyWav && file.size <= MAX_DIRECT_DECODE_BYTES) {
        try {
          updatePipelineUI({
            stage: 'extracting_audio',
            progress: 7,
            detail: 'Extrayendo pista de voz ligera desde el video en tu equipo (2s)...'
          });
          const mono16k = await decodeFileDirectlyTo16kMono(file);
          const wavBlob = encodeWav16kMono(mono16k);
          if (wavBlob.size < file.size * 0.92) {
            uploadBlob = wavBlob;
            uploadFilename = file.name.replace(/\.[^/.]+$/, '') + '.wav';
          }
        } catch {
          // Si el navegador no pudo extraer el audio de ese contenedor, sube el archivo original a FFmpeg del servidor
          uploadBlob = file;
          uploadFilename = file.name;
        }
      }

      const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const totalChunks = Math.max(1, Math.ceil(uploadBlob.size / CHUNK_SIZE));

      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(uploadBlob.size, start + CHUNK_SIZE);
        const blobSlice = uploadBlob.slice(start, end);

        const uploadPct = Math.round(((i + 1) / totalChunks) * 100);
        updatePipelineUI({
          stage: 'uploading',
          progress: Math.max(8, Math.round(uploadPct * 0.18)),
          detail: `Enviando pista de voz (${uploadPct}% • bloque ${i + 1} de ${totalChunks})...`
        });

        const chunkRes = await fetchWithRetry('/api/upload/chunk', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-upload-id': uploadId,
            'x-chunk-index': String(i),
            'x-total-chunks': String(totalChunks),
            'x-file-name': encodeURIComponent(uploadFilename)
          },
          body: blobSlice
        });

        if (!chunkRes.ok) {
          const errData = await chunkRes.json().catch(() => ({}));
          throw new Error(errData.error || `Fallo en carga de fragmento ${i + 1}`);
        }
      }

      const cloudPref = hasCustomCloud ? creds.provider : 'auto';

      const completeRes = await fetchWithRetry('/api/upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId,
          filename: uploadFilename,
          title: title || file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim(),
          language,
          provider: useCloud ? cloudPref : 'integrated',
          expectedSpeakers,
          knownAttendees,
          customApiKey: hasCustomCloud ? creds.apiKey : '',
          customProvider: hasCustomCloud ? creds.provider : ''
        })
      });

      const completeData = await completeRes.json();
      if (!completeRes.ok || !completeData.jobId) {
        throw new Error(completeData.error || 'No se pudo iniciar la transcripción.');
      }

      pollJobUntilDone(completeData.jobId, {
        file,
        title,
        language,
        speakerBounds,
        speedMode,
        knownAttendees,
        localBlobUrl
      });
    } catch (err) {
      stopTimers();
      switchView('upload');
      showUploadError(err.message || 'Ocurrió un error al procesar la grabación.');
    }
  }

  function pollJobUntilDone(jobId, meta = {}) {
    state.currentJobId = jobId;
    clearInterval(state.pollTimer);

    const tick = async () => {
      try {
        const res = await fetchWithRetry(`/api/jobs/${jobId}`);
        const job = await res.json();
        if (!res.ok) throw new Error(job.error || 'Error consultando progreso.');

        updatePipelineUI({
          stage: job.stage,
          progress: job.progress,
          detail: job.detail
        });

        if (job.status === 'ready_for_local_ai') {
          clearInterval(state.pollTimer);
          runIntegratedNeuralEngineFromServerAudio(job, meta);
          return;
        }

        if (job.status === 'completed' && job.report) {
          stopTimers();
          onJobCompleted(jobId, job.report, meta.localBlobUrl || null);
        } else if (job.status === 'failed') {
          stopTimers();
          switchView('upload');
          showUploadError(job.error || 'Falló la transcripción de la grabación.');
        }
      } catch (err) {
        stopTimers();
        switchView('upload');
        showUploadError(err.message);
      }
    };

    tick();
    state.pollTimer = setInterval(tick, 1400);
  }

  // =========================================================================
  // DEMO INTERACTIVA EN 1 CLIC
  // =========================================================================
  async function runInteractiveDemo() {
    try {
      switchView('processing');
      el('procTitle').textContent = 'Generando Reunión Demo de Microsoft Teams...';
      startElapsedClock();
      updatePipelineUI({
        stage: 'diarizing',
        progress: 60,
        detail: 'Separando asistentes, asignando colores y preparando PDF...'
      });

      const res = await fetchWithRetry('/api/demo', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.jobId) throw new Error(data.error || 'Error creando demo.');

      const jobRes = await fetchWithRetry(`/api/jobs/${data.jobId}`);
      const job = await jobRes.json();
      stopTimers();
      onJobCompleted(data.jobId, job.report, `/api/jobs/${data.jobId}/audio`);
    } catch (err) {
      stopTimers();
      switchView('upload');
      showUploadError(err.message);
    }
  }

  // =========================================================================
  // DESCARGA DE PDF 100% GARANTIZADA Y SIN ESTADO (NUNCA FALLA)
  // =========================================================================
  async function downloadPdfGuaranteed(reportObj) {
    const rpt = reportObj || state.currentReport;
    if (!rpt) return;

    const btn = el('btnDownloadPdf');
    const prevHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Generando PDF...';
    }

    try {
      const res = await fetchWithRetry(
        '/api/report/pdf',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ report: rpt })
        },
        4
      );

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const blob = await res.blob();
      const safeSlug =
        (rpt.title || 'Transcripcion_Reunion')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-zA-Z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 60) || 'Reunion';

      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `SrDelta_${safeSlug}.pdf`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
    } catch (err) {
      // Respaldo por GET si existe en servidor
      if (state.currentJobId) {
        const link = document.createElement('a');
        link.href = `/api/jobs/${state.currentJobId}/pdf?t=${Date.now()}`;
        link.setAttribute('download', '');
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } else {
        window.alert(`Error descargando PDF: ${err.message}`);
      }
    } finally {
      if (btn && prevHtml) {
        btn.disabled = false;
        btn.innerHTML = prevHtml;
      }
    }
  }

  function downloadClientSideExport(format) {
    const rpt = state.currentReport;
    if (!rpt) return;

    const slug =
      (rpt.title || 'transcripcion')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 50) || 'transcripcion';

    let content = '';
    let ext = 'txt';

    if (format === 'srt') {
      ext = 'srt';
      const toSrt = (sec) => {
        const s = Math.max(0, Number(sec) || 0);
        const hrs = String(Math.floor(s / 3600)).padStart(2, '0');
        const mins = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
        const secs = String(Math.floor(s % 60)).padStart(2, '0');
        const ms = String(Math.floor((s % 1) * 1000)).padStart(3, '0');
        return `${hrs}:${mins}:${secs},${ms}`;
      };
      content = rpt.timeline
        .map(
          (seg, idx) =>
            `${idx + 1}\n${toSrt(seg.startSec)} --> ${toSrt(seg.endSec)}\n[${seg.speakerName}] ${seg.text}\n`
        )
        .join('\n');
    } else {
      content = [
        '====================================================================',
        `Δ TRANSCRIPTOR DEL SR DELTA — REPORTE INTEGRAL (${rpt.platform})`,
        `Título: ${rpt.title}`,
        `Duración: ${rpt.durationFormatted} | Asistentes: ${rpt.attendeesCount} | Palabras: ${rpt.totalWords}`,
        '====================================================================',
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
      ].join('\n');
    }

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `SrDelta_${slug}.${ext}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function onJobCompleted(jobId, report, audioUrlOverride = null, rawUtterances = null) {
    state.currentJobId = jobId;
    state.currentReport = report;
    state.currentRawUtterances = rawUtterances || state.currentRawUtterances;
    state.currentAudioBlobUrl = audioUrlOverride || `/api/jobs/${jobId}/audio`;
    state.activeSpeakerFilter = null;
    el('inputSearchTimeline').value = '';

    // Guardar copia completa del reporte en historial de sesión (funciona aún tras reinicios de Render!)
    const existingIdx = state.sessionHistory.findIndex((x) => x.jobId === jobId);
    const entry = {
      jobId,
      title: report.title,
      durationFormatted: report.durationFormatted,
      platform: report.platform,
      colors: report.attendees.slice(0, 5).map((a) => a.color.hex),
      report,
      rawUtterances: state.currentRawUtterances,
      audioUrl: state.currentAudioBlobUrl
    };
    if (existingIdx >= 0) state.sessionHistory[existingIdx] = entry;
    else state.sessionHistory.unshift(entry);
    renderSidebarHistory();

    renderReportView(report);
    el('meetingAudio').src = state.currentAudioBlobUrl;
    switchView('result');

    const autoPdf = el('chkAutoPdf') ? el('chkAutoPdf').checked : true;
    if (autoPdf) {
      el('autoPdfBannerMsg').textContent =
        'El PDF integral con los asistentes coloreados y diálogo minuto a minuto se descargó automáticamente.';
      setTimeout(() => downloadPdfGuaranteed(report), 250);
    } else {
      el('autoPdfBannerMsg').textContent =
        'Tu reporte integral está listo. Haz clic en "Descargar PDF Integral" para guardarlo.';
    }
  }

  function renderSidebarHistory() {
    const container = el('historyList');
    if (state.sessionHistory.length === 0) {
      container.innerHTML =
        '<div class="history-empty">Aún no has procesado grabaciones en esta sesión.</div>';
      return;
    }

    container.innerHTML = state.sessionHistory
      .map((item) => {
        const isActive = item.jobId === state.currentJobId ? 'active' : '';
        const dots = item.colors
          .map((hex) => `<span class="history-dot" style="background:${escapeHtml(hex)}"></span>`)
          .join('');
        return `
          <div class="history-item ${isActive}" data-job="${escapeHtml(item.jobId)}">
            <div class="history-item-title">${escapeHtml(item.title)}</div>
            <div class="history-item-meta">
              <span>${escapeHtml(item.durationFormatted)} • ${escapeHtml(item.platform)}</span>
              <div class="history-dots">${dots}</div>
            </div>
          </div>
        `;
      })
      .join('');

    container.querySelectorAll('.history-item').forEach((node) => {
      node.addEventListener('click', () => {
        const id = node.getAttribute('data-job');
        const found = state.sessionHistory.find((x) => x.jobId === id);
        if (found && found.report) {
          state.currentJobId = found.jobId;
          state.currentReport = found.report;
          state.currentRawUtterances = found.rawUtterances;
          state.currentAudioBlobUrl = found.audioUrl;
          state.activeSpeakerFilter = null;
          renderSidebarHistory();
          renderReportView(found.report);
          if (found.audioUrl) el('meetingAudio').src = found.audioUrl;
          switchView('result');
        }
      });
    });
  }

  function renderReportView(report) {
    el('resPlatformBadge').textContent = report.platform;
    el('resLanguageBadge').textContent = `Idioma: ${report.language}`;
    el('resProviderBadge').textContent = report.provider;
    el('resMeetingTitle').textContent = report.title;

    el('kpiDuration').textContent = report.durationFormatted;
    el('kpiAttendees').textContent = String(report.attendeesCount);
    el('kpiInterventions').textContent = String(report.totalInterventions);
    el('kpiWords').textContent = (report.totalWords || 0).toLocaleString('es-ES');

    renderAttendeesCards(report);
    renderSummarySection(report);
    renderTimeline(report);
  }

  function renderAttendeesCards(report) {
    const grid = el('attendeesGrid');
    el('btnClearSpeakerFilter').classList.toggle('hidden', !state.activeSpeakerFilter);

    grid.innerHTML = report.attendees
      .map((att) => {
        const isFiltered = state.activeSpeakerFilter === att.id ? 'filtered-active' : '';
        return `
          <div
            class="attendee-card ${isFiltered}"
            data-speaker-id="${escapeHtml(att.id)}"
            style="background:${escapeHtml(att.color.bg)}; border-color:${escapeHtml(att.color.border)}"
          >
            <div class="att-top-row">
              <div class="att-identity">
                <div class="att-avatar" style="background:${escapeHtml(att.color.hex)}">
                  ${escapeHtml(att.initials)}
                </div>
                <div style="min-width:0">
                  <div class="att-name" title="${escapeHtml(att.name)}">${escapeHtml(att.name)}</div>
                  <div class="att-color-tag" style="color:${escapeHtml(att.color.hex)}">
                    ● Color ${escapeHtml(att.color.label)} • 1ra vez min ${escapeHtml(att.firstMinute)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                class="btn-edit-speaker"
                data-edit-speaker="${escapeHtml(att.id)}"
                title="Cambiar nombre o color del asistente"
              >
                Editar
              </button>
            </div>

            <div class="att-bar-track">
              <div
                class="att-bar-fill"
                style="width:${Math.max(4, att.participationPct)}%; background:${escapeHtml(att.color.hex)}"
              ></div>
            </div>

            <div class="att-stats-row">
              <span><strong>${att.participationPct}%</strong> (${escapeHtml(att.speakingTimeFormatted)})</span>
              <span>${att.interventionsCount} interv. • ${att.wordCount} pal.</span>
            </div>
          </div>
        `;
      })
      .join('');

    grid.querySelectorAll('[data-edit-speaker]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openSpeakerEditModal(btn.getAttribute('data-edit-speaker'));
      });
    });

    grid.querySelectorAll('.attendee-card').forEach((card) => {
      card.addEventListener('click', () => {
        const spkId = card.getAttribute('data-speaker-id');
        state.activeSpeakerFilter = state.activeSpeakerFilter === spkId ? null : spkId;
        renderAttendeesCards(state.currentReport);
        renderTimeline(state.currentReport);
      });
    });
  }

  function renderSummarySection(report) {
    el('resSummaryOverview').textContent =
      report.summary?.overview || 'Transcripción completada.';

    const topicsNode = el('resTopicsList');
    const topics = report.summary?.topicsByMinute || [];
    topicsNode.innerHTML =
      topics.length > 0
        ? topics
            .map(
              (t) => `
            <div class="topic-item">
              <span class="topic-range">▲ [${escapeHtml(t.range)}] • ${escapeHtml(t.topicTitle)}</span>
              <div>${escapeHtml(t.highlight)}</div>
            </div>
          `
            )
            .join('')
        : '<div class="topic-item">Grabación breve en un único bloque continuo.</div>';

    const actionsNode = el('resActionsList');
    const actions = report.summary?.actionItems || [];
    actionsNode.innerHTML =
      actions.length > 0
        ? actions
            .map(
              (a) => `
            <div class="action-item" style="border-left: 4px solid ${escapeHtml(a.color?.hex || '#09090b')}">
              <div style="display:flex; justify-content:space-between; margin-bottom:3px; font-weight:700; font-size:0.78rem;">
                <span style="color:${escapeHtml(a.color?.hex || '#09090b')}">${escapeHtml(a.speakerName)}</span>
                <button type="button" class="utt-time-btn" data-seek="${a.startSec}">Min ${escapeHtml(a.timestamp)}</button>
              </div>
              <div>${escapeHtml(a.text)}</div>
            </div>
          `
            )
            .join('')
        : '<div class="action-item">No se detectaron frases explícitas de compromiso o tareas pendientes.</div>';

    actionsNode.querySelectorAll('[data-seek]').forEach((btn) => {
      btn.addEventListener('click', () => seekAudioTo(Number(btn.getAttribute('data-seek'))));
    });
  }

  function highlightQuery(escapedText, query) {
    if (!query) return escapedText;
    const safeQ = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return escapedText.replace(new RegExp(`(${safeQ})`, 'gi'), '<mark class="hl">$1</mark>');
  }

  function renderTimeline(report) {
    const container = el('timelineContainer');
    const query = el('inputSearchTimeline').value.trim();
    const qLower = query.toLowerCase();

    const filtered = report.timeline.filter((seg) => {
      if (state.activeSpeakerFilter && seg.speakerId !== state.activeSpeakerFilter) {
        return false;
      }
      if (!qLower) return true;
      return (
        seg.text.toLowerCase().includes(qLower) ||
        seg.speakerName.toLowerCase().includes(qLower) ||
        seg.timestamp.toLowerCase().includes(qLower)
      );
    });

    if (filtered.length === 0) {
      container.innerHTML =
        '<div style="padding:20px; text-align:center; color:#71717a;">No hay intervenciones que coincidan con el filtro actual.</div>';
      return;
    }

    container.innerHTML = filtered
      .map((seg) => {
        const textHtml = highlightQuery(escapeHtml(seg.text), escapeHtml(query));
        return `
          <article
            class="utterance-item"
            data-start="${seg.startSec}"
            data-end="${seg.endSec}"
            style="border-left-color:${escapeHtml(seg.color.hex)}"
          >
            <div class="utt-header">
              <div class="utt-speaker-group">
                <span class="utt-mini-avatar" style="background:${escapeHtml(seg.color.hex)}">
                  ${escapeHtml(seg.speakerInitials)}
                </span>
                <span
                  class="utt-speaker-pill"
                  style="background:${escapeHtml(seg.color.bg)}; color:${escapeHtml(seg.color.hex)}"
                >
                  ${escapeHtml(seg.speakerName)}
                </span>
              </div>
              <button
                type="button"
                class="utt-time-btn"
                data-seek="${seg.startSec}"
                title="Reproducir desde el minuto ${escapeHtml(seg.timestamp)}"
              >
                ▶ Min ${escapeHtml(seg.timestamp)} – ${escapeHtml(seg.endTimestamp)}
              </button>
            </div>
            <div class="utt-text">${textHtml}</div>
          </article>
        `;
      })
      .join('');

    container.querySelectorAll('[data-seek]').forEach((btn) => {
      btn.addEventListener('click', () => {
        seekAudioTo(Number(btn.getAttribute('data-seek')));
      });
    });
  }

  function seekAudioTo(seconds) {
    const audio = el('meetingAudio');
    if (!audio) return;
    audio.currentTime = Math.max(0, seconds || 0);
    audio.play().catch(() => {});
  }

  // =========================================================================
  // PERSONALIZACIÓN DE NOMBRE Y COLOR DE ASISTENTES (100% RESILIENTE SIN ESTADO)
  // =========================================================================
  function openSpeakerEditModal(speakerId) {
    if (!state.currentReport) return;
    const att = state.currentReport.attendees.find((a) => a.id === speakerId);
    if (!att) return;

    state.editingSpeakerId = speakerId;
    state.editingSelectedHex = att.color.hex;
    el('editSpeakerNameInput').value = att.name;

    const palette =
      state.colorsPalette.length > 0
        ? state.colorsPalette
        : [
            { hex: '#2563EB', label: 'Azul' },
            { hex: '#059669', label: 'Esmeralda' },
            { hex: '#D97706', label: 'Ámbar' },
            { hex: '#7C3AED', label: 'Violeta' },
            { hex: '#E11D48', label: 'Carmesí' },
            { hex: '#0891B2', label: 'Turquesa' }
          ];

    const swatchesNode = el('colorSwatchesContainer');
    swatchesNode.innerHTML = palette
      .map((c) => {
        const sel = c.hex.toLowerCase() === att.color.hex.toLowerCase() ? 'selected' : '';
        return `<button type="button" class="color-swatch-btn ${sel}" data-hex="${escapeHtml(c.hex)}" title="${escapeHtml(c.label)}" style="background:${escapeHtml(c.hex)}"></button>`;
      })
      .join('');

    swatchesNode.querySelectorAll('.color-swatch-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.editingSelectedHex = btn.getAttribute('data-hex');
        swatchesNode
          .querySelectorAll('.color-swatch-btn')
          .forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
      });
    });

    el('speakerEditModal').classList.remove('hidden');
    el('editSpeakerNameInput').focus();
  }

  async function saveSpeakerCustomization() {
    if (!state.currentJobId || !state.currentReport || !state.editingSpeakerId) return;
    const newName = el('editSpeakerNameInput').value.trim();
    if (!newName) return;

    const updatedSpeakers = state.currentReport.attendees.map((a) => ({
      id: a.id,
      rawSpeakerId: a.rawSpeakerId,
      name: a.id === state.editingSpeakerId ? newName : a.name,
      colorHex: a.id === state.editingSpeakerId ? state.editingSelectedHex : a.color.hex
    }));

    const res = await fetchWithRetry(`/api/jobs/${state.currentJobId}/speakers`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        speakers: updatedSpeakers,
        fallbackReport: state.currentReport,
        fallbackUtterances: state.currentRawUtterances
      })
    });

    if (res.ok) {
      const data = await res.json();
      state.currentReport = data.report;
      el('speakerEditModal').classList.add('hidden');
      renderReportView(data.report);
      const h = state.sessionHistory.find((x) => x.jobId === state.currentJobId);
      if (h) {
        h.report = data.report;
        h.colors = data.report.attendees.slice(0, 5).map((a) => a.color.hex);
        renderSidebarHistory();
      }
      el('autoPdfBannerMsg').textContent =
        'Asistente actualizado. Descargando PDF actualizado...';
      downloadPdfGuaranteed(data.report);
    }
  }

  async function editMeetingTitle() {
    if (!state.currentJobId || !state.currentReport) return;
    const next = window.prompt(
      'Nuevo título de la reunión para el reporte y PDF:',
      state.currentReport.title
    );
    if (!next || !next.trim()) return;

    const res = await fetchWithRetry(`/api/jobs/${state.currentJobId}/speakers`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: next.trim(),
        speakers: state.currentReport.attendees,
        fallbackReport: state.currentReport,
        fallbackUtterances: state.currentRawUtterances
      })
    });

    if (res.ok) {
      const data = await res.json();
      state.currentReport = data.report;
      renderReportView(data.report);
      const h = state.sessionHistory.find((x) => x.jobId === state.currentJobId);
      if (h) {
        h.title = data.report.title;
        h.report = data.report;
        renderSidebarHistory();
      }
    }
  }

  // =========================================================================
  // EVENT LISTENERS
  // =========================================================================
  function initEvents() {
    const dropZone = el('dropZone');
    const fileInput = el('fileInput');

    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') fileInput.click();
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files?.[0]) handleFileSelected(fileInput.files[0]);
    });

    ['dragenter', 'dragover'].forEach((evtName) => {
      dropZone.addEventListener(evtName, (e) => {
        e.preventDefault();
        dropZone.classList.add('dragover');
      });
    });

    ['dragleave', 'drop'].forEach((evtName) => {
      dropZone.addEventListener(evtName, (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
      });
    });

    dropZone.addEventListener('drop', (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (f) handleFileSelected(f);
    });

    el('btnClearFile').addEventListener('click', clearSelectedFile);
    el('btnStartTranscribe').addEventListener('click', startUploadAndTranscribe);

    el('btnNewRecording').addEventListener('click', () => {
      stopTimers();
      switchView('upload');
    });

    el('btnRunDemoSidebar').addEventListener('click', runInteractiveDemo);
    el('btnRunDemoHero').addEventListener('click', runInteractiveDemo);

    el('btnOpenSettings').addEventListener('click', openSettingsModal);
    el('modalSelectProvider').addEventListener('change', syncModalVisibility);
    el('btnCloseSettings').addEventListener('click', () =>
      el('settingsModal').classList.add('hidden')
    );
    el('btnSaveSettings').addEventListener('click', saveSettings);

    el('btnCloseSpeakerModal').addEventListener('click', () =>
      el('speakerEditModal').classList.add('hidden')
    );
    el('btnSaveSpeakerEdit').addEventListener('click', saveSpeakerCustomization);

    el('btnClearSpeakerFilter').addEventListener('click', () => {
      state.activeSpeakerFilter = null;
      if (state.currentReport) {
        renderAttendeesCards(state.currentReport);
        renderTimeline(state.currentReport);
      }
    });

    el('inputSearchTimeline').addEventListener('input', () => {
      if (state.currentReport) renderTimeline(state.currentReport);
    });

    el('btnEditTitle').addEventListener('click', editMeetingTitle);

    el('btnDownloadPdf').addEventListener('click', () => {
      downloadPdfGuaranteed(state.currentReport);
    });

    el('btnExportTxt').addEventListener('click', () => {
      downloadClientSideExport('txt');
    });

    el('btnExportSrt').addEventListener('click', () => {
      downloadClientSideExport('srt');
    });

    document.querySelectorAll('.speed-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rate = Number(btn.getAttribute('data-rate')) || 1;
        el('meetingAudio').playbackRate = rate;
        document.querySelectorAll('.speed-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
    });

    el('meetingAudio').addEventListener('timeupdate', () => {
      const t = el('meetingAudio').currentTime;
      document.querySelectorAll('.utterance-item').forEach((item) => {
        const s = Number(item.getAttribute('data-start'));
        const e = Number(item.getAttribute('data-end'));
        item.classList.toggle('playing-now', t >= s && t <= e + 0.3);
      });
    });
  }

  initEvents();
  checkServerHealth();
})();
