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
 * Dibuja el logotipo vectorial del Triángulo Delta (Δ) en blanco y negro.
 */
function drawDeltaLogo(doc, x, y, size = 40) {
  doc.save();
  // Marco cuadrado redondeado negro con borde blanco nítido
  doc
    .roundedRect(x, y, size, size, 8)
    .lineWidth(1.3)
    .fillAndStroke('#050505', '#FFFFFF');

  // Triángulo exterior blanco (Δ)
  const cx = x + size / 2;
  const topY = y + size * 0.16;
  const botY = y + size * 0.84;
  const halfW = size * 0.36;

  doc
    .polygon([cx, topY], [cx + halfW, botY], [cx - halfW, botY])
    .fill('#FFFFFF');

  // Hueco interior negro desplazado levemente a la izquierda para dar el trazo derecho grueso clásico de Δ
  const innerCx = cx - size * 0.025;
  const innerTopY = y + size * 0.36;
  const innerBotY = y + size * 0.75;
  const innerHalfW = size * 0.2;

  doc
    .polygon(
      [innerCx, innerTopY],
      [innerCx + innerHalfW, innerBotY],
      [innerCx - innerHalfW, innerBotY]
    )
    .fill('#050505');

  doc.restore();
}

/**
 * Genera el PDF integral con identidad visual "Transcriptor del Sr Delta" (negro y blanco),
 * manteniendo los colores únicos asignados a cada asistente y el diálogo minuto a minuto.
 */
function streamMeetingPdf(report, writableStream) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 44, bottom: 48, left: 44, right: 44 },
      bufferPages: true,
      info: {
        Title: cleanText(`Transcriptor del Sr Delta - ${report.title}`),
        Author: 'Transcriptor del Sr Delta',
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
      doc.roundedRect(marginX, y, 4, 16, 2).fill('#09090B');
      doc.restore();

      doc
        .font('Helvetica-Bold')
        .fontSize(12.5)
        .fillColor('#09090B')
        .text(cleanText(label), marginX + 11, y + 1, { width: contentWidth - 12 });

      if (subtitle) {
        doc
          .font('Helvetica')
          .fontSize(8.8)
          .fillColor('#52525B')
          .text(cleanText(subtitle), marginX + 11, doc.y + 1, { width: contentWidth - 12 });
      }
      doc.y += 8;
    };

    // =========================================================================
    // 1. PORTADA / ENCABEZADO SUPERIOR SR DELTA (NEGRO CON BLANCO)
    // =========================================================================
    const headerHeight = 122;
    doc.save();
    doc.rect(0, 0, pageWidth, headerHeight).fill('#050505');
    doc.rect(0, headerHeight - 2, pageWidth, 2).fill('#27272A');
    doc.restore();

    // Dibujar emblema Triángulo Delta blanco y negro a la izquierda
    drawDeltaLogo(doc, marginX, 20, 44);

    const headerTextX = marginX + 56;
    const headerTextW = contentWidth - 56;

    // Marca Sr Delta + Plataforma
    const badgeText = cleanText(
      `TRANSCRIPTOR DEL SR DELTA   •   ${report.platform.toUpperCase()}   •   REPORTE INTEGRAL`
    );
    doc
      .font('Helvetica-Bold')
      .fontSize(8)
      .fillColor('#D4D4D8')
      .text(badgeText, headerTextX, 21, { width: headerTextW });

    // Título de la reunión
    const titleStr = cleanText(report.title || 'Grabación de Reunión').slice(0, 90);
    doc
      .font('Helvetica-Bold')
      .fontSize(16.5)
      .fillColor('#FFFFFF')
      .text(titleStr, headerTextX, 36, { width: headerTextW, lineGap: 2 });

    // Metadatos clave en barra inferior del encabezado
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
      .fillColor('#E4E4E7')
      .text(metaLine, marginX, 96, { width: contentWidth });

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

      // Fondo tarjeta y barra lateral con el color asignado al asistente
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
        .fillColor('#09090B')
        .text(cleanText(att.name), nameX, cardY + 8, {
          width: 240,
          lineBreak: false
        });

      const colorName = cleanText(att.color?.label || colorHex);
      doc
        .font('Helvetica')
        .fontSize(8.2)
        .fillColor('#3F3F46')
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
          .fillAndStroke('#FAFAFA', '#E4E4E7');
        doc.restore();

        doc
          .font('Helvetica')
          .fontSize(9.5)
          .fillColor('#18181B')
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
          .fillColor('#09090B')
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
          // Pequeño triángulo Delta negro como viñeta
          doc.polygon([marginX + 6, itemY + 3], [marginX + 10, itemY + 10], [marginX + 2, itemY + 10]).fill('#09090B');
          doc.restore();

          doc
            .font('Helvetica-Bold')
            .fontSize(9)
            .fillColor('#09090B')
            .text(
              cleanText(`[${blk.range}]  ${blk.topicTitle}`),
              marginX + 15,
              itemY + 1,
              { width: contentWidth - 18 }
            );

          doc
            .font('Helvetica')
            .fontSize(8.8)
            .fillColor('#3F3F46')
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
          .fillColor('#09090B')
          .text('Acuerdos y Compromisos Detectados:', marginX, doc.y + 4);
        doc.y += 6;

        for (const act of report.summary.actionItems) {
          const lineText = cleanText(act.text);
          doc.font('Helvetica').fontSize(8.8);
          const h = doc.heightOfString(lineText, { width: contentWidth - 26, lineGap: 2 });
          ensureSpace(h + 22);

          const ay = doc.y;
          const actColor = act.color?.hex || '#09090B';

          doc.save();
          doc.roundedRect(marginX, ay, contentWidth, h + 18, 4).fill('#FAFAFA');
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
            .fillColor('#18181B')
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

      if (blockHeight < maxContentY - 60) {
        ensureSpace(blockHeight + 8);
      } else {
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

      // Píldora monocromática con el minuto exacto
      doc.font('Helvetica-Bold').fontSize(8.2);
      const timeBadgeW = doc.widthOfString(timeLabel) + 14;
      const timeX = marginX + 16 + spkBadgeW;

      doc.save();
      doc.roundedRect(timeX, startY + 0.5, timeBadgeW, 15, 4).fill('#F4F4F5');
      doc.restore();

      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor('#27272A')
        .text(timeLabel, timeX + 7, startY + 4, {
          width: timeBadgeW - 8,
          lineBreak: false
        });

      const startPage = doc.bufferedPageRange().count;
      doc
        .font('Helvetica')
        .fontSize(9.6)
        .fillColor('#18181B')
        .text(segText, marginX + 12, startY + 21, {
          width: innerWidth,
          lineGap: 2.6
        });

      const endY = doc.y;
      const endPage = doc.bufferedPageRange().count;

      if (endPage === startPage) {
        const barH = Math.max(22, endY - startY + 2);
        doc.save();
        doc.roundedRect(marginX, startY, 3.8, barH, 2).fill(spkColor);
        doc.restore();
      } else {
        const barH = Math.max(16, endY - 46);
        doc.save();
        doc.roundedRect(marginX, 46, 3.8, barH, 2).fill(spkColor);
        doc.restore();
      }

      doc.y = endY + 9;
    }

    // =========================================================================
    // 5. NUMERACIÓN DE PÁGINAS Y PIE DE PÁGINA SR DELTA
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
        .strokeColor('#E4E4E7')
        .stroke();
      doc.restore();

      doc
        .font('Helvetica')
        .fontSize(7.8)
        .fillColor('#52525B')
        .text(
          cleanText(`Transcriptor del Sr Delta • ${report.platform} • ${report.title.slice(0, 50)}`),
          marginX,
          footerY,
          { width: contentWidth * 0.72, lineBreak: false }
        );

      doc
        .font('Helvetica-Bold')
        .fontSize(7.8)
        .fillColor('#09090B')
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
