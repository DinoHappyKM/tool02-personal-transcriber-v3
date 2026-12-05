/**
 * TOOL02｜Dino Transcript Studio — Pure Transcript Core
 *
 * Responsibilities:
 * 1. OpenCC-JS (cn -> twp) Traditional Chinese conversion with offline fallback
 * 2. Chunk overlap deduplication & immutable source timecode anchoring (start_ms / end_ms)
 * 3. Whisper silence-hallucination filtering
 * 4. Standard TXT, SRT (KMW10 srt_parser.py 100% compatible), and transcript.json v1.0 export
 * 5. Deterministic SRT <-> transcript.json consistency validation
 */

let openccConverter = null;
let openccStatus = 'unloaded';

const FALLBACK_S2T_MAP = [
  ['视频', '影片'], ['音频', '音訊'], ['软件', '軟體'], ['硬件', '硬體'],
  ['网络', '網路'], ['信息', '資訊'], ['数据', '資料'], ['文件', '檔案'],
  ['屏幕', '螢幕'], ['鼠标', '滑鼠'], ['键盘', '鍵盤'], ['项目', '專案'],
  ['用户', '使用者'], ['账号', '帳號'], ['账户', '帳戶'], ['登录', '登入'],
  ['下载', '下載'], ['上传', '上傳'], ['链接', '連結'], ['点击', '點擊'],
  ['通过', '透過'], ['质量', '品質'], ['优化', '最佳化'], ['支持', '支援'],
  ['语音', '語音'], ['字幕', '字幕'], ['转录', '轉錄'], ['剪辑', '剪輯'],
  ['时间', '時間'], ['开始', '開始'], ['结束', '結束'], ['继续', '繼續'],
  ['选择', '選擇'], ['确认', '確認'], ['检查', '檢查'], ['测试', '測試'],
  ['结果', '結果'], ['问题', '問題'], ['解决', '解決'], ['内容', '內容'],
  ['画面', '畫面'], ['声音', '聲音'], ['拍摄', '拍攝'], ['录制', '錄製'],
  ['录音', '錄音'], ['访谈', '訪談'], ['客户', '客戶'], ['顾客', '顧客'],
  ['营销', '行銷'], ['品牌', '品牌'], ['课程', '課程'], ['学员', '學員'],
  ['手机', '手機'], ['电脑', '電腦'], ['浏览', '瀏覽'], ['离线', '離線'],
  ['云端', '雲端'], ['本地', '本機'], ['缓存', '快取'], ['内存', '記憶體'],
  ['进度', '進度'], ['错误', '錯誤'], ['重试', '重試'], ['导出', '匯出'],
  ['导入', '匯入'], ['分享', '分享'], ['自动', '自動'], ['手动', '手動'],
  ['这', '這'], ['个', '個'], ['们', '們'], ['来', '來'], ['时', '時'],
  ['会', '會'], ['对', '對'], ['说', '說'], ['进', '進'], ['过', '過'],
  ['发', '發'], ['现', '現'], ['让', '讓'], ['给', '給'], ['从', '從'],
  ['为', '為'], ['与', '與'], ['无', '無'], ['点', '點'], ['间', '間'],
  ['样', '樣'], ['里', '裡'], ['后', '後'], ['关', '關'], ['开', '開'],
  ['学', '學'], ['习', '習'], ['讲', '講'], ['话', '話'], ['语', '語'],
  ['听', '聽'], ['读', '讀'], ['写', '寫'], ['画', '畫'], ['图', '圖'],
  ['电', '電'], ['脑', '腦'], ['机', '機'], ['网', '網'], ['线', '線'],
  ['体', '體'], ['验', '驗'], ['证', '證'], ['实', '實'], ['际', '際'],
  ['标', '標'], ['准', '準'], ['确', '確'], ['认', '認'], ['转', '轉'],
  ['换', '換'], ['录', '錄'], ['频', '頻'], ['辑', '輯'], ['节', '節'],
  ['简', '簡'], ['繁', '繁'], ['专', '專'], ['业', '業'], ['销', '銷'],
  ['顾', '顧'], ['客', '客'], ['产', '產'], ['品', '品'], ['质', '質'],
  ['量', '量'], ['长', '長'], ['短', '短'], ['片', '片'], ['段', '段']
];

const HALLUCINATION_PATTERNS = [
  /^字幕(由|提供|制作|製作)/i,
  /^(感谢|感謝|谢谢|謝謝)(收看|观看|觀看|聆听|聆聽|订阅|訂閱)/i,
  /^(请|請)?(不吝|记得|記得)?(点赞|點讚|订阅|訂閱|转发|轉發|打赏|打賞)/i,
  /^Amara\.org/i,
  /^MBC\s*뉴스/i,
  /^Subtitles by/i,
  /^Thank you for watching\.?$/i,
  /^[.\s,，。！？!?…\-_]+$/
];

export async function initZhTwConverter() {
  if (openccConverter) return { status: openccStatus };
  try {
    const mod = await import('https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/esm/full.js');
    const OpenCC = mod.default || mod;
    openccConverter = OpenCC.Converter({ from: 'cn', to: 'twp' });
    openccStatus = 'opencc-js@1.0.5 (cn->twp)';
    return { status: openccStatus };
  } catch (err) {
    openccStatus = 'fallback-dict';
    return { status: openccStatus, warning: String(err?.message || err) };
  }
}

export function getConverterStatus() {
  return openccStatus;
}

export function toZhTw(text) {
  if (!text) return '';
  const trimmed = String(text).trim();
  if (!trimmed) return '';
  if (openccConverter) {
    return openccConverter(trimmed);
  }
  let out = trimmed;
  for (const [src, dst] of FALLBACK_S2T_MAP) {
    out = out.split(src).join(dst);
  }
  return out;
}

export function isLikelyHallucination(text, rmsEnergy = 1) {
  const clean = String(text || '').trim();
  if (!clean) return true;
  if (rmsEnergy < 0.002) {
    for (const re of HALLUCINATION_PATTERNS) {
      if (re.test(clean)) return true;
    }
  }
  for (const re of HALLUCINATION_PATTERNS) {
    if (re.test(clean) && clean.length <= 28) return true;
  }
  // Repeated single token loop (classic Whisper tiny/base artifact)
  if (clean.length >= 12) {
    const noSpace = clean.replace(/[\s,，。、！？!?]/g, '');
    if (noSpace.length >= 10 && /^(.)\1{9,}$/.test(noSpace)) return true;
    if (noSpace.length >= 12 && /^(.{2,4})\1{4,}$/.test(noSpace)) return true;
  }
  return false;
}

export function msToSrtTimestamp(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(safe / 1000);
  const remMs = safe % 1000;
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return (
    String(hh).padStart(2, '0') + ':' +
    String(mm).padStart(2, '0') + ':' +
    String(ss).padStart(2, '0') + ',' +
    String(remMs).padStart(3, '0')
  );
}

export function msToClock(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(safe / 1000);
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  if (hh > 0) {
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function parseSrtTimestampToMs(tc) {
  const m = String(tc || '').trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  const ms = Number(m[4].padEnd(3, '0').slice(0, 3));
  if (mm >= 60 || ss >= 60) return null;
  return ((hh * 3600 + mm * 60 + ss) * 1000) + ms;
}

function normalizeForCompare(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s，。、！？!?：；「」『』（）()《》【】\[\],.;:'"~`\-—]/g, '');
}

function textSimilarity(a, b) {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  }
  const setA = new Set(na.split(''));
  const setB = new Set(nb.split(''));
  let inter = 0;
  for (const ch of setA) {
    if (setB.has(ch)) inter++;
  }
  return inter / Math.max(setA.size, setB.size);
}

/**
 * Anchor one chunk's raw Whisper segments into the global source timeline
 * and merge deterministically with previously accepted segments across overlap seams.
 */
export function mergeChunkSegments(existingSegments, rawChunkSegments, chunkMeta, options = {}) {
  const {
    chunkStartMs,
    chunkEndMs,
    totalDurationMs,
    overlapMs = 5000,
    isFirstChunk = false,
    isLastChunk = false,
    rmsEnergy = 1
  } = chunkMeta;
  const convertZhTw = options.convertZhTw !== false;

  const halfOverlap = Math.floor(overlapMs / 2);
  const merged = existingSegments.map(s => ({ ...s }));
  const coveredUntilMs = merged.length ? merged[merged.length - 1].end_ms : chunkStartMs;

  // Dynamic seam arbitration:
  // - Non-last chunks keep segments up to (chunkEndMs - 1000ms) so long sentences ending near 29s aren't dropped.
  // - Non-first chunks only skip segments already covered by the previous chunk (never create an uncovered gap!).
  const acceptFromMs = isFirstChunk
    ? chunkStartMs
    : Math.min(chunkStartMs + halfOverlap, Math.max(chunkStartMs, coveredUntilMs - 400));
  const acceptUntilMs = isLastChunk ? chunkEndMs : (chunkEndMs - 1000);
  const incoming = [];

  for (const seg of (rawChunkSegments || [])) {
    const rawText = String(seg.text || '').trim();
    if (!rawText) continue;

    const localStartSec = Array.isArray(seg.timestamp) ? seg.timestamp[0] : seg.start_sec;
    const localEndSec = Array.isArray(seg.timestamp) ? seg.timestamp[1] : seg.end_sec;

    const localStartMs = Math.max(0, Math.round((Number(localStartSec) || 0) * 1000));
    let localEndMs = localEndSec != null && Number.isFinite(Number(localEndSec))
      ? Math.round(Number(localEndSec) * 1000)
      : Math.min(chunkEndMs - chunkStartMs, localStartMs + 2500);

    if (localEndMs <= localStartMs) {
      localEndMs = Math.min(chunkEndMs - chunkStartMs, localStartMs + 600);
    }

    const globalStartMs = Math.max(0, Math.min(totalDurationMs - 100, chunkStartMs + localStartMs));
    const globalEndMs = Math.max(globalStartMs + 100, Math.min(totalDurationMs, chunkStartMs + localEndMs));
    const midMs = Math.round((globalStartMs + globalEndMs) / 2);

    // Seam arbitration: avoid duplicating already-covered audio while never dropping uncovered speech
    if (!isFirstChunk && globalEndMs <= coveredUntilMs + 300) continue;
    if (!isFirstChunk && midMs < acceptFromMs && globalEndMs <= chunkStartMs + halfOverlap) continue;
    if (!isLastChunk && globalStartMs >= acceptUntilMs) continue;

    const textZhTw = convertZhTw ? toZhTw(rawText) : rawText;
    const confidence = typeof seg.confidence === 'number' ? Number(seg.confidence.toFixed(3)) : null;
    const needsReview = Boolean(
      seg.needs_review ||
      (confidence === null || confidence < 0.72) ||
      isLikelyHallucination(rawText, rmsEnergy) || localEndSec == null ||
      /[?？]{2,}/.test(textZhTw)
    );

    incoming.push({
      start_ms: globalStartMs,
      end_ms: globalEndMs,
      text_original: rawText,
      text_zh_tw: textZhTw,
      needs_review: needsReview,
      confidence
    });
  }

  for (const cand of incoming) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const overlap = Math.min(prev.end_ms, cand.end_ms) - Math.max(prev.start_ms, cand.start_ms);
      const nearInTime = Math.abs(cand.start_ms - prev.start_ms) < 2500 || overlap > 0;
      const sim = textSimilarity(prev.text_zh_tw, cand.text_zh_tw);

      // Deduplicate near-identical overlap text across chunk seam
      if (!isFirstChunk && overlap > 0 && cand.start_ms < chunkStartMs + overlapMs && nearInTime && sim >= 0.65) {
        if (cand.text_zh_tw.length > prev.text_zh_tw.length) {
          prev.text_original = cand.text_original;
          prev.text_zh_tw = cand.text_zh_tw;
          prev.end_ms = Math.max(prev.end_ms, cand.end_ms);
        }
        continue;
      }

      // Guarantee strict non-overlapping monotonicity required by KMW10 srt_parser.py
      if (cand.start_ms < prev.end_ms) {
        cand.start_ms = prev.end_ms;
        if (cand.end_ms <= cand.start_ms) {
          cand.end_ms = Math.min(totalDurationMs, cand.start_ms + 400);
        }
      }
    }

    if (cand.end_ms > cand.start_ms) {
      merged.push(cand);
    }
  }

  // Re-number sequential 1-based IDs without ever touching start_ms / end_ms
  return merged.map((seg, idx) => ({
    id: idx + 1,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    text_original: seg.text_original,
    text_zh_tw: seg.text_zh_tw,
    needs_review: Boolean(seg.needs_review),
    confidence: seg.confidence
  }));
}

export function generateSourceId(filename) {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '_',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('');
  const stem = String(filename || 'media')
    .replace(/\.[^.]+$/, '')
    .replace(/[^\w\u4e00-\u9fff-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28) || 'media';
  return `${stem}_${stamp}`;
}

export function buildTranscriptJson(state) {
  return {
    schema_version: '1.0',
    source_id: state.source_id,
    source_filename: state.source_filename,
    ...(state.source_signature ? { source_signature: state.source_signature } : {}),
    duration_ms: Math.round(Number(state.duration_ms) || 0),
    language: state.language || 'zh-TW',
    engine: {
      mode: state.engine?.mode || 'browser_local',
      name: state.engine?.name || 'transformers.js-whisper',
      model: state.engine?.model || 'onnx-community/whisper-base (q8)',
      device: state.engine?.device || 'wasm',
      converter: getConverterStatus()
    },
    status: state.status || 'completed',
    segments: (state.segments || []).map((seg, idx) => ({
      id: idx + 1,
      start_ms: Math.round(Number(seg.start_ms)),
      end_ms: Math.round(Number(seg.end_ms)),
      text_original: String(seg.text_original || ''),
      text_zh_tw: String(seg.text_zh_tw || ''),
      needs_review: Boolean(seg.needs_review),
      confidence: seg.confidence === null || seg.confidence === undefined ? null : Number(seg.confidence)
    }))
  };
}

export function formatSrt(segments) {
  return (segments || [])
    .map((seg, idx) => {
      const text = String(seg.text_zh_tw || seg.text_original || '').trim();
      return `${idx + 1}\n${msToSrtTimestamp(seg.start_ms)} --> ${msToSrtTimestamp(seg.end_ms)}\n${text}`;
    })
    .join('\n\n') + ((segments && segments.length) ? '\n' : '');
}

export function formatTxt(segments, includeTimestamps = false) {
  if (!segments || !segments.length) return '';
  if (includeTimestamps) {
    return segments
      .map(seg => `[${msToClock(seg.start_ms)} - ${msToClock(seg.end_ms)}] ${String(seg.text_zh_tw || seg.text_original || '').trim()}`)
      .join('\n') + '\n';
  }
  return segments
    .map(seg => String(seg.text_zh_tw || seg.text_original || '').trim())
    .join('\n') + '\n';
}

/**
 * Deterministic T005 validator:
 * Ensures transcript.json v1.0 schema integrity and exact 1:1 timestamp parity with .srt
 * (strictly matching KMW10 srt_parser.py rules).
 */
export function validateTranscriptConsistency(transcriptObj, srtText) {
  const errors = [];
  if (!transcriptObj || transcriptObj.schema_version !== '1.0') {
    errors.push('schema_version 必須為 "1.0"');
  }
  if (!Array.isArray(transcriptObj?.segments)) {
    errors.push('segments 必須為陣列');
    return { valid: false, errors, segmentCount: 0, srtCount: 0 };
  }

  const segs = transcriptObj.segments;
  const blocks = String(srtText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()
    .split(/\n\s*\n+/)
    .filter(Boolean);

  if (segs.length !== blocks.length) {
    errors.push(`段落數不一致：JSON 有 ${segs.length} 段，SRT 有 ${blocks.length} 段`);
  }

  let prevEnd = -1;
  const count = Math.min(segs.length, blocks.length);
  for (let i = 0; i < count; i++) {
    const seg = segs[i];
    const lines = blocks[i].split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 3) {
      errors.push(`SRT 第 ${i + 1} 塊行數不足`);
      continue;
    }
    const idxNum = Number(lines[0]);
    if (idxNum !== i + 1) {
      errors.push(`SRT 第 ${i + 1} 塊序號非連續（實際 ${lines[0]}）`);
    }
    const tcParts = lines[1].split('-->').map(s => s.trim());
    if (tcParts.length !== 2) {
      errors.push(`SRT 第 ${i + 1} 塊時間碼格式錯誤：${lines[1]}`);
      continue;
    }
    const srtStart = parseSrtTimestampToMs(tcParts[0]);
    const srtEnd = parseSrtTimestampToMs(tcParts[1]);
    if (srtStart === null || srtEnd === null) {
      errors.push(`SRT 第 ${i + 1} 塊無法解析時間碼：${lines[1]}`);
      continue;
    }
    if (srtEnd <= srtStart) {
      errors.push(`SRT 第 ${i + 1} 塊結束時間必須大於開始時間`);
    }
    if (lines.slice(2).join('\n') !== String(seg.text_zh_tw || seg.text_original || '').trim()) {
      errors.push(`第 ${i + 1} 段文字與 JSON 不一致`);
    }
    if (seg.start_ms < 0 || seg.end_ms > transcriptObj.duration_ms) errors.push('時間碼超出原片');
    if (srtStart !== seg.start_ms || srtEnd !== seg.end_ms) {
      errors.push(`第 ${i + 1} 段時間碼偏移：JSON (${seg.start_ms}..${seg.end_ms}) != SRT (${srtStart}..${srtEnd})`);
    }
    if (seg.start_ms < prevEnd) {
      errors.push(`第 ${i + 1} 段與前一段時間重疊（${seg.start_ms} < ${prevEnd}）`);
    }
    prevEnd = seg.end_ms;
  }

  return {
    valid: errors.length === 0 && segs.length > 0,
    errors,
    segmentCount: segs.length,
    srtCount: blocks.length
  };
}

// Bound memory use even for long phone recordings. The sample is a pairing hint.
export async function sourceSignature(file) {
  const n = 65536;
  const parts = [file.slice(0, n), file.slice(Math.max(n, file.size - n))];
  const digest = await crypto.subtle.digest('SHA-256', await new Blob(parts).arrayBuffer());
  return { size: file.size, sample_sha256: Array.from(new Uint8Array(digest),
    value => value.toString(16).padStart(2, '0')).join('') };
}
