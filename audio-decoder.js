/**
 * TOOL02｜Dino Transcript Studio — Memory-Safe Audio Decoder & Chunk Planner
 *
 * Key architecture for 30s clips AND 10~30 min long videos:
 * 1. WAV files: Direct RIFF header parser + File.slice() streaming chunk reader.
 *    Reads ONLY 30s at a time directly from disk -> O(1) RAM (< 5 MB even for a 30-min WAV!).
 * 2. MP4 / MOV / M4A / MP3 containers:
 *    Decodes audio track via AudioContext, immediately downsamples to 16 kHz mono Float32Array
 *    (64 KB/sec: 12m = 46 MB, 30m = 115 MB), and drops raw buffers before Whisper loads.
 * 3. Computes per-chunk RMS energy to detect silence / no-audio-track failures cleanly.
 */

export const TARGET_SAMPLE_RATE = 16000;
export const DEFAULT_CHUNK_SEC = 26;
export const DEFAULT_OVERLAP_SEC = 6;

export function detectDeviceCapabilities() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/.test(ua) && !/Chrome|CriOS|Edg|FxiOS/.test(ua);
  const isMobile = isIOS || /Android|Mobile/i.test(ua);
  const deviceMemoryGB = Number(navigator.deviceMemory) || null;
  const cores = Number(navigator.hardwareConcurrency) || 2;
  const hasWebGPU = Boolean(typeof navigator !== 'undefined' && 'gpu' in navigator);
  const hasWasm = typeof WebAssembly === 'object';
  const crossOriginIsolated = Boolean(self.crossOriginIsolated);
  const hasCacheApi = 'caches' in self;

  let recommendedModel = 'onnx-community/whisper-base';
  let recommendedReason = '桌機環境，預設採用 whisper-base (q8, ~73 MB) 兼顧繁中準確率與速度。';
  let safeDirectMp4MB = 350;

  if (isIOS) {
    recommendedModel = 'onnx-community/whisper-tiny';
    recommendedReason = '偵測為 iOS / Safari，為避免行動分頁記憶體上限閃退，預設採用 whisper-tiny (q8, ~39 MB)。';
    safeDirectMp4MB = 80;
  } else if (isMobile || (deviceMemoryGB !== null && deviceMemoryGB <= 4)) {
    recommendedModel = 'onnx-community/whisper-tiny';
    recommendedReason = '偵測為行動裝置或低記憶體環境，預設採用 whisper-tiny (q8, ~39 MB) 穩定優先。';
    safeDirectMp4MB = 120;
  }

  return {
    isIOS,
    isSafari,
    isMobile,
    deviceMemoryGB,
    cores,
    hasWebGPU,
    hasWasm,
    crossOriginIsolated,
    hasCacheApi,
    recommendedModel,
    recommendedReason,
    safeDirectMp4MB
  };
}

function readAscii(view, offset, len) {
  let s = '';
  for (let i = 0; i < len; i++) {
    s += String.fromCharCode(view.getUint8(offset + i));
  }
  return s;
}

/**
 * Inspect whether a File is a standard uncompressed PCM/Float WAV we can stream via File.slice().
 */
export async function parseWavHeader(file) {
  const headSize = Math.min(file.size, 65536);
  if (headSize < 44) return null;
  const buf = await file.slice(0, headSize).arrayBuffer();
  const view = new DataView(buf);
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    return null;
  }

  let offset = 12;
  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= view.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= view.byteLength) {
      fmt = {
        audioFormat: view.getUint16(bodyStart, true), // 1 = PCM, 3 = IEEE Float
        numChannels: view.getUint16(bodyStart + 2, true),
        sampleRate: view.getUint32(bodyStart + 4, true),
        blockAlign: view.getUint16(bodyStart + 12, true),
        bitsPerSample: view.getUint16(bodyStart + 14, true)
      };
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      // Guard against WAV headers with truncated size on huge files
      dataSize = chunkSize > 0 ? Math.min(chunkSize, file.size - dataOffset) : (file.size - dataOffset);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (!fmt || dataOffset < 0 || dataSize <= 0) return null;
  if (fmt.audioFormat !== 1 && fmt.audioFormat !== 3) return null; // compressed WAV -> fallback to AudioContext
  if (![8, 16, 24, 32].includes(fmt.bitsPerSample)) return null;
  if (!fmt.numChannels || !fmt.sampleRate || !fmt.blockAlign) return null;

  const totalFrames = Math.floor(dataSize / fmt.blockAlign);
  const durationSec = totalFrames / fmt.sampleRate;

  return {
    ...fmt,
    dataOffset,
    dataSize,
    totalFrames,
    durationSec,
    durationMs: Math.round(durationSec * 1000)
  };
}

function resampleLinear(input, srcRate, dstRate) {
  if (srcRate === dstRate) return input;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    out[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
  }
  return out;
}

/**
 * Stream a single [startSec, endSec] time window from a WAV file without loading the full file into RAM.
 */
async function readWavWindow16k(file, wav, startSec, endSec) {
  const startFrame = Math.max(0, Math.floor(startSec * wav.sampleRate));
  const endFrame = Math.min(wav.totalFrames, Math.ceil(endSec * wav.sampleRate));
  const frameCount = Math.max(0, endFrame - startFrame);
  if (frameCount === 0) return new Float32Array(0);

  const byteStart = wav.dataOffset + startFrame * wav.blockAlign;
  const byteEnd = wav.dataOffset + endFrame * wav.blockAlign;
  const sliceBuf = await file.slice(byteStart, byteEnd).arrayBuffer();
  const view = new DataView(sliceBuf);

  const mono = new Float32Array(frameCount);
  const channels = wav.numChannels;
  const bytesPerSample = wav.bitsPerSample / 8;

  for (let f = 0; f < frameCount; f++) {
    let sum = 0;
    const frameByte = f * wav.blockAlign;
    for (let c = 0; c < channels; c++) {
      const pos = frameByte + c * bytesPerSample;
      let sample = 0;
      if (wav.audioFormat === 3 && wav.bitsPerSample === 32) {
        sample = view.getFloat32(pos, true);
      } else if (wav.bitsPerSample === 16) {
        sample = view.getInt16(pos, true) / 32768;
      } else if (wav.bitsPerSample === 8) {
        sample = (view.getUint8(pos) - 128) / 128;
      } else if (wav.bitsPerSample === 24) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= ~0xffffff;
        sample = val / 8388608;
      } else if (wav.bitsPerSample === 32) {
        sample = view.getInt32(pos, true) / 2147483648;
      }
      sum += sample;
    }
    mono[f] = sum / channels;
  }

  return resampleLinear(mono, wav.sampleRate, TARGET_SAMPLE_RATE);
}

export function computeAudioStats(pcm) {
  if (!pcm || !pcm.length) return { rms: 0, peak: 0 };
  let sumSq = 0;
  let peak = 0;
  // Stride by 2 for fast O(N) check
  const step = pcm.length > 64000 ? 2 : 1;
  let count = 0;
  for (let i = 0; i < pcm.length; i += step) {
    const v = Math.abs(pcm[i]);
    if (v > peak) peak = v;
    sumSq += v * v;
    count++;
  }
  return { rms: Math.sqrt(sumSq / Math.max(1, count)), peak };
}

/**
 * Downsample an AudioBuffer to mono 16 kHz Float32Array and release channel references.
 */
function audioBufferToMono16k(audioBuffer) {
  const channels = Array.from({ length: audioBuffer.numberOfChannels }, (_, i) => audioBuffer.getChannelData(i));
  const ratio = audioBuffer.sampleRate / TARGET_SAMPLE_RATE;
  const out = new Float32Array(Math.max(1, Math.round(audioBuffer.length / ratio)));
  for (let i = 0; i < out.length; i++) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(audioBuffer.length - 1, left + 1);
    const fraction = position - left;
    let sample = 0;
    for (const channel of channels) {
      sample += channel[left] * (1 - fraction) + channel[right] * fraction;
    }
    out[i] = sample / channels.length;
  }
  return out;
}

/**
 * Prepare a unified MediaAudioSource with lazy chunk reading.
 * Returns: { durationMs, durationSec, sourceMode, originalSampleRate, getChunk(startSec, endSec), probeEnergy(), dispose() }
 */
export async function prepareAudioSource(file, onProgress) {
  if (!file) throw new Error('尚未選擇影音檔案。');
  if (file.size === 0) throw new Error('檔案大小為 0 bytes，請確認檔案未損壞。');

  const t0 = performance.now();
  onProgress?.('正在檢查檔案格式與音軌…');

  // Fast Path 1: Streaming WAV (O(1) memory even for 30~120 minute WAV!)
  const wav = await parseWavHeader(file);
  if (wav) {
    if (wav.durationMs < 200) {
      throw new Error('音訊長度過短（小於 0.2 秒），無法進行語音辨識。');
    }
    // The transcription loop checks every window, including speech between quiet sections.
    const decodeMs = Math.round(performance.now() - t0);
    return {
      sourceMode: 'wav_streaming_slice',
      durationMs: wav.durationMs,
      durationSec: wav.durationSec,
      originalSampleRate: wav.sampleRate,
      decodeMs,
      estimatedRamMB: 4,
      async getChunk(startSec, endSec) {
        return readWavWindow16k(file, wav, startSec, endSec);
      },
      dispose() {}
    };
  }

  // Path 2: Container decode (MP4 / MOV / M4A / MP3 / WEBM / OGG)
  onProgress?.('正在解碼影音音軌並轉為 16 kHz 單聲道轉錄副本…');
  let arrayBuf;
  try {
    arrayBuf = await file.arrayBuffer();
  } catch (err) {
    throw new Error(`無法讀取檔案緩衝（可能超過裝置記憶體上限）：${err?.message || err}`);
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('此瀏覽器不支援 Web Audio API，無法解碼影音音軌。');
  }

  const ctx = new AudioCtx();
  let audioBuffer;
  try {
    audioBuffer = await ctx.decodeAudioData(arrayBuf);
  } catch (err) {
    await ctx.close().catch(() => {});
    throw new Error(
      `無法解碼此檔案的音軌（可能沒有音軌、檔案損壞，或瀏覽器不支援此編碼格式）。原始錯誤：${err?.message || 'EncodingError'}`
    );
  }
  // Drop raw container ArrayBuffer reference immediately
  arrayBuf = null;

  const originalSampleRate = audioBuffer.sampleRate;
  const durationSec = audioBuffer.duration;
  const durationMs = Math.round(durationSec * 1000);

  if (durationMs < 200) {
    await ctx.close().catch(() => {});
    throw new Error('解碼後的音軌長度小於 0.2 秒，無法進行語音辨識。');
  }

  let pcm16k;
  try {
    pcm16k = audioBufferToMono16k(audioBuffer);
  } finally {
    audioBuffer = null;
    await ctx.close().catch(() => {});
  }

  const { peak } = computeAudioStats(pcm16k);
  if (peak < 1e-4) {
    pcm16k = null;
    throw new Error('偵測到此影片／音檔的音軌完全靜音（無可辨識聲音），已停止轉錄以免杜撰對白。');
  }

  const decodeMs = Math.round(performance.now() - t0);
  const estimatedRamMB = Math.max(1, Math.round((pcm16k.byteLength / (1024 * 1024)) * 10) / 10);

  return {
    sourceMode: 'webaudio_pcm16k',
    durationMs,
    durationSec,
    originalSampleRate,
    decodeMs,
    estimatedRamMB,
    async getChunk(startSec, endSec) {
      if (!pcm16k) throw new Error('音訊暫存已釋放，請重新選擇檔案。');
      const s = Math.max(0, Math.floor(startSec * TARGET_SAMPLE_RATE));
      const e = Math.min(pcm16k.length, Math.ceil(endSec * TARGET_SAMPLE_RATE));
      // Return a fresh copy so worker transfer doesn't neuter our master PCM buffer
      return pcm16k.slice(s, e);
    },
    dispose() {
      pcm16k = null;
    }
  };
}

/**
 * Plan deterministic 30-second chunks with 5-second overlap (25-second stride).
 */
export function planAudioChunks(durationSec, chunkSec = DEFAULT_CHUNK_SEC, overlapSec = DEFAULT_OVERLAP_SEC) {
  const totalSec = Math.max(0, Number(durationSec) || 0);
  if (totalSec <= 0) return [];
  if (totalSec <= chunkSec) {
    return [{
      index: 0,
      startSec: 0,
      endSec: totalSec,
      startMs: 0,
      endMs: Math.round(totalSec * 1000),
      isFirstChunk: true,
      isLastChunk: true,
      overlapMs: 0
    }];
  }

  const strideSec = Math.max(5, chunkSec - overlapSec);
  const chunks = [];
  let cursor = 0;
  let index = 0;

  while (cursor < totalSec) {
    const endSec = Math.min(totalSec, cursor + chunkSec);
    const isLastChunk = endSec >= totalSec - 0.05;
    chunks.push({
      index,
      startSec: cursor,
      endSec: isLastChunk ? totalSec : endSec,
      startMs: Math.round(cursor * 1000),
      endMs: Math.round((isLastChunk ? totalSec : endSec) * 1000),
      isFirstChunk: index === 0,
      isLastChunk,
      overlapMs: Math.round(overlapSec * 1000)
    });
    if (isLastChunk) break;
    cursor += strideSec;
    index++;
  }
  return chunks;
}

/**
 * Encode a 16 kHz mono Float32Array into a standard 16-bit PCM WAV Blob (for P2 cloud fallback chunks).
 */
export function encodePcm16kToWavBlob(pcm16k, sampleRate = TARGET_SAMPLE_RATE) {
  const dataLen = pcm16k.length * 2;
  const buffer = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buffer);

  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);

  let offset = 44;
  for (let i = 0; i < pcm16k.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, pcm16k[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
