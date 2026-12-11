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
const SECONDS = parseFloat(arg('seconds', '30'));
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
#fhnNav,#mus,.ribbon{display:none!important}
html{scrollbar-width:none!important}
::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}
*{caret-color:transparent!important}
`;

const HELPERS = `
window.__fh = (function(){
  var reduce = false;
  function secs(){ return [].slice.call(document.querySelectorAll('section')).filter(function(s){ return s.getBoundingClientRect().height > 60; }); }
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
  window.__fhInfo = function(){
    var ss = secs();
    return { count: ss.length, tops: ss.map(function(s){ return Math.round(topOf(s)); }), docH: document.documentElement.scrollHeight, env: !!document.getElementById('env'), music: (function(){ try { var p = JSON.parse(document.getElementById('inv-data').textContent); return { url: (p.d||{}).music_url || '', start: (p.d||{}).music_start || 0, end: (p.d||{}).music_end || 0 }; } catch(e){ return {}; } })() };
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
    await send('Page.navigate', { url: URL_IN });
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
    await sleep(400);

    // تايم لاين
    const intro = 1.1;                 // الستارة مقفولة
    const openAnim = 2.3;              // أنيميشن الفتح
    const hero = 3.6;                  // الأسماء
    const tail = 0.5;
    const n = info.count;
    const per = Math.min(4.2, Math.max(1.8, (SECONDS - intro - openAnim - hero - tail) / Math.max(1, n - 1)));
    const plan = [];
    let t = intro;
    plan.push({ at: t, what: 'open' });
    t += openAnim;
    plan.push({ at: t, what: 'hero', hold: hero });
    t += hero;
    for (let i = 1; i < n; i++) { plan.push({ at: t, what: 'section', i, hold: per }); t += per; }
    console.log('→ خطة:', plan.map((p) => p.what + (p.i !== undefined ? '#' + p.i : '')).join(' → '), '| لكل سكشن', per.toFixed(2) + 'ث');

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

    for (const step of plan) {
      await waitUntil(step.at * 1000);
      if (step.what === 'open') {
        await evaluate("(function(){var e=document.getElementById('env'); if(e) e.click(); return true;})()");
        await sleep(300);
        await evaluate("window.__fhStopTour()");   // نوقف العرض التلقائي بتاع الصفحة
      } else if (step.what === 'hero') {
        await evaluate("window.__fhScrollTo(0, 500)");
      } else if (step.what === 'section') {
        await evaluate(`window.__fhScrollTo(${info.tops[step.i]} - 6, 900)`);
      }
    }
    await waitUntil(SECONDS * 1000);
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
    const pad = Math.max(0, SECONDS - covered);
    if (pad > 0.01) list.push(`duration ${pad.toFixed(4)}`);
    list.push(`file '${frames[frames.length - 1].file}'`);
    const listFile = path.join(tmp, 'list.txt');
    fs.writeFileSync(listFile, list.join('\n'));

    const silent = path.join(tmp, 'silent.mp4');
    console.log('→ ترميز الفيديو');
    await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-vf', `fps=${FPS},scale=${W}:${H}:flags=lanczos,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', CRF, '-pix_fmt', 'yuv420p',
      '-t', String(SECONDS), '-movflags', '+faststart', silent]);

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
          if (ss > 0) af.push(`atrim=start=${ss}`);
          af.push(`afade=t=in:st=0:d=0.8`, `afade=t=out:st=${Math.max(0, SECONDS - 1.2)}:d=1.2`);
          await run('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-map', '0:a:0', '-vn', '-af', af.join(','),
            '-t', String(SECONDS), '-ac', '2', '-ar', '44100', '-c:a', 'aac', '-b:a', '192k', audTmp]);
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

    const st = fs.statSync(OUT);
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
