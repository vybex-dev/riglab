const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const scenario = process.argv[2] || 'stairs';
  const ch = { stairs: {ground:'stairs',direction:'up',rise_cm:6,tread_cm:35,steps:6,speed_mps:0.6,note:'stairs'},
               mountain: {ground:'mountain',direction:'up',slope_deg:13,speed_mps:0.7,note:'mountain'} }[scenario];
  const c = Buffer.from(JSON.stringify(ch)).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  const browser = await chromium.launch({ args: ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, recordVideo: { dir: 'vid', size: { width: 1600, height: 900 } } });
  const T0 = Date.now(); const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:4173/challenge.html?c='+c);
  await page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  const box = await page.evaluate(() => { const r = document.getElementById('stage').getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height}; });
  fs.writeFileSync('box.json', JSON.stringify(box)); console.log('stage', JSON.stringify(box));
  // measure fps
  const fps = await page.evaluate(() => new Promise(res => { let n=0; const t=performance.now(); const f=()=>{ n++; if(performance.now()-t>2000) res(n/2); else requestAnimationFrame(f); }; requestAnimationFrame(f); }));
  console.log('fps', fps);
  await page.keyboard.press('Space');
  const t0 = Date.now(); console.log('runStart', (t0-T0)/1000);
  await page.waitForFunction(() => window.__app.runner.time > 2.2, null, { timeout: 60000 });
  await page.keyboard.press('s');
  console.log('shoveAt', (Date.now()-T0)/1000);
  await page.waitForFunction(() => window.__app.finishedAt !== null || window.__app.verdict, null, { timeout: 60000 });
  await page.waitForTimeout(1800);
  console.log('end', (Date.now()-T0)/1000);
  const st = await page.evaluate(() => ({t: window.__app.runner.time, v: window.__app.verdict, fin: window.__app.finishedAt, x: window.__app.body.data.qpos[0]}));
  console.log('state', JSON.stringify(st), 'wall', (Date.now()-t0)/1000);
  await page.screenshot({ path: 'rec_'+scenario+'.png' });
  await ctx.close(); await browser.close();
})();
