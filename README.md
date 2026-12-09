# Δ Transcriptor del Sr Delta — Grabaciones de Teams y Google Meet a PDF

Aplicación web estilo **TurboScribe** con identidad visual **Sr Delta** (negro con blanco y emblema Δ) diseñada para procesar grabaciones de **Microsoft Teams** y **Google Meet** de **hasta 1+ hora**, identificar automáticamente a los asistentes mediante diarización acústica, asignar un **color único a cada participante**, detallar qué dijo cada persona en qué **minuto exacto (`[MM:SS]`)**, generar un resumen integral con acuerdos y **exportar automáticamente el resultado a un documento PDF coloreado**.

## Características Principales

- **Soporte para Grabaciones Largas (1+ Hora)**:
  - Carga fragmentada en bloques de `5 MB` desde el navegador para evitar límites de memoria o timeouts HTTP en Render.
  - Extracción y optimización automática de audio con **FFmpeg** (`mono 16kHz 48kbps MP3`) en streaming desde disco.
- **Listo para Usar sin API Key (Cargar, Transcribir y Ya)**:
  - Incluye el **Motor IA Integrado Sr Delta** (**Whisper + Pyannote Segmentation 3.0** acelerado con WebGPU / WASM) preconfigurado por defecto, sin necesidad de registrar ni configurar llaves externas.
  - Opcionalmente admite conectar llaves Cloud de **AssemblyAI** o **Deepgram Nova-3** desde Opciones Avanzadas.
- **Extracción de Asistentes y Código de Colores**:
  - Diarización acústica por voz que separa automáticamente a los participantes a lo largo de toda la grabación.
  - Inferencia automática de nombres propios cuando los participantes se presentan o se ceden la palabra, además de edición rápida de nombre y color desde la interfaz.
  - Cálculo de métricas por asistente: porcentaje de participación, tiempo total hablado, número de intervenciones y minuto de primera intervención.
- **Reporte Integral y Exportación Automática a PDF**:
  - Al finalizar el procesamiento, genera y descarga automáticamente un **PDF ejecutivo** con portada, tarjetas coloreadas de asistentes, resumen integral, bloques temáticos por minutos, acuerdos detectados y transcripción completa minuto a minuto.
  - Incluye reproductor de audio sincronizado (clic en cualquier minuto `[MM:SS]` para escuchar ese fragmento) y exportación adicional a `TXT` y `SRT`.

## Ejecución Local

```bash
npm install
npm start
```

Abre `http://localhost:3000`. Puedes configurar `ASSEMBLYAI_API_KEY` o `DEEPGRAM_API_KEY` en un archivo `.env` o ingresarla directamente desde el botón **Configurar API Key** en la esquina superior derecha.

## Despliegue en Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Deltaheedcode/meetscribe-transcriptor)

El repositorio incluye un archivo Blueprint [`render.yaml`](./render.yaml) listo para desplegar en **Render**:

1. Conecta este repositorio en **Render → New → Blueprint** (o **Web Service**).
2. Configura tu variable de entorno `ASSEMBLYAI_API_KEY` o `DEEPGRAM_API_KEY` (o ingrésala desde la interfaz web).
