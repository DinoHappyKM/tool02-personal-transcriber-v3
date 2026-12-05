import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {buildTranscriptJson, mergeChunkSegments, formatSrt, validateTranscriptConsistency} from '../transcript-core.js';
const sample = JSON.parse(await readFile(new URL('./fixtures/tool02-v1.json', import.meta.url), 'utf8'));
const segments = mergeChunkSegments([], [{text:'感謝收看', timestamp:[0,1]}], {
  chunkStartMs:0, chunkEndMs:2000, totalDurationMs:2000, isFirstChunk:true, isLastChunk:true
});
assert.deepEqual(buildTranscriptJson({...sample, segments}), sample);
const srt = formatSrt(segments);
assert.equal(validateTranscriptConsistency(sample,srt).valid, true);
assert.equal(validateTranscriptConsistency(sample,srt.replace('感謝','改寫')).valid,false);
console.log('TOOL02 v1 契約通過');
