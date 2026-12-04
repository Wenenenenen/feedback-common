const {chromium}=require('playwright');
(async()=>{
  const b=await chromium.launch({headless:true,args:['--no-sandbox','--allow-file-access-from-files']});
  const pg=await b.newPage();
  const errs=[]; pg.on('pageerror',e=>errs.push(e.message));
  await pg.goto('file:///home/wendy/jianzhi/feedback-tasks/polarized-film-reel/index.html',{waitUntil:'load'});
  await pg.waitForFunction(()=>window.__POLARIZED_FILM__&&document.getElementById('stage-loading').hidden,{timeout:10000}).catch(()=>{});
  await pg.waitForTimeout(1500);
  const info=await pg.evaluate(()=>({
    dataset:document.getElementById('dataset-name').textContent,
    cards:document.querySelectorAll('.film-card').length,
    apiI:window.__POLARIZED_FILM__?window.__POLARIZED_FILM__.tracePixel(5,3).finalIntensity:null,
    loadingHidden:document.getElementById('stage-loading').hidden,
  }));
  console.log('FILEURL',JSON.stringify(info),'pageerrors:',errs);
  await b.close();process.exit(0);
})();
