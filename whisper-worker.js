/**
 * TOOL02｜Dino Transcript Studio — Dedicated Whisper Web Worker
 * Runs @huggingface/transformers@3 off the main thread so mobile & desktop UI stay responsive.
 */

import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

env.allowLocalModels = false;
env.useBrowserCache = typeof caches !== 'undefined';
if (!self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = 1;

let currentPipeline = null;
let loadedKey = null;

function resolveDtype(device, requestedDtype) {
  if (requestedDtype && requestedDtype !== 'auto') {
    if (requestedDtype === 'q4-hybrid') {
      return { encoder_model: 'fp32', decoder_model_merged: 'q4' };
    }
    return requestedDtype;
  }
  // Empirical HuggingFace ONNX check:
  // WASM q8 is smallest & fastest (whisper-tiny 39 MB, whisper-base 73.3 MB, whisper-small 237.5 MB).
  // WebGPU uses fp32 encoder + q4 decoder for broad WebGPU shader compatibility without fp16 pitfalls.
  if (device === 'webgpu') {
    return { encoder_model: 'fp32', decoder_model_merged: 'q4' };
  }
  return 'q8';
}

async function ensureModel({ modelId, device, dtype }) {
  const targetDevice = device || 'wasm';
  const resolvedDtype = resolveDtype(targetDevice, dtype);
  const key = `${modelId}|${targetDevice}|${JSON.stringify(resolvedDtype)}`;

  if (currentPipeline && loadedKey === key) {
    self.postMessage({ type: 'model_ready', modelId, device: targetDevice, fromMemory: true, loadMs: 0 });
    return currentPipeline;
  }

  if (currentPipeline && typeof currentPipeline.dispose === 'function') {
    try { await currentPipeline.dispose(); } catch {}
    currentPipeline = null;
    loadedKey = null;
  }

  const t0 = performance.now();
  const progressCallback = (info) => {
    self.postMessage({
      type: 'model_progress',
      status: info.status,
      file: info.file || '',
      progress: typeof info.progress === 'number' ? info.progress : null,
      loaded: info.loaded || 0,
      total: info.total || 0
    });
  };

  let actualDevice = targetDevice;
  try {
    currentPipeline = await pipeline('automatic-speech-recognition', modelId, {
      device: targetDevice,
      dtype: resolvedDtype,
      progress_callback: progressCallback
    });
  } catch (err) {
    if (targetDevice === 'webgpu') {
      self.postMessage({
        type: 'worker_notice',
        message: `WebGPU 初始化失敗（${err?.message || err}），自動改用 WASM (q8) 本機推論。`
      });
      actualDevice = 'wasm';
      currentPipeline = await pipeline('automatic-speech-recognition', modelId, {
        device: 'wasm',
        dtype: 'q8',
        progress_callback: progressCallback
      });
    } else {
      throw err;
    }
  }

  loadedKey = `${modelId}|${actualDevice}|${JSON.stringify(actualDevice === targetDevice ? resolvedDtype : 'q8')}`;
  const loadMs = Math.round(performance.now() - t0);
  self.postMessage({ type: 'model_ready', modelId, device: actualDevice, fromMemory: false, loadMs });
  return currentPipeline;
}

self.addEventListener('message', async (event) => {
  const msg = event.data || {};
  const { id, type } = msg;

  try {
    if (type === 'load') {
      await ensureModel(msg);
      self.postMessage({ type: 'ok', id });
      return;
    }

    if (type === 'transcribe_chunk') {
      const transcriber = await ensureModel(msg);
      const { pcm, language, chunkIndex } = msg;
      const t0 = performance.now();

      const opts = {
        task: 'transcribe',
        return_timestamps: true,
        chunk_length_s: 30,
        stride_length_s: 5
      };
      if (language && language !== 'auto') {
        opts.language = language;
      }

      const output = await transcriber(pcm, opts);
      const elapsedMs = Math.round(performance.now() - t0);
      const audioDurationMs = Math.round((pcm.length / 16000) * 1000);
      const rtf = audioDurationMs > 0 ? Number((elapsedMs / audioDurationMs).toFixed(3)) : 0;

      const chunks = Array.isArray(output?.chunks) ? output.chunks : [];
      if (output?.text?.trim() && !chunks.length) {
        throw new Error('本機引擎未回傳原片時間碼，請重試轉錄。');
      }

      self.postMessage({
        type: 'chunk_result',
        id,
        chunkIndex,
        text: output?.text || '',
        chunks,
        elapsedMs,
        audioDurationMs,
        rtf
      });
      return;
    }

    if (type === 'dispose') {
      if (currentPipeline && typeof currentPipeline.dispose === 'function') {
        await currentPipeline.dispose();
      }
      currentPipeline = null;
      loadedKey = null;
      self.postMessage({ type: 'ok', id });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      id,
      message: String(err?.message || err || '未知的 Worker 執行錯誤')
    });
  }
});
