const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
(async()=>{
 const {default:worker}=await import('../worker.mjs');
 const browser=await chromium.launch({executablePath:process.env.EDGE_BIN,headless:true});
 try{
 const page=await browser.newPage({viewport:{width:375,height:812},isMobile:true,hasTouch:true});
 const env={PAIR_SECRET:randomUUID(),AI:{run:async()=>{await new Promise(r=>setTimeout(r,2100));return {segments:[{start:0,end:1,text:'測試'}]};}}};
 await page.route('https://studio.invalid/**',async route=>{
   const req=route.request(),body=req.postDataBuffer();
   const headers={...req.headers()};if(body)headers['Content-Length']=String(body.length);
   const res=await worker.fetch(new Request(req.url(),{method:req.method(),headers,body}),env);
   await route.fulfill({status:res.status,contentType:res.headers.get('content-type'),body:await res.text()});
 });
 await page.goto('https://studio.invalid/');
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.locator('#secret').fill(env.PAIR_SECRET);await page.locator('#check').click();
 await page.getByText('連線成功',{exact:true}).waitFor();
 await page.locator('#file').setInputFiles(process.argv[2]);await page.locator('#plan').check();await page.locator('#run').click();
 await page.locator('#wait').waitFor();assert(await page.locator('#run').isDisabled());
 await page.locator('#download').waitFor();const name=await page.locator('#download').getAttribute('download');
 assert(name.endsWith('_逐字稿.json'));await page.reload();assert.equal(await page.locator('#download').getAttribute('download'),name);
 console.log('375px 手機模擬，連線、送檔、等待、下載與回復通過');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
