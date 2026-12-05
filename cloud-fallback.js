/**
 * TOOL02｜Dino Transcript Studio — P2 Optional Cloud Whisper Fallback
 *
 * Security & Privacy Red Lines (per P048 spec):
 * - ZERO hardcoded API keys or endpoints with credentials.
 * - API key is kept strictly in memory for the active session (never persisted to localStorage).
 * - Requires explicit user privacy consent before sending any audio bytes off-device.
 * - Splits long audio into 10-minute 16 kHz mono WAV chunks (~19.2 MB < 25 MB API limit)
 *   and preserves exact original source timestamps (chunkStartMs + segmentStartMs).
 */

import { computeAudioStats, encodePcm16kToWavBlob, planAudioChunks } from './audio-decoder.js';

export const CLOUD_PRESETS = {
  openai: {
    label: 'OpenAI Whisper API',
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    defaultModel: 'whisper-1'
  },
  groq: {
    label: 'Groq Whisper Large v3 Turbo',
    endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
    defaultModel: 'whisper-large-v3-turbo'
  },
  custom: {
    label: '自訂相容後端 / 未來 DinoHKM 代理',
    endpoint: '',
    defaultModel: 'whisper-1'
  }
};

export async function transcribeWithCloudFallback({
  audioSource,
  endpoint,
  apiKey,
  model,
  language,
  signal,
  onChunkDone,
  onStatus
}) {
  if (!endpoint || !/^https:\/\//i.test(endpoint.trim())) {
    throw new Error('請輸入有效的雲端轉錄 API 網址（https://...）。');
  }
  if (!apiKey || !apiKey.trim()) {
    throw new Error('尚未輸入 API 金鑰；本工具不在前端保存金鑰，請於當次工作階段輸入。');
  }

  // 10-minute chunks (600s) with 5s overlap -> 19.2 MB per 16kHz 16-bit mono WAV chunk (< 25 MB limit)
  const chunks = planAudioChunks(audioSource.durationSec, 600, 5);

  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) {
      throw new DOMException('已取消雲端轉錄', 'AbortError');
    }
    const ch = chunks[i];
    onStatus?.(`雲端備援：正在準備第 ${i + 1} / ${chunks.length} 段（16 kHz WAV 壓縮副本）…`);
    const pcm = await audioSource.getChunk(ch.startSec, ch.endSec);
    const { rms } = computeAudioStats(pcm);
    if (rms < 0.0012) {
      await onChunkDone?.({ chunk: ch, chunkIndex: i, totalChunks: chunks.length, rawSegments: [], elapsedMs: 0, rmsEnergy: rms, skippedSilence: true });
      continue;
    }
    const wavBlob = encodePcm16kToWavBlob(pcm);

    const form = new FormData();
    form.append('file', wavBlob, `chunk_${String(i + 1).padStart(3, '0')}.wav`);
    form.append('model', model || 'whisper-1');
    form.append('response_format', 'verbose_json');
    if (language && language !== 'auto') {
      form.append('language', language === 'chinese' ? 'zh' : language);
    }

    onStatus?.(`雲端備援：上傳並辨識第 ${i + 1} / ${chunks.length} 段（${(wavBlob.size / (1024 * 1024)).toFixed(1)} MB）…`);
    const t0 = performance.now();
    const res = await fetch(endpoint.trim(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey.trim()}` },
      body: form,
      redirect: 'error',
      cache: 'no-store',
      signal
    });

    if (!res.ok) {
      throw new Error(`雲端轉錄請求失敗（HTTP ${res.status}）。請確認網址、模型與 API 金鑰。`);
    }

    const data = await res.json();
    const elapsedMs = Math.round(performance.now() - t0);
    const segments = Array.isArray(data.segments) ? data.segments : [];
    if ((typeof data.text === 'string' && data.text.trim() && !segments.length) ||
        segments.some(s => !Number.isFinite(s?.start) || !Number.isFinite(s?.end) || s.start < 0 || s.end <= s.start)) {
      throw new Error('雲端服務未回傳有效段落時間碼，請選用支援 verbose_json 的轉錄模型。');
    }
    const rawSegs = segments.map(s => ({
      text: s.text || '',
      timestamp: [s.start, s.end],
      confidence: typeof s.avg_logprob === 'number' ? Math.max(0, Math.min(1, Math.exp(s.avg_logprob))) : null
    }));

    await onChunkDone?.({
      chunk: ch,
      chunkIndex: i,
      totalChunks: chunks.length,
      rawSegments: rawSegs,
      elapsedMs,
      rmsEnergy: rms
    });
  }
}
