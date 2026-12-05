/**
 * TOOL02｜Dino Transcript Studio — Main UI Controller (v0.1.2-rc.2)
 */

import {
  detectDeviceCapabilities,
  prepareAudioSource,
  planAudioChunks,
  computeAudioStats
} from './audio-decoder.js';

import {
  initZhTwConverter,
  mergeChunkSegments,
  generateSourceId,
  sourceSignature,
  buildTranscriptJson,
  formatSrt,
  formatTxt,
  msToSrtTimestamp,
  msToClock,
  validateTranscriptConsistency
} from './transcript-core.js';

import { CLOUD_PRESETS, transcribeWithCloudFallback } from './cloud-fallback.js';

const $ = (id) => document.getElementById(id);
const CHECKPOINT_DB = 'dino_transcript_studio_v1';
const CHECKPOINT_STORE = 'checkpoints';
const CHECKPOINT_KEY = 'latest_session';
let converterReady;
const runControls = ['media-input', 'engine-mode', 'language-select', 'model-select', 'device-select', 'cloud-preset', 'cloud-endpoint', 'cloud-model', 'cloud-key', 'cloud-consent', 'restore-checkpoint-btn', 'clear-checkpoint-btn'];

const state = {
  view: 'transcribe',
  caps: null,
  selectedFile: null,
  mediaObjectUrl: null,
  audioSource: null,
  worker: null,
  workerReqId: 0,
  workerPending: new Map(),
  running: false,
  cancelled: false,
  abortController: null,
  reviewOnly: false,
  // Active transcript record
  source_id: null,
  source_filename: '',
  duration_ms: 0,
  language: 'zh-TW',
  engine: {
    mode: 'browser_local',
    name: 'transformers.js-whisper',
    model: 'onnx-community/whisper-base (q8)',
    device: 'wasm'
  },
  status: 'idle',
  segments: [],
  // Diagnostics for stress benchmarking
  metrics: {
    decodeMs: 0,
    modelLoadMs: 0,
    totalTranscribeMs: 0,
    chunksTotal: 0,
    chunksProcessed: 0,
    chunksSkippedSilence: 0,
    avgRtf: 0,
    peakHeapMB: null,
    audioSourceMode: '',
    estimatedAudioRamMB: 0,
    chunkTimings: []
  }
};

// Expose safe read-only diagnostics hook for deterministic testing & stress benchmarks
window.__TOOL02_DEBUG__ = {
  getState: () => ({
    status: state.status,
    running: state.running,
    source_filename: state.source_filename,
    duration_ms: state.duration_ms,
    engine: state.engine,
    segmentCount: state.segments.length,
    metrics: state.metrics,
    consistency: state.segments.length
      ? validateTranscriptConsistency(buildTranscriptJson(state), formatSrt(state.segments))
      : null,
    sampleSegments: state.segments.slice(0, 5),
    lastSegments: state.segments.slice(-3),
    errorText: $('error-box')?.hidden ? '' : $('error-box')?.textContent
  }),
  getOutputs: () => {
    const jsonObj = buildTranscriptJson(state);
    const srt = formatSrt(state.segments);
    const txt = formatTxt(state.segments, false);
    return { jsonObj, srt, txt };
  }
};

// --- IndexedDB Checkpoint Helpers ---
function openCheckpointDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return resolve(null);
    const req = indexedDB.open(CHECKPOINT_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(CHECKPOINT_STORE)) {
        req.result.createObjectStore(CHECKPOINT_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveCheckpoint() {
  try {
    const db = await openCheckpointDb();
    if (!db) return;
    const payload = {
      savedAt: new Date().toISOString(),
      source_id: state.source_id,
      source_filename: state.source_filename,
      source_signature: state.source_signature,
      duration_ms: state.duration_ms,
      language: state.language,
      engine: state.engine,
      status: state.status,
      segments: state.segments
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINT_STORE, 'readwrite');
      tx.objectStore(CHECKPOINT_STORE).put(payload, CHECKPOINT_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return true;
  } catch {
    return false;
  }
}

async function loadCheckpoint() {
  try {
    const db = await openCheckpointDb();
    if (!db) return null;
    const rec = await new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINT_STORE, 'readonly');
      const req = tx.objectStore(CHECKPOINT_STORE).get(CHECKPOINT_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rec;
  } catch {
    return null;
  }
}

async function clearCheckpoint() {
  try {
    const db = await openCheckpointDb();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINT_STORE, 'readwrite');
      tx.objectStore(CHECKPOINT_STORE).delete(CHECKPOINT_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {}
}

// --- Memory & Cache Diagnostics ---
function sampleHeapMB() {
  const mem = performance?.memory;
  if (!mem || !mem.usedJSHeapSize) return null;
  const mb = Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
  if (state.metrics.peakHeapMB === null || mb > state.metrics.peakHeapMB) {
    state.metrics.peakHeapMB = mb;
  }
  return mb;
}

function updateMemoryDisplay() {
  const cur = sampleHeapMB();
  if (cur !== null) {
    $('m-memory').textContent = `${cur} MB（峰值 ${state.metrics.peakHeapMB} MB）`;
  } else {
    $('m-memory').textContent = state.metrics.estimatedAudioRamMB
      ? `音訊副本約 ${state.metrics.estimatedAudioRamMB} MB`
      : '瀏覽器未公開 Heap API';
  }
}

async function inspectModelCache() {
  if (!('caches' in window)) {
    $('m-cache').textContent = '瀏覽器不支援 Cache API';
    return;
  }
  try {
    const keys = await caches.keys();
    const tfCacheName = keys.find(k => k.includes('transformers'));
    if (!tfCacheName) {
      $('m-cache').textContent = '尚未下載（首次會自動快取）';
      return;
    }
    const cache = await caches.open(tfCacheName);
    const reqs = await cache.keys();
    const onnxCount = reqs.filter(r => r.url.endsWith('.onnx')).length;
    $('m-cache').textContent = onnxCount > 0 ? `已快取 ${onnxCount} 個模型檔` : '快取空間已就緒';
  } catch {
    $('m-cache').textContent = '無法讀取快取狀態';
  }
}

// --- UI Helpers ---
function setView(next) {
  state.view = next;
  document.querySelectorAll('.workspace-nav button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.view === next));
  });
  $('transcribe-view').hidden = next !== 'transcribe';
  $('review-view').hidden = next !== 'review';
  $('export-view').hidden = next !== 'export';

  if (next === 'review') renderReviewList();
  if (next === 'export') refreshExportView();
}

function setPhase(text, tone = '') {
  const el = $('phase-badge');
  el.textContent = text;
  el.className = 'tag' + (tone ? ' ' + tone : '');
}

function setStatus(msg) {
  $('live-status').textContent = msg;
}

function showError(msg) {
  const el = $('error-box');
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

function updateNavCount() {
  const badge = $('nav-seg-count');
  badge.textContent = String(state.segments.length);
  badge.hidden = state.segments.length === 0;
}

function updatePrivacyBanner() {
  const mode = $('engine-mode').value;
  const banner = $('privacy-banner');
  const isCloud = mode === 'cloud_fallback';
  banner.dataset.mode = isCloud ? 'cloud' : 'local';
  $('cloud-panel').hidden = !isCloud;
  $('local-model-wrap').hidden = isCloud;
  $('local-device-wrap').hidden = isCloud;

  if (isCloud) {
    $('privacy-title').textContent = 'P2 雲端備援模式 · 音訊副本將傳送至外部 API';
    $('privacy-desc').textContent = '僅傳送 16 kHz 音訊轉錄副本；需自行填寫 API Key 並勾選隱私同意，金鑰關閉分頁即清除。';
  } else {
    $('privacy-title').textContent = '本機運算模式 · 素材留在你的裝置';
    $('privacy-desc').textContent = '音訊解碼與 Whisper 推論皆在瀏覽器本機執行，檔案不會上傳至外部伺服器。';
  }
}

function checkFileGuardrails(file) {
  const warn = $('device-warning');
  warn.hidden = true;
  warn.textContent = '';
  if (!file || !state.caps) return;

  const sizeMB = file.size / (1024 * 1024);
  const isWav = /\.wav$/i.test(file.name) || file.type.includes('wav');

  if (isWav) {
    if (sizeMB > 200) {
      warn.textContent = `偵測到大型 WAV（${sizeMB.toFixed(1)} MB）：TOOL02 將自動啟用串流分片讀取（< 5 MB 記憶體），可穩定進行長片轉錄。`;
      warn.hidden = false;
    }
    return;
  }

  if (sizeMB > state.caps.safeDirectMp4MB) {
    warn.textContent = state.caps.isIOS
      ? `提醒：此影片約 ${sizeMB.toFixed(1)} MB，超過 iOS Safari 建議本機解碼上限（${state.caps.safeDirectMp4MB} MB），Safari 可能重新載入分頁。這個數字是提醒值，可繼續嘗試。`
      : `提醒：此影音檔約 ${sizeMB.toFixed(1)} MB，解碼時間會較長（約 5～20 秒）；轉錄過程請保持分頁開啟。`;
    warn.hidden = false;
  }
}

function handleFileSelect(file) {
  showError('');
  if (!file || state.running) return;
  $('resume-card').hidden = true;
  state.selectedFile = file;
  const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
  $('file-meta').textContent = `${file.name}（${sizeMB} MB · ${file.type || '自動偵測格式'}）`;
  $('start-btn').disabled = false;
  $('retry-btn').hidden = true;
  checkFileGuardrails(file);

  // Prepare media preview player in Review tab
  if (state.mediaObjectUrl) URL.revokeObjectURL(state.mediaObjectUrl);
  state.mediaObjectUrl = URL.createObjectURL(file);
  const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name);
  const vPlayer = $('video-player');
  const aPlayer = $('audio-player');
  $('media-preview-box').hidden = false;
  if (isVideo) {
    vPlayer.src = state.mediaObjectUrl;
    vPlayer.hidden = false;
    aPlayer.hidden = true;
    aPlayer.removeAttribute('src');
  } else {
    aPlayer.src = state.mediaObjectUrl;
    aPlayer.hidden = false;
    vPlayer.hidden = true;
    vPlayer.removeAttribute('src');
  }

  setPhase('已選取檔案', '');
  setStatus(`已就緒：${file.name}。按下「開始語音轉錄」即可解碼並開始分段辨識。`);
}

// --- Web Worker Management ---
function ensureWorker() {
  if (state.worker) return state.worker;
  const worker = new Worker('./whisper-worker.js', { type: 'module' });
  worker.addEventListener('message', (event) => {
    const msg = event.data || {};
    if (msg.type === 'model_progress') {
      const pct = typeof msg.progress === 'number' ? Math.round(msg.progress) : null;
      const shortFile = msg.file ? msg.file.split('/').pop() : '';
      if (msg.status === 'progress' && pct !== null) {
        $('model-progress').value = pct;
        $('model-progress-pct').textContent = `${pct}%`;
        $('model-progress-label').textContent = `下載模型中：${shortFile}`;
      } else if (msg.status === 'initiate') {
        $('model-progress-label').textContent = `準備載入：${shortFile}`;
      } else if (msg.status === 'done') {
        $('model-progress-label').textContent = `已快取：${shortFile}`;
      }
      return;
    }

    if (msg.type === 'worker_notice') {
      setStatus(msg.message);
      return;
    }

    if (msg.type === 'model_ready') {
      state.metrics.modelLoadMs = msg.loadMs || 0;
      state.engine.device = msg.device;
      state.engine.model = `${msg.modelId.split('/').pop()} (${msg.device === 'webgpu' ? 'fp32+q4' : 'q8'})`;
      $('model-progress').value = 100;
      $('model-progress-pct').textContent = '100%';
      $('model-progress-label').textContent = msg.fromMemory
        ? `模型已就緒（記憶體快取 · ${msg.device.toUpperCase()}）`
        : `模型載入完成（${(msg.loadMs / 1000).toFixed(1)} 秒 · ${msg.device.toUpperCase()}）`;
      inspectModelCache();
      return;
    }

    if (msg.id !== undefined && state.workerPending.has(msg.id)) {
      const { resolve, reject } = state.workerPending.get(msg.id);
      state.workerPending.delete(msg.id);
      if (msg.type === 'error') {
        reject(new Error(msg.message || 'Worker 執行失敗'));
      } else {
        resolve(msg);
      }
    }
  });

  worker.addEventListener('error', (err) => {
    const message = `Whisper Worker 發生異常：${err.message || '腳本載入或記憶體錯誤'}`;
    for (const [, p] of state.workerPending) p.reject(new Error(message));
    state.workerPending.clear();
    worker.terminate();
    state.worker = null;
  });

  state.worker = worker;
  return worker;
}

function callWorker(payload, transferables = []) {
  const worker = ensureWorker();
  const id = ++state.workerReqId;
  return new Promise((resolve, reject) => {
    state.workerPending.set(id, { resolve, reject });
    worker.postMessage({ ...payload, id }, transferables);
  });
}

function terminateWorker() {
  if (state.worker) {
    state.worker.terminate();
    state.worker = null;
  }
  for (const [, p] of state.workerPending) {
    p.reject(new DOMException('使用者已中止本機推論', 'AbortError'));
  }
  state.workerPending.clear();
}

// --- Live Preview Rendering ---
function renderLivePreview() {
  const wrap = $('live-preview-wrap');
  const list = $('live-preview-list');
  if (!state.segments.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  $('live-seg-count').textContent = `${state.segments.length} 段`;
  // Render last 12 segments in live preview to keep DOM light on 30-min videos
  const tail = state.segments.slice(-12);
  list.innerHTML = '';
  for (const seg of tail) {
    const row = document.createElement('div');
    row.className = 'live-seg';
    const tc = document.createElement('span');
    tc.className = 'tc';
    tc.textContent = `${msToClock(seg.start_ms)}–${msToClock(seg.end_ms)}`;
    const txt = document.createElement('span');
    txt.textContent = seg.text_zh_tw;
    row.append(tc, txt);
    list.append(row);
  }
  list.scrollTop = list.scrollHeight;
}

// --- Core Transcription Pipeline ---
async function startTranscription() {
  if (state.running || !state.selectedFile) return;

  const mode = $('engine-mode').value;
  let cloudOptions;
  if (mode === 'cloud_fallback') {
    if (!$('cloud-consent').checked) {
      showError('請先勾選隱私同意，確認你了解此模式會將音訊副本傳送至外部雲端服務。');
      return;
    }
    if (!$('cloud-key').value.trim()) {
      showError('請輸入當次工作階段的雲端 API 金鑰，或切回「P0 瀏覽器本機 Whisper」免費模式。');
      return;
    }
    cloudOptions = {
      endpoint: $('cloud-endpoint').value.trim(),
      apiKey: $('cloud-key').value.trim(),
      model: $('cloud-model').value.trim() || 'whisper-1'
    };
    if (!/^https:\/\//i.test(cloudOptions.endpoint)) {
      showError('請填寫 HTTPS 雲端轉錄 API 網址。');
      return;
    }
    $('cloud-key').value = '';
    $('cloud-consent').checked = false;
  }

  showError('');
  state.running = true;
  runControls.forEach(id => { $(id).disabled = true; });
  state.cancelled = false;
  state.abortController = new AbortController();
  state.segments = [];
  state.status = 'running';
  state.duration_ms = 0;
  state.source_signature = null;
  state.source_filename = state.selectedFile.name;
  state.source_id = generateSourceId(state.selectedFile.name);
  const langChoice = $('language-select').value;
  state.language = langChoice === 'chinese' ? 'zh-TW' : langChoice;
  state.metrics = {
    decodeMs: 0,
    modelLoadMs: 0,
    totalTranscribeMs: 0,
    chunksTotal: 0,
    chunksProcessed: 0,
    chunksSkippedSilence: 0,
    avgRtf: 0,
    peakHeapMB: null,
    audioSourceMode: '',
    estimatedAudioRamMB: 0,
    chunkTimings: []
  };

  $('start-btn').disabled = true;
  $('cancel-btn').hidden = false;
  $('retry-btn').hidden = true;
  $('chunk-progress').value = 0;
  $('chunk-progress-pct').textContent = '0%';
  $('live-preview-wrap').hidden = true;
  updateNavCount();

  if (state.audioSource) {
    state.audioSource.dispose();
    state.audioSource = null;
  }

  const runT0 = performance.now();

  try {
    setPhase('音訊解碼中', 'warn');
    state.source_signature = crypto.subtle ? await sourceSignature(state.selectedFile) : null;
    const audioSource = await prepareAudioSource(state.selectedFile, (msg) => setStatus(msg));
    state.audioSource = audioSource;
    if (state.cancelled) throw new DOMException('已取消', 'AbortError');
    state.duration_ms = audioSource.durationMs;
    state.metrics.decodeMs = audioSource.decodeMs;
    state.metrics.audioSourceMode = audioSource.sourceMode;
    state.metrics.estimatedAudioRamMB = audioSource.estimatedRamMB;
    updateMemoryDisplay();

    const convertZhTw = langChoice === 'chinese' || langChoice === 'auto';
    if (convertZhTw) await converterReady;
    if (state.cancelled) throw new DOMException('已取消', 'AbortError');

    if (mode === 'cloud_fallback') {
      const { endpoint, apiKey, model } = cloudOptions;

      state.engine = {
        mode: 'cloud_fallback',
        name: 'cloud-api',
        model,
        device: 'cloud'
      };
      $('model-progress').value = 100;
      $('model-progress-pct').textContent = '100%';
      $('model-progress-label').textContent = `雲端備援：${model}`;
      setPhase('雲端辨識中', 'warn');

      await transcribeWithCloudFallback({
        audioSource,
        endpoint,
        apiKey,
        model,
        language: langChoice,
        signal: state.abortController.signal,
        onStatus: setStatus,
        onChunkDone: async ({ chunk, chunkIndex, totalChunks, rawSegments, elapsedMs, rmsEnergy, skippedSilence }) => {
          if (skippedSilence) state.metrics.chunksSkippedSilence++;
          state.metrics.chunksTotal = totalChunks;
          state.metrics.chunksProcessed = chunkIndex + 1;
          state.segments = mergeChunkSegments(state.segments, rawSegments, {
            chunkStartMs: chunk.startMs,
            chunkEndMs: chunk.endMs,
            totalDurationMs: audioSource.durationMs,
            overlapMs: chunk.overlapMs,
            isFirstChunk: chunk.isFirstChunk,
            isLastChunk: chunk.isLastChunk,
            rmsEnergy
          }, { convertZhTw });

          const pct = Math.round(((chunkIndex + 1) / totalChunks) * 100);
          $('chunk-progress').value = pct;
          $('chunk-progress-pct').textContent = `${pct}%`;
          $('chunk-progress-label').textContent = `雲端分段 ${chunkIndex + 1} / ${totalChunks}（耗時 ${(elapsedMs / 1000).toFixed(1)} 秒）`;
          renderLivePreview();
          updateNavCount();
          await saveCheckpoint();
        }
      });
    } else {
      // P0 Browser Local Whisper (Transformers.js Web Worker)
      const modelId = $('model-select').value;
      const device = $('device-select').value;
      const shortModel = modelId.split('/').pop();
      let modelReady = false;

      state.engine = {
        mode: 'browser_local',
        name: 'transformers.js-whisper',
        model: `${shortModel} (${device === 'webgpu' ? 'fp32+q4' : 'q8'})`,
        device
      };

      const chunks = planAudioChunks(audioSource.durationSec, 26, 6);
      state.metrics.chunksTotal = chunks.length;
      setPhase('本機辨識中', 'warn');

      let totalInferMs = 0;
      let totalAudioProcessedMs = 0;

      for (let i = 0; i < chunks.length; i++) {
        if (state.cancelled) throw new DOMException('已取消', 'AbortError');
        const ch = chunks[i];
        $('chunk-progress-label').textContent =
          `分段 ${i + 1} / ${chunks.length} · ${msToClock(ch.startMs)}–${msToClock(ch.endMs)}`;
        setStatus(`本機轉錄分段 ${i + 1} / ${chunks.length}（原片 ${msToClock(ch.startMs)} 至 ${msToClock(ch.endMs)}）…`);

        const pcm = await audioSource.getChunk(ch.startSec, ch.endSec);
        if (state.cancelled) throw new DOMException('已取消', 'AbortError');
        const { rms } = computeAudioStats(pcm);

        // Skip near-silent chunks to save time & prevent Whisper hallucination on gaps
        if (rms < 0.0012) {
          state.metrics.chunksSkippedSilence++;
          state.metrics.chunksProcessed = i + 1;
          const pct = Math.round(((i + 1) / chunks.length) * 100);
          $('chunk-progress').value = pct;
          $('chunk-progress-pct').textContent = `${pct}%`;
          continue;
        }

        if (!modelReady) {
          setPhase('載入模型中', 'warn');
          setStatus(`正在載入本機模型 ${shortModel}，請保持分頁開啟…`);
          await callWorker({ type: 'load', modelId, device, dtype: 'auto' });
          modelReady = true;
          setPhase('本機辨識中', 'warn');
        }
        if (state.cancelled) throw new DOMException('已取消', 'AbortError');

        // Transfer a copy to worker (zero-copy structured transfer)
        const pcmTransfer = new Float32Array(pcm);
        const res = await callWorker(
          {
            type: 'transcribe_chunk',
            modelId,
            device: state.engine.device,
            dtype: 'auto',
            pcm: pcmTransfer,
            language: langChoice,
            chunkIndex: i
          },
          [pcmTransfer.buffer]
        );

        totalInferMs += res.elapsedMs;
        totalAudioProcessedMs += res.audioDurationMs;
        state.metrics.chunksProcessed = i + 1;
        state.metrics.chunkTimings.push({
          chunkIndex: i,
          startMs: ch.startMs,
          endMs: ch.endMs,
          elapsedMs: res.elapsedMs,
          rtf: res.rtf,
          rawCount: (res.chunks || []).length
        });

        state.segments = mergeChunkSegments(state.segments, res.chunks, {
          chunkStartMs: ch.startMs,
          chunkEndMs: ch.endMs,
          totalDurationMs: audioSource.durationMs,
          overlapMs: ch.overlapMs,
          isFirstChunk: ch.isFirstChunk,
          isLastChunk: ch.isLastChunk,
          rmsEnergy: rms
        }, { convertZhTw });

        const pct = Math.round(((i + 1) / chunks.length) * 100);
        $('chunk-progress').value = pct;
        $('chunk-progress-pct').textContent = `${pct}%`;

        const avgRtf = totalAudioProcessedMs > 0 ? totalInferMs / totalAudioProcessedMs : 0;
        state.metrics.avgRtf = Number(avgRtf.toFixed(3));
        const remAudioSec = Math.max(0, audioSource.durationSec - ch.endSec);
        const etaSec = Math.round(remAudioSec * avgRtf);
        $('m-speed').textContent = `${(totalInferMs / 1000).toFixed(1)}s · RTF ${avgRtf.toFixed(2)}x`;
        $('chunk-progress-label').textContent =
          `分段 ${i + 1} / ${chunks.length} · 已完成 ${msToClock(ch.endMs)} / ${msToClock(audioSource.durationMs)}` +
          (i + 1 < chunks.length ? ` · 預估剩餘 ~${etaSec}s` : '');

        updateMemoryDisplay();
        renderLivePreview();
        updateNavCount();
        await saveCheckpoint();
      }
    }

    if (state.cancelled) throw new DOMException('已取消', 'AbortError');
    state.metrics.totalTranscribeMs = Math.round(performance.now() - runT0);

    if (!state.segments.length) {
      state.status = 'failed';
      setPhase('未偵測到有效語音', 'err');
      const allSilent = state.metrics.chunksTotal > 0 && state.metrics.chunksSkippedSilence === state.metrics.chunksTotal;
      showError(allSilent ? '音軌全程接近靜音。請確認原始檔案的聲音。' : '未辨識出有效語音。請確認原檔中是否有人聲，以及音量是否足夠。');
      $('retry-btn').hidden = false;
    } else {
      state.status = 'completed';
      await saveCheckpoint();
      setPhase('轉錄完成', 'ok');
      const modeTag = state.metrics.audioSourceMode === 'wav_streaming_slice' ? 'WAV串流切片' : 'WebAudio降採樣';
      setStatus(
        `轉錄完成！共 ${state.segments.length} 段（原片 ${msToClock(state.duration_ms)}，${modeTag}解碼 ${(state.metrics.decodeMs / 1000).toFixed(2)}s，分段 ${state.metrics.chunksProcessed}/${state.metrics.chunksTotal}，靜音略過 ${state.metrics.chunksSkippedSilence}，總耗時 ${(state.metrics.totalTranscribeMs / 1000).toFixed(1)}s）。請切換至「2. 校對時間軸」或「3. 匯出交接」。`
      );
      refreshExportView();
    }
  } catch (err) {
    if (err?.name === 'AbortError' || state.cancelled) {
      state.status = state.segments.length ? 'partial_cancelled' : 'cancelled';
      if (state.segments.length) await saveCheckpoint();
      setPhase('已中止', 'warn');
      setStatus(
        state.segments.length
          ? `已手動中止轉錄，已保留前 ${state.segments.length} 段辨識結果，可直接校對或匯出。`
          : '已取消本次轉錄。'
      );
      $('retry-btn').hidden = false;
    } else {
      state.status = 'failed';
      setPhase('轉錄失敗', 'err');
      showError(`轉錄中斷：${err?.message || err}`);
      setStatus('發生錯誤，請檢視上方錯誤原因。系統不會無限重試或編造逐字稿。');
      $('retry-btn').hidden = false;
    }
  } finally {
    state.running = false;
    runControls.forEach(id => { $(id).disabled = false; });
    $('start-btn').disabled = !state.selectedFile;
    $('cancel-btn').hidden = true;
    if (state.audioSource) {
      state.audioSource.dispose();
      state.audioSource = null;
    }
    updateMemoryDisplay();
    updateNavCount();
  }
}

function cancelTranscription() {
  if (!state.running) return;
  state.cancelled = true;
  state.abortController?.abort();
  if ($('engine-mode').value === 'browser_local') {
    terminateWorker();
  }
  setStatus('正在停止並保留已完成段落…');
}

// --- Review View ---
function seekPreviewTo(ms) {
  const sec = Math.max(0, ms / 1000);
  const v = $('video-player');
  const a = $('audio-player');
  const active = !v.hidden ? v : (!a.hidden ? a : null);
  if (!active) return;
  active.currentTime = sec;
  active.play().catch(() => {});
}

function renderReviewList() {
  const list = $('segment-list');
  const total = state.segments.length;
  const reviewCount = state.segments.filter(s => s.needs_review).length;
  $('review-summary').textContent = total
    ? `共 ${total} 段 · 待校對 ${reviewCount} 段 · 總長 ${msToClock(state.duration_ms)}`
    : '尚無段落';

  list.innerHTML = '';
  if (!total) {
    list.innerHTML = '<p class="empty-state">尚未產生逐字稿，請先回到「1. 匯入轉錄」完成辨識。</p>';
    return;
  }

  const visible = state.reviewOnly
    ? state.segments.filter(s => s.needs_review)
    : state.segments;

  if (!visible.length) {
    list.innerHTML = '<p class="empty-state">目前沒有標記為「待校對」的段落。</p>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const seg of visible) {
    const card = document.createElement('article');
    card.className = 'seg-card' + (seg.needs_review ? ' needs-review' : '');

    const head = document.createElement('div');
    head.className = 'seg-head';

    const tcBtn = document.createElement('button');
    tcBtn.type = 'button';
    tcBtn.className = 'seg-tc-btn';
    tcBtn.textContent = `#${seg.id}  ${msToSrtTimestamp(seg.start_ms)} → ${msToSrtTimestamp(seg.end_ms)}`;
    tcBtn.title = '點此跳轉原片播放（時間碼已鎖定）';
    tcBtn.addEventListener('click', () => seekPreviewTo(seg.start_ms));

    const meta = document.createElement('div');
    meta.className = 'seg-meta';
    if (seg.confidence !== null && seg.confidence !== undefined) {
      const conf = document.createElement('span');
      conf.textContent = `信心 ${Math.round(seg.confidence * 100)}%`;
      meta.append(conf);
    } else {
      meta.append('信心未評估');
    }

    const reviewToggle = document.createElement('label');
    reviewToggle.className = 'consent-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(seg.needs_review);
    cb.addEventListener('change', () => {
      seg.needs_review = cb.checked;
      card.classList.toggle('needs-review', seg.needs_review);
      saveCheckpoint();
    });
    const cbText = document.createElement('span');
    cbText.textContent = '待校對';
    reviewToggle.append(cb, cbText);
    meta.append(reviewToggle);

    head.append(tcBtn, meta);

    const orig = document.createElement('p');
    orig.className = 'seg-orig';
    orig.textContent = `原文：${seg.text_original}`;

    const ta = document.createElement('textarea');
    ta.className = 'seg-edit';
    ta.rows = 2;
    ta.value = seg.text_zh_tw;
    ta.setAttribute('aria-label', `第 ${seg.id} 段繁體中文校對文字`);
    ta.addEventListener('input', () => {
      seg.text_zh_tw = ta.value;
      saveCheckpoint();
    });

    card.append(head, orig, ta);
    frag.append(card);
  }
  list.append(frag);
}

function batchReplaceProperNoun() {
  const findStr = $('find-input').value;
  const replStr = $('replace-input').value;
  if (!findStr) {
    $('replace-status').textContent = '請輸入要搜尋的錯字或專名。';
    return;
  }
  let hits = 0;
  for (const seg of state.segments) {
    if (seg.text_zh_tw.includes(findStr)) {
      const parts = seg.text_zh_tw.split(findStr);
      hits += parts.length - 1;
      seg.text_zh_tw = parts.join(replStr);
    }
  }
  if (hits > 0) {
    saveCheckpoint();
    renderReviewList();
    $('replace-status').textContent = `已替換 ${hits} 處「${findStr}」→「${replStr}」（原片時間碼未更動）。`;
  } else {
    $('replace-status').textContent = `找不到符合「${findStr}」的文字。`;
  }
}

// --- Export & Consistency Verification ---
function refreshExportView() {
  const hasSegs = state.segments.length > 0;
  $('handoff-json').disabled = true;
  ['dl-txt-btn', 'copy-txt-btn', 'dl-srt-btn', 'copy-srt-btn', 'dl-json-btn', 'copy-json-btn', 'copy-handoff-btn']
    .forEach(id => { $(id).disabled = !hasSegs; });

  if (!hasSegs) {
    $('consistency-badge').textContent = '尚無輸出';
    $('consistency-badge').className = 'tag';
    $('consistency-detail').textContent = '請先完成語音轉錄，系統即會自動核對 SRT 與 transcript.json 的原片時間碼。';
    $('preview-srt').textContent = '';
    $('preview-json').textContent = '';
    $('kmw10-handoff-prompt').value = '';
    return;
  }

  const jsonObj = buildTranscriptJson(state);
  const srtText = formatSrt(state.segments);
  const check = validateTranscriptConsistency(jsonObj, srtText);

  $('handoff-json').disabled = state.status !== 'completed' || !check.valid;
  const badge = $('consistency-badge');
  if (check.valid) {
    badge.textContent = `一致性通過（${check.segmentCount} 段 1:1 吻合）`;
    badge.className = 'tag ok';
    $('consistency-detail').textContent =
      `已自動驗證：transcript.json (v1.0) 與 .srt 共 ${check.segmentCount} 段，原片毫秒時間碼 100% 一致、無重疊且符合 KMW10 srt_parser.py 規範。`;
  } else {
    badge.textContent = '發現時間碼異常';
    badge.className = 'tag err';
    $('consistency-detail').textContent = `核對異常：${check.errors.join('；')}`;
  }

  $('preview-srt').textContent = srtText.slice(0, 6000) + (srtText.length > 6000 ? '\n...（其餘請下載完整檔檢視）' : '');
  const jsonPretty = JSON.stringify(jsonObj, null, 2);
  $('preview-json').textContent = jsonPretty.slice(0, 6000) + (jsonPretty.length > 6000 ? '\n...（其餘請下載完整檔檢視）' : '');

  $('kmw10-handoff-prompt').value = '請使用這個對話中的原片與附上的逐字稿 JSON，集中列出需要核對的專名、數字和語意，再確認剪輯。';
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  $('export-status').textContent = `已送出下載 ${filename}。請到瀏覽器的下載列表或「檔案」確認。`;
}

async function copyToClipboard(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    $('export-status').textContent = `已複製${label}至剪貼簿。`;
  } catch {
    $('export-status').textContent = `無法自動寫入剪貼簿，請直接下載${label}檔案。`;
  }
}

// --- Boot Initialization ---
async function init() {
  state.caps = detectDeviceCapabilities();
  if (!window.isSecureContext) {
    const cloud = $('engine-mode').querySelector('option[value="cloud_fallback"]');
    cloud.disabled = true;
    cloud.textContent = '雲端備援需要 HTTPS；此預覽使用本機辨識';
  }

  // Populate device metrics
  const memLabel = state.caps.deviceMemoryGB ? `${state.caps.deviceMemoryGB} GB RAM` : 'RAM 未公開';
  $('m-device').textContent = `${state.caps.isIOS ? 'iOS Safari' : (state.caps.isMobile ? '行動裝置' : '桌機瀏覽器')} · ${state.caps.cores} 核 · ${memLabel}`;
  $('m-accel').textContent = `${state.caps.hasWebGPU ? 'WebGPU 可用' : '無 WebGPU'} · ${state.caps.hasWasm ? 'WASM 可用' : '無 WASM'}`;

  // Apply recommended model automatically for iOS/mobile vs desktop
  $('model-select').value = state.caps.recommendedModel;
  $('device-select').value = 'wasm';
  if (!state.caps.hasWebGPU) {
    const gpuOpt = $('device-select').querySelector('option[value="webgpu"]');
    if (gpuOpt) gpuOpt.textContent += '（本裝置不支援）';
  }
  setStatus(state.caps.recommendedReason + ' 請選擇影片或音檔開始。');

  inspectModelCache();
  updateMemoryDisplay();
  updatePrivacyBanner();

  // Load OpenCC-JS (cn -> twp) in background
  converterReady = initZhTwConverter().then((res) => {
    $('m-opencc').textContent = res.status;
  });

  loadCheckpoint().then((saved) => {
    if (state.running || state.selectedFile) return;
    if (saved && Array.isArray(saved.segments) && saved.segments.length > 0) {
      $('resume-card').hidden = false;
      $('resume-info').textContent =
        `檔案：${saved.source_filename}（${saved.segments.length} 段 · 原片 ${msToClock(saved.duration_ms)} · 狀態：${saved.status} · 儲存於 ${new Date(saved.savedAt).toLocaleString('zh-TW')}）`;
      $('restore-checkpoint-btn').addEventListener('click', () => {
        state.source_id = saved.source_id;
        state.source_filename = saved.source_filename;
        state.source_signature = saved.source_signature;
        state.duration_ms = saved.duration_ms;
        state.language = saved.language;
        state.engine = saved.engine;
        state.status = saved.status;
        state.segments = saved.segments;
        updateNavCount();
        renderReviewList();
        refreshExportView();
        setView(saved.status === 'completed' ? 'export' : 'review');
      });
      $('clear-checkpoint-btn').addEventListener('click', async () => {
        await clearCheckpoint();
        $('resume-card').hidden = true;
      });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.running) {
      setStatus('切回 Safari 後請確認進度是否繼續。若頁面重新載入，可找回已暫存段落。');
    }
  });

  // Wire navigation tabs
  document.querySelectorAll('.workspace-nav button').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  // Copy page URL helper (ChatGPT in-app browser)
  $('copy-page-url').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $('copy-url-status').textContent = '已複製頁面連結，請貼到 Safari 或 Chrome 開啟。';
    } catch {
      $('copy-url-status').textContent = location.href;
    }
  });

  // File input & drag-and-drop
  const dropzone = $('dropzone');
  $('media-input').addEventListener('change', (e) => handleFileSelect(e.target.files?.[0]));
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    handleFileSelect(e.dataTransfer?.files?.[0]);
  });

  // Engine & Cloud preset controls
  $('engine-mode').addEventListener('change', updatePrivacyBanner);
  $('cloud-endpoint').addEventListener('input', () => { $('cloud-consent').checked = false; });
  $('cloud-preset').addEventListener('change', () => {
    $('cloud-consent').checked = false;
    const preset = CLOUD_PRESETS[$('cloud-preset').value];
    if (preset) {
      $('cloud-endpoint').value = preset.endpoint;
      $('cloud-model').value = preset.defaultModel;
    }
  });

  // Main action buttons
  $('start-btn').addEventListener('click', startTranscription);
  $('cancel-btn').addEventListener('click', cancelTranscription);
  $('retry-btn').addEventListener('click', startTranscription);

  // Review controls
  $('replace-all-btn').addEventListener('click', batchReplaceProperNoun);
  $('toggle-review-only-btn').addEventListener('click', () => {
    state.reviewOnly = !state.reviewOnly;
    $('toggle-review-only-btn').setAttribute('aria-pressed', String(state.reviewOnly));
    renderReviewList();
  });

  $('handoff-json').addEventListener('click', async () => {
    const data = buildTranscriptJson(state);
    const check = validateTranscriptConsistency(data, formatSrt(data.segments));
    if (data.status !== 'completed' || !check.valid) return;
    const saved = await saveCheckpoint();
    downloadTextFile('transcript.json', JSON.stringify(data, null, 2), 'application/json');
    $('export-status').textContent = (saved ? '已在此瀏覽器保存結果。' : '瀏覽器未能保存結果，請確認下載後才關閉。') +
      '回到原來的 KMW10 對話，按「＋」選擇「檔案」附上 transcript.json。';
  });
  // Export buttons
  const fileStem = () => (state.source_filename || 'transcript').replace(/\.[^.]+$/, '');
  $('dl-txt-btn').addEventListener('click', () => {
    downloadTextFile(`${fileStem()}.txt`, formatTxt(state.segments, $('txt-include-time').checked), 'text/plain');
  });
  $('copy-txt-btn').addEventListener('click', () => {
    copyToClipboard(formatTxt(state.segments, $('txt-include-time').checked), '繁中逐字稿 TXT');
  });
  $('dl-srt-btn').addEventListener('click', () => {
    downloadTextFile(`${fileStem()}.srt`, formatSrt(state.segments), 'application/x-subrip');
  });
  $('copy-srt-btn').addEventListener('click', () => {
    copyToClipboard(formatSrt(state.segments), 'SRT 字幕');
  });
  $('dl-json-btn').addEventListener('click', () => {
    const pretty = JSON.stringify(buildTranscriptJson(state), null, 2) + '\n';
    downloadTextFile(`${fileStem()}_transcript.json`, pretty, 'application/json');
  });
  $('copy-json-btn').addEventListener('click', () => {
    copyToClipboard(JSON.stringify(buildTranscriptJson(state), null, 2), 'transcript.json');
  });
  $('copy-handoff-btn').addEventListener('click', () => {
    copyToClipboard($('kmw10-handoff-prompt').value, 'KMW10 交接口令');
  });
}

init();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
