const { getColorForIndex, getColorByHexOrId } = require('./colors');
const { formatTimestamp } = require('./mediaProcessor');

const SPANISH_STOPWORDS = new Set([
  'para', 'como', 'este', 'esta', 'esto', 'estos', 'estas', 'pero', 'porque', 'cuando',
  'donde', 'sobre', 'entre', 'desde', 'hasta', 'todo', 'todos', 'todas', 'toda', 'muy',
  'mas', 'más', 'sin', 'con', 'por', 'una', 'uno', 'unos', 'unas', 'del', 'las', 'los',
  'que', 'qué', 'quien', 'quién', 'cual', 'cuál', 'nos', 'les', 'sus', 'mis', 'tus',
  'hay', 'son', 'era', 'fue', 'han', 'ser', 'estar', 'tener', 'hacer', 'puede', 'pueden',
  'hola', 'buenos', 'buenas', 'dias', 'días', 'tardes', 'gracias', 'entonces', 'bueno',
  'pues', 'creo', 'vamos', 'aqui', 'aquí', 'alli', 'allí', 'algo', 'cada', 'otro', 'otra',
  'mismo', 'misma', 'también', 'tambien', 'solo', 'sólo', 'eso', 'esa', 'ese', 'esos'
]);

const NON_NAME_WORDS = new Set([
  'equipo', 'todos', 'todas', 'muchas', 'buenos', 'buenas', 'bienvenidos', 'entonces',
  'ahora', 'claro', 'perfecto', 'excelente', 'bueno', 'ingenieria', 'ingeniería', 'diseno',
  'diseño', 'proyecto', 'reunion', 'reunión', 'parte', 'hoy', 'ayer', 'manana', 'mañana'
]);

/**
 * Intenta inferir nombres reales de los asistentes a partir de saludos, presentaciones
 * ("soy Laura Méndez", "les habla Carlos") o pases de palabra ("Adelante Sofía").
 */
function inferSpeakerNames(utterances, knownNames = []) {
  const inferred = new Map();
  const normalizedKnown = knownNames
    .map((n) => n.trim())
    .filter(Boolean);

  // 1. Auto-presentación directa en la intervención del propio hablante
  const selfIntroPatterns = [
    /\b(?:[Yy]o\s+)?[Ss]oy\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,})?)/,
    /\b[Mm]i nombre es\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,})?)/,
    /\b(?:[Ll]es\s+)?[Hh]abla\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,})?)/
  ];

  for (const u of utterances) {
    if (inferred.has(u.rawSpeakerId)) continue;
    for (const regex of selfIntroPatterns) {
      const m = u.text.match(regex);
      if (m && m[1]) {
        const candidate = m[1].trim();
        const firstWord = candidate.split(/\s+/)[0].toLowerCase();
        if (!NON_NAME_WORDS.has(firstWord)) {
          inferred.set(u.rawSpeakerId, candidate);
          break;
        }
      }
    }
  }

  // 2. Pase de palabra al final de una intervención hacia el siguiente hablante
  const handoffPattern =
    /(?:[Aa]delante|[Tt]e escuchamos|[Dd]ale|[Cc]ontin[uú]a|[Qq]u[eé] opinas|[Cc]u[eé]ntanos)[,\s]+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,})?)\s*[.?!]?$/;

  for (let i = 0; i < utterances.length - 1; i++) {
    const curr = utterances[i];
    const next = utterances[i + 1];
    if (curr.rawSpeakerId === next.rawSpeakerId || inferred.has(next.rawSpeakerId)) continue;

    const m = curr.text.trim().match(handoffPattern);
    if (m && m[1]) {
      const candidate = m[1].trim();
      const firstWord = candidate.split(/\s+/)[0].toLowerCase();
      const alreadyUsed = Array.from(inferred.values()).some(
        (v) => v.toLowerCase() === candidate.toLowerCase()
      );
      if (!NON_NAME_WORDS.has(firstWord) && !alreadyUsed) {
        inferred.set(next.rawSpeakerId, candidate);
      }
    }
  }

  // 3. Si el usuario ingresó lista de asistentes conocidos, asignarlos en orden a los restantes
  if (normalizedKnown.length > 0) {
    const usedLower = new Set(Array.from(inferred.values()).map((v) => v.toLowerCase()));
    const remainingNames = normalizedKnown.filter((n) => !usedLower.has(n.toLowerCase()));
    const speakerOrder = [];
    for (const u of utterances) {
      if (!speakerOrder.includes(u.rawSpeakerId)) speakerOrder.push(u.rawSpeakerId);
    }
    let nameIdx = 0;
    for (const spkId of speakerOrder) {
      if (!inferred.has(spkId) && nameIdx < remainingNames.length) {
        inferred.set(spkId, remainingNames[nameIdx++]);
      }
    }
  }

  return inferred;
}

/**
 * Fusiona micro-fragmentos consecutivos del mismo hablante separados por menos de 1.1s
 * cuando forman parte de una misma idea corta, manteniendo precisión minuto a minuto.
 */
function consolidateUtterances(rawUtterances = []) {
  const merged = [];
  for (const u of rawUtterances) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.rawSpeakerId === u.rawSpeakerId &&
      u.startSec - prev.endSec < 1.1 &&
      prev.text.length + u.text.length < 480
    ) {
      prev.endSec = Math.max(prev.endSec, u.endSec);
      prev.text = `${prev.text} ${u.text}`.trim();
      prev.confidence = Number(((prev.confidence + u.confidence) / 2).toFixed(3));
    } else {
      merged.push({ ...u });
    }
  }
  return merged;
}

/**
 * Extrae las palabras clave más relevantes de un conjunto de textos.
 */
function extractTopKeywords(texts, limit = 4) {
  const counts = new Map();
  for (const t of texts) {
    const words = t
      .toLowerCase()
      .replace(/[^a-záéíóúñü0-9\s]/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !SPANISH_STOPWORDS.has(w) && !/^\d+$/.test(w));
    for (const w of words) {
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word]) => word.charAt(0).toUpperCase() + word.slice(1));
}

/**
 * Genera iniciales limpias para el avatar del asistente.
 */
function getInitials(name = 'A1') {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'A';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  const second = parts[1];
  if (/^\d+$/.test(second)) {
    return (parts[0][0] + second).toUpperCase();
  }
  return (parts[0][0] + second[0]).toUpperCase();
}

/**
 * Construye el reporte integral de la reunión:
 * - Asistentes extraídos con su color único, métricas de tiempo, % de participación y palabras
 * - Línea de tiempo completa con minuto exacto [MM:SS] / [HH:MM:SS]
 * - Resumen ejecutivo integral, bloques temáticos por minuto y acuerdos/compromisos detectados
 */
function buildIntegralMeetingReport({
  title,
  originalFilename,
  platform,
  provider,
  language,
  durationSec,
  rawUtterances = [],
  knownAttendees = [],
  existingSpeakers = null
}) {
  const utterances = consolidateUtterances(rawUtterances);
  const maxEndSec = utterances.reduce((m, u) => Math.max(m, u.endSec || 0), 0);
  const effectiveDurationSec = Math.max(Number(durationSec) || 0, maxEndSec);
  const useHours = effectiveDurationSec >= 3600;

  // Orden de aparición de hablantes
  const speakerOrder = [];
  for (const u of utterances) {
    if (!speakerOrder.includes(u.rawSpeakerId)) {
      speakerOrder.push(u.rawSpeakerId);
    }
  }

  const inferredNames = inferSpeakerNames(utterances, knownAttendees);

  // Mapa de configuración previa (cuando el usuario renombra un asistente o cambia su color)
  const existingMap = new Map();
  if (Array.isArray(existingSpeakers)) {
    for (const s of existingSpeakers) {
      existingMap.set(s.id, s);
      if (s.rawSpeakerId !== undefined) existingMap.set(String(s.rawSpeakerId), s);
    }
  }

  // Calcular métricas por hablante
  const statsByRaw = new Map();
  let totalSpokenSec = 0;
  let totalWords = 0;

  for (const spk of speakerOrder) {
    statsByRaw.set(spk, {
      speakingTimeSec: 0,
      interventionsCount: 0,
      wordCount: 0,
      firstStartSec: null
    });
  }

  for (const u of utterances) {
    const st = statsByRaw.get(u.rawSpeakerId);
    const dur = Math.max(0.8, (u.endSec || u.startSec) - u.startSec);
    const words = u.text.split(/\s+/).filter(Boolean).length;
    st.speakingTimeSec += dur;
    st.interventionsCount += 1;
    st.wordCount += words;
    if (st.firstStartSec === null || u.startSec < st.firstStartSec) {
      st.firstStartSec = u.startSec;
    }
    totalSpokenSec += dur;
    totalWords += words;
  }

  // Construir lista final de asistentes con color asignado
  const attendees = speakerOrder.map((rawId, idx) => {
    const id = `speaker_${idx + 1}`;
    const prev = existingMap.get(id) || existingMap.get(String(rawId));
    const st = statsByRaw.get(rawId);

    const defaultName = inferredNames.get(rawId)
      ? inferredNames.get(rawId)
      : `Asistente ${idx + 1}`;

    const name = prev?.name?.trim() ? prev.name.trim() : defaultName;
    const color = prev?.colorHex
      ? getColorByHexOrId(prev.colorHex, idx)
      : prev?.color?.hex
        ? getColorByHexOrId(prev.color.hex, idx)
        : getColorForIndex(idx);

    const pct =
      totalSpokenSec > 0
        ? Number(((st.speakingTimeSec / totalSpokenSec) * 100).toFixed(1))
        : 0;

    return {
      id,
      rawSpeakerId: rawId,
      index: idx + 1,
      name,
      initials: getInitials(name),
      inferredAutomatically: Boolean(inferredNames.get(rawId)),
      color,
      speakingTimeSec: Number(st.speakingTimeSec.toFixed(1)),
      speakingTimeFormatted: formatTimestamp(st.speakingTimeSec, useHours),
      participationPct: pct,
      interventionsCount: st.interventionsCount,
      wordCount: st.wordCount,
      firstMinute: formatTimestamp(st.firstStartSec || 0, useHours)
    };
  });

  const attendeeByRaw = new Map(attendees.map((a) => [a.rawSpeakerId, a]));

  // Construir intervenciones cronológicas enriquecidas
  const timeline = utterances.map((u, idx) => {
    const attendee = attendeeByRaw.get(u.rawSpeakerId) || attendees[0];
    return {
      id: `seg_${idx + 1}`,
      index: idx + 1,
      speakerId: attendee.id,
      speakerName: attendee.name,
      speakerInitials: attendee.initials,
      color: attendee.color,
      startSec: u.startSec,
      endSec: u.endSec,
      timestamp: formatTimestamp(u.startSec, useHours),
      endTimestamp: formatTimestamp(u.endSec, useHours),
      minuteNumber: Math.floor(u.startSec / 60),
      text: u.text,
      confidence: u.confidence
    };
  });

  // Extraer bloques temáticos por intervalos de minutos
  const topicsByMinute = buildTopicsByMinute(timeline, effectiveDurationSec, useHours);

  // Extraer acuerdos, compromisos y acciones clave
  const actionItems = extractActionItems(timeline);

  // Construir resumen ejecutivo integral
  const executiveSummary = buildExecutiveSummary({
    attendees,
    timeline,
    effectiveDurationSec,
    useHours,
    platform,
    totalWords,
    topicsByMinute
  });

  return {
    title: title || cleanTitleFromFilename(originalFilename),
    originalFilename: originalFilename || 'grabacion-reunion.mp4',
    platform: platform || 'Teams / Meet',
    provider: provider || 'Motor Diarización IA',
    language: (language || 'es').toUpperCase(),
    createdAt: new Date().toISOString(),
    durationSec: Number(effectiveDurationSec.toFixed(1)),
    durationFormatted: formatTimestamp(effectiveDurationSec, useHours),
    totalWords,
    totalInterventions: timeline.length,
    attendeesCount: attendees.length,
    attendees,
    summary: {
      overview: executiveSummary,
      topicsByMinute,
      actionItems
    },
    timeline
  };
}

function cleanTitleFromFilename(filename = 'Grabación de Reunión') {
  const base = filename.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return base || 'Grabación de Reunión';
}

function buildTopicsByMinute(timeline, totalDurationSec, useHours) {
  if (timeline.length === 0) return [];

  // Para reuniones largas (hasta 1h), agrupar en bloques de ~5-10 min (máximo 6 bloques claros)
  const targetBlocks = Math.min(6, Math.max(1, Math.ceil(totalDurationSec / 480)));
  const blockSizeSec = Math.max(30, totalDurationSec / targetBlocks || 60);

  const blocks = [];
  for (let i = 0; i < targetBlocks; i++) {
    const fromSec = i * blockSizeSec;
    const toSec = i === targetBlocks - 1 ? totalDurationSec : (i + 1) * blockSizeSec;
    const items = timeline.filter((t) =>
      i === targetBlocks - 1
        ? t.startSec >= fromSec
        : t.startSec >= fromSec && t.startSec < toSec
    );
    if (items.length === 0) continue;

    const keywords = extractTopKeywords(
      items.map((x) => x.text),
      4
    );
    const speakersInvolved = Array.from(new Set(items.map((x) => x.speakerName)));
    // Escoger la oración más representativa del bloque
    const representative = [...items].sort((a, b) => b.text.length - a.text.length)[0];
    const snippet =
      representative.text.length > 175
        ? `${representative.text.slice(0, 172).trim()}...`
        : representative.text;

    blocks.push({
      range: `${formatTimestamp(fromSec, useHours)} - ${formatTimestamp(toSec, useHours)}`,
      topicTitle:
        keywords.length >= 2
          ? keywords.slice(0, 3).join(' • ')
          : `Bloque ${blocks.length + 1}`,
      speakers: speakersInvolved,
      highlight: snippet
    });
  }

  return blocks;
}

function extractActionItems(timeline) {
  const actionRegex =
    /\b(quedamos en|acordamos|vamos a|voy a|compromiso|pendiente|entregar|enviar|desplegar|compartir|revisar|validar|confirmar|pr[oó]xima reuni[oó]n|tarea|fecha l[ií]mite|para el lunes|para el martes|para el mi[eé]rcoles|para el jueves|para el viernes|hoy mismo|will send|action item|next step|follow up)\b/i;

  const found = [];
  for (const seg of timeline) {
    const sentences = seg.text.split(/(?<=[.?!])\s+/);
    for (const s of sentences) {
      if (s.length >= 24 && actionRegex.test(s)) {
        found.push({
          timestamp: seg.timestamp,
          startSec: seg.startSec,
          speakerId: seg.speakerId,
          speakerName: seg.speakerName,
          color: seg.color,
          text: s.trim()
        });
        if (found.length >= 8) return found;
      }
    }
  }
  return found;
}

function buildExecutiveSummary({
  attendees,
  timeline,
  effectiveDurationSec,
  useHours,
  platform,
  totalWords,
  topicsByMinute
}) {
  if (timeline.length === 0) {
    return 'No se detectaron intervenciones habladas en la grabación.';
  }

  const durationStr = formatTimestamp(effectiveDurationSec, useHours);
  const sortedSpeakers = [...attendees].sort((a, b) => b.participationPct - a.participationPct);
  const topSpeakersDesc = sortedSpeakers
    .slice(0, 3)
    .map((s) => `${s.name} (${s.participationPct}%)`)
    .join(', ');

  const allKeywords = extractTopKeywords(
    timeline.map((t) => t.text),
    6
  );

  const topicsPhrase =
    allKeywords.length > 0
      ? ` Los ejes principales abordados fueron: ${allKeywords.join(', ')}.`
      : '';

  return (
    `Sesión de ${platform} con una duración total de ${durationStr}, en la que participaron ` +
    `${attendees.length} ${attendees.length === 1 ? 'asistente' : 'asistentes'} a lo largo de ` +
    `${timeline.length} intervenciones (${totalWords.toLocaleString('es-ES')} palabras). ` +
    `La mayor participación estuvo a cargo de ${topSpeakersDesc}.` +
    topicsPhrase
  );
}

module.exports = {
  buildIntegralMeetingReport,
  getInitials
};
