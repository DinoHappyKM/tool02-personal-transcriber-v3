import worker from '../worker.mjs';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
const [file,destination]=process.argv.slice(2);
const mp3=await readFile(file);
const env={PAIR_SECRET:'test-only-fixture-not-a-live-key',AI:{run:async(model,input)=>{
  assert.equal(model,'@cf/openai/whisper-large-v3-turbo');
  assert.deepEqual(Buffer.from(input.audio,'base64'),mp3);
  return {segments:[{start:0,end:1,text:'契約測試'}]};
}}};
async function post(body,secret,type){
  return worker.fetch(new Request('https://test.invalid/transcribe',{method:'POST',body,headers:{
    Authorization:'Bearer '+secret,'Content-Type':type,'Content-Length':String(body.length)}}),env);
}
assert.equal((await post(mp3,'incorrect','audio/mpeg')).status,401);
assert.equal((await post(mp3,env.PAIR_SECRET,'video/mp4')).status,415);
assert.equal((await post(Buffer.from('ftypisom'),env.PAIR_SECRET,'audio/mpeg')).status,415);
const response=await post(mp3,env.PAIR_SECRET,'audio/mpeg');
assert.equal(response.status,200);
await writeFile(destination,JSON.stringify(await response.json()));
console.log('本機 Worker 契約通過；AI binding 為固定測試回應');

const goodRun=env.AI.run;
env.AI.run=async()=>{throw Object.assign(new Error('quota'),{status:429})};
assert.equal((await post(mp3,env.PAIR_SECRET,'audio/mpeg')).status,429);
env.AI.run=async()=>({segments:[{start:3,end:1,text:'待校對'}]});
assert.equal((await post(mp3,env.PAIR_SECRET,'audio/mpeg')).status,422);
env.AI.run=goodRun;
