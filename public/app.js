(() => {
  const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB por fragmento (ideal para videos de 1 hora en Render)

  // Estado global de la interfaz
  const state = {
    selectedFile: null,
    currentJobId: null,
    currentReport: null,
    activeSpeakerFilter: null,
    editingSpeakerId: null,
    editingSelectedHex: null,
    colorsPalette: [],
    serverHasKey: false,
    serverProvider: null,
    pollTimer: null,
    elapsedTimer: null,
    sessionHistory: []
  };

  // Referencias DOM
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

  // =========================================================================
  // CONFIGURACIÓN Y ESTADO DEL MOTOR DE VOZ
  // =========================================================================
  function getStoredCreds() {
    return {
      provider: localStorage.getItem('meetscribe_provider') || 'assemblyai',
      apiKey: localStorage.getItem('meetscribe_api_key') || ''
    };
  }

  async function checkServerHealth() {
    try {
      const res = await fetch('/api/health');
      const data = await res.json();
      if (Array.isArray(data.colorsPalette)) {
        state.colorsPalette = data.colorsPalette;
      }
      state.serverHasKey = Boolean(data.configuredProvider);
      state.serverProvider = data.configuredProvider;
      updateApiStatusBadge();
    } catch {
      updateApiStatusBadge();
    }
  }

  function updateApiStatusBadge() {
    const local = getStoredCreds();
    const dot = el('apiStatusDot');
    const txt = el('apiStatusText');

    if (local.apiKey) {
      dot.className = 'status-dot ok';
      txt.textContent = `Motor Activo: ${local.provider === 'deepgram' ? 'Deepgram' : 'AssemblyAI'}`;
    } else if (state.serverHasKey) {
      dot.className = 'status-dot ok';
      const label = state.serverProvider === 'deepgram' ? 'Deepgram' : 'AssemblyAI';
      txt.textContent = `Motor Servidor: ${label}`;
    } else {
      dot.className = 'status-dot warn';
      txt.textContent = 'Configurar API Key';
    }
  }

  function openSettingsModal() {
    const local = getStoredCreds();
    el('modalSelectProvider').value = local.provider;
    el('modalInputApiKey').value = local.apiKey;

    const hint = el('serverEnvHint');
    if (state.serverHasKey) {
      hint.classList.remove('hidden');
      hint.textContent = `El servidor ya tiene configurada una llave (${state.serverProvider}). Puedes dejar esto vacío o usar tu propia llave.`;
    } else {
      hint.classList.add('hidden');
    }

    el('settingsModal').classList.remove('hidden');
  }

  async function saveSettings() {
    const provider = el('modalSelectProvider').value;
    const key = el('modalInputApiKey').value.trim();

    localStorage.setItem('meetscribe_provider', provider);
    localStorage.setItem('meetscribe_api_key', key);

    if (key) {
      try {
        await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            provider === 'deepgram' ? { deepgramKey: key } : { assemblyaiKey: key }
          )
        });
      } catch {
        // continúa usando la llave desde el cliente en la petición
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

    // Pre-rellenar título limpio si está vacío
    const titleInput = el('inputTitle');
    if (!titleInput.value.trim()) {
      titleInput.value = file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
    }

    el('btnStartTranscribe').disabled = false;

    // Detectar duración local sin subir aún el archivo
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
        el('selectedFileDuration').textContent = 'Pista lista para FFmpeg';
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
  // SUBIDA FRAGMENTADA (5MB CHUNKS) + PIPELINE DE TRANSCRIPCIÓN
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
    if (stage === 'extracting_audio') activeIndex = 1;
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
  }

  async function startUploadAndTranscribe() {
    const file = state.selectedFile;
    if (!file) return;

    const creds = getStoredCreds();
    if (!creds.apiKey && !state.serverHasKey) {
      openSettingsModal();
      showUploadError(
        'Por favor configura primero tu API Key gratuita de AssemblyAI o Deepgram (o haz clic en "Ver Demo con PDF Automático" para probar).'
      );
      return;
    }

    el('uploadErrorBox').classList.add('hidden');
    switchView('processing');
    el('procTitle').textContent = `Procesando: ${file.name}`;
    startElapsedClock();

    try {
      const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));

      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(file.size, start + CHUNK_SIZE);
        const blobSlice = file.slice(start, end);

        const uploadPct = Math.round(((i + 1) / totalChunks) * 100);
        updatePipelineUI({
          stage: 'uploading',
          progress: Math.max(2, Math.round(uploadPct * 0.16)),
          detail: `Subiendo grabación al servidor (${uploadPct}% • fragmento ${i + 1} de ${totalChunks})...`
        });

        const chunkRes = await fetch('/api/upload/chunk', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-upload-id': uploadId,
            'x-chunk-index': String(i),
            'x-total-chunks': String(totalChunks),
            'x-file-name': encodeURIComponent(file.name)
          },
          body: blobSlice
        });

        if (!chunkRes.ok) {
          const errData = await chunkRes.json().catch(() => ({}));
          throw new Error(errData.error || `Fallo en carga de fragmento ${i + 1}`);
        }
      }

      // Confirmar carga e iniciar trabajo asíncrono de FFmpeg + Diarización
      const completeRes = await fetch('/api/upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId,
          filename: file.name,
          title: el('inputTitle').value.trim(),
          language: el('selectLanguage').value,
          expectedSpeakers: el('selectSpeakers').value,
          knownAttendees: el('inputKnownAttendees').value.trim(),
          customApiKey: creds.apiKey,
          customProvider: creds.provider
        })
      });

      const completeData = await completeRes.json();
      if (!completeRes.ok || !completeData.jobId) {
        throw new Error(completeData.error || 'No se pudo iniciar la transcripción.');
      }

      pollJobUntilDone(completeData.jobId);
    } catch (err) {
      stopTimers();
      switchView('upload');
      showUploadError(err.message || 'Ocurrió un error al procesar la grabación.');
    }
  }

  function pollJobUntilDone(jobId) {
    state.currentJobId = jobId;
    clearInterval(state.pollTimer);

    const tick = async () => {
      try {
        const res = await fetch(`/api/jobs/${jobId}`);
        const job = await res.json();
        if (!res.ok) throw new Error(job.error || 'Error consultando progreso.');

        updatePipelineUI({
          stage: job.stage,
          progress: job.progress,
          detail: job.detail
        });

        if (job.status === 'completed' && job.report) {
          stopTimers();
          onJobCompleted(jobId, job.report);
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
    state.pollTimer = setInterval(tick, 1700);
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

      const res = await fetch('/api/demo', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.jobId) throw new Error(data.error || 'Error creando demo.');

      const jobRes = await fetch(`/api/jobs/${data.jobId}`);
      const job = await jobRes.json();
      stopTimers();
      onJobCompleted(data.jobId, job.report);
    } catch (err) {
      stopTimers();
      switchView('upload');
      showUploadError(err.message);
    }
  }

  // =========================================================================
  // RENDERIZADO DEL DASHBOARD TURBOSCRIBE + DESCARGA AUTOMÁTICA DE PDF
  // =========================================================================
  function triggerPdfDownload(jobId) {
    const link = document.createElement('a');
    link.href = `/api/jobs/${jobId}/pdf?t=${Date.now()}`;
    link.setAttribute('download', '');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  function onJobCompleted(jobId, report) {
    state.currentJobId = jobId;
    state.currentReport = report;
    state.activeSpeakerFilter = null;
    el('inputSearchTimeline').value = '';

    // Guardar en historial de la sesión lateral
    const existingIdx = state.sessionHistory.findIndex((x) => x.jobId === jobId);
    const entry = {
      jobId,
      title: report.title,
      durationFormatted: report.durationFormatted,
      platform: report.platform,
      colors: report.attendees.slice(0, 5).map((a) => a.color.hex)
    };
    if (existingIdx >= 0) state.sessionHistory[existingIdx] = entry;
    else state.sessionHistory.unshift(entry);
    renderSidebarHistory();

    // Mostrar resultados
    renderReportView(report);
    el('meetingAudio').src = `/api/jobs/${jobId}/audio`;
    switchView('result');

    // Exportar automáticamente a PDF si está marcado
    const autoPdf = el('chkAutoPdf') ? el('chkAutoPdf').checked : true;
    if (autoPdf) {
      el('autoPdfBannerMsg').textContent =
        'El PDF integral con los asistentes coloreados y diálogo minuto a minuto se descargó automáticamente.';
      setTimeout(() => triggerPdfDownload(jobId), 300);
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
      node.addEventListener('click', async () => {
        const id = node.getAttribute('data-job');
        if (!id) return;
        const res = await fetch(`/api/jobs/${id}`);
        if (res.ok) {
          const job = await res.json();
          if (job.report) {
            state.currentJobId = id;
            state.currentReport = job.report;
            state.activeSpeakerFilter = null;
            renderSidebarHistory();
            renderReportView(job.report);
            el('meetingAudio').src = `/api/jobs/${id}/audio`;
            switchView('result');
          }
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

    // Clic en botón Editar asistente
    grid.querySelectorAll('[data-edit-speaker]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const spkId = btn.getAttribute('data-edit-speaker');
        openSpeakerEditModal(spkId);
      });
    });

    // Clic en tarjeta para filtrar intervenciones de ese asistente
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
              <span class="topic-range">[${escapeHtml(t.range)}] • ${escapeHtml(t.topicTitle)}</span>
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
            <div class="action-item" style="border-left: 4px solid ${escapeHtml(a.color?.hex || '#059669')}">
              <div style="display:flex; justify-content:space-between; margin-bottom:3px; font-weight:700; font-size:0.78rem;">
                <span style="color:${escapeHtml(a.color?.hex || '#059669')}">${escapeHtml(a.speakerName)}</span>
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
        '<div style="padding:20px; text-align:center; color:#64748b;">No hay intervenciones que coincidan con el filtro actual.</div>';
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
  // PERSONALIZACIÓN DE NOMBRE Y COLOR DE ASISTENTES + REGENERACIÓN DE PDF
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

    const res = await fetch(`/api/jobs/${state.currentJobId}/speakers`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speakers: updatedSpeakers })
    });

    if (res.ok) {
      const data = await res.json();
      state.currentReport = data.report;
      el('speakerEditModal').classList.add('hidden');
      renderReportView(data.report);
      // Actualizar también los puntos de color en historial
      const h = state.sessionHistory.find((x) => x.jobId === state.currentJobId);
      if (h) {
        h.colors = data.report.attendees.slice(0, 5).map((a) => a.color.hex);
        renderSidebarHistory();
      }
      el('autoPdfBannerMsg').textContent =
        'Asistente actualizado. Haz clic en "Descargar PDF Integral" para obtener el PDF con los nuevos nombres y colores.';
    }
  }

  async function editMeetingTitle() {
    if (!state.currentJobId || !state.currentReport) return;
    const next = window.prompt('Nuevo título de la reunión para el reporte y PDF:', state.currentReport.title);
    if (!next || !next.trim()) return;

    const res = await fetch(`/api/jobs/${state.currentJobId}/speakers`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: next.trim(),
        speakers: state.currentReport.attendees
      })
    });

    if (res.ok) {
      const data = await res.json();
      state.currentReport = data.report;
      renderReportView(data.report);
      const h = state.sessionHistory.find((x) => x.jobId === state.currentJobId);
      if (h) {
        h.title = data.report.title;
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

    // Configuración API Key
    el('btnOpenSettings').addEventListener('click', openSettingsModal);
    el('btnCloseSettings').addEventListener('click', () =>
      el('settingsModal').classList.add('hidden')
    );
    el('btnSaveSettings').addEventListener('click', saveSettings);

    // Edición de asistente
    el('btnCloseSpeakerModal').addEventListener('click', () =>
      el('speakerEditModal').classList.add('hidden')
    );
    el('btnSaveSpeakerEdit').addEventListener('click', saveSpeakerCustomization);

    // Filtro y búsqueda en timeline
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

    // Exportaciones
    el('btnDownloadPdf').addEventListener('click', () => {
      if (state.currentJobId) triggerPdfDownload(state.currentJobId);
    });

    el('btnExportTxt').addEventListener('click', () => {
      if (state.currentJobId) {
        window.location.href = `/api/jobs/${state.currentJobId}/export/txt`;
      }
    });

    el('btnExportSrt').addEventListener('click', () => {
      if (state.currentJobId) {
        window.location.href = `/api/jobs/${state.currentJobId}/export/srt`;
      }
    });

    // Control de velocidad del reproductor y resaltado sincronizado del minuto activo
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
