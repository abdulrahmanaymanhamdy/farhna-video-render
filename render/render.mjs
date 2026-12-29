#!/usr/bin/env node
/**
 * فرحنا — مصدّر فيديو الدعوة (30 ثانية، 1080×1920، بالصوت)
 *
 * الاستخدام:
 *   node render.mjs --url https://farhna.../invitation/mohamed-reham --out /tmp/out.mp4
 *
 * يحتاج: كروم (CHROME_BIN أو google-chrome) + ffmpeg في الـPATH.
 * بيشتغل في كونتينر عادي، مفيش أي مكتبة npm.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };

const URL_IN = arg('url');
const OUT = arg('out', '/tmp/invitation.mp4');
const MAXMB = parseFloat(arg('max-mb', '20'));   // سقف حجم الملف (حد الرفع على الموقع 24 ميجا)
const SECONDS = Math.max(12, Math.min(90, parseFloat(arg('seconds', '30')) || 30));   // المدة المستهدفة
const FPS = parseInt(arg('fps', '30'), 10);
const W = parseInt(arg('width', '1080'), 10);
const H = parseInt(arg('height', '1920'), 10);
const CRF = arg('crf', '20');
const KEEP = argv.includes('--keep');
const CSSW = parseInt(arg('css-width', '390'), 10);   // عرض التخطيط بالموبايل
const DSF = W / CSSW;
const CSSH = Math.round(H / DSF);
const CHROME = process.env.CHROME_BIN || 'google-chrome';
const PORT = 9300 + Math.floor(Math.random() * 400);

if (!URL_IN) { console.error('محتاج --url'); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ out, err }) : reject(new Error(cmd + ' exited ' + code + '\n' + err.slice(-1500)))));
  });
}

function runRaw(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', () => { });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(cmd + ' exited ' + code))));
  });
}

/* ---------- CDP ---------- */
let ws, msgId = 0;
const pending = new Map();
const listeners = new Map();

function send(method, params = {}, sessionId) {
  const id = ++msgId;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  ws.send(JSON.stringify(payload));
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP timeout: ' + method)); } }, 60000);
  });
}
function on(method, fn) {
  if (!listeners.has(method)) listeners.set(method, []);
  listeners.get(method).push(fn);
}

async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
        ws.addEventListener('message', (e) => {
          const m = JSON.parse(e.data);
          if (m.id && pending.has(m.id)) {
            const { res, rej } = pending.get(m.id);
            pending.delete(m.id);
            m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
          } else if (m.method && listeners.has(m.method)) {
            for (const fn of listeners.get(m.method)) fn(m.params);
          }
        });
        return;
      }
    } catch (e) { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('مش قادر أوصل لكروم على بورت ' + PORT);
}

const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('page error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};

/* ---------- المشهد ---------- */
const CLEAN_CSS = `
#fhnNav,#mus,.ribbon,#fhnft,#ownft,#fhn-help,footer.foot,.foot{display:none!important}
.sec .in>*,.sec .in.rv.in>*{animation:none!important;opacity:1!important;transform:none!important;filter:none!important}
.sec .in{opacity:1!important}
html,body{scroll-behavior:auto!important}
html{scrollbar-width:none!important}
::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}
*{caret-color:transparent!important}
`;

const HELPERS = `
window.__fh = (function(){
  var reduce = false;
  function secs(){ return [].slice.call(document.querySelectorAll('section')).filter(function(s){ return s.getBoundingClientRect().height > 60 && !s.querySelector('input,textarea,select,#shr,#rsv,.rsvp'); }); }
  function topOf(el){ return el.getBoundingClientRect().top + (window.pageYOffset||0); }
  function ease(k){ return k < .5 ? 2*k*k : 1 - Math.pow(-2*k+2, 2)/2; }
  window.__fhScrollTo = function(y, dur){
    return new Promise(function(res){
      var y0 = window.pageYOffset || 0, t0 = performance.now();
      if (Math.abs(y - y0) < 2) { window.scrollTo(0, y); return res(true); }
      (function step(t){
        var k = Math.min(1, (t - t0) / dur);
        window.scrollTo(0, y0 + (y - y0) * ease(k));
        if (k < 1) requestAnimationFrame(step); else { window.scrollTo(0, y); res(true); }
      })(t0);
    });
  };
  window.__fhStep = function(y, ms){
    return new Promise(function(res){
      var y0 = window.pageYOffset || 0, steps = 8, i = 0;
      if (Math.abs(y - y0) < 2) { window.scrollTo(0, y); return res(true); }
      var iv = setInterval(function(){
        i++;
        var k = Math.min(1, i / steps);
        var e = k < .5 ? 2*k*k : 1 - Math.pow(-2*k+2, 2)/2;
        window.scrollTo(0, Math.round(y0 + (y - y0) * e));
        if (k >= 1) { clearInterval(iv); window.scrollTo(0, y); res(true); }
      }, Math.max(40, Math.round(ms / steps)));
    });
  };
  window.__fhInfo = function(){
    var ss = secs();
    return { bg: (function(){ try { return getComputedStyle(document.body).backgroundColor; } catch(e){ return ""; } })(), count: ss.length, skip: ss.map(function(s){ return !!s.querySelector("input,textarea,select,#shr,#rsv,.rsvp"); }), tops: ss.map(function(s){ return Math.round(topOf(s)); }), heights: ss.map(function(s){ return Math.round(s.getBoundingClientRect().height); }), vh: window.innerHeight, docH: document.documentElement.scrollHeight, env: !!document.getElementById('env'), music: (function(){ try { var p = JSON.parse(document.getElementById('inv-data').textContent); return { url: (p.d||{}).music_url || '', start: (p.d||{}).music_start || 0, end: (p.d||{}).music_end || 0 }; } catch(e){ return {}; } })() };
  };
  window.__fhStopTour = function(){
    try { window.dispatchEvent(new Event('touchstart', { bubbles: true })); } catch(e){}
    try { window.dispatchEvent(new Event('wheel', { bubbles: true })); } catch(e){}
  };
  return { ready: true };
})(); true;
`;

/* ---------- التسجيل ---------- */
async function main() {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fhvid-'));
  const framesDir = path.join(tmp, 'frames');
  await fsp.mkdir(framesDir, { recursive: true });

  const chromeArgs = [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
    `--window-size=${CSSW},${CSSH}`, `--remote-debugging-port=${PORT}`, 'about:blank',
  ];
  const chrome = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeErr = '';
  chrome.stderr.on('data', (d) => (chromeErr += d));

  try {
    await connect();
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: CSSW, height: CSSH, deviceScaleFactor: DSF, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });


    console.log('→ فتح الصفحة');
    // نلقط الغلاف المقفول الأول (ثانيتين في أول الفيديو)
    let coverJpg = null;
    let SEC_N = 0;
    try {
      await send('Page.navigate', { url: URL_IN });
      await sleep(900);
      await evaluate(`(function(){var s=document.createElement('style');s.id='fhvid-clean-cover';s.textContent=${JSON.stringify(CLEAN_CSS)};document.head.appendChild(s);return true;})()`);
      try { await evaluate('document.fonts.ready.then(function(){return true;})'); } catch (e) { }
      await sleep(1400);
      const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 95, captureBeyondViewport: false, clip: { x: 0, y: 0, width: CSSW, height: CSSH, scale: 1 } });
      const raw = path.join(tmp, 'cover-raw.jpg');
      fs.writeFileSync(raw, Buffer.from(shot.data, 'base64'));
      // لازم نفس مقاس فريمات التسجيل بالظبط وإلا concat بيتجاهله
      coverJpg = path.join(tmp, 'cover.jpg');
      await run('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-vf', `scale=${CSSW}:${CSSH}:flags=lanczos`, '-q:v', '2', coverJpg]);
      console.log('→ الغلاف اتلقط', CSSW + 'x' + CSSH);
      try { SEC_N = await evaluate("document.querySelectorAll('section').length"); } catch (e) { }
    } catch (e) { console.log('  (الغلاف مش اتلقط: ' + e.message.slice(0, 80) + ')'); }
    const COVER_SEC = coverJpg ? 2.0 : 0;
    const BODY = Math.max(10, SECONDS - COVER_SEC);
    // مدة العرض التلقائي: لازم يخلص العرض قبل آخر الفيديو بـ HOLD ثانية عشان آخر سكشن يثبت في الكادر
    const HOLD = 2.0;
    const nSec = SEC_N > 1 ? SEC_N : 6;
    const STEP_SCROLL = 0.75;   // زمن السكرول الناعم بين سكشنين
    const tourWall = Math.max(6, BODY - HOLD - 1.6);          // زمن العرض المطلوب
    const gapS = (tourWall * 1000 - (nSec - 1) * STEP_SCROLL * 1000) / (nSec - 1);
    const TOUR = Math.max(8, Math.min(120, Math.round((Math.max(900, gapS) * (nSec - 1) + 4300) / 1000)));
    console.log('→ سكشنز:', nSec, '| مدة العرض التلقائي:', TOUR + 'ث');
    const URL_TOUR = URL_IN + (URL_IN.indexOf('?') >= 0 ? '&' : '?') + 'tour=' + TOUR + '&clean=1&mute=1';
    console.log('→ وضع العرض التلقائي:', URL_TOUR);
    await send('Page.navigate', { url: URL_TOUR });
    await sleep(1500);

    // استنى السكشنز
    let info = null;
    for (let i = 0; i < 40; i++) {
      try { await evaluate(HELPERS); info = await evaluate('window.__fhInfo()'); } catch (e) { info = null; }
      if (info && info.count > 1) break;
      await sleep(250);
    }
    if (!info || info.count < 2) throw new Error('الصفحة مافهاش سكشنز (' + JSON.stringify(info) + ')');
    console.log('→ سكشنز:', info.count, '| طول الصفحة:', info.docH, '| أغنية:', info.music && info.music.url);

    // نضافة الواجهة
    await evaluate(`(function(){var s=document.createElement('style');s.id='fhvid-clean';s.textContent=${JSON.stringify(CLEAN_CSS)};document.head.appendChild(s);window.scrollTo(0,0);return true;})()`);
    await sleep(300);
    // نخلي سكشن تأكيد الحضور ثابت (بدون حقول إدخال) بدل ما نشيله
    await evaluate("(function(){[].slice.call(document.querySelectorAll('form.rsvp')).forEach(function(f){[].slice.call(f.querySelectorAll('input,textarea,button,.msg')).forEach(function(el){ if(el.type==='radio'){ el.disabled=true; return; } el.remove(); });}); window.scrollTo(0,0); return true;})()");
    await sleep(400);
    try { info = await evaluate('window.__fhInfo()'); } catch (e) { }
    if (info) console.log('→ سكشنز بعد التثبيت:', info.count);

    // تايم لاين: بيتحسب من محتوى الدعوة — كل السكشنز لحد آخر واحد
    const intro = 0.9;        // الستارة مقفولة
    const openAnim = 2.0;     // أنيميشن الفتح
    const hero = 2.6;         // الأسماء
    const tail = 1.8;         // وقفة أخيرة على آخر سكشن
    const n = info.count;
    const vh = info.vh || CSSH;
    const heights = info.heights || [];
    const skip = info.skip || [];
    const idx = [];
    for (let i = 0; i < n; i++) idx.push(i);   // كل السكشنز من الغلاف لآخر واحد
    const maxScroll = Math.max(0, (info.docH || 0) - vh);
    const clampY = (y) => Math.round(Math.max(0, Math.min(maxScroll, y)));
    const stops = [];
    for (const i of idx) {
      const top = info.tops[i];
      const h = heights[i] || 0;
      if (h <= vh) {
        // السكشن كامل في الكادر ومتوسّط
        stops.push({ y: clampY(top - (vh - h) / 2), hold: 0 });
      } else {
        // سكشن أطول من الشاشة: نلفّه على كادرات متراكبة، آخر واحد بيوري آخره
        const lastY = clampY(top + h - vh);
        for (let off = 0; ; off += Math.max(120, vh * 0.78)) {
          const y = clampY(top + off);
          stops.push({ y, hold: 0 });
          if (y >= lastY - 20) break;
        }
        if (Math.abs(stops[stops.length - 1].y - lastY) > 24) stops.push({ y: lastY, hold: 0 });
      }
    }

    // ميزانية الوقت: المدة المستهدفة تتوزّع على الوقفات
    const END_HOLD = 1.9;   // 1.5 ثبات على آخر كادر + 0.4 fade
    const PER = 4.2;   // زمن كل سكشن — المدة الكلية بتتحدد بعدد السكشنز
    const budget = PER;
    const TRANS = Math.min(0.9, budget * 0.28);
    const DWELL = Math.max(1.4, budget - TRANS);
    const per = TRANS + DWELL;
    for (const st of stops) st.hold = per;
    const plan = [];
    const SELF_TOUR = true;   // الصفحة بتعمل العرض التلقائي بنفسها
    let t = intro;
    plan.push({ at: t, what: 'open' });
    t += openAnim;
    plan.push({ at: t, what: 'hero' });
    t += hero;
    for (const st of stops) { plan.push({ at: t, what: 'scroll', y: st.y }); t += st.hold; }
    const TOTAL = SECONDS;   // المدة النهائية بالظبط: 2 ث غلاف + باقي العرض
    console.log('→ العرض المحسوب:', t.toFixed(2) + 'ث | المدة النهائية:', TOTAL.toFixed(2) + 'ث (منها ' + COVER_SEC + 'ث غلاف)');
    console.log('→ خطة:', ['open', 'hero'].concat(stops.map((x) => 'y' + x.y)).join(' → '));
    console.log('→ وقفات:', stops.length + 1, '| المدة المحسوبة:', TOTAL.toFixed(2) + 'ث');

    // ابدأ التسجيل
    const frames = [];
    let frameIdx = 0;
    on('Page.screencastFrame', async (p) => {
      const file = path.join(framesDir, 'f' + String(frameIdx).padStart(5, '0') + '.jpg');
      frameIdx++;
      try { fs.writeFileSync(file, Buffer.from(p.data, 'base64')); } catch (e) { }
      frames.push({ file, ts: p.metadata.timestamp });
      try { await send('Page.screencastFrameAck', { sessionId: p.sessionId }); } catch (e) { }
    });

    const t0 = Date.now();
    const waitUntil = async (ms) => { const d = ms - (Date.now() - t0); if (d > 0) await sleep(d); };

    await send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });

    for (const step of (SELF_TOUR ? [] : plan)) {
      await waitUntil(step.at * 1000);
      if (step.what === 'open') {
        await evaluate("(function(){var e=document.getElementById('env'); if(e) e.click(); return true;})()");
        await sleep(300);
        for (let k = 0; k < 20; k++) { await evaluate("window.__fhStopTour()"); await sleep(200); }
        // نفك قفل الصفحة لو لسه مقفولة، ونضمن إن السكرول مسموح
        await evaluate("(function(){ document.body.classList.remove('locked'); document.documentElement.style.overflow='auto'; document.body.style.overflow='auto'; document.documentElement.style.scrollBehavior='auto'; document.body.style.scrollBehavior='auto'; return true; })()");
      } else if (step.what === 'hero') {
        await evaluate("window.__fhScrollTo(0, 500)");
      } else {
        await evaluate("window.__fhStopTour()");
        const got = await evaluate(`window.__fhStep(${step.y}, ${Math.round(TRANS * 1000)}).then(function(){ return Math.round(window.pageYOffset); })`);
        if (Math.abs(got - step.y) > 8) console.log('  (تحذير: وقفة ' + step.y + ' وصلت ' + got + ')');
      }
    }
    await waitUntil(BODY * 1000);
    await send('Page.stopScreencast');
    await sleep(300);

    if (frames.length < 20) throw new Error('فريمات قليلة: ' + frames.length);
    console.log('→ فريمات:', frames.length);

    /* ---------- التركيب ---------- */
    // ملف concat بتوقيتات حقيقية
    const span = frames[frames.length - 1].ts - frames[0].ts;
    const unit = span > 1000 ? 1000 : 1;   // CDP بيبعت الثواني، بس بنتأكد
    const list = [];
    for (let i = 0; i < frames.length; i++) {
      const dur = i + 1 < frames.length ? (frames[i + 1].ts - frames[i].ts) / unit : 1 / FPS;
      list.push(`file '${frames[i].file}'`, `duration ${Math.max(0.004, dur).toFixed(4)}`);
    }
    // نكمّل لـ30 ثانية بالظبط لو آخر فريم جه قبل كده
    const covered = frames.reduce((a, f, i) => a + (i + 1 < frames.length ? Math.max(0.004, (frames[i + 1].ts - frames[i].ts) / unit) : 0), 0);
    const pad = Math.max(0, BODY - covered);
    if (pad > 0.01) {
      // نمدّ آخر فريم بالمدة الناقصة (آخر سكشن يقف ثابت في الكادر)
      const lastLine = list.length - 1;
      const lastDur = parseFloat(String(list[lastLine]).replace('duration ', '')) || 0.033;
      list[lastLine] = `duration ${(lastDur + pad).toFixed(4)}`;
    }
    list.push(`file '${frames[frames.length - 1].file}'`);
    if (coverJpg) { list.unshift(`file '${coverJpg}'`, `duration ${COVER_SEC.toFixed(3)}`); }
    const listFile = path.join(tmp, 'list.txt');
    fs.writeFileSync(listFile, list.join('\n'));

    // لون خلفية القالب للـfade
    let FADE_HEX = '0x000000';
    try {
      const buf = await runRaw('ffmpeg', ['-v', 'error', '-i', frames[frames.length - 1].file, '-vf', 'crop=iw:40:0:0,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      if (buf.length >= 3) {
        FADE_HEX = '0x' + [buf[0], buf[1], buf[2]].map(function(x){ return ('0' + x.toString(16)).slice(-2); }).join('');
      }
    } catch (e) { console.log('  (لون الفيد مش متاح)'); }
    console.log('→ fade color:', FADE_HEX);
    const silent = path.join(tmp, 'silent.mp4');
    console.log('→ ترميز الفيديو');
    await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-vf', `fps=${FPS},scale=${W}:${H}:flags=lanczos,format=yuv420p,fade=t=out:st=${Math.max(0, TOTAL - 0.4).toFixed(2)}:d=0.4:color=${FADE_HEX}`,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', CRF, '-pix_fmt', 'yuv420p',
      '-t', String(TOTAL), '-movflags', '+faststart', silent]);

    // الصوت
    let audioFile = null;
    const mu = info.music || {};
    if (mu.url) {
      const abs = mu.url.startsWith('http') ? mu.url : new URL(mu.url, URL_IN).toString();
      const raw = path.join(tmp, 'music.bin');
      try {
        const r = await fetch(abs);
        if (r.ok) {
          fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
          const ss = Number(mu.start) > 0 ? Number(mu.start) : 0;
          const audTmp = path.join(tmp, 'aud.m4a');
          const af = [];
          af.push(`afade=t=in:st=0:d=0.8`, `afade=t=out:st=${Math.max(0, TOTAL - 1.6)}:d=1.6`);
          const inArgs = [];
          if (ss > 0) inArgs.push('-ss', String(ss));
          // لو الأغنية أقصر من الفيديو: تتكرر عشان الصوت يغطي المدة كلها
          inArgs.push('-stream_loop', '-1', '-i', raw);
          await run('ffmpeg', ['-y', '-v', 'error', ...inArgs, '-map', '0:a:0', '-vn', '-af', af.join(','),
            '-t', String(TOTAL), '-ac', '2', '-ar', '44100', '-c:a', 'aac', '-b:a', '192k', audTmp]);
          if (fs.existsSync(audTmp) && fs.statSync(audTmp).size > 2000) audioFile = audTmp;
        }
      } catch (e) { console.log('  (الصوت مش متاح: ' + e.message.slice(0, 120) + ')'); }
    }

    console.log('→ التصدير النهائي');
    if (audioFile) {
      await run('ffmpeg', ['-y', '-i', silent, '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', OUT]);
    } else {
      await run('ffmpeg', ['-y', '-i', silent, '-c', 'copy', '-movflags', '+faststart', OUT]);
    }

    // لو الملف كبر عن السقف: إعادة ترميز ببت ريت محسوب عشان يفضل تحت حد الرفع
    let st = fs.statSync(OUT);
    const capBytes = MAXMB * 1024 * 1024;
    if (st.size > capBytes) {
      const kbps = Math.max(500, Math.floor((capBytes * 8 * 0.9) / TOTAL / 1000) - 200);
      console.log('→ الحجم ' + (st.size / 1048576).toFixed(1) + 'MB أكبر من السقف — إعادة ترميز على ' + kbps + 'kbps');
      const OUT2 = OUT.replace(/\.mp4$/, '') + '-small.mp4';
      const srcArgs = audioFile ? ['-i', silent, '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0'] : ['-i', silent];
      await run('ffmpeg', ['-y', ...srcArgs, '-c:v', 'libx264', '-preset', 'medium', '-b:v', kbps + 'k',
        '-maxrate', Math.round(kbps * 1.3) + 'k', '-bufsize', (kbps * 2) + 'k', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', OUT2]);
      await fsp.rename(OUT2, OUT);
      st = fs.statSync(OUT);
    }
    const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_name,width,height,r_frame_rate', '-of', 'json', OUT]);
    console.log('✔ تم:', OUT, (st.size / 1048576).toFixed(2) + 'MB');
    console.log(probe.out.trim());
    if (KEEP) console.log('  (الفريمات في ' + framesDir + ')');
    else await fsp.rm(tmp, { recursive: true, force: true });
  } finally {
    try { chrome.kill('SIGKILL'); } catch (e) { }
    if (chromeErr && chromeErr.includes('error')) console.log('chrome stderr:', chromeErr.slice(-400));
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('✖', e.message); process.exit(1); });
