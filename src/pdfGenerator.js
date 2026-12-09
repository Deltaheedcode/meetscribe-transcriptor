const PDFDocument = require('pdfkit');

/**
 * Limpia caracteres fuera de Latin-1 / WinAnsi para que Helvetica renderice
 * acentos españoles (áéíóúñÁÉÍÓÚÑ¿¡) sin glifos corruptos.
 */
function cleanText(input = '') {
  return String(input)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '•')
    .replace(/[^\x09\x0A\x0D\x20-\xFF•]/g, '')
    .trim();
}

/**
 * Genera el PDF integral con asistentes coloreados, resumen, temas por minuto
 * y transcripción completa minuto a minuto, haciendo streaming al Writable stream dado.
 */
function streamMeetingPdf(report, writableStream) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 44, bottom: 48, left: 44, right: 44 },
      bufferPages: true,
      info: {
        Title: cleanText(`Transcripcion Integral - ${report.title}`),
        Author: 'MeetScribe Transcriptor',
        Subject: cleanText(`Grabacion ${report.platform} - ${report.durationFormatted}`)
      }
    });

    writableStream.on('finish', resolve);
    writableStream.on('error', reject);
    doc.on('error', reject);
    doc.pipe(writableStream);

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const marginX = 44;
    const contentWidth = pageWidth - marginX * 2;
    const maxContentY = pageHeight - 54;

    const ensureSpace = (neededHeight) => {
      if (doc.y + neededHeight > maxContentY) {
        doc.addPage();
        doc.y = 46;
      }
    };

    const drawSectionHeading = (label, subtitle = '') => {
      ensureSpace(48);
      doc.moveDown(0.5);
      const y = doc.y;
      doc.save();
      doc.roundedRect(marginX, y, 4, 16, 2).fill('#2563EB');
      doc.restore();

      doc
        .font('Helvetica-Bold')
        .fontSize(12.5)
        .fillColor('#0F172A')
        .text(cleanText(label), marginX + 11, y + 1, { width: contentWidth - 12 });

      if (subtitle) {
        doc
          .font('Helvetica')
          .fontSize(8.8)
          .fillColor('#64748B')
          .text(cleanText(subtitle), marginX + 11, doc.y + 1, { width: contentWidth - 12 });
      }
      doc.y += 8;
    };

    // =========================================================================
    // 1. PORTADA / ENCABEZADO SUPERIOR
    // =========================================================================
    const headerHeight = 118;
    doc.save();
    doc.rect(0, 0, pageWidth, headerHeight).fill('#0F172A');
    doc.rect(0, 0, pageWidth, 5).fill('#2563EB');
    doc.restore();

    // Etiqueta de plataforma
    const badgeText = cleanText(`${report.platform.toUpperCase()}  •  REPORTE INTEGRAL`);
    doc
      .font('Helvetica-Bold')
      .fontSize(8)
      .fillColor('#60A5FA')
      .text(badgeText, marginX, 20, { width: contentWidth });

    // Título de la reunión
    const titleStr = cleanText(report.title || 'Grabación de Reunión').slice(0, 95);
    doc
      .font('Helvetica-Bold')
      .fontSize(17)
      .fillColor('#FFFFFF')
      .text(titleStr, marginX, 35, { width: contentWidth, lineGap: 2 });

    // Metadatos clave
    const dateFormatted = new Date(report.createdAt || Date.now()).toLocaleString('es-ES', {
      dateStyle: 'medium',
      timeStyle: 'short'
    });

    const metaLine = cleanText(
      `Fecha: ${dateFormatted}   |   Duración: ${report.durationFormatted}   |   ` +
        `Asistentes: ${report.attendeesCount}   |   Intervenciones: ${report.totalInterventions}   |   ` +
        `Palabras: ${(report.totalWords || 0).toLocaleString('es-ES')}   |   Idioma: ${report.language}`
    );

    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor('#CBD5E1')
      .text(metaLine, marginX, 92, { width: contentWidth });

    doc.y = headerHeight + 18;

    // =========================================================================
    // 2. ASISTENTES EXTRAÍDOS Y CÓDIGO DE COLORES
    // =========================================================================
    drawSectionHeading(
      `Asistentes Identificados (${report.attendees.length})`,
      'Cada participante cuenta con un color único asignado a lo largo de toda la transcripción.'
    );

    for (const att of report.attendees) {
      const cardHeight = 46;
      ensureSpace(cardHeight + 8);
      const cardY = doc.y;
      const colorHex = att.color?.hex || '#2563EB';
      const colorBg = att.color?.bg || '#EFF6FF';
      const colorBorder = att.color?.border || '#BFDBFE';

      // Fondo tarjeta y barra lateral
      doc.save();
      doc
        .roundedRect(marginX, cardY, contentWidth, cardHeight, 6)
        .fillAndStroke(colorBg, colorBorder);
      doc.roundedRect(marginX, cardY, 5, cardHeight, 3).fill(colorHex);

      // Avatar circular con iniciales
      const circleX = marginX + 24;
      const circleY = cardY + cardHeight / 2;
      doc.circle(circleX, circleY, 13).fill(colorHex);
      doc.restore();

      const initials = cleanText(att.initials || 'A1').slice(0, 3);
      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor('#FFFFFF')
        .text(initials, circleX - 13, circleY - 4, {
          width: 26,
          align: 'center',
          lineBreak: false
        });

      // Nombre y etiqueta de color
      const nameX = marginX + 46;
      doc
        .font('Helvetica-Bold')
        .fontSize(10.5)
        .fillColor('#0F172A')
        .text(cleanText(att.name), nameX, cardY + 8, {
          width: 240,
          lineBreak: false
        });

      const colorName = cleanText(att.color?.label || colorHex);
      doc
        .font('Helvetica')
        .fontSize(8.2)
        .fillColor('#475569')
        .text(
          cleanText(
            `Color: ${colorName}  •  1ra intervención: min ${att.firstMinute}  •  ${att.interventionsCount} intervenciones`
          ),
          nameX,
          cardY + 24,
          { width: 295, lineBreak: false }
        );

      // Estadísticas derecha + barra de % participación
      const rightWidth = 150;
      const rightX = marginX + contentWidth - rightWidth - 12;

      doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .fillColor(colorHex)
        .text(
          cleanText(`${att.speakingTimeFormatted} (${att.participationPct}%)`),
          rightX,
          cardY + 9,
          { width: rightWidth, align: 'right', lineBreak: false }
        );

      // Barra vectorial de porcentaje
      const barY = cardY + 27;
      const barWidth = 120;
      const barX = marginX + contentWidth - barWidth - 12;
      const fillW = Math.max(4, Math.min(barWidth, (barWidth * (att.participationPct || 0)) / 100));

      doc.save();
      doc.roundedRect(barX, barY, barWidth, 6, 3).fill('#FFFFFF');
      doc.roundedRect(barX, barY, fillW, 6, 3).fill(colorHex);
      doc.restore();

      doc.y = cardY + cardHeight + 7;
    }

    // =========================================================================
    // 3. RESUMEN EJECUTIVO INTEGRAL, TEMAS POR MINUTO Y ACUERDOS
    // =========================================================================
    if (report.summary) {
      drawSectionHeading(
        'Resumen Integral de la Reunión',
        'Síntesis automática de participación, bloques temáticos por minuto y acuerdos.'
      );

      if (report.summary.overview) {
        const overviewText = cleanText(report.summary.overview);
        doc.font('Helvetica').fontSize(9.5);
        const textH = doc.heightOfString(overviewText, {
          width: contentWidth - 24,
          lineGap: 2.5
        });
        const boxH = textH + 20;
        ensureSpace(boxH + 8);
        const boxY = doc.y;

        doc.save();
        doc
          .roundedRect(marginX, boxY, contentWidth, boxH, 6)
          .fillAndStroke('#F8FAFC', '#E2E8F0');
        doc.restore();

        doc
          .font('Helvetica')
          .fontSize(9.5)
          .fillColor('#1E293B')
          .text(overviewText, marginX + 12, boxY + 10, {
            width: contentWidth - 24,
            lineGap: 2.5
          });

        doc.y = boxY + boxH + 8;
      }

      // Bloques temáticos por minuto
      if (
        Array.isArray(report.summary.topicsByMinute) &&
        report.summary.topicsByMinute.length > 0
      ) {
        ensureSpace(32);
        doc
          .font('Helvetica-Bold')
          .fontSize(10)
          .fillColor('#0F172A')
          .text('Desglose Temático por Minutos:', marginX, doc.y + 2);
        doc.y += 5;

        for (const blk of report.summary.topicsByMinute) {
          const desc = cleanText(blk.highlight || '');
          doc.font('Helvetica').fontSize(8.8);
          const descH = doc.heightOfString(desc, { width: contentWidth - 22, lineGap: 2 });
          const itemH = descH + 24;
          ensureSpace(itemH + 5);

          const itemY = doc.y;
          doc.save();
          doc.circle(marginX + 6, itemY + 7, 3).fill('#2563EB');
          doc.restore();

          doc
            .font('Helvetica-Bold')
            .fontSize(9)
            .fillColor('#1E40AF')
            .text(
              cleanText(`[${blk.range}]  ${blk.topicTitle}`),
              marginX + 15,
              itemY + 1,
              { width: contentWidth - 18 }
            );

          doc
            .font('Helvetica')
            .fontSize(8.8)
            .fillColor('#334155')
            .text(desc, marginX + 15, doc.y + 1, {
              width: contentWidth - 20,
              lineGap: 2
            });

          doc.y += 5;
        }
      }

      // Acuerdos y compromisos detectados
      if (Array.isArray(report.summary.actionItems) && report.summary.actionItems.length > 0) {
        ensureSpace(36);
        doc
          .font('Helvetica-Bold')
          .fontSize(10)
          .fillColor('#0F172A')
          .text('Acuerdos y Compromisos Detectados:', marginX, doc.y + 4);
        doc.y += 6;

        for (const act of report.summary.actionItems) {
          const lineText = cleanText(act.text);
          doc.font('Helvetica').fontSize(8.8);
          const h = doc.heightOfString(lineText, { width: contentWidth - 26, lineGap: 2 });
          ensureSpace(h + 22);

          const ay = doc.y;
          const actColor = act.color?.hex || '#059669';

          doc.save();
          doc.roundedRect(marginX, ay, contentWidth, h + 18, 4).fill('#F8FAFC');
          doc.roundedRect(marginX, ay, 3.5, h + 18, 2).fill(actColor);
          doc.restore();

          doc
            .font('Helvetica-Bold')
            .fontSize(8.5)
            .fillColor(actColor)
            .text(
              cleanText(`[Min ${act.timestamp}] ${act.speakerName}:`),
              marginX + 10,
              ay + 4,
              { width: contentWidth - 20 }
            );

          doc
            .font('Helvetica')
            .fontSize(8.8)
            .fillColor('#1E293B')
            .text(lineText, marginX + 10, ay + 15, {
              width: contentWidth - 20,
              lineGap: 2
            });

          doc.y = ay + h + 23;
        }
      }
    }

    // =========================================================================
    // 4. TRANSCRIPCIÓN COMPLETA MINUTO A MINUTO
    // =========================================================================
    drawSectionHeading(
      `Transcripción Completa Minuto a Minuto (${report.timeline.length} intervenciones)`,
      'Registro cronológico íntegro indicando asistente, color asignado y minuto exacto.'
    );

    for (const seg of report.timeline) {
      const segText = cleanText(seg.text);
      if (!segText) continue;

      const innerWidth = contentWidth - 20;
      doc.font('Helvetica').fontSize(9.6);
      const textHeight = doc.heightOfString(segText, {
        width: innerWidth,
        lineGap: 2.6
      });
      const blockHeight = textHeight + 26;

      // Si el bloque cabe en una página pero no en el resto actual, saltar limpio
      if (blockHeight < maxContentY - 60) {
        ensureSpace(blockHeight + 8);
      } else {
        // Para monólogos muy largos (>1 página), asegurar al menos cabecera + 4 líneas
        ensureSpace(85);
      }

      const startY = doc.y;
      const spkColor = seg.color?.hex || '#2563EB';
      const spkBg = seg.color?.bg || '#EFF6FF';
      const spkName = cleanText(seg.speakerName);
      const timeLabel = cleanText(`Minuto ${seg.timestamp} - ${seg.endTimestamp}`);

      // Píldora coloreada con el nombre del asistente
      doc.font('Helvetica-Bold').fontSize(9);
      const spkBadgeW = Math.min(240, doc.widthOfString(spkName) + 18);

      doc.save();
      doc.roundedRect(marginX + 10, startY, spkBadgeW, 16, 4).fill(spkBg);
      doc.restore();

      doc
        .font('Helvetica-Bold')
        .fontSize(8.8)
        .fillColor(spkColor)
        .text(spkName, marginX + 19, startY + 3.5, {
          width: spkBadgeW - 12,
          lineBreak: false
        });

      // Píldora gris con el minuto exacto
      doc.font('Helvetica-Bold').fontSize(8.2);
      const timeBadgeW = doc.widthOfString(timeLabel) + 14;
      const timeX = marginX + 16 + spkBadgeW;

      doc.save();
      doc.roundedRect(timeX, startY + 0.5, timeBadgeW, 15, 4).fill('#F1F5F9');
      doc.restore();

      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor('#475569')
        .text(timeLabel, timeX + 7, startY + 4, {
          width: timeBadgeW - 8,
          lineBreak: false
        });

      // Texto hablado (puede ocupar múltiples líneas o páginas si es muy extenso)
      const startPage = doc.bufferedPageRange().count;
      doc
        .font('Helvetica')
        .fontSize(9.6)
        .fillColor('#1E293B')
        .text(segText, marginX + 12, startY + 21, {
          width: innerWidth,
          lineGap: 2.6
        });

      const endY = doc.y;
      const endPage = doc.bufferedPageRange().count;

      // Barra vertical izquierda del color del asistente si quedó en la misma página
      if (endPage === startPage) {
        const barH = Math.max(22, endY - startY + 2);
        doc.save();
        doc.roundedRect(marginX, startY, 3.8, barH, 2).fill(spkColor);
        doc.restore();
      } else {
        // Si cruzó salto de página, dibujar la barra en la página actual hasta endY
        const barH = Math.max(16, endY - 46);
        doc.save();
        doc.roundedRect(marginX, 46, 3.8, barH, 2).fill(spkColor);
        doc.restore();
      }

      doc.y = endY + 9;
    }

    // =========================================================================
    // 5. NUMERACIÓN DE PÁGINAS Y PIE DE PÁGINA (SIN CREAR PÁGINAS EXTRA)
    // =========================================================================
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const oldBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;

      const footerY = pageHeight - 28;
      doc.save();
      doc
        .moveTo(marginX, footerY - 6)
        .lineTo(pageWidth - marginX, footerY - 6)
        .lineWidth(0.5)
        .strokeColor('#E2E8F0')
        .stroke();
      doc.restore();

      doc
        .font('Helvetica')
        .fontSize(7.8)
        .fillColor('#64748B')
        .text(
          cleanText(`MeetScribe • ${report.platform} • ${report.title.slice(0, 55)}`),
          marginX,
          footerY,
          { width: contentWidth * 0.7, lineBreak: false }
        );

      doc
        .font('Helvetica-Bold')
        .fontSize(7.8)
        .fillColor('#475569')
        .text(`Página ${i + 1} de ${range.count}`, marginX, footerY, {
          width: contentWidth,
          align: 'right',
          lineBreak: false
        });

      doc.page.margins.bottom = oldBottom;
    }

    doc.end();
  });
}

module.exports = {
  streamMeetingPdf
};
