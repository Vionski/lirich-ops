/* ============================================================
   Lirich Resources — Waste Logistics CRM (local-first PWA)
   Plain vanilla JS, no framework. All persistence goes through
   the DB adapter below so localStorage can later be swapped for
   Supabase without touching any view code.
   ============================================================ */
'use strict';

/* bump alongside sw.js's CACHE string on every deploy — shown in Account so
   it's obvious at a glance whether a device is actually running the latest build */
/* 29 Nov 2026: APP_VERSION used to be a SECOND version string, set by hand, and it had drifted
   four builds behind APP_BUILD - the Account screen told anyone checking a phone it was running
   v84 while the phone held v97. There is now one build string, APP_BUILD, and the Account screen
   reads that. Keep it in step with sw.js's CACHE and index.html's ?v= on every deploy. */

/* ---------------- storage adapter ---------------- */
let STORAGE_FULL = false;
const DB = {
  KEY: 'lirich-ops-v1',
  load(){
    try{
      const s = JSON.parse(localStorage.getItem(this.KEY));
      if(s && s.bins && s.seq){ this.loadedSavedAt = Number(s._savedAt||0); return migrate(s); }
    }catch(e){}
    return null;
  },
  /* 21 Oct 2026 - THE OUTAGE. The saved state passed the browser's ~5 MB localStorage
     ceiling (2,047 trips and 2,310 jobs came to 5.15 MB against a 4.95 MB stored copy), so
     every setItem threw QuotaExceededError. save() had no catch, load() did - so the throw
     escaped into whatever called persist() and killed the handler BEFORE render() ran.
     setTab(), saveJob() and every other caller simply stopped responding, which is why the
     whole app read as "nothing is clickable" on every phone whose data had grown past the
     line. A failed local save must NEVER stop the interface: the app holds its state in
     memory and re-syncs from the database on load, so losing the offline copy is a
     degradation, not a stoppage. Says so once, out loud, rather than failing silently. */
  save(s){
    try{ s._savedAt = Date.now(); }catch(_){}
    try{ StateIDB.schedule(s); }catch(_){}
    try{ localStorage.setItem(this.KEY, JSON.stringify(s)); STORAGE_FULL=false; return true; }
    catch(e){
      /* v102: the IndexedDB copy (no 5 MB ceiling) still holds the work - only warn when that fails too */
      if(StateIDB.ok){ STORAGE_FULL = true; return true; }
      if(!STORAGE_FULL){
        STORAGE_FULL = true;
        try{ toast('\u26a0\ufe0f This phone is out of storage for the offline copy. The app still works and still saves to the database \u2014 tell the office.'); }catch(_){}
      }
      return false;
    }
  },
};

/* ---------------- v102 (Michelle 9 Dec 2026, "B"): second copy of the state in IndexedDB ----------------
   localStorage tops out near 5 MB and a failed save used to leave an OLD copy behind, which the next
   open then loaded. Every save now also goes to IndexedDB (no practical size limit), written a moment
   later in the background and immediately when the app is closed or hidden. On open the app starts
   from localStorage as before (fast), then checks IndexedDB and switches to it if it is newer -
   e.g. the localStorage save had failed. Nothing here talks to the server. */
const StateIDB = {
  NAME:'lirich-state', STORE:'kv', _db:null, ok:false, ready:false, _pending:null, _t:null,
  open(){
    if(this._db) return Promise.resolve(this._db);
    return new Promise((res, rej)=>{
      const rq = indexedDB.open(this.NAME, 1);
      rq.onupgradeneeded = ()=>rq.result.createObjectStore(this.STORE);
      rq.onsuccess = ()=>{ this._db = rq.result; res(this._db); };
      rq.onerror = ()=>rej(rq.error);
    });
  },
  get(){
    return this.open().then(db=>new Promise((res, rej)=>{
      const rq = db.transaction(this.STORE, 'readonly').objectStore(this.STORE).get('state');
      rq.onsuccess = ()=>res(rq.result || null); rq.onerror = ()=>rej(rq.error);
    }));
  },
  _write(s){
    return this.open().then(db=>new Promise((res, rej)=>{
      const tx = db.transaction(this.STORE, 'readwrite');
      tx.objectStore(this.STORE).put(s, 'state');
      tx.oncomplete = ()=>{ this.ok = true; res(true); };
      tx.onerror = ()=>{ this.ok = false; rej(tx.error); };
    }));
  },
  schedule(s){
    if(typeof indexedDB === 'undefined') return;
    this._pending = s;
    if(!this.ready) return;                      /* boot: wait until the newer-copy check is done */
    clearTimeout(this._t); this._t = setTimeout(()=>this.flush(), 800);
  },
  flush(){
    clearTimeout(this._t);
    const s = this._pending; this._pending = null;
    if(!s || !this.ready) return;
    try{ this._write(JSON.parse(JSON.stringify(s))).catch(()=>{}); }catch(e){ this.ok = false; }
  },
};
document.addEventListener('visibilitychange', ()=>{ if(document.hidden) StateIDB.flush(); });
window.addEventListener('pagehide', ()=>StateIDB.flush());

/* ---------------- photo database (IndexedDB) ----------------
   Full-resolution DO photos live here — IndexedDB holds far more
   than localStorage (GBs vs ~5MB). Records:
   {id, full, thumb, tripId, doNo, clientId, driverId, date, createdAt}
   Like DB above, this adapter can be swapped for Supabase Storage
   later without touching view code. */
const PhotoDB = {
  NAME:'lirich-photos', STORE:'photos', _db:null,
  open(){
    if(this._db) return Promise.resolve(this._db);
    return new Promise((res, rej)=>{
      const rq = indexedDB.open(this.NAME, 1);
      rq.onupgradeneeded = ()=>rq.result.createObjectStore(this.STORE, {keyPath:'id'});
      rq.onsuccess = ()=>{ this._db = rq.result; res(this._db); };
      rq.onerror = ()=>rej(rq.error);
    });
  },
  _tx(mode, fn){
    return this.open().then(db=>new Promise((res, rej)=>{
      const tx = db.transaction(this.STORE, mode);
      const out = fn(tx.objectStore(this.STORE));
      tx.oncomplete = ()=>res(out && 'result' in out ? out.result : undefined);
      tx.onerror = ()=>rej(tx.error);
    }));
  },
  put(rec){ return this._tx('readwrite', st=>st.put(rec)); },
  get(id){ return this._tx('readonly', st=>st.get(id)); },
  all(){ return this._tx('readonly', st=>st.getAll()); },
  del(id){ return this._tx('readwrite', st=>st.delete(id)); },
  clear(){ return this._tx('readwrite', st=>st.clear()); },
};

/* photo helpers: downscale camera photos before storing */
function loadImage(src){
  return new Promise((res, rej)=>{
    const im = new Image();
    im.onload = ()=>res(im); im.onerror = rej; im.src = src;
  });
}
async function shrinkImage(dataURL, maxPx, quality){
  const im = await loadImage(dataURL);
  const sc = Math.min(1, maxPx / Math.max(im.width, im.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(im.width*sc));
  cv.height = Math.max(1, Math.round(im.height*sc));
  cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', quality);
}
/* reads EXIF DateTimeOriginal (tag 0x9003, falls back to DateTime 0x0132) from a JPEG
   ArrayBuffer. Returns ms epoch (local time — EXIF carries no timezone) or null if the
   file isn't a JPEG or has no EXIF block (e.g. a screenshot, or some HEIC-origin photos).
   Lets a photo picked from the gallery carry its real capture time instead of upload time. */
function readExifDateMs(buf){
  try{
    const view = new DataView(buf);
    if(view.getUint16(0) !== 0xFFD8) return null; // not a JPEG
    let offset = 2;
    while(offset + 4 <= view.byteLength){
      const marker = view.getUint16(offset);
      if((marker & 0xFF00) !== 0xFF00) break;
      const segLen = view.getUint16(offset+2);
      if(marker === 0xFFE1){
        const segStart = offset+4;
        if(view.getUint32(segStart) !== 0x45786966 || view.getUint16(segStart+4) !== 0x0000) return null; // not "Exif\0\0"
        const tiffStart = segStart+6;
        const little = view.getUint16(tiffStart) === 0x4949;
        const getU16 = o => view.getUint16(o, little);
        const getU32 = o => view.getUint32(o, little);
        const readAscii = (o, len) => { let s=''; for(let i=0;i<len;i++){ const c=view.getUint8(o+i); if(c===0) break; s+=String.fromCharCode(c); } return s; };
        const readIFD = (ifdOffset) => {
          const count = getU16(ifdOffset);
          let exifIFDOffset = null, dateStr = null;
          for(let i=0;i<count;i++){
            const entry = ifdOffset+2+i*12;
            const tag = getU16(entry);
            if(tag === 0x8769) exifIFDOffset = getU32(entry+8);
            if(tag === 0x0132) dateStr = readAscii(tiffStart+getU32(entry+8), 19);
          }
          return {exifIFDOffset, dateStr};
        };
        const ifd0Offset = getU32(tiffStart+4);
        let {exifIFDOffset, dateStr} = readIFD(tiffStart+ifd0Offset);
        if(exifIFDOffset != null){
          const subBase = tiffStart+exifIFDOffset;
          const subCount = getU16(subBase);
          for(let i=0;i<subCount;i++){
            const entry = subBase+2+i*12;
            if(getU16(entry) === 0x9003){ dateStr = readAscii(tiffStart+getU32(entry+8), 19); break; }
          }
        }
        if(!dateStr) return null;
        const m = dateStr.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
        if(!m) return null;
        const dt = new Date(Number(m[1]), Number(m[2])-1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
        return isNaN(dt.getTime()) ? null : dt.getTime();
      }
      if(marker === 0xFFDA) break; // start of scan — no more APPn markers ahead
      offset += 2 + segLen;
    }
    return null;
  }catch(e){ return null; }
}

/* ---------------- fixed reference data ---------------- */
/* real current date (device-local, so Singapore stays Singapore after midnight UTC) */
/* Shown in the driver header so the running build is visible without dev tools.
   ⚠ KEEP IN STEP WITH sw.js CACHE on every deploy — that is the whole point of it. */
const APP_BUILD = 'v106';
const TODAY = (()=>{ const d = new Date();
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); })();

/* `truck` = the driver's CURRENT plate — used only to pre-fill the vehicle box on the job.
   `pin` is retained for drivers but is NO LONGER CHECKED (drivers sign in by tapping their
   name — they each open their own personal link). Only the operator account is PIN-gated.
   Kept here so driver PINs can be switched back on without re-deriving them from plates. */
const DRIVERS = [
  {id:1, code:'D1', name:'Sathish', truck:'XE6221D', pin:'6221', color:'#0f7a4d'},
  {id:2, code:'D2', name:'Karthik', truck:'XE5457Y', pin:'8496', color:'#2563c4'},
  {id:3, code:'D3', name:'Kumar',   truck:'XE4491D', pin:'5876', color:'#c4860a'},
  {id:4, code:'D4', name:'Liu',     truck:'XE8496P', pin:'7330', color:'#7a3fc4'},
  {id:5, code:'D5', name:'Yao Jun', truck:'XE7126P', pin:'9012', color:'#c4362f'},
  /* office test account — not a real driver. Grey avatar so it's obvious at a glance
     this isn't real fleet activity. */
  {id:6, code:'TD', name:'Test Driver', truck:'X1234Y', pin:'9999', color:'#6b7a72', test:true},
];
const BIN_SIZES = ['5ft','10ft','15ft','20ft','30ft'];
const SALES = ['Kevin', 'Patrick'];
/* customer job-request types — priced per customer in the "Customers" sheet (cols F-J) */
/* Compactor and 660L added 11 Aug 2026 (Michelle). They are priced per site like any
   other job type; picking one also pre-fills the matching bin type, and 660L alone
   asks how many bins, because one location can put out several 660L at once. */
/* 11 Nov 2026 (Michelle): 'Send without collect' - a bin is sent and nothing is collected on
   the same trip. Priced per site in Master data like any other job type, so a site only
   offers it once the office has given it a price there. */
const JOB_TYPES = ['Exchange','Collect','Delivery','Send without collect','Sell','Dump','Load','Compactor','660L'];
/* 11 Nov 2026 (Michelle): 'Delivery' is called 'Send with collect' on screen and on paper.
   The STORED value stays 'Delivery' - it is in 318 rate-card rows, in job orders and in every
   past collection, and collections are immutable. Only the displayed word changes. */
const JOB_LABEL = {'Delivery':'Send with collect'};
function jobTypeName(v){ return JOB_LABEL[v] || v || ''; }
/* Job types whose price is multiplied by a quantity. 660L counts BINS (one location can put
   out several at once); Dump counts TRIPS (Michelle, 28 Aug 2026 - a dump run is often several
   loads to the same place, and every trip must be paid, so one job line carries N trips at Z
   each rather than N duplicate job lines). Same proven mechanism, no new pay path. */
const QTY_JOB_TYPES = ['660L','Dump'];             /* job types priced per unit (bins / trips) */
const JOBTYPE_BIN = {Compactor:'Compactor', '660L':'660L'};  /* auto-filled bin type */

/* Photo sections + which photo stamps which time, per job type.
   Lirich convention: Bin IN = the bin is IN at the client premises (empty, just dropped off),
   Bin OUT = the bin is OUT — leaving the client premises (full, being taken away).
   Times come ONLY from the photo capture on the phone — the driver never types a time. */
const JOB_FLOW = {
  Exchange: { photos:[
      {k:'in',  label:'📷 BIN IN — empty bin dropped at site', hint:'optional · sets Time Start', req:false},
      {k:'out', label:'📷 BIN OUT — full bin picked up', hint:'optional · sets Time End', req:false},
      {k:'do',  label:'📷 DO / PSA', hint:'optional', req:false}],
    bins:['in','out'], start:'in', end:'out' },
  Collect:  { photos:[
      {k:'out', label:'📷 BIN OUT — full bin collected', hint:'optional · sets Time Collect', req:false},
      {k:'do', label:'📷 DO', hint:'optional', req:false}],
    bins:['out'], mark:'out', markLabel:'Time Collect' },
  Delivery: { photos:[
      {k:'in', label:'📷 BIN IN — empty bin delivered', hint:'optional · sets Time Delivered', req:false},
      {k:'do',  label:'📷 DO', hint:'optional', req:false}],
    bins:['in'], mark:'in', markLabel:'Time Delivered' },
  Sell:     { photos:[
      {k:'bin', label:'📷 BIN ON SITE', hint:'sets Time Finish', req:true}],
    bins:[], fixed:true, noDO:true },
  Dump:     { photos:[
      {k:'bin', label:'📷 BIN ON SITE', hint:'sets Time Finish', req:true}],
    bins:[], fixed:true, noDO:true },
  'Send without collect': { photos:[
      {k:'in', label:'\ud83d\udcf7 BIN IN \u2014 bin sent, nothing collected', hint:'optional \u00b7 sets Time Delivered', req:false},
      {k:'do', label:'\ud83d\udcf7 DO', hint:'optional', req:false}],
    bins:['in'], mark:'in', markLabel:'Time Delivered' },
  /* 22 Nov 2026 (Michelle): Compactor had no flow of its own, so it fell back to Exchange and
     showed TWO bin boxes - all six compactor trips in 30 days wrote the same number into both.
     A compactor is serviced in place: there is no bin to hand over, so there is no bin box. */
  Compactor:{ photos:[
      {k:'out', label:'\ud83d\udcf7 COMPACTOR \u2014 serviced', hint:'optional \u00b7 sets Time Collect', req:false},
      {k:'do', label:'\ud83d\udcf7 DO', hint:'optional', req:false}],
    bins:[], mark:'out', markLabel:'Time Collect' },
  Load:     { photos:[
      {k:'in',  label:'📷 BIN IN — empty bin dropped for loading', hint:'optional · sets Time Start', req:false},
      {k:'out', label:'📷 BIN OUT — same bin picked up loaded', hint:'optional · sets Time End', req:false},
      {k:'do',  label:'📷 DO / PSA', hint:'optional', req:false}],
    bins:['in','out'], start:'in', end:'out' },
  /* v106 17 Dec 2026 (Michelle): vessel garbage jobs for Evolve / Alfaship / Valueship. The garbage
     certificate needs Time In and Time Out, and the port papers often carry neither. Two photos
     give them - the same photo-time rule as Exchange: ARRIVED sets Time In, FINISHED sets Time Out. */
  Vessel:   { photos:[
      {k:'in',  label:'\ud83d\udcf7 ARRIVED AT QUAY \u2014 photo of the vessel / lighter', hint:'sets Time In', req:false},
      {k:'out', label:'\ud83d\udcf7 FINISHED \u2014 loaded bin, before you leave the quay', hint:'sets Time Out', req:false},
      {k:'do',  label:'\ud83d\udcf7 PAPERS \u2014 cargo declaration, job order, landing note', hint:'one photo each', req:false}],
    bins:['out'], start:'in', end:'out', vessel:true },
};
/* weighbridge photos are NOT part of phase 1 — the yard is a different location from the client
   site, so weight is always captured later via the ⚖️ Add weight step (openWeighForm/saveWeigh). */
const VESSEL_CERT_CLIENTS = /evolve\s*automation|alfaship|value\s*ship|value\s*maritime/i;
function isVesselCertJob(job){
  if(!job) return false;
  try{ const c = clientForJob(job); return !!(c && VESSEL_CERT_CLIENTS.test(String(c.name||''))); }catch(e){ return false; }
}
function jobFlow(job){
  if(isVesselCertJob(job)) return JOB_FLOW.Vessel;            /* v106 */
  return (job && JOB_FLOW[job.jobType]) || JOB_FLOW.Exchange;
}
/* waste types the driver ticks on a land DO (mirrors the paper SEF; multi-select + Others free-text) */
const WASTE_TYPES = ['General Waste','Wood Waste','Plastic Waste','Metal Waste','Mixed Waste','Food Waste'];
/* v100 8 Dec 2026 (Michelle / Zion): the tick list was a fixed six, so a job the office set as
   "Oily Rags" (DO 50502, 50349) showed nothing ticked and drivers ticked General Waste. The list is
   now the office's own waste list (ref_lists, same as the dropdowns) plus the six, plus whatever the
   job itself says - and the job's waste type comes pre-ticked. Exact name first, first word only
   for the old "General" style values. */
function wasteChecksHTML(prefix, selected, otherText){
  const norm = x => String(x||'').trim().toLowerCase();
  const seen = new Set(); const list = [];
  const add = w => { w = String(w||'').trim(); if(!w || /^others?\b/i.test(w) || seen.has(norm(w))) return; seen.add(norm(w)); list.push(w); };
  [...WASTE_TYPES, ...wasteOptions()].forEach(add);
  const ticked = new Set();
  (selected||[]).forEach(raw=>{
    const v = String(raw||'').trim(); if(!v) return;
    let hit = list.find(x=>norm(x)===norm(v));
    if(!hit && !/\s/.test(v)) hit = list.find(x=>norm(x).split(' ')[0]===norm(v));   /* old one-word values, e.g. "General" */
    if(!hit){ add(v); hit = v; }                                                        /* the job's own type, e.g. "Oily Rags" */
    ticked.add(norm(hit));
  });
  const isSel = w => ticked.has(norm(w));
  return `<div id="${prefix}-waste">
    ${list.map(w=>`<label class="checkline"><input type="checkbox" value="${esc(w)}" ${isSel(w)?'checked':''}> ${esc(w)}</label>`).join('')}
    <label class="checkline"><input type="checkbox" id="${prefix}-waste-other-cb" value="__other__" onchange="toggleWasteOther('${prefix}')" ${otherText?'checked':''}> Others</label>
    <input type="text" id="${prefix}-waste-other" placeholder="Specify other waste" value="${esc(otherText||'')}" style="display:${otherText?'block':'none'}; margin-top:6px">
  </div>`;
}
function toggleWasteOther(prefix){
  const cb=$('#'+prefix+'-waste-other-cb'), tx=$('#'+prefix+'-waste-other');
  if(cb&&tx){ tx.style.display=cb.checked?'block':'none'; if(!cb.checked) tx.value=''; }
}
function readWasteChecks(prefix){
  const box=$('#'+prefix+'-waste'); if(!box) return null;
  const types=$$('#'+prefix+'-waste input[type=checkbox]:checked').map(i=>i.value).filter(v=>v && v!=='__other__');
  const ocb=$('#'+prefix+'-waste-other-cb');
  const other=(ocb && ocb.checked) ? ((($('#'+prefix+'-waste-other')||{}).value)||'').trim() : '';
  const display=[...types, other?('Others: '+other):''].filter(Boolean).join('; ');
  return {types, other, display};
}
/* vessel SEF waste-volume categories (Cat A–F m³) — driver types them from the green vessel DO */
function vesselFieldsHTML(prefix, v){
  v = v || {};
  return `<div class="grid2">
      <div><label class="f">VESSEL NAME</label><input type="text" id="${prefix}-name" value="${esc(v.name||'')}" placeholder="e.g. KOTA SETIA"></div>
      <div><label class="f">VOYAGE NO.</label><input type="text" id="${prefix}-voy" value="${esc(v.voyage||'')}" placeholder="e.g. 0415E"></div>
    </div>
    <div class="grid2">
      <div><label class="f">LOCATION</label><input type="text" id="${prefix}-loc" value="${esc(v.location||'')}" placeholder="e.g. B05"></div>
      <div></div>
    </div>
    <label class="f">WASTE VOLUMES (m³) <span style="font-weight:600">(type from the SEF; leave blank if none)</span></label>
    <div class="grid3">${VESSEL_CATS.filter(c=>c.k!=='oth').map(c=>`
      <div><label class="f" style="margin-top:2px">${esc(c.label)}</label>
        <input type="number" step="0.01" min="0" id="${prefix}-${c.k}" value="${v[c.k]!=null&&v[c.k]!==0?v[c.k]:''}" oninput="vesselTotal('${prefix}')"></div>`).join('')}</div>
    <label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-weight:600">
      <input type="checkbox" id="${prefix}-othcb" ${(v.oth||v.othDesc)?'checked':''} onchange="othToggle('${prefix}')" style="width:20px;height:20px">
      <span>OTHERS — anything written in the Remarks column</span>
    </label>
    <div id="${prefix}-othwrap" style="display:${(v.oth||v.othDesc)?'block':'none'};margin-top:6px">
      <div class="grid2">
        <div><label class="f">WHAT WAS IT?</label>
          <input type="text" id="${prefix}-othdesc" value="${esc(v.othDesc||'')}" placeholder="e.g. e-waste, oily rags, paint tins"></div>
        <div><label class="f">VOLUME (m³)</label>
          <input type="number" step="0.01" min="0" id="${prefix}-oth" value="${v.oth!=null&&v.oth!==0?v.oth:''}" oninput="vesselTotal('${prefix}')"></div>
      </div>
    </div>
    <div class="muted" style="margin-top:4px">Total: <b id="${prefix}-total">${v.total||0}</b> m³</div>`;
}
/* "Others" mirrors the Remarks column on the paper DO: tick it, then write what it
   was and how much. Unticking clears both so a stray value can never be submitted. */
function othToggle(prefix){
  const cb=$('#'+prefix+'-othcb'), wrap=$('#'+prefix+'-othwrap');
  if(!cb || !wrap) return;
  wrap.style.display = cb.checked ? 'block' : 'none';
  if(!cb.checked){
    const d=$('#'+prefix+'-othdesc'), n=$('#'+prefix+'-oth');
    if(d) d.value=''; if(n) n.value='';
  } else { const d=$('#'+prefix+'-othdesc'); if(d) d.focus(); }
  vesselTotal(prefix);
}
function vesselTotal(prefix){
  let t=0; VESSEL_CATS.forEach(c=>{ t += Number(($('#'+prefix+'-'+c.k)||{}).value)||0; });
  const el=$('#'+prefix+'-total'); if(el) el.textContent = Math.round(t*100)/100;
}
function readVesselFields(prefix){
  if(!$('#'+prefix+'-name') && !$('#'+prefix+'-a')) return null;
  const v = {name:((($('#'+prefix+'-name')||{}).value)||'').trim(), voyage:((($('#'+prefix+'-voy')||{}).value)||'').trim().toUpperCase(), location:((($('#'+prefix+'-loc')||{}).value)||'').trim()};
  let tot=0; VESSEL_CATS.forEach(c=>{ const n=Number(($('#'+prefix+'-'+c.k)||{}).value)||0; v[c.k]=n; tot+=n; });
  const ocb=$('#'+prefix+'-othcb');
  if(ocb && !ocb.checked){ tot -= (v.oth||0); v.oth=0; v.othDesc=''; }
  else { v.othDesc = ((($('#'+prefix+'-othdesc')||{}).value)||'').trim(); }
  v.total = Math.round(tot*100)/100;
  return v;
}

/* ---------------- signature capture (finger/stylus on the driver's phone) ---------------- */
function signaturePadHTML(prefix, name, position){
  return `<div class="grid2">
      <div><label class="f">CLIENT / DUTY OFFICER NAME</label><input type="text" id="${prefix}-sig-name" value="${esc(name||'')}" placeholder="Name"></div>
      <div><label class="f">POSITION</label><input type="text" id="${prefix}-sig-pos" value="${esc(position||'')}" placeholder="e.g. Site Supervisor"></div>
    </div>
    <div class="sigwrap">
      <canvas id="${prefix}-sig-pad" class="sigpad" width="600" height="220"></canvas>
      <div class="sigwrap-hint" id="${prefix}-sig-hint">Sign here</div>
    </div>
    <div class="row" style="margin-top:6px"><button type="button" class="btn ghost slim" onclick="sigPadClear('${prefix}')">🗑️ Clear signature</button></div>`;
}
function sigPadInit(prefix){
  const cv = $('#'+prefix+'-sig-pad'); if(!cv || cv._sigInit) return;
  cv._sigInit = true;
  const ctx = cv.getContext('2d');
  ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0b2540';
  let drawing = false, last = null;
  const rect = () => cv.getBoundingClientRect();
  const scale = () => ({sx: cv.width/rect().width, sy: cv.height/rect().height});
  const pos = e=>{ const r=rect(), s=scale(); const p=(e.touches?e.touches[0]:e);
    return {x:(p.clientX-r.left)*s.sx, y:(p.clientY-r.top)*s.sy}; };
  const hint = $('#'+prefix+'-sig-hint');
  const start = e=>{ e.preventDefault(); drawing=true; last=pos(e); if(hint) hint.style.display='none'; };
  const move = e=>{ if(!drawing) return; e.preventDefault(); const p=pos(e);
    ctx.beginPath(); ctx.moveTo(last.x,last.y); ctx.lineTo(p.x,p.y); ctx.stroke(); last=p; cv._hasInk=true; };
  const end = ()=>{ drawing=false; };
  cv.addEventListener('mousedown', start); cv.addEventListener('mousemove', move); window.addEventListener('mouseup', end);
  cv.addEventListener('touchstart', start, {passive:false}); cv.addEventListener('touchmove', move, {passive:false}); cv.addEventListener('touchend', end);
}
function sigPadClear(prefix){
  const cv = $('#'+prefix+'-sig-pad'); if(!cv) return;
  cv.getContext('2d').clearRect(0,0,cv.width,cv.height); cv._hasInk = false;
  const hint = $('#'+prefix+'-sig-hint'); if(hint) hint.style.display='block';
  draftSaveSoon();
}
/* {name, position, dataUrl} or null if nothing was signed */
function readSignature(prefix){
  const cv = $('#'+prefix+'-sig-pad'); if(!cv) return null;
  const name = ((($('#'+prefix+'-sig-name')||{}).value)||'').trim();
  const position = ((($('#'+prefix+'-sig-pos')||{}).value)||'').trim();
  if(!cv._hasInk) return (name || position) ? {name, position, dataUrl:''} : null;
  return {name, position, dataUrl: cv.toDataURL('image/png')};
}
/* driver's own most-recently-used vehicle plate — remembered so they don't retype it every job */
/* the vehicle box on a job starts filled in: whatever they drove last, else the truck
   they're assigned to. Either way it stays editable — drivers do swap trucks. */
function lastVehicleForDriver(driverId){
  const mine = S.trips.filter(t=>t.driverId===driverId && t.vehicleNo).sort((a,b)=>b.id-a.id);
  if(mine.length) return mine[0].vehicleNo;
  const d = driver(driverId);
  return d ? (d.truck||'') : '';
}
/* ---- photo date/time stamps -------------------------------------------------
   A photo picked from the gallery carries its real EXIF capture time, so a shot from
   another day keeps that day's clock. Showing only HH:MM hid that completely — an old
   photo read as a perfectly normal time. These helpers surface the DATE and mark any
   photo whose day doesn't match the job's, on the phone and in the Sheet. */
const MONTHS_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function ymdOf(ms){
  const d = new Date(Number(ms));
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
function fmtStamp(ms){ /* "17 Jul, 10:32 AM" */
  if(!ms) return '—';
  const d = new Date(Number(ms));
  return d.getDate()+' '+MONTHS_ABBR[d.getMonth()]+', '+fmtTime12(msToHM(ms));
}
/* the date this form's job is for — the yardstick every photo is measured against */
function formJobDate(){
  const el = $('#tf-job');
  const job = (el && el.value) ? S.jobs.find(j=>j.id===Number(el.value)) : null;
  return job ? job.date : TODAY;
}
function tsOffDay(ms){ return !!(ms && ymdOf(ms) !== formJobDate()); }
/* earliest capture time (ms) among the tripPhotos of a given kind */
function firstTs(kind){ const ts = tripPhotos.filter(p=>p.kind===kind && p.ts).map(p=>p.ts); return ts.length ? Math.min.apply(null, ts) : 0; }
function msToHM(ms){ if(!ms) return ''; const d = new Date(ms); return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0'); }

/* Central database — Supabase Edge Function (replaces the Apps Script bridge,
   same protocol). The SSOT is Postgres; every trip also lands in `collections`. */
const SHEET_URL_DEFAULT = 'https://zjtvrlbyfeirnrlqgefo.supabase.co/functions/v1/sync';
const DEVICE_KEY = '3c55a26e60493d32504ab0a5d1cf898922396f399e27e2e8';
/* superseded deployments — devices still pointing at these are auto-migrated
   (incl. every old Apps Script URL: script.google.com matches AKfycb…) */
const OLD_SHEET_URLS = ['AKfycb', 'AKfycbztseCf6yQaEa0bFlp3omnGfSk', 'AKfycbzqzzB4f4XmggtBgMi8XUoAq50', 'AKfycbw1a06s2CctmeUR6CtMzN5Zrm0', 'AKfycbxHk9mHMUCM_MoYAcVW1R1HP'];
/* helper — GET endpoints with the device key attached */
function dbGet(qs){ return (S.settings && S.settings.sheetUrl) + qs + '&key=' + DEVICE_KEY; }

/* user accounts — driver PIN = the 4 numbers in their vehicle plate (e.g. XE5876P → 5876) */
function truckPin(plate){ const m = String(plate||'').match(/\d{3,}/); return m ? m[0].slice(0,4) : '1111'; }
const USERS = [
  {id:'op', role:'operator', name:'Office / Operator', pin:'1234', color:'#0A1B4D'},
  ...DRIVERS.map(d=>({id:'d'+d.id, role:'driver', driverId:d.id, name:d.name, pin:d.pin||truckPin(d.truck), color:d.color})),
];

/* ---- Driver's Trip Incentive (effective 01 May 2026) ---- */
const TRIP_TYPES = [
  {id:'send',    label:'Send Bin — Island Wide',            base:8,    note:'Empty truck return = full trip by distance'},
  {id:'col_s',   label:'Collect / Exchange — Short',        base:8},
  {id:'col_m',   label:'Collect / Exchange — Middle',       base:13},
  {id:'col_l',   label:'Collect / Exchange — Long',         base:18},
  {id:'dump',    label:'Dump & Return',                     base:23},
  {id:'nea_wk',  label:'NEA Rubbish (Yard→NEA) Mon–Sat',    perKm:1.5, note:'$1.50 × distance (km)'},
  {id:'nea_sun', label:'NEA Rubbish — Sun & PH',            base:13},
  {id:'wood',    label:'Wood Waste (Beejoo/Kimhock)',       base:18,   note:'$13 + $5'},
  {id:'recycle', label:'Sell Recycle (by distance)',        base:18},
  {id:'psa',     label:'PSA Vessel',                        base:20,   note:'+$5 Sun/PH (tick surcharge)'},
  {id:'stgul',   label:'ST Gul / ST Benoi Vessel',          base:30,   note:'+$5 Sun/PH (tick surcharge)'},
  {id:'vessel',  label:'Vessel Visit (other)',              base:19.5, note:'incl. base waiting time'},
  /* 26 Nov 2026 (Qris, via Michelle): "sell recycle have trips fees de, only collect or send bin
     to repair no trips fees." Selling recycle already had its rate above. Moving one of our own
     bins, or running one to the workshop, had no trip type at all - the driver could only pick a
     PAID type (Send Bin, or Collect/Exchange), so an internal move was indistinguishable from a
     customer job and was claimed at $8-$18. These two record the trip, so the bin's location still
     updates, and pay nothing. */
  {id:'binmove',   label:'Bin move - our own bin, no customer', base:0, note:'No trip fee'},
  {id:'binrepair', label:'Bin to or from repair',               base:0, note:'No trip fee'},
  {id:'add',     label:'Additional / Missed Trip',          base:8},
];
const SURCHARGES = [
  {id:'after7',   label:'After 7pm (customer request)', amt:8},
  {id:'after7v',  label:'After 7pm (Vessel)',           amt:5},
  {id:'midnight', label:'After Midnight',               amt:5},
  {id:'penjuru',  label:'Penjuru Terminal / MSW',       amt:10},
  {id:'spot',     label:'On-the-spot loading',          amt:8},
  {id:'wait2',    label:'Vessel wait > 2 hrs',          amt:10},
  {id:'wait4',    label:'Vessel wait > 4 hrs',          amt:20},
  {id:'sunph',    label:'Sunday / Public Holiday',      amt:5},
];
const VESSEL_CATS = [
  {k:'a', label:'A · Plastics'},
  {k:'b', label:'B · Food waste'},
  {k:'c', label:'C · Domestic waste'},
  {k:'d', label:'D · Cooking oil'},
  {k:'e', label:'E · Incinerator ashes'},
  {k:'f', label:'F · Operational waste'},
  /* extra streams that used to be written in the DO Remarks column and were
     invisible in every total — captured properly since 8 Aug 2026 (Michelle). */
  {k:'i',    label:'I · E-waste'},
  {k:'rags', label:'Oily rags'},
  {k:'med',  label:'Expired medicine'},
  {k:'oth',  label:'Others'},
];

/* ---------------- pricing engine ---------------- */
/* Non-customer jobs (21 Nov 2026, lady boss / Sheryl): no trip fee for repair-bin trips (waste starts with
   "Repair") dated 1 Nov 2026 onward. Mirrors jcNoPay in the operator console. */
function tripNoPay(trip){ return String(trip.date||'') >= '2026-11-01' && /^\s*repair/i.test(String(trip.waste||'')); }
function tripPay(trip){
  if(tripNoPay(trip)) return 0;
  let p;
  if(trip.price != null && trip.price !== ''){
    /* new model: the operator's chosen job type sets the price (customer charge) */
    p = Number(trip.price)||0;
  }else{
    /* legacy: trip incentive rate sheet */
    const ty = TRIP_TYPES.find(t=>t.id===trip.typeId);
    p = ty ? (ty.perKm ? ty.perKm*(Number(trip.distance)||0) : ty.base) : 0;
  }
  (trip.surcharges||[]).forEach(id=>{
    const sc = SURCHARGES.find(s=>s.id===id);
    if(sc) p += sc.amt;
  });
  p += Number(trip.otherFeeAmount)||0;
  return Math.round(p*100)/100;
}
/* v84 (20 Nov 2026, Michelle): the DRIVER ticks extra charges on the e-DO screen. A driver tick is a
   CLAIM - kept in trip.surchargeClaims / trip.otherClaim and NOT paid until the office approves it in
   the operator console (Job card). Office-set surcharges show ticked and locked. */
function surClaimHTML(job, draft){
  const locked = [...new Set([...((job && job.surcharges) || []), ...((draft && draft.surcharges) || [])])];
  const claimed = (draft && draft.surchargeClaims) || [];
  const oc = (draft && draft.otherClaim) || null;
  const rej = ((draft && draft.claimLog) || []).filter(x => x && x.approve === false).map(x => x.claim);
  return `<div class="edo-claims" id="tf-claims" style="margin:12px 0">
    <label class="f">EXTRA CHARGES <span style="font-weight:600">(tick what applied on this job — the office approves before it is paid)</span></label>
    ${SURCHARGES.map(sc => { const isOff = locked.includes(sc.id); const r = !isOff && rej.includes('sur:' + sc.id);
      return `<label class="checkline"><input type="checkbox" data-sid="${sc.id}" ${isOff || claimed.includes(sc.id) ? 'checked' : ''} ${isOff ? 'disabled' : ''}> ${esc(sc.label)}
        <span class="amt">+${money(sc.amt)}</span>${isOff ? ' <span class="muted">· set by office</span>' : (r ? ' <span class="muted">· not approved before</span>' : (claimed.includes(sc.id) ? ' <span class="muted">· waiting for office</span>' : ''))}</label>`; }).join('')}
    <label class="checkline"><input type="checkbox" id="tfc-oth" onchange="(function(cb){var f=document.getElementById('tfc-oth-f');if(f)f.style.display=cb.checked?'':'none';})(this)" ${oc ? 'checked' : ''}> Others${oc ? ' <span class="muted">· waiting for office</span>' : ''}</label>
    <div id="tfc-oth-f" class="grid2" style="${oc ? '' : 'display:none;'}margin:4px 0 8px">
      <div><label class="f">REASON</label><input id="tfc-oth-r" maxlength="120" placeholder="What was the extra work?" value="${esc(oc ? oc.reason || '' : '')}"></div>
      <div><label class="f">AMOUNT ($)</label><input id="tfc-oth-a" type="number" min="0.01" step="0.01" placeholder="0.00" value="${oc && Number(oc.amount) > 0 ? Number(oc.amount) : ''}"></div>
    </div>
  </div>`;
}
function readSurClaims(locked){
  const box = $('#tf-claims'); if(!box) return {claims: [], other: null};
  const claims = $$('#tf-claims input[data-sid]:checked').filter(i => !i.disabled).map(i => i.dataset.sid).filter(id => !(locked || []).includes(id));
  let other = null;
  const ocb = $('#tfc-oth');
  if(ocb && ocb.checked){
    const reason = (($('#tfc-oth-r') || {}).value || '').trim(), amount = Number((($('#tfc-oth-a') || {}).value) || '');
    if(!reason) return {error: '⚠️ Add a reason for the Others charge'};
    if(!Number.isFinite(amount) || amount <= 0) return {error: '⚠️ Enter an Others amount greater than $0'};
    if(amount > 500) return {error: '⚠️ Others amount looks too high — check it with the office'};
    other = {reason: reason.slice(0, 120), amount: Math.round(amount * 100) / 100, at: Date.now()};
  }
  return {claims, other};
}
function surchargeSummary(record){
  const labels = (record.surcharges||[]).map(id=>SURCHARGES.find(s=>s.id===id)?.label).filter(Boolean);
  const otherAmount = Number(record.otherFeeAmount)||0;
  if(otherAmount>0) labels.push(`${String(record.otherFeeReason||'Others').trim()} (+${money(otherAmount)})`);
  return labels.join('; ');
}
/* job-request types this SITE is priced for (from the Customers sheet) — pricing is per
   site, not per client, since the same company can have different addresses on different
   rates (falls back to the client-level price only for legacy/addressless entries). */
function jobTypeOptions(clientId, siteIdx, selected){
  const c = client(clientId);
  const site = c && c.sites && c.sites[siteIdx];
  const prices = (site && site.prices) || (c && c.prices) || {};
  /* A Lirich job means "come to our own yard, collect the rubbish and dump it".
     There is nobody to charge for the pickup, so the site price is not used at all —
     the DUMPING LOCATION sets the rate (Michelle, 11 Aug 2026). Every job type stays
     available so the operator can still describe the work. */
  if(isLirichClient(clientId)){
    return JOB_TYPES.map(jt=>`<option value="${jt}" data-price="0" ${jt===selected?'selected':''}>${jobTypeName(jt)} — set by dumping location</option>`).join('');
  }
  const avail = JOB_TYPES.filter(jt => prices[jt] != null);
  if(!avail.length) return '<option value="">— no price set for this site —</option>';
  return avail.map(jt=>`<option value="${jt}" data-price="${prices[jt]}" ${jt===selected?'selected':''}>${jobTypeName(jt)} — ${money(prices[jt])}${QTY_JOB_TYPES.includes(jt)?(jt==='Dump'?' per trip':' each'):''}</option>`).join('');
}
/* ---- Lirich-own jobs are priced by where the load goes, not where it came from ---- */
function isLirichClient(clientId){
  const c = client(clientId);
  return !!c && /^lirich\b/i.test(String(c.name||'').trim());
}
/* A disposal facility is a DESTINATION, never a customer (Michelle, 7 Sep 2026).
   They have to stay in S.clients because that is where their Dump rates live - see
   disposalSites()/dumpRate() below, which price a Lirich yard run off the place it goes
   to. So they are filtered out of the CUSTOMER picker rather than removed. */
function isFacilityClient(c){ return /^disposal facilities$/i.test(String((c&&c.name)||'').trim()); }
function pickableClients(){ return (S.clients||[]).filter(c=>!isFacilityClient(c)); }
/* the disposal facilities are ordinary priced sites; their "Dump" price is the rate
   for a run to that place. Kept as data so Sheryl can change a rate without a release. */
function disposalSites(){
  const c = (S.clients||[]).find(x=>/^disposal facilities$/i.test(String(x.name||'').trim()));
  return (c && c.sites) || [];
}
function dumpRate(dumpTo){
  if(!dumpTo) return 0;
  const key = String(dumpTo).trim().toLowerCase();
  const s = disposalSites().find(x=>String(x.addr||'').trim().toLowerCase()===key);
  return s ? (Number((s.prices||{}).Dump)||0) : 0;
}
/* On a Lirich job the dumping location IS the price, so the pulldown shows it the same
   way the job-type pulldown does — "NEA — $13.00" (Michelle, 11 Aug 2026). The option
   VALUE stays the bare name, because that is what is stored in dumpTo and joined on.
   For every other client the destination does not set the price, so no figure is shown. */
function dumpSelectHTML(selected, withPrice){
  return dumpOptions().map(d=>{
    const r = withPrice ? dumpRate(d) : 0;
    const label = !withPrice ? d : (r ? `${d} — ${money(r)}` : `${d} — no rate set`);
    return `<option value="${esc(d)}" ${d===selected?'selected':''}>${esc(label)}</option>`;
  }).join('');
}
/* rebuild the dumping-location list in place, keeping whatever is already picked */
function jfRefreshDump(){
  const el = $('#jf-dump'); if(!el) return;
  const v = el.value;
  el.innerHTML = '<option value="">— select —</option>' + dumpSelectHTML(v, isLirichClient(jfClientId()));
  if([...el.options].some(o=>o.value===v)) el.value = v;
}
function jobTypeLabel(j){ return jobTypeName(j.jobType) || (ttype(j.task)||{}).label || j.task || ''; }
/* full expected pay for a job = basic price + office-set surcharges */
function jobPay(j){
  let p = Number(j.price)||0;
  (j.surcharges||[]).forEach(id=>{ const sc=SURCHARGES.find(s=>s.id===id); if(sc) p+=sc.amt; });
  p += Number(j.otherFeeAmount)||0;
  return Math.round(p*100)/100;
}

/* ---------------- seed ---------------- */
function seed(){
  /* bins are NOT seeded here — they're populated from the "Bin DB" Google Sheet tab
     (fetchSheetDB) and from driver trips as bin numbers are first encountered. */
  return {
    auth: null, /* nobody signed in — login screen shows first */
    role: {kind:'operator', driverId:null},
    tab: {operator:'dash', driver:'myjobs'},
    clients: [
      {id:'c1', name:'Eng Lee Logistics Pte Ltd', type:'land', salesRep:'Patrick',
       sites:[{label:'Gul Circle yard', addr:'9 Gul Circle'}, {label:'Tuas yard', addr:'15 Tuas Ave 8'}],
       contacts:[{name:'Jacky', phone:'84118884'}, {name:'Mei Ling', phone:'91234567'}]},
      {id:'c2', name:'Radha Exports Pte Ltd', type:'land', salesRep:'Kevin',
       sites:[{label:'Pioneer Rd', addr:'118 Pioneer Rd L1'}],
       contacts:[{name:'Radha', phone:''}]},
      {id:'c3', name:'Aspiration City', type:'land', salesRep:'Patrick',
       sites:[{label:'Main', addr:'Boon Lay Ave'}], contacts:[]},
      {id:'c4', name:'SLG Construction', type:'land', salesRep:'Patrick',
       sites:[{label:'Main', addr:'Tuas South Ave 10'}], contacts:[]},
      {id:'c5', name:'Tian Heng Eng', type:'land', salesRep:'Kevin',
       sites:[{label:'Main', addr:'Tractor Rd'}], contacts:[]},
      {id:'c6', name:'Pacific International Lines', type:'vessel', salesRep:'Kevin',
       sites:[{label:'PSA', addr:'PSA, BT Gate 2 Commercial Lane'}],
       contacts:[{name:'Ops Desk', phone:''}]},
    ],
    bins: [],
    jobs: [],
    trips: [],
    seq: {job:1, trip:1, do:1, ticket:1},
    settings: {sheetUrl: SHEET_URL_DEFAULT},
  };
}

/* upgrade older saved states in place (pre-login / pre-multi-site versions) */
function migrate(s){
  if(s.auth === undefined) s.auth = null;
  (s.clients||[]).forEach(c=>{
    if(!c.sites) c.sites = [{label:'Main', addr:c.addr||''}];
    if(!c.contacts) c.contacts = (c.contact||c.phone) ? [{name:c.contact||'', phone:c.phone||''}] : [];
    if(c.salesRep === undefined) c.salesRep = '';
    /* Kevin Chia replaced Marcus as salesperson in everything (Michelle, 29 Oct 2026) */
    if(c.salesRep === 'Marcus') c.salesRep = 'Kevin';
  });
  (s.jobs||[]).forEach(j=>{
    if(j.siteIdx === undefined) j.siteIdx = 0;
    if(j.contactIdx === undefined) j.contactIdx = 0;
  });
  /* v102 (9 Dec 2026 audit): 1,651 office-recorded trips/jobs carry the driver CODE ('SATHISH')
     where the app uses the id (1). Every driver screen compares ids, so those trips never showed in
     the driver's own My Pay / Job card (Sathish: 100 trips in Nov-Dec missing). On a driver phone they
     are now read as the id. Nothing is written back to the server by this. */
  /* v103 (10 Dec 2026, Yao Jun's phone emptied itself): every driver screen compares the driver id
     with ===, so an id held as text ("5") hides all of the driver's own jobs and trips. Always a number. */
  if(s.role && s.role.kind==='driver' && s.role.driverId!=null && typeof s.role.driverId!=='number'){
    const n = Number(String(s.role.driverId).replace(/^d/i,'')); if(Number.isFinite(n) && n>0) s.role.driverId = n;
  }
  if(s.role && s.role.kind==='driver'){
    const CODE_ID = {SATHISH:1, KARTHIK:2, KUMAR:3, LIU:4, YAO_JUN:5};
    const fixId = x => { if(x && typeof x.driverId==='string'){ const n = CODE_ID[x.driverId.toUpperCase()]; if(n) x.driverId = n; } };
    (s.trips||[]).forEach(fixId); (s.jobs||[]).forEach(fixId);
  }
  (s.trips||[]).forEach(t=>{ if(t._sales === 'Marcus') t._sales = 'Kevin'; if(t.tonnAdj === undefined) t.tonnAdj = 0; if(t.weightAdj === undefined) t.weightAdj = 0;
    if(t.wasteTypes === undefined) t.wasteTypes = t.waste ? [t.waste] : []; if(t.wasteOther === undefined) t.wasteOther = '';
    if(t.vehicleNo === undefined) t.vehicleNo = ''; if(t.sigName === undefined) t.sigName = ''; if(t.sigPosition === undefined) t.sigPosition = ''; });
  (s.bins||[]).forEach(b=>{
    if(b.status==='transit' || b.status==='repair') b.status = 'unknown'; /* dropped statuses */
    if(b.siteIdx === undefined) b.siteIdx = 0;
    if(b.source === undefined) b.source = 'seed';
    if(b.firstSeen === undefined) b.firstSeen = '';
  });
  if(s.seq && !s.seq.vdo) s.seq.vdo = 17921; /* vessel "V" number sequence */
  if(!s.settings) s.settings = {sheetUrl: SHEET_URL_DEFAULT};
  else if(!s.settings.sheetUrl || OLD_SHEET_URLS.some(o=>s.settings.sheetUrl.includes(o)))
    s.settings.sheetUrl = SHEET_URL_DEFAULT;
  return s;
}

/* ---------------- state ---------------- */
let S = DB.load();
if(!S){ S = seed(); DB.loadedSavedAt = 0; DB.save(S); }
/* v101 9 Dec 2026 (Michelle): a driver's phone carried the whole company's history - 3,950 trips,
   4,327 jobs, 11 MB against a ~5 MB phone limit - so the offline copy failed to save, every reopen
   re-downloaded everything and replaced unsent work, and every tap stalled. A driver's phone now
   keeps only what the driver uses:
     - jobs: open ones, and his own closed ones from the last 7 days (daily job card, To fix)
     - trips: his own, from the 1st of last month (My Pay shows this month and last full month)
     - photos and signature: only on today's trips; older ones keep a stub (kind only) - the full
       photos are in the office console / storage and were never removed from there.
   The office copy on the server is untouched. Operators keep everything. */
const SLIM_JOB_DAYS = 7;
function firstOfLastMonth(){ const d = new Date(); d.setDate(1); d.setMonth(d.getMonth()-1);
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-01'; }
function slimForDriver(){
  if(!(S.role && S.role.kind==='driver') || isTestMode()) return;
  const me = S.role.driverId;
  const jobCut = (function(){ const d=new Date(); d.setDate(d.getDate()-SLIM_JOB_DAYS);
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); })();
  const tripCut = firstOfLastMonth();
  const open = j => j && (j.status==='assigned' || j.status==='in_progress');
  S.jobs = (S.jobs||[]).filter(j => j && j.driverId===me && (open(j) || String(j.date||'') >= jobCut));
  S.trips = (S.trips||[]).filter(t => t && t.driverId===me && (t._unsynced || String(t.date||'') >= tripCut));
  S.trips.forEach(t=>{
    if(t.date===TODAY || t._unsynced) return;
    if(Array.isArray(t.photos) && t.photos.some(p=>p && typeof p==='object' && (p.url||p.thumb)))
      t.photos = t.photos.map(p => (p && typeof p==='object') ? {id:p.id, kind:p.kind, ts:p.ts||0, archived:true} : {archived:true});
  });
}
let SLIM_PHOTO_SWEEP_DONE = false;
function sweepOldPhotoCache(){
  /* the full-size photo cache on the phone (IndexedDB) - keep today's only */
  if(SLIM_PHOTO_SWEEP_DONE || !(S.role && S.role.kind==='driver')) return; SLIM_PHOTO_SWEEP_DONE = true;
  try{ PhotoDB.all().then(rows=>(rows||[]).forEach(r=>{ if(r && r.date && r.date < TODAY) PhotoDB.del(r.id).catch(()=>{}); })).catch(()=>{}); }catch(e){}
}
function persist(){ try{ slimForDriver(); }catch(e){} DB.save(S); try{ sweepOldPhotoCache(); }catch(e){} }

/* Test Driver is a browser-session rehearsal, never a shared job or trip.
   It copies Yao Jun's newest real job only in memory; closing/reloading resets it. */
let TEST_JOB = null, TEST_TRIP = null;
function isTestMode(){ return S.role && S.role.kind==='driver' && Number(S.role.driverId)===6; }
function testJob(){
  if(!isTestMode()) return null;
  const source = S.jobs.filter(j=>j.driverId===5 && !j._test && j.status!=='void')
    .sort((a,b)=>Number(b.id)-Number(a.id))[0];
  if(TEST_JOB && (TEST_JOB.status!=='assigned' || !source || TEST_JOB._sourceJobId===source.id)) return TEST_JOB;
  if(!source) return null;
  TEST_JOB = {...source, id:-1, driverId:6, date:TODAY, status:'assigned',
    startedAt:'', acceptedAtMs:0, _test:true, _ephemeral:true, _sourceJobId:source.id};
  return TEST_JOB;
}
function jobById(id){ return Number(id)===-1 && isTestMode() ? testJob() : S.jobs.find(j=>j.id===id); }

/* ---------------- helpers ---------------- */
const $  = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
function esc(s){ return String(s??'').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function money(n){ return '$' + (Number(n)||0).toFixed(2); }
function client(id){ return S.clients.find(c=>c.id===id); }
/* The shared job can outlive its CRM client row (or arrive before the client sync).
   Keep its e-DO usable from the name/address saved on the assigned job. This is a
   display fallback only; it does not create a second client or alter the job id. */
function clientForJob(job){
  const c = job && client(job.clientId);
  if(c || !job) return c;
  return {id:job.clientId, name:job._client || 'Client pending CRM sync', type:'land',
          sites:[{label:'Job site', addr:job._addr || ''}], contacts:[]};
}
function driver(id){ return DRIVERS.find(d=>d.id===Number(id)); }
function ttype(id){ return TRIP_TYPES.find(t=>t.id===id); }
function binByNo(no){ return S.bins.find(b=>b.no===no); }
function cSite(c, i){ return (c && c.sites && (c.sites[i] || c.sites[0])) || {label:'', addr:''}; }
function cContact(c, i){ return (c && c.contacts && (c.contacts[i] || c.contacts[0])) || null; }
/* effective contact for a job: a per-job override (name/phone typed on the job form) wins,
   otherwise fall back to the CRM contact-on-file. Lets the office give the driver the actual
   person to call at THIS site/job without editing the customer record. */
function jobContact(j){
  const base = cContact(client(j.clientId), j.contactIdx) || {};
  if(j && (j.contactName || j.contactPhone)){
    return { name: j.contactName || base.name || '', phone: j.contactPhone || base.phone || '' };
  }
  return base.name || base.phone ? { name: base.name||'', phone: base.phone||'' } : null;
}
function tonnTotal(t){ return Math.round(((Number(t.tonnage)||0) + (Number(t.tonnAdj)||0))*100)/100; }
function weightNet(t){ const w=t.weight||{}; return Math.round((((Number(w.gross)||0)-(Number(w.tare)||0)) + (Number(t.weightAdj)||0))*100)/100; }
function curUser(){ return USERS.find(u=>u.id === (S.auth && S.auth.userId)); }
function fmtDate(s){
  if(!s) return '';
  const [y,m,d] = s.split('-').map(Number);
  return new Date(y,m-1,d).toLocaleDateString('en-SG',{day:'numeric', month:'short', year:'numeric'});
}
function initials(name){ return name.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase(); }
function avatarHTML(d, cls){
  return `<span class="avatar ${cls||''}" style="background:${d.color}">${initials(d.name)}</span>`;
}
const STATUS_LABEL = {assigned:'Assigned', in_progress:'In progress', done:'Done', void:'Void'};
/* 'unknown' = location not yet confirmed by any driver trip (grey/unverified in the Bin page).
   Becomes 'yard' or 'client' the moment a trip's Bin IN/OUT touches that bin no. */
const BIN_STATUS = [
  {id:'unknown', label:'Unverified', cls:'b-unknown'},
  {id:'yard',    label:'Yard',       cls:'b-yard'},
  {id:'client',  label:'At client',  cls:'b-client'},
];
function binVerified(b){ return b.status !== 'unknown'; }

/* trips + jobs helpers */
function tripsOn(date){ return S.trips.filter(t=>t.date===date); }
function driverTrips(id, date){ return isTestDriver(id) ? [] : S.trips.filter(t=>t.driverId===id && (!date || t.date===date)); }
/* Historical test-account records are tagged `_test` and excluded from real reporting.
   New Test Driver rehearsals stay only in this browser session. */
function isTestDriver(id){ const d = driver(id); return !!(d && d.test); }
function realOnly(list){ return (list||[]).filter(x=>!x._test); }
function driverJobs(id, date){
  if(isTestDriver(id)){
    const j = testJob(); return j && (!date || j.date===date) ? [j] : [];
  }
  return S.jobs.filter(j=>j.driverId===id && (!date || j.date===date));
}
/* One change here covers every total in the app - pay today, this week, 30 days, the job card
   footer, the official printed card, earnings and client billing. A rejected trip counts 0. */
function payOf(trips){ return trips.reduce((a,t)=>a+(tripIsRejected(t)?0:tripPay(t)),0); }

/* ---------------- ui primitives ---------------- */
function toast(msg){
  const el = document.createElement('div');
  el.className = 'toast'; el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(()=>el.remove(), 4200);
}
function openSheet(html){ $('#sheet').innerHTML = html; $('#overlay').classList.add('open'); }
function closeSheet(){
  /* v104: a job form being filled in is written to the phone before it closes (handover item 16) */
  let kept = false;
  try{ if(!TRIP_SAVING && draftActiveJob()){ draftSaveNow(); kept = true; } }catch(e){}
  $('#overlay').classList.remove('open');
  if(kept){ try{ toast('💾 Kept on this phone — tap the job to carry on'); render(); }catch(e){} }
}
$('#overlay') && document.addEventListener('click', e=>{
  if(e.target !== $('#overlay')) return;
  try{ if(draftActiveJob()) return; }catch(_){}   /* a stray tap beside a job form must not close it */
  closeSheet();
});
function sheetTitle(t){ return `<h3>${t}<button class="x" onclick="closeSheet()">✕</button></h3>`; }
/* ---- branded in-app dialogs. Native confirm()/prompt()/alert() are stamped by the browser
   with the site's origin ("vionski.github.io says") which CANNOT be relabelled from JS — the
   only way to show "Lirich" instead is a custom dialog we draw ourselves. Async: use await. ---- */
function lrAsk(opts){
  return new Promise(function(resolve){
    var ov=document.createElement('div');
    ov.style.cssText='position:fixed;inset:0;background:rgba(18,26,45,.5);z-index:99999;display:flex;align-items:center;justify-content:center;padding:22px';
    var card=document.createElement('div');
    card.style.cssText='background:#fff;border-radius:16px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,.35);overflow:hidden';
    card.innerHTML=
      '<div style="background:#1B2A4A;color:#fff;padding:13px 18px;font-weight:800;font-size:15px">Lirich</div>'+
      '<div style="padding:16px 18px"><div style="font-size:14px;line-height:1.5;color:#1b2540">'+esc(opts.message||'')+'</div>'+
      (opts.input?'<input id="lrask-in" type="text" value="'+esc(opts.defaultValue||'')+'" style="width:100%;margin-top:12px;padding:10px 12px;border:1px solid #d7dce5;border-radius:10px;font:inherit;box-sizing:border-box">':'')+
      '</div><div style="display:flex;gap:10px;padding:0 18px 16px">'+
      (opts.info?'':'<button id="lrask-cancel" style="flex:1;padding:11px;border:1px solid #d7dce5;background:#fff;border-radius:10px;font:inherit;font-weight:700;color:#1b2540">'+esc(opts.cancelText||'Cancel')+'</button>')+
      '<button id="lrask-ok" style="flex:1;padding:11px;border:0;background:'+(opts.danger?'#c0392b':'#E07C2E')+';color:#fff;border-radius:10px;font:inherit;font-weight:700">'+esc(opts.okText||'OK')+'</button>'+
      '</div>';
    ov.appendChild(card); document.body.appendChild(ov);
    var inp=opts.input?card.querySelector('#lrask-in'):null;
    if(inp) setTimeout(function(){try{inp.focus();inp.select();}catch(e){}},50);
    function done(v){ try{ov.remove();}catch(e){} resolve(v); }
    card.querySelector('#lrask-ok').onclick=function(){ done(opts.input?(inp?inp.value:''):true); };
    var cb=card.querySelector('#lrask-cancel'); if(cb) cb.onclick=function(){ done(opts.input?null:false); };
    ov.addEventListener('click',function(e){ if(e.target===ov) done(opts.input?null:(opts.info?true:false)); });
  });
}
function lrInfo(message){ return lrAsk({message:message, info:true, okText:'OK'}); }
function lrConfirm(message,o){ o=o||{}; return lrAsk({message:message, okText:o.okText||'Yes', cancelText:o.cancelText||'No', danger:o.danger}); }
function lrPrompt(message,defaultValue,o){ o=o||{}; return lrAsk({message:message, input:true, defaultValue:defaultValue, okText:o.okText||'Save', cancelText:o.cancelText||'Cancel'}); }
function segPick(el, wrap){
  $$(wrap+' > button').forEach(b=>b.classList.remove('on'));
  el.classList.add('on');
}

/* ---------------- fleet job orders (Phase B) ----------------
   Planned orders come from the console's Fleet tab (job_orders table), NOT the
   shared state blob — read-only here apart from Accept. Pay still flows only
   from trips; these cards are the driver's forward schedule. */
const FLEET_CODE = {1:'SATHISH', 2:'KARTHIK', 3:'KUMAR', 4:'LIU', 5:'YAO_JUN'};
/* B1 (20 Oct 2026): drivers polled every 3 h, so a job assigned mid-shift did not appear
   and 4 saved trips could show as 2 for hours. Delta sync already exists (?changes=since),
   so a 15 min poll costs a small rev probe, not a full state download. The fleet-order
   helper keeps its own 3 h cache - that call is not cheap. */
const DRIVER_BACKGROUND_POLL_MS = 15 * 60 * 1000;
const FLEET_ORDERS_CACHE_MS = 3 * 60 * 60 * 1000;
const OPERATOR_POLL_MS = 60 * 1000;
/* 2 Nov 2026 (Michelle, Yao Jun's preview showing Sathish's three cards): this cache held ONE
   list with no record of whose it was, so switching driver inside the office preview found a
   timestamp minutes old, returned early, and left the previous driver's jobs on screen under the
   new driver's name. The list is now keyed by driver code - a different driver is always a miss. */
let FLEET_ORDERS = {code:null, list:[], at:0, loading:false, err:null};
async function fetchFleetOrders(force){
  const code = FLEET_CODE[S.role && S.role.driverId];
  if(!code || !navigator.onLine || !(S.settings && S.settings.sheetUrl)) return;
  if(!force && FLEET_ORDERS.code === code && Date.now()-FLEET_ORDERS.at < FLEET_ORDERS_CACHE_MS) return;
  if(FLEET_ORDERS.loading) return;
  if(FLEET_ORDERS.code !== code) FLEET_ORDERS = {code, list:[], at:0, loading:false, err:null};
  FLEET_ORDERS.loading = true;
  try{
    const d = await (await fetch(dbGet('?orders=1&driver='+code))).json();
    FLEET_ORDERS = {code, list:(d && d.orders)||[], at:Date.now(), loading:false, err:(d && d.error)||null};
  }catch(e){ FLEET_ORDERS.loading = false; return; }
  if(S.role && S.role.kind==='driver' && curTab()==='myjobs') render();
}
async function acceptFleetOrder(order_no){
  const code = FLEET_CODE[S.role && S.role.driverId];
  if(!code) return;
  const o = (FLEET_ORDERS.list||[]).find(x=>x.order_no===order_no) || null;
  /* Michelle, 31 Aug 2026: Accept used to only flag the order, so the driver had NO job to
     upload a DO or photos against. Accept now also opens the ordinary Add-job form, prefilled
     from the order, and the job runs the identical accept -> e-DO -> weigh -> pay path. The
     form is deliberately NOT auto-saved: the price comes from the site rate (or, on a Lirich
     job, from the dumping location) and the driver must see it before tapping Add. */
  /* Belt and braces: the REL card no longer shows a button, but hiding a button is not a rule.
     A REL day rate must never become a priced trip, however this function is reached. */
  if(isRelOrder(o)){ toast('\ud83d\udcb5 REL is a day rate \u2014 the whole route is one day\'s pay, no job to add'); return; }
  const already = (S.jobs||[]).find(j=>j._order===order_no && j.status!=='void');
  if(already){ toast('\u2139\ufe0f Already added as job #'+already.id); openJobDetail(already.id); return; }
  try{
    const d = await api('acceptOrder', {order_no:order_no, driver:code});
    if(d && d.error && !/already|accepted/i.test(String(d.error))){ toast('⚠️ '+d.error); }
  }catch(e){ return; }
  FLEET_ORDERS.at = 0;
  fetchFleetOrders(true);
  if(o) openJobFromOrder(o);
}
/* Resolve a planned order onto the app's own client + yard. The app groups clients by NAME and
   yards by ADDRESS, and the PRICE hangs off the yard - so the address match is what keeps the
   pay right. Match on a NON-EMPTY address only: an empty string matches everything (the
   ECO_001 lesson, 30 Aug 2026). No match = the driver picks, exactly as on a manual job. */
function orderMatch(o){
  const addr = String((o.site && o.site.addr) || '').trim().toLowerCase();
  if(addr){
    for(const c of (S.clients||[])){
      const i = (c.sites||[]).findIndex(s => String(s.addr||'').trim().toLowerCase() === addr);
      if(i > -1) return {cid:c.id, siteIdx:i};
    }
  }
  const nm = String((o.site && o.site.name) || '').trim().toLowerCase();
  if(nm){
    const c = (S.clients||[]).find(x => String(x.name||'').trim().toLowerCase() === nm);
    if(c) return {cid:c.id, siteIdx:0};
  }
  return null;
}
/* ---- NEW client / address on a planned order (Michelle, 30 Oct 2026) ----
   The automation posts an order it cannot match as site NEW with the proposal in the notes
   ("NEW SITE: {json}" or Patrick's raw " / "-separated line). The driver must NEVER have to
   build the job himself: resolve it here to the best-matched client + address, add that
   client/address to the shared list flagged _pending (office approves it in Master Data;
   the sync mirror files it there as inactive / PENDING), and carry on with the job. */
const ADDR_WORD = /\b(road|rd|street|st|avenue|ave|drive|dr|crescent|cres|square|sq|lane|ln|way|close|cl|walk|link|place|pl|park|loop|view|terrace|circle|boulevard|blvd|jalan|lorong|tuas|gul|pandan|blk|block|level|#\d)/i;
function normCo(n){ return String(n||'').toLowerCase().replace(/\(.*?\)/g,' ').replace(/\b(pte|ltd|private|limited|co|company|singapore|s'?pore)\b/g,' ').replace(/[^a-z0-9]+/g,' ').trim(); }
function streetKey(a){ return String(a||'').toLowerCase().replace(/#[\w-]+/g,' ').replace(/[^a-z0-9 ]+/g,' ').replace(/\s+/g,' ').trim(); }
function parseOrderProposal(o){
  const notes = String(o.notes||'');
  let name='', addr='', contact='', phone='';
  const jm = notes.match(/NEW SITE:\s*(\{[\s\S]*?\})/i);
  if(jm){ try{ const j = JSON.parse(jm[1]); name = j.client_name||j.name||''; addr = j.address||j.addr||''; }catch(e){} }
  const pre = jm ? notes.slice(0, jm.index) : notes;
  const pm = pre.match(/\b(?:\+?65)?\s*([689]\d{3})\s?(\d{4})\b/); if(pm) phone = pm[1]+pm[2];
  const cm = pre.match(/([A-Za-z][A-Za-z .'-]{1,30}?)\s+(?:\+?65)?\s*[689]\d{3}\s?\d{4}/); if(cm) contact = cm[1].replace(/^.*[·:]/,'').trim();
  if(!name || !addr){
    /* raw Patrick line: "3) 5pm-6pm. / Engie Services. / 1 Havelock Square, State Court. / Issue 1 x 5ft. / 96646512." */
    const raw = pre.replace(/NEEDS CHECKING\s*\([^)]*\)/i,'').replace(/^[\s·]*\d{1,2}\)\s*/,'').split(/\s*\/\s*|\s*·\s*/).map(x=>x.replace(/\.\s*$/,'').trim()).filter(Boolean);
    for(const seg of raw){
      if(/^(\d{1,2}\)\s*)?\d{1,2}([.:]\d{2})?\s*(am|pm)\b/i.test(seg)) continue;                       /* time window */
      if(/^(issue|exchange|collect|delivery|deliver|send|swap|dump|load)\b/i.test(seg)) continue;  /* the job itself */
      if(/^[+\d\s]{8,}$/.test(seg)) continue;                                                       /* phone */
      if(/needs checking|no site match/i.test(seg)) continue;
      if(!addr && (/^\d+[a-z]?\s+\S/i.test(seg) || ADDR_WORD.test(seg))){ addr = seg; continue; }
      if(!name && /[a-z]/i.test(seg)) name = seg;
    }
  }
  if(!addr && o.site_text && o.site_text!=='NEW') addr = String(o.site_text);
  return {name:name.trim(), addr:addr.trim(), contact, phone};
}
/* best client by name: exact (normalised) first, else the strongest token overlap */
function bestClientByName(name){
  const n = normCo(name); if(!n) return null;
  const toks = n.split(' ').filter(w=>w.length>2);
  let best=null, score=0;
  for(const c of (S.clients||[])){
    const cn = normCo(c.name);
    if(cn===n) return c;
    const ct = cn.split(' ').filter(w=>w.length>2);
    const hit = toks.filter(w=>ct.includes(w)).length;
    const sc = toks.length ? hit/Math.max(toks.length, ct.length) : 0;
    if(sc>score){ score=sc; best=c; }
  }
  return score>=0.5 ? best : null;
}
/* price for a new address: same client's own site first, else the nearest known address
   (shared street words), else the most common rate per job type. Flagged for the office. */
function bestPricesFor(c, addr){
  if(c){ const s0 = (c.sites||[]).find(s=>s.prices && Object.keys(s.prices).length); if(s0) return {prices:Object.assign({},s0.prices), from:c.name+' · '+(s0.addr||s0.label||'')}; }
  const words = streetKey(addr).split(' ').filter(w=>w.length>2 && !/^\d+$/.test(w));
  let best=null, bs=0;
  (S.clients||[]).forEach(cl=>(cl.sites||[]).forEach(s=>{
    if(!s.prices || !Object.keys(s.prices).length || s._pending) return;
    const sw = streetKey(s.addr).split(' ');
    const sc = words.filter(w=>sw.includes(w)).length;
    if(sc>bs){ bs=sc; best={prices:Object.assign({},s.prices), from:cl.name+' · '+(s.addr||'')}; }
  }));
  if(best) return best;
  const tally={};
  (S.clients||[]).forEach(cl=>(cl.sites||[]).forEach(s=>Object.entries(s.prices||{}).forEach(([jt,v])=>{ (tally[jt]=tally[jt]||{})[v]=(tally[jt][v]||0)+1; })));
  const prices={}; Object.entries(tally).forEach(([jt,m])=>{ prices[jt]=Number(Object.entries(m).sort((a,b)=>b[1]-a[1])[0][0]); });
  return {prices, from:'standard rate'};
}
async function resolveNewOrder(o){
  const p = parseOrderProposal(o);
  if(!p.name && !p.addr) return null;
  const flag = {_pending:true, _pendingFrom:o.order_no, _pendingAt:new Date().toISOString()};
  let c = bestClientByName(p.name);
  if(c && p.addr){
    const k = streetKey(p.addr);
    const i = (c.sites||[]).findIndex(s=>streetKey(s.addr)===k);
    if(i>-1) return {cid:c.id, siteIdx:i};
  }
  const pr = bestPricesFor(c, p.addr);
  const site = Object.assign({label:'NEW · pending approval', addr:p.addr||'(address to confirm)', prices:pr.prices, _priceFrom:pr.from}, flag);
  if(c){
    const clients = (S.clients||[]).map(x=>x.id===c.id ? Object.assign({}, x, {sites:(x.sites||[]).concat([site])}) : x);
    await api('replaceClients', {clients});
    S.clients = clients; persist();
    const nc = client(c.id); return nc ? {cid:nc.id, siteIdx:nc.sites.length-1} : null;
  }
  const nc = Object.assign({id:'c'+Date.now().toString(36), name:p.name||('NEW · '+p.addr), type:'land', salesRep:'',
    sites:[site], contacts:(p.contact||p.phone)?[{name:p.contact, phone:p.phone}]:[]}, flag);
  await api('addClient', {client:nc});
  return client(nc.id) ? {cid:nc.id, siteIdx:0} : null;
}
async function openJobFromOrder(o){
  let m = orderMatch(o);
  if(!m){ try{ m = await resolveNewOrder(o); }catch(e){ m = null; } }
  JF_PENDING = {order_no:o.order_no, siteIdx:m?m.siteIdx:0, jobType:o.job_type||'',
                binType:o.bin_type||'', binQty:Number(o.bin_qty)||1,
                waste:o.waste_type||'', notes:o.notes||'', date:o.service_date||TODAY};
  openJobForm(m ? m.cid : undefined);
  const nc = m && client(m.cid), ns = nc && nc.sites && nc.sites[m.siteIdx];
  if(ns && ns._pending) toast('🆕 New address added for office approval — check it and tap Add');
  else if(!m) toast('⚠️ Pick the customer — this address is not in the app list yet');
}
/* card text for a NEW order: the proposed client/address, never the raw JSON or "NEW - see notes" */
function orderTitle(o){
  const site=o.site||{};
  if(site.name) return site.name;
  /* 2 Nov 2026 (Michelle, on Sathish's card reading "New customer - Engie Services..."):
     "dont put the new custmer text. just give client and address like the info in whatsapp."
     The deploy writes site_text as "<customer> - <address>", so where it exists it IS the
     answer. parseOrderProposal below stays for older cards that carried Patrick's raw line in
     their notes - it reads those notes segment by segment, which is why a note rewritten by
     hand came out as "contact 96646512 - State Courts, 1 Havelock Square". */
  const st = String(o.site_text||'').trim();
  if(st && !/^NEW\b/i.test(st) && !/see notes/i.test(st)) return st;
  if(o.site_id && o.site_id!=='NEW') return o.site_id;
  const p=parseOrderProposal(o);
  return [p.name, p.addr].filter(Boolean).join(' - ') || 'See notes';
}
function orderNotes(o){
  let n=String(o.notes||'');
  if(/NEW SITE:\s*\{/i.test(n)) n=n.replace(/·?\s*NEW SITE:\s*\{[\s\S]*?\}/i,'');
  n=n.replace(/NEEDS CHECKING\s*\([^)]*\)\s*·?\s*/i,'');
  return n.replace(/^\s*·\s*|\s*·\s*$/g,'').trim();
}
function fleetOrderCard(o){
  const urgent = o.priority==='urgent';
  const site = o.site || {};
  const hm = t => String(t||'').slice(0,5);   /* 05:00:00 -> 05:00 */
  const when = o.window_from ? (hm(o.window_from) + (o.window_to ? '\u2013'+hm(o.window_to) : '')) : '';
  return `<div class="card" style="${urgent?'border:2px solid var(--red);':''}margin-bottom:8px">
    <div class="item"><div class="grow">
      <div class="title">${urgent?'<span style="background:var(--red);color:#fff;border-radius:4px;padding:1px 6px;font-size:11px;margin-right:6px">URGENT</span>':''}${esc(orderTitle(o))}</div>
      <div class="sub">${esc(fmtDate(o.service_date))}${when?' \u00b7 \ud83d\udd50 '+esc(when):''} \u00b7 ${esc(o.job_type)}${o.bin_type?' \u00b7 '+esc(o.bin_type):''}${Number(o.bin_qty)>1?' \u00d7'+Number(o.bin_qty):''}</div>
      ${site.addr?`<div class="sub">\ud83d\udccd ${esc(site.addr)}</div>`:''}
      ${orderNotes(o)?`<div class="sub">\ud83d\udcdd ${esc(orderNotes(o))}</div>`:''}
      ${isRelOrder(o)?`<div class="sub" style="color:var(--brand);font-weight:600">\ud83d\udcb5 Day rate \u2014 one weighing for the whole route closes it. No DO needed.</div>`:''}
    </div>
    ${fleetOrderAction(o)}
    </div></div>`;
}
/* REL is a DAY RATE, not a per-trip job - the whole route is one paid day. So there is nothing
   for the driver to "add", and offering an Add-job button off a REL card invites exactly the
   wrong thing: one day rate turned into a pile of separately priced trips.
   Michelle, 4 Sep 2026, after Liu was confused by it. The card STAYS - it is how he knows the
   route is his today - it simply carries no action. */
function isRelOrder(o){
  return String((o && o.bin_type) || '').trim().toUpperCase() === 'REL';
}
/* A REL trip is identified by its own key, not by guesswork - relWeigh stamps both. */
/* ⭐ DISPOSAL TRIPS — one trip, one receipt (Michelle, 7 Sep 2026)
   "if there are x2 trips to NEA it is two different jobs, as they are given a DO receipt
   from NEA." So a deployment that says "x3 trips" is three jobs on the board, and each one
   comes back with its own receipt. The facility issues that document, not Lirich, so what
   we chase is the PHOTO — never a Lirich DO number, which does not exist for a dump. */
function isDisposalTrip(t){
  if(!t) return false;
  if(String(t.jobType||'').trim().toLowerCase() === 'dump') return true;
  return !!String(t.disposeTo||'').trim();
}
function tripHasReceiptPhoto(t){
  if(t && Array.isArray(t.photos) && t.photos.length) return true;
  try{ return Array.isArray(tripPhotos) && tripPhotos.some(p=>p.kind!=='gross' && p.kind!=='tare'); }
  catch(e){ return false; }
}
/* ⭐ REL day rate (Michelle, 6 Oct 2026). A REL day is ONE day's pay for that driver — $80 —
   however many REL orders the office deploys that day. The rate was previously 0 here, so a
   completed REL route showed the driver nothing; the $80 lived only on the office side.
   Kept as a named constant and overridable from the REL client's own site price, so the office
   can change the rate without a release. Per DRIVER per day: if the route is ever split, each
   driver who completes REL work that day earns the day rate once, and a SECOND REL record by
   the SAME driver on the SAME day is priced 0 so the day can never pay twice. */
var REL_DAY_RATE = 80;
function relDayRate(){
  try{
    var c = (S.clients||[]).find(function(x){ return /\bREL\b/i.test(String(x.name||'')); });
    var p = c && ((c.sites && c.sites[0] && c.sites[0].prices) || c.prices);
    var v = p && (p['Collect'] != null ? p['Collect'] : p['REL']);
    var n = Number(v);
    if(isFinite(n) && n > 0) return n;
  }catch(e){}
  return REL_DAY_RATE;
}
function relPaidAlready(driverId, date){
  return (S.trips||[]).some(function(t){
    return isRelTrip(t) && String(t.date) === String(date)
      && String(t.driverId) === String(driverId)
      && (Number(t.price)||0) > 0 && t.status !== 'void';
  });
}
function isRelTrip(t){
  if(!t) return false;
  if(/^REL-/.test(String(t.doNo||''))) return true;
  return String(t.jobBinSize||'').trim().toUpperCase() === 'REL';
}
/* ⭐ REL: ONE day rate, ONE weight, NO DO. Michelle, 4 Sep 2026 - "for REL jobs, dont have DO
   but they need to do the weighing to complete the job." So the card's action IS the weighing:
   one tap, gross + tare, route closed. Deliberately NOT the ordinary Add-job form - the route
   has no single client to pick, no per-trip price (the office sets the day rate) and no client
   DO to enter. The record is keyed REL-YYYYMMDD so it is identifiable and can never sit in the
   office's queue as an unresolved APP-T placeholder. */
async function relWeigh(order_no){
  const o = (FLEET_ORDERS.list||[]).find(x=>x.order_no===order_no);
  if(!o || !isRelOrder(o)) return;
  /* already weighed today - go straight to the record rather than making a second one */
  const done = (S.jobs||[]).find(j=>j._order===order_no && j.status!=='void');
  if(done){
    const tr = (S.trips||[]).find(x=>x.jobId===done.id);
    if(tr) return openWeighForm(tr.id);
    return openJobDetail(done.id);
  }
  let cid = null, siteIdx = 0;
  const m = orderMatch(o);
  if(m){ cid = m.cid; siteIdx = m.siteIdx; }
  if(!cid){ const rc = (S.clients||[]).find(x=>/\bREL\b/i.test(String(x.name||''))); if(rc) cid = rc.id; }
  if(!cid){ await lrInfo('The REL route is not in your client list yet — tell the office.'); return; }

  const gs = await lrPrompt('REL day rate — weigh the load to finish the route.\n\nGROSS weight (kg) — the FULL truck', '');
  if(gs===null) return;
  const ts = await lrPrompt('TARE weight (kg) — the EMPTY truck', '');
  if(ts===null) return;
  const gt = String(gs).trim(), tt = String(ts).trim();
  const gross = Number(gt), tare = Number(tt);
  if(gt==='' || tt==='' || !isFinite(gross) || !isFinite(tare)){
    await lrInfo('Enter both weights in kilograms.'); return;
  }
  /* same rule as every other weighing: a full truck cannot weigh less than an empty one */
  if(!netIsValid(gross, tare)){
    await lrInfo('NET weight is negative (' + (gross-tare) + ' kg).\n\nGROSS is the FULL truck and must be the bigger number.\n\nPlease tap Weigh again and re-enter.');
    return;
  }
  closeSheet(); toast('Saving REL route…');
  const c = client(cid), dv = driver(S.role.driverId);
  const jdate = o.service_date || TODAY;
  /* the day rate, once per driver per day - see relDayRate/relPaidAlready above */
  const relPrice = relPaidAlready(S.role.driverId, jdate) ? 0 : relDayRate();
  const j = {
    clientId: cid, siteIdx, contactIdx:0, contactName:'', contactPhone:'',
    jobType:'Collect', price: relPrice, unitPrice: relPrice, binQty: Number(o.bin_qty)||1,
    surcharges:[], binSize:'REL', waste:'General', dumpTo:'', distance:0,
    instructions: String(o.notes||''),
    driverId: S.role.driverId, status:'done', date: jdate,
    createdAt: TODAY+'T'+new Date().toTimeString().slice(0,5),
    _order: order_no, _rel: true, _bydriver: true,
  };
  j._client = c ? c.name : ''; j._addr = cSite(c, siteIdx).addr;
  j._contact = ''; j._contactPhone = ''; j._driver = dv.name; j._task = 'Collect';
  if(isTestDriver(j.driverId)) j._test = true;
  const js = await api('addJob', {job:j});
  const nj = mutationEntity(js, 'job');
  const t = {
    driverId: j.driverId, date: jdate, clientId: cid, typeId:'col_m',
    jobType:'Collect', price: relPrice, binQty: j.binQty,
    binOut:'', binIn:'', vehicleNo: driverVehicle(dv.name) || '',
    timeStart:'', timeEnd:'',
    tAccept:0, tDO:0, tBinOut:0, tBinIn:0, tEnd:0, tWeight: Date.now(),
    disposeTo:'', tonnage:null, tonnAdj:0, distance:0, surcharges:[],
    remarks:'REL day rate — whole route, one weighing, no client DO',
    doType:'land', doNo: 'REL-' + String(jdate).replace(/-/g,''),
    waste:'General', wasteTypes:[], wasteOther:'', vessel:'', sigName:'', sigPosition:'',
    photos:[], weight:{gross, tare, net: gross-tare, ticket:''}, weightAdj:0, needTicket:true,
    jobBinSize:'REL', jobSiteIdx: siteIdx, invoiced:false, jobId: nj ? nj.id : null, _rel:true,
  };
  if(isTestDriver(t.driverId)) t._test = true;
  t._client = c ? c.name : ''; t._sales = c ? (c.salesRep||'') : '';
  t._addr = cSite(c, siteIdx).addr; t._driver = dv.name; t._type = 'Collect';
  t._charge = 0; t._surch = ''; t._pay = tripPay(t);
  await api('addTrip', {trip:t, final:true});
  FLEET_ORDERS.at = 0; fetchFleetOrders(true);
  render();
  toast('✅ REL route weighed — NET ' + (gross-tare) + ' kg. ' +
    (relPrice > 0 ? ('Day rate ' + money(relPrice) + ' — whole route, no DO needed.')
                  : 'Already counted in today’s REL day rate — no extra pay.'));
}
/* An order already accepted still needs a way into the job form - otherwise a driver who
   tapped Accept before this shipped is stuck with no job to upload against (31 Aug 2026). */
function fleetOrderAction(o){
  const done = (S.jobs||[]).find(j=>j._order===o.order_no && j.status!=='void');
  if(done) return `<button class="btn slim ghost" style="min-width:92px" onclick="openJobDetail(${done.id})">\u2705 job #${done.id}</button>`;
  if(isRelOrder(o)) return `<button class="btn" style="min-width:92px" onclick="relWeigh('${esc(o.order_no)}')">⚖️ Weigh</button>`;
  /* always Accept: an order the office already posted is never the driver's job to build */
  const label = '\u2705 Accept';
  return `<button class="btn" style="min-width:92px" onclick="acceptFleetOrder('${esc(o.order_no)}')">${label}</button>`;
}
function fleetOrdersHTML(){
  /* Michelle, 1 Sep 2026: once an order has been accepted and turned into a job it LEAVES this
     list. The heading promises what is still PLANNED, so an accepted order sitting here is just
     clutter - and the job itself is already in My Jobs below, which is the route the driver uses
     from then on. (The "job #N" shortcut in fleetOrderAction stays as a mid-render safety net.) */
  const L = (FLEET_ORDERS.list||[])
    .filter(o => !(S.jobs||[]).some(j => j._order===o.order_no && j.status!=='void'))
    .sort((a,b)=>((b.priority==='urgent')?1:0)-((a.priority==='urgent')?1:0));
  if(!L.length) return '';
  return `<h2 style="margin:8px 2px 8px; font-size:15px">\ud83d\udccb Planned orders from office (${L.length})</h2>${L.map(fleetOrderCard).join('')}<div style="height:6px"></div>`;
}

/* ---------------- role & nav ---------------- */
const NAVS = {
  operator: [
    {id:'dash',  ico:'📊', label:'Dashboard'},
    {id:'jobs',  ico:'🗂️', label:'Jobs'},
    {id:'bins',  ico:'🗑️', label:'Bins'},
    {id:'earn',  ico:'💵', label:'Earnings'},
    /* CRM tab REMOVED (Michelle, 1 Aug 2026) — master data lives in the SSOT and is
       edited ONLY in the web operator console; keeping an app edit surface risked
       divergence. vCRM() etc. kept as dead code for the trip-history drill-down. */
  ],
  driver: [
    {id:'myjobs', ico:'🗂️', label:'My Jobs'},
    /* "To fix" — Michelle's framing, 1 Sep 2026, and it is the better front door than making the
       driver page back through the Job Card day by day hunting for what he missed. One screen:
       everything from the last 7 days that still needs something and that the office has not
       closed yet. */
    {id:'fix',    ico:'🔧', label:'To fix'},
    {id:'card',   ico:'📋', label:'Job Card'},
    {id:'pay',    ico:'💵', label:'My Pay'},
    {id:'leave',  ico:'🌴', label:'Leave'},  /* Michelle, 20 Nov 2026 */
  ],
};
function curTab(){ return S.tab[S.role.kind]; }
function setTab(t){ S.tab[S.role.kind] = t; persist(); render(); }
function openRoleSheet(){
  const u = curUser();
  const isOp = u && u.role==='operator';
  openSheet(sheetTitle('Account') + `
    <div class="item">
      <span class="avatar lg" style="background:${u?u.color:'var(--brand-dark)'}">${isOp ? 'OP' : initials(u?u.name:'?')}</span>
      <div class="grow"><div class="title">${esc(u?u.name:'')}</div>
      <div class="sub">Signed in as ${isOp ? 'Operator / Office' : 'Driver'}</div></div>
    </div>
    ${isOp ? `
    <label class="f">👁️ VIEW A DRIVER'S APP <span style="font-weight:600">(see exactly what they see)</span></label>
    ${DRIVERS.map(d=>`
      <div class="item tap" onclick="viewAsDriver(${d.id})">
        ${avatarHTML(d)}
        <div class="grow"><div class="title">${esc(d.name)}</div><div class="sub">Driver ${d.id}</div></div>
        <span class="icon-btn">›</span>
      </div>`).join('')}` : ''}
    <p class="muted" style="margin:10px 0 8px">To use a different account, log out and sign in with that account's PIN.</p>
    <div style="margin:6px 0"><button class="btn" onclick="logout()">🔒 Log out / switch user</button></div>
    <p class="muted" style="margin-top:14px; text-align:center; font-size:11px">App build ${APP_BUILD}</p>`);
}
/* operator preview: view a driver's app without logging out (stays authed as operator) */
function viewAsDriver(id){
  S.viewAs = id;
  S.role = {kind:'driver', driverId:id};
  S.tab.driver = 'myjobs';
  persist(); closeSheet(); render();
  toast('👁️ Viewing '+driver(id).name+"'s app");
}
function exitViewAs(){
  delete S.viewAs;
  S.role = {kind:'operator', driverId:null};
  persist(); render();
}

/* ---------------- login ---------------- */
let loginSel = null;
function renderLogin(){
  $('#header').innerHTML = `<div class="lr-brand"><div class="lr-line1"><span class="lr-wm">LIRICH GROUP</span><span class="lr-cn">利瑞集团</span></div><div class="lr-tag">Enrichment of Resources</div><div class="hsub">Waste logistics · 23 Gul Drive</div></div>`;
  $('#nav').innerHTML = '';
  $('#fab').style.display = 'none';
  /* a personal link (?u=d3) locks this device to one driver's account */
  const lock = S.settings.lockUser ? USERS.find(x=>x.id===S.settings.lockUser && x.role==='driver') : null;
  if(lock && !loginSel) loginSel = lock.id;
  const list = lock ? [lock] : USERS;
  const u = USERS.find(x=>x.id===loginSel);
  /* Drivers never enter a PIN — they open their own personal link, and a driver only ever
     sees their own jobs and pay. The operator still does: that view holds every driver's
     pay, client pricing and the void controls, and there is no personal link for it. */
  const needsPin = !!(u && u.role==='operator');
  $('#main').innerHTML = `
    <div class="card" style="text-align:center; padding:24px 18px">
      <img src="logo.png" alt="Lirich Resources" style="width:132px; max-width:60%; height:auto; display:block; margin:0 auto 10px">
      <h2 style="justify-content:center; font-size:19px">Sign in to Lirich Resources</h2>
      <p class="muted" style="margin:4px 0 0">${lock ? 'This device is set up for '+esc(lock.name)+'.' : 'Tap your name to start.'}</p>
    </div>
    <div class="card">
      ${list.map(x=>`
        <div class="item tap" onclick="loginSel='${x.id}'; renderLogin()">
          <span class="avatar lg" style="background:${x.color}">${x.role==='operator'?'OP':initials(x.name)}</span>
          <div class="grow"><div class="title">${esc(x.name)}</div>
          <div class="sub">${x.role==='operator' ? 'Operator / Office' : 'Driver'}</div></div>
          ${loginSel===x.id ? '<span class="tag">SELECTED</span>' : ''}
        </div>`).join('')}
    </div>
    ${u && !needsPin ? `
    <div class="card">
      <div style="margin-top:2px"><button class="btn" onclick="doLogin()">🔓 Start — ${esc(u.name)}</button></div>
    </div>` : ''}
    ${u && needsPin ? `
    <div class="card">
      <label class="f">PIN — ${esc(u.name).toUpperCase()}</label>
      <input type="password" inputmode="numeric" id="login-pin" placeholder="••••" maxlength="6"
        onkeydown="if(event.key==='Enter') doLogin()">
      <div style="margin-top:12px"><button class="btn" onclick="doLogin()">🔓 Sign in</button></div>
    </div>` : ''}
    ${lock
      ? `<div class="card muted" style="text-align:center">This device is linked to ${esc(lock.name)}.<br><a href="#" onclick="unlockDevice(); return false">Unlock this device</a> (operator PIN needed)</div>`
      : `<div class="card muted" style="text-align:center">Drivers: just tap your name — no PIN.<br>Office/Operator PIN <b>1234</b></div>`}`;
  if(u && needsPin){ const el = $('#login-pin'); if(el) el.focus(); }
}
async function unlockDevice(){
  const pin = await lrPrompt('Operator PIN to unlock this device:', '', {okText:'Unlock'});
  if(pin===null) return;
  if(pin !== USERS[0].pin){ toast('❌ Wrong operator PIN'); return; }
  delete S.settings.lockUser;
  loginSel = null;
  persist(); renderLogin(); toast('Device unlocked — all accounts shown');
}
function doLogin(){
  const u = USERS.find(x=>x.id===loginSel);
  if(!u) return;
  /* only the operator account is PIN-gated — see renderLogin for why */
  if(u.role==='operator' && ((($('#login-pin')||{}).value)||'').trim() !== u.pin){ toast('❌ Wrong PIN — try again'); return; }
  S.auth = {userId:u.id};
  S.role = u.role==='operator' ? {kind:'operator', driverId:null} : {kind:'driver', driverId:u.driverId};
  loginSel = null;
  persist(); render();
  toast('Welcome, ' + u.name + ' 👋');
}
function logout(){
  S.auth = null; loginSel = null;
  persist(); closeSheet(); render();
}
async function resetDemo(){
  /* DISABLED for the live trial — the reset button was removed from the Account screen and this
     function is hard-blocked so no stale-cached device or console call can wipe the live database. */
  toast('⚠️ Database reset is disabled — this is live data');
  return;
  /* eslint-disable no-unreachable */
  const u = curUser();
  if(!u || u.role!=='operator'){ toast('⚠️ Only the operator can reset the database'); return; }
  if(!await lrConfirm('Reset ALL data in the central database back to the seed? Every device will see this.', {okText:'Reset', cancelText:'Keep', danger:true})) return;
  const keepUrl = S.settings.sheetUrl;
  S = seed(); S.settings.sheetUrl = keepUrl; persist();
  PhotoDB.clear().catch(()=>{});
  closeSheet();
  try{ await api('resetState', {state: sharedOf(S)}); }catch(e){}
  render(); toast('Database reset to seed ↺');
  await fetchSheetDB(); /* pull the Bin DB list in immediately, don't wait for a reload */
  render();
}

/* ---------------- render root ---------------- */
function render(){
  /* drivers get a bigger UI — sunlight, gloves, one-handed use */
  document.body.classList.toggle('big-ui', !!(S.auth && S.role && S.role.kind==='driver'));
  if(!S.auth){ renderLogin(); return; }
  /* if the saved tab no longer exists for this role (e.g. driver Bins page removed), fall back */
  if(!NAVS[S.role.kind].some(n=>n.id===curTab())) S.tab[S.role.kind] = NAVS[S.role.kind][0].id;
  renderHeader(); renderNav(); renderFab();
  const t = curTab();
  if(S.role.kind === 'operator'){
    if(t==='dash') vDash();
    else if(t==='jobs') vJobs();
    else if(t==='bins') vBins();
    else if(t==='earn') vEarnings();
    else vCRM();
  }else{
    if(t==='myjobs') vMyJobs();
    else if(t==='fix') vFix();
    else if(t==='card') vJobCard();
    else if(t==='leave') vLeave();
    else vMyPay();
  }
  /* operator preview banner — always on top while viewing a driver's app */
  if(S.viewAs && S.auth && S.auth.userId==='op'){
    const dn = driver(S.viewAs);
    $('#main').insertAdjacentHTML('afterbegin',
      `<div class="card" style="background:#fdf3dd; border:1px solid var(--amber); display:flex; align-items:center; gap:10px; margin-bottom:12px">
        <div class="grow"><b>👁️ Office preview</b> — you're seeing <b>${esc(dn?dn.name:'')}</b>'s app.</div>
        <button class="btn slim" onclick="exitViewAs()">◀ Back to Operator</button>
      </div>`);
  }
}
function renderHeader(){
  let sub, pill;
  if(S.role.kind==='operator'){
    sub = 'Waste logistics · 23 Gul Drive'; /* title already says Lirich Resources — don't repeat it */
    pill = `<span class="avatar" style="background:var(--brand-dark)">OP</span> Operator ▾`;
  }else{
    const d = driver(S.role.driverId);
    /* build marker: makes "am I on the new version?" answerable at a glance instead of a guess
       (1 Sep 2026 — a stale build cost an afternoon of chasing a bug that was already fixed) */
    sub = `Driver ${d.id} · ${fmtDate(TODAY)} · ${APP_BUILD}`;
    pill = `${avatarHTML(d)} ${esc(d.name)} ▾`;
  }
  $('#header').innerHTML = `
    <div class="lr-brand"><div class="lr-line1"><span class="lr-wm">LIRICH GROUP</span><span class="lr-cn">利瑞集团</span></div><div class="lr-tag">Enrichment of Resources</div><div class="hsub">${sub}</div></div>
    <button class="role-pill" onclick="openRoleSheet()">${pill}</button>`;
}
function renderNav(){
  $('#nav').innerHTML = NAVS[S.role.kind].map(n=>{
    /* the To-fix tab carries a live count, so a missed DO number is visible from every screen
       instead of only when the driver happens to open that tab */
    const c = (n.id==='fix' && S.role.kind==='driver') ? fixList().length : 0;
    return `<button class="${curTab()===n.id?'active':''}" onclick="setTab('${n.id}')">
      <span class="ico">${n.ico}</span>${n.label}${c?` <span class="tag" style="background:var(--amber);color:#fff">${c}</span>`:''}</button>`;
  }).join('');
}
function renderFab(){
  const fab = $('#fab');
  const t = curTab();
  if(S.role.kind==='operator' && (t==='jobs' || t==='dash')){ fab.style.display='block'; fab.textContent='＋ Assign job'; fab.onclick=()=>openJobForm(); }
  else if(S.role.kind==='operator' && t==='crm'){ fab.style.display='block'; fab.textContent='＋ Add'; fab.onclick=()=>openClientForm(); }
  else if(S.role.kind==='driver' && t==='myjobs' && !isTestMode()){ fab.style.display='block'; fab.textContent='＋ Add job'; fab.onclick=()=>openJobForm(); }
  else fab.style.display='none';
}

/* ============================================================
   OPERATOR · DASHBOARD
   ============================================================ */
function vDash(){
  /* KPIs are the real business only — test-account activity never counts */
  const jobsToday  = realOnly(S.jobs.filter(j=>j.date===TODAY));
  const openJobs   = jobsToday.filter(j=>j.status!=='done' && j.status!=='void');
  const trToday    = realOnly(tripsOn(TODAY));
  const payToday   = payOf(trToday);
  const binsOut    = S.bins.filter(b=>b.status==='client').length;
  const counts = {};
  BIN_STATUS.forEach(s=>counts[s.id] = S.bins.filter(b=>b.status===s.id).length);
  const colors = {unknown:'#9aa0a6', yard:'var(--brand)', client:'var(--amber)'};

  /* jobs a driver added themselves that the office hasn't confirmed yet */
  const toConfirm = realOnly(S.jobs.filter(j=>j._bydriver && !j._confirmed && j.status!=='void'));

  $('#main').innerHTML = `
    <div class="kpis">
      <div class="kpi amber"><div class="num">${openJobs.length}</div><div class="lbl">OPEN JOBS TODAY</div></div>
      <div class="kpi blue"><div class="num">${trToday.length}</div><div class="lbl">TRIPS LOGGED</div></div>
      <div class="kpi green"><div class="num">${money(payToday)}</div><div class="lbl">DRIVER PAY TODAY</div></div>
      <div class="kpi red"><div class="num">${binsOut}</div><div class="lbl">BINS AT CLIENTS</div></div>
    </div>

    ${toConfirm.length ? `<div class="card" style="background:#fdf3dd; box-shadow:none; padding:12px 14px; margin-bottom:12px; cursor:pointer" onclick="jobFilter='bydriver'; setTab('jobs')">
      <div style="font-weight:800; color:var(--amber)">⚠️ ${toConfirm.length} driver-added job${toConfirm.length===1?'':'s'} to confirm</div>
      <div class="muted" style="margin-top:3px">A driver set ${toConfirm.length===1?'a job':'these jobs'} and the price — tap to review and confirm.</div>
    </div>` : ''}

    <div style="margin-bottom:12px"><button class="btn" onclick="openJobForm()">➕ Assign a new job</button></div>

    <div class="card">
      <h2>🚛 Fleet today</h2>
      ${DRIVERS.filter(d=>!d.test || driverJobs(d.id, TODAY).length || driverTrips(d.id, TODAY).length).map(d=>{
        const jobs = driverJobs(d.id, TODAY).filter(j=>j.status!=='void');
        const done = jobs.filter(j=>j.status==='done').length;
        const onJob = jobs.some(j=>j.status==='in_progress');
        const tr = driverTrips(d.id, TODAY);
        return `<div class="item">
          ${avatarHTML(d)}
          <div class="grow">
            <div class="title">${esc(d.name)}
              ${onJob?'<span class="chip st-in_progress">ON A JOB</span>':''}</div>
            <div class="sub">Jobs ${done}/${jobs.length} done · ${tr.length} trip${tr.length===1?'':'s'} logged</div>
          </div>
          <div class="pay">${money(payOf(tr))}</div>
        </div>`;
      }).join('')}
    </div>

    <div class="card">
      <h2>🗑️ Bin inventory <span class="muted" style="font-weight:600">(${S.bins.length} bins)</span></h2>
      <div class="stackbar">${BIN_STATUS.map(s=>
        `<span style="width:${counts[s.id]/(S.bins.length||1)*100}%; background:${colors[s.id]}"></span>`).join('')}</div>
      <div class="legend">${BIN_STATUS.map(s=>
        `<span><span class="dot" style="background:${colors[s.id]}"></span>${s.label} ${counts[s.id]}</span>`).join('')}</div>
    </div>

    <div class="card">
      <h2>🗂️ Recent jobs</h2>
      ${S.jobs.slice(-5).reverse().map(jobRow).join('') || '<div class="empty">No jobs yet.</div>'}
    </div>`;
}

/* ============================================================
   JOBS (operator: all + filters · driver: mine)
   ============================================================ */
let jobFilter = 'all';
let jobDrvFilter = '';   /* Jobs tab: filter by driver (office fixing a finished job) */
let jobDateFilter = '';  /* Jobs tab: filter by job date */
let jobSearch = '';      /* Jobs tab: free-text search — DO number or driver name */
/* the DO number lives on the TRIP, not the job — resolve it for search + display */
function jobDONo(j){
  const t = S.trips.find(x=>x.jobId===j.id);
  if(!t) return '';
  return String(t.doNo || ('APP-T'+t.id));
}
/* ---- CLEARED = reviewed on Collections/DO *and* paid in a locked salary period ----
   Such a DO is archived in the console. It leaves the driver's Done list and can no longer
   be edited here: changing a record the driver has already been paid on would break the
   audit trail the office and any verifier rely on. */
function clearedSet(){
  return new Set((S.sheetDB && S.sheetDB.clearedDOs) || []);
}
function tripIsCleared(t){
  if(!t) return false;
  const s = clearedSet();
  if(!s.size) return false;
  return s.has(String(t.doNo || ('APP-T'+t.id)).toUpperCase());
}
function jobIsCleared(j){
  return tripIsCleared(S.trips.find(x=>x.jobId===j.id));
}
async function blockIfCleared(t){
  if(!tripIsCleared(t)) return false;
  await lrInfo('This DO has been checked by the office and the driver has already been paid for it.\n\nIt is archived under Cleared DOs in the console and can no longer be changed here.\n\nIf something is genuinely wrong, the office must unlock the salary period first.');
  return true;
}

/* ============================================================
   DRIVER SELF-CORRECTION WINDOW  (Michelle, 1 Sep 2026)
   ============================================================
   Yao Jun, in the management group: "请给我们改正的权限，有的输入错误，只能眼巴巴的看着"
   — give us permission to correct; some entries are wrong and we can only watch helplessly.
   He was right, and it was two separate walls: the Job Card only ever rendered TODAY, and the
   correction form inside a trip was gated `S.role.kind==='operator'`. So a driver could OPEN
   his own job, SEE "DO pending", and had no field to type into.

   The rule, decided with Michelle:
     - a driver may fix their OWN job for DRIVER_FIX_DAYS days,
     - and only until the office ticks it Reviewed on Collections/DO.
   That tick is the handoff. Before it, the driver is the one holding the paper and is the
   right person to correct at source. After it, the office has signed off and the record is
   theirs — editing past that point would silently invalidate a review already given.

   ⚠ This does NOT weaken the dMRV story, it strengthens it: a correction made by the person
   with the evidence, inside a named window, beats the office reconstructing it weeks later.
   Every change still goes through updateTrip → mirrorTrip → collections, attributed. */
const DRIVER_FIX_DAYS = 7;
function reviewedSet(){
  return new Set(((S.sheetDB && S.sheetDB.reviewedDOs) || []).map(x=>String(x).toUpperCase()));
}
function tripIsReviewed(t){
  if(!t) return false;
  const s = reviewedSet();
  if(!s.size) return false;
  return s.has(String(t.doNo || ('APP-T'+t.id)).toUpperCase());
}
/* 2 Nov 2026 (Michelle): a DO the office REJECTED is not paid. The trip STAYS on this card,
   struck through with the office's reason, so the driver sees what happened instead of finding a
   smaller number with no explanation. The office's own job card drops it entirely - deliberate,
   and that half lives in the console. The edit lock is unchanged: rejecting is office-only, so
   `reviewedDOs` still carries these DOs and tripIsReviewed() still locks them.
   Tolerant of either payload shape until the sync function settles on one. */
function rejectedMap(){
  const raw = (S.sheetDB && S.sheetDB.rejectedDOs) || null;
  if(!raw) return {};
  const o = {};
  if(Array.isArray(raw)){
    raw.forEach(x => { if(x && x.do_no) o[String(x.do_no).toUpperCase()] = String(x.reason || x.reject_reason || ''); });
    return o;
  }
  Object.keys(raw).forEach(k => { o[String(k).toUpperCase()] = String(raw[k] || ''); });
  return o;
}
function tripIsRejected(t){
  if(!t) return false;
  return Object.prototype.hasOwnProperty.call(rejectedMap(), String(t.doNo || ('APP-T'+t.id)).toUpperCase());
}
function tripRejectReason(t){
  if(!t) return '';
  return rejectedMap()[String(t.doNo || ('APP-T'+t.id)).toUpperCase()] || '';
}
/* date maths on the YYYY-MM-DD strings the app stores.
   ⚠ Do NOT use toISOString() here — it converts to UTC, and at SGT (+8) a local midnight
   comes back as the PREVIOUS day. Local getters only. */
function shiftDay(ds, n){
  const d = new Date(ds + 'T12:00:00'); /* noon keeps it clear of any DST/rounding edge */
  d.setDate(d.getDate() + n);
  const p = x => String(x).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
}
function daysAgo(ds){
  if(!ds) return 1e9;
  return Math.round((new Date(TODAY + 'T12:00:00') - new Date(ds + 'T12:00:00')) / 86400000);
}
/* null = the driver may edit it; otherwise the reason it is locked */
function driverFixLock(t){
  if(!t) return 'missing';
  if(t.driverId !== S.role.driverId) return 'notyours';
  if(tripIsCleared(t)) return 'cleared';   /* test cleared BEFORE reviewed — more specific */
  if(tripIsReviewed(t)) return 'reviewed';
  /* ⚠⚠ FAIL CLOSED while the server has not sent reviewedDOs yet. Without that list we cannot
     tell whether the office has already signed a job off, so we allow the driver to FILL IN what
     is missing but never to OVERWRITE a value that is already there. That removes the deploy-order
     hazard completely: this app is safe to ship before or after the sync function. */
  if(!(S.sheetDB && S.sheetDB.reviewedDOs) && !fixNeeds(t).length) return 'pending';
  const n = daysAgo(t.date);
  if(n < 0 || n >= DRIVER_FIX_DAYS) return 'window';
  return null;
}
async function blockDriverFix(t){
  const why = driverFixLock(t);
  if(!why) return false;
  if(why === 'cleared') return await blockIfCleared(t);
  if(why === 'reviewed'){
    await lrInfo('The office has already checked this DO on Collections/DO, so it is now their record.\n\nIf something is still wrong, tell the office and they will correct it for you.');
  }else if(why === 'pending'){
    await lrInfo('This job is already complete, and the app cannot yet tell whether the office has checked it.\n\nYou can still fill in anything that is MISSING — look under the 🔧 To fix tab. To change something that is already filled in, ask the office.');
  }else if(why === 'notyours'){
    await lrInfo('This job belongs to another driver.');
  }else{
    await lrInfo('You can fix your own jobs for ' + DRIVER_FIX_DAYS + ' days.\n\nThis one is older than that, so please ask the office to correct it.');
  }
  return true;
}

/* ---- the "To fix" list ----
   Michelle, 1 Sep 2026: rather than making the driver page back through the Job Card day by day
   hunting for what he missed, give him one screen of jobs the office has not closed yet.
   Selection = his own trips, inside the fix window, not cleared, not reviewed, AND still missing
   something. Oldest first, because those are the ones about to fall out of the window.
   ⭐ That last condition is also what makes this safe to ship ahead of the sync-function change:
   until the server sends reviewedDOs, tripIsReviewed() is false — but the list still only ever
   contains INCOMPLETE jobs, which are by definition the ones the office has not signed off. */
function fixNeeds(t){
  const miss = [];
  /* REL is a day rate with no client DO — never chase the driver for one (Michelle, 4 Sep 2026).
     The weighing is still required, and it is what closes the route. */
  if(isRelTrip(t)){
    /* nothing to chase but the weight */
  } else if(isDisposalTrip(t)){
    /* the facility's receipt is the document for this trip — chase the photo, not a DO number */
    if(!tripHasReceiptPhoto(t)) miss.push('receipt photo');
  } else if(!t.doNo){
    miss.push('DO number');
  }
  if(t.weight == null && t.doType !== 'vessel') miss.push('weight');
  return miss;
}
function fixList(){
  if(!S.role || S.role.kind !== 'driver') return [];
  if(isTestMode()) return [];
  return S.trips
    .filter(t => t.driverId === S.role.driverId && !driverFixLock(t) && fixNeeds(t).length)
    .sort((a,b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id);
}
function vFix(){
  const L = fixList();
  $('#main').innerHTML = `
    <div class="card">
      <h2>🔧 To fix</h2>
      <div class="muted" style="margin:2px 0 12px">Jobs from the last ${DRIVER_FIX_DAYS} days that still need something and that the office has not closed yet. Oldest first — those drop off soonest.</div>
      ${L.length ? L.map(t=>{
        const c = client(t.clientId), n = daysAgo(t.date), left = DRIVER_FIX_DAYS - n;
        return `<div class="item tap" onclick="openTripDetail(${t.id})">
          <div class="grow">
            <div class="title">${esc(c?c.name:'?')}</div>
            <div class="sub">📅 ${fmtDate(t.date)} · ${n===0?'today':n===1?'yesterday':n+' days ago'}</div>
            <div class="sub" style="color:var(--amber);font-weight:700">⚠️ missing ${fixNeeds(t).join(' + ')}</div>
          </div>
          <div class="pay" style="font-size:12px">${left} day${left===1?'':'s'} left</div>
        </div>`;
      }).join('') : '<div class="empty">✅ Nothing to fix — every job in the last ' + DRIVER_FIX_DAYS + ' days is complete.</div>'}
    </div>`;
}
function jobRow(j){
  const c = client(j.clientId), d = driver(j.driverId), ty = ttype(j.task);
  return `<div class="item tap" onclick="openJobDetail(${j.id})">
    <div class="grow">
      <div class="title">${esc(c?c.name:'?')} <span class="chip st-${j.status}">${STATUS_LABEL[j.status]}</span>${j._test?' <span class="chip st-void">TEST</span>':''}${j._bydriver?(j._confirmed?' <span class="chip st-done">BY DRIVER ✓</span>':' <span class="chip st-assigned">BY DRIVER — CONFIRM</span>'):''}</div>
      <div class="sub">${esc(c?cSite(c,j.siteIdx).addr:'')}</div>
      <div class="sub">${esc(ty?ty.label:j.task)} · ${esc(j.binSize)} ${esc(j.waste)} · ${d?esc(d.name):'—'}</div>
      <div class="sub">📅 ${fmtDate(j.date)}</div>
    </div>
    <div class="pay">${ty && !ty.perKm ? money(ty.base) : 'by km'}</div>
  </div>`;
}
function vJobs(){
  const officeJobs = S.jobs.filter(j=>!j._test);
  const byDriverCount = officeJobs.filter(j=>j._bydriver).length;
  const F = [['all','All'],['assigned','Assigned'],['in_progress','In progress'],['done','Done'],['void','Void']];
  if(byDriverCount) F.push(['bydriver','By driver']); /* only show the tab once a driver has added one */
  /* office needs to find a finished job fast when the console shows a problem, so the
     status chips are joined by a driver picker and a date picker (Michelle, 14 Aug 2026) */
  const list = officeJobs.filter(j=> (jobFilter==='all' ? true
      : jobFilter==='bydriver' ? !!j._bydriver
      : j.status===jobFilter))
    .filter(j=> jobDrvFilter ? String(j.driverId)===String(jobDrvFilter) : true)
    .filter(j=> jobDateFilter ? j.date===jobDateFilter : true)
    .filter(j=>{
      if(!jobSearch) return true;
      const q = jobSearch.trim().toLowerCase();
      if(!q) return true;
      const dn = jobDONo(j).toLowerCase();
      const dv = ((driver(j.driverId)||{}).name || '').toLowerCase();
      return dn.indexOf(q) !== -1 || dv.indexOf(q) !== -1;
    })
    .slice().sort((a,b)=> String(b.date||'').localeCompare(String(a.date||'')) || (b.id-a.id));
  const drvSel = `<select id="jf-fdrv" onchange="jobDrvFilter=this.value; render()" style="flex:1 1 46%">
      <option value="">All drivers</option>
      ${DRIVERS.map(d=>`<option value="${d.id}" ${String(jobDrvFilter)===String(d.id)?'selected':''}>${esc(d.name)}</option>`).join('')}
    </select>`;
  const dateSel = `<input type="date" id="jf-fdate" value="${esc(jobDateFilter||'')}" onchange="jobDateFilter=this.value; render()" style="flex:1 1 34%">`;
  /* re-render on each keystroke wipes the box, so put the caret back straight after */
  const searchBox = `<input type="search" id="jf-fq" value="${esc(jobSearch)}" placeholder="🔍 Search DO number or driver name"
      oninput="jobSearch=this.value; render(); var b=document.getElementById('jf-fq'); if(b){b.focus(); b.setSelectionRange(b.value.length,b.value.length);}"
      style="flex:1 1 100%">`;
  const clearBtn = (jobDrvFilter||jobDateFilter||jobSearch)
    ? `<button class="btn ghost slim" style="flex:0 0 auto" onclick="jobDrvFilter='';jobDateFilter='';jobSearch='';render()">✕ Clear</button>` : '';
  $('#main').innerHTML = `
    <div class="ftabs">${F.map(([id,l])=>{
      const n = id==='all' ? officeJobs.length
        : id==='bydriver' ? byDriverCount
        : officeJobs.filter(j=>j.status===id).length;
      return `<button class="${jobFilter===id?'on':''}" onclick="jobFilter='${id}'; render()">${l} (${n})</button>`;
    }).join('')}</div>
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:10px">${searchBox}${drvSel}${dateSel}${clearBtn}</div>
    <div class="muted" style="margin-bottom:8px;font-size:12px">Showing <b>${list.length}</b> job${list.length===1?'':'s'}, newest first${jobDrvFilter?' · '+esc(driver(Number(jobDrvFilter)).name):''}${jobDateFilter?' · '+esc(jobDateFilter):''}${jobSearch?' · 🔍 '+esc(jobSearch):''}</div>
    <div style="margin-bottom:10px"><button class="btn" onclick="openJobForm()">➕ Assign a new job</button></div>
    <div class="card">${list.map(jobRow).join('') || '<div class="empty">No jobs match these filters.</div>'}</div>`;
}
/* big, one-tap driver card — action button lives right on the card */
/* a finished job is only "truly done" when nothing is still pending. Right now the one pending
   item is the weighbridge weight: a weighable job (not Sell/Dump/vessel) that is done but has no
   gross weight yet is NOT finished — it stays in the top list with an Add-weight button. */
function weightPending(j){
  if(j.status!=='done') return false;
  const t = S.trips.find(x=>x.jobId===j.id);
  /* "weighed" = a weight record exists, INCLUDING an explicit 0 (client-weighed jobs) */
  if(!t || t.weight != null) return false;
  /* every LAND job gets a weight (dump/disposal sites weigh at the bridge; recyclables sold by weight);
     only vessel jobs are volume-based and never weighed. Enter 0 if the client weighs it. */
  if(t.doType==='vessel') return false;
  return true;
}
function driverJobCard(j){
  const c = clientForJob(j);
  const site = cSite(c, j.siteIdx);
  const person = jobContact(j);
  const started = j.status==='in_progress';
  const wp = weightPending(j);        /* finished but weighbridge weight still missing */
  const trip = j._ephemeral ? TEST_TRIP : S.trips.find(t=>t.jobId===j.id);
  const hasWeight = trip && trip.weight != null;
  /* weighing (phase 2) only unlocks once every required BIN photo for this job type is
     actually on the trip — a Save-for-later with bin photos still missing must not let the
     driver skip ahead to weighing before that proof exists. DO photo is excluded on purpose:
     the DO/paperwork can follow separately and shouldn't block the weighbridge step. */
  const requiredKinds = jobFlow(j).photos.filter(p=>p.req && p.k!=='do').map(p=>p.k);
  const hasAllRequired = trip && requiredKinds.every(k => (trip.photos||[]).some(p=>p.kind===k));
  const badge = wp ? {cls:'run', txt:'⚖️ WEIGH PENDING'} : started ? {cls:'run', txt:'IN PROGRESS'} : {cls:'go', txt:'NEW'};
  return `<div class="djob">
    <div class="djob-h" style="display:flex; align-items:center; gap:6px; flex-wrap:wrap">
      <span>${esc(c?c.name:'?')}</span>
      <span class="djob-badge ${badge.cls}">${badge.txt}</span>
      <span style="margin-left:auto; font-size:11px; font-weight:700; color:var(--muted)">📅 ${fmtDate(j.date)}</span></div>
    <div class="djob-sub">📍 ${esc(site.addr||site.label)}</div>
    <div class="djob-sub"><b>🛠️ ${esc(jobTypeLabel(j))}${j.price?` · 💵 ${money(jobPay(j))}`:''}</b></div>
    <div class="djob-sub muted">🗑️ ${esc(j.binSize)} · ${esc(j.waste)}</div>
    ${j.dumpTo?`<div class="djob-sub muted">♻️ Dispose to: <b>${esc(j.dumpTo)}</b></div>`:''}
    ${j.instructions?`<div class="djob-sub muted">📝 ${esc(j.instructions)}</div>`:''}
    ${!j._ephemeral && person && person.phone?`<a href="https://wa.me/65${esc(person.phone)}" target="_blank" style="text-decoration:none"><button class="btn wa" style="margin-top:10px">💬 Call ${esc(person.name||'customer')}</button></a>`:''}
    ${wp
      ? `<button class="btn djob-act" onclick="openWeighForm(${trip.id})">⚖️ Add weight</button>`
      : started
        ? `${DraftDB.failed.has(draftKey(j.id)) ? '<div class="djob-sub" style="color:var(--red);font-weight:800;margin-top:6px">⚠️ NOT SENT YET — kept on this phone. It sends by itself when there is signal; or open it and press Done.</div>' : ''}<button class="btn djob-act" onclick="openTripForm({jobId:${j.id}})">${(trip || DraftDB.keys.has(draftKey(j.id))) ? '📸 Continue job' : '📸 Start job'}</button>`
        : `<button class="btn djob-act" onclick="acceptJob(${j.id})">▶️ Accept job</button>`}
    ${!wp && trip && !hasWeight ? `<button class="btn ghost" style="margin-top:8px" onclick="openWeighForm(${trip.id})">⚖️ Add weight</button>` : ''}
    ${j.status!=='done' ? `<button class="btn ghost slim" style="margin-top:8px; color:var(--red); border-color:var(--red)" onclick="voidJob(${j.id})">🚫 Cancel job</button>` : ''}
  </div>`;
}
/* v102: a long Late list (up to 96 on one phone, 9 Dec) rendered every card on every tap - the 5 newest show, the rest on request */
let SHOW_ALL_LATE = false;
function vMyJobs(){
  /* ⚠⚠ REVERTED 1 Sep 2026 (Michelle): a job needing a weight is NOT done, so it must NOT sit in
     "Done today". A job has TWO parts before it can close — (1) the e-DO: signature + photos,
     (2) the WEIGHT. An explicit 0 counts as weighed (client-weighed jobs), but a blank does not.
     An earlier edit the same day moved unweighed jobs into Done; that was wrong and is undone.
     TOP list = active work: jobs not yet done, PLUS finished jobs whose weighbridge weight is
     still pending (not truly finished → stay up top with an Add-weight button).
     BOTTOM "Done today" = jobs actually finished TODAY with nothing pending. Truly-finished jobs
     from earlier days drop off My Jobs entirely (they live in the Job Card).
     VOIDED jobs show only on the day they were voided, then drop off the next day. Future-dated
     jobs stay hidden until their date arrives. */
  fetchFleetOrders();
  const mine = driverJobs(S.role.driverId).filter(j=>j.date<=TODAY);
  const isOpen = j => j.status!=='done' && j.status!=='void';
  /* TODAY's work + anything needing a weigh (newest first) */
  const todayActive = mine.filter(j=> (isOpen(j) && j.date===TODAY) || weightPending(j)).slice().reverse();
  /* LATE = still-open jobs carried over from earlier days, oldest → newest */
  const late      = mine.filter(j=> isOpen(j) && j.date<TODAY).sort((a,b)=> a.date<b.date?-1:(a.date>b.date?1:0));
  /* cleared = office-reviewed AND paid: it lives in the console archive, so it drops off here */
  const doneToday = mine.filter(j=> j.status==='done' && !weightPending(j) && j.date===TODAY && !jobIsCleared(j)).slice().reverse();
  const voided    = mine.filter(j=> j.status==='void' && j.voidedOn===TODAY).slice().reverse();
  $('#main').innerHTML = `
    <h2 style="margin:8px 2px 12px; font-size:17px">🗂️ My jobs — ${fmtDate(TODAY)}</h2>
    ${isTestMode()?`<div class="card" style="background:#fff7e8;border:1px solid var(--amber)"><b>TEST ONLY</b> — copied from Yao Jun’s newest job${testJob()?' #'+testJob()._sourceJobId:''}. Photos stay in this browser session; no job, trip or photo is sent to the office.</div>`:''}
    ${fleetOrdersHTML()}
    ${todayActive.map(driverJobCard).join('') || (late.length?'':'<div class="card empty">No jobs right now. 👍</div>')}
    ${late.length?`<h2 style="margin:18px 2px 8px; font-size:15px; color:var(--red)">⏰ Late jobs (${late.length}) — from earlier days</h2>${(SHOW_ALL_LATE || late.length<=5 ? late : late.slice(-5)).map(driverJobCard).join('')}${!SHOW_ALL_LATE && late.length>5 ? `<button class="btn ghost" style="width:100%;margin-top:6px" onclick="SHOW_ALL_LATE=true;render()">Show all ${late.length} late jobs</button>` : ''}`:''}
    ${doneToday.length?`<div class="card"><h2>✅ Done today (${doneToday.length})</h2>${doneToday.map(j=>{
      const c=client(j.clientId);
      const t=S.trips.find(x=>x.jobId===j.id);
      const w = t && t.weight && t.weight.gross;
      return `<div class="item"><div class="grow"><div class="title">${esc(c?c.name:'?')}</div>
        <div class="sub">✅ finished${w?' · ⚖️ '+t.weight.net+' kg':''}</div></div></div>`;
    }).join('')}</div>`:''}
    ${voided.length?`<div class="card"><h2>🚫 Voided today (${voided.length})</h2>${voided.map(j=>{
      const c=client(j.clientId);
      return `<div class="item"><div class="grow"><div class="title" style="opacity:.55">${esc(c?c.name:'?')}</div>
        <div class="sub">🚫 Voided${j._voidReason?' · '+esc(j._voidReason):''} — kept in the office record, off your list tomorrow</div></div></div>`;
    }).join('')}</div>`:''}`;
}
/* phase 2 of a trip: DO+bin photos were taken at the client site; the weighbridge
   is back at the office (30-60 min drive) — the driver adds the scale photos here */
function openWeighForm(tripId){
  const t = S.trips.find(x=>x.id===tripId); if(!t) return;
  tripPhotos = [];
  existingTripPhotos = [];
  const c = client(t.clientId);
  openSheet(sheetTitle(`⚖️ Weighbridge — ${doLabel(t)}`) + `
    <div class="muted" style="margin-bottom:6px">${esc(c?c.name:'')} — snap the scale display, the app reads the number.</div>
    <label class="f">📷 WEIGHT — GROSS (kg)</label>
    <input type="file" accept="image/*" multiple id="tf-photo-gross" onchange="onPhotoAdd(this,'gross')">
    <div class="thumbs" id="tf-thumbs-gross"></div>
    <label class="f">📷 WEIGHT — TARE (kg)</label>
    <input type="file" accept="image/*" multiple id="tf-photo-tare" onchange="onPhotoAdd(this,'tare')">
    <div class="thumbs" id="tf-thumbs-tare"></div>
    <div class="muted" id="tf-ocr" style="margin-top:6px"></div>
    <div class="grid3">
      <div><label class="f">GROSS (kg)</label><input type="number" id="tf-gross" min="0" placeholder="from photo" oninput="tfNet()"></div>
      <div><label class="f">TARE (kg)</label><input type="number" id="tf-tare" min="0" placeholder="from photo" oninput="tfNet()"></div>
      <div><label class="f">NET (kg)</label><input type="number" id="tf-net" readonly></div>
    </div>
    <div id="tf-netwarn" style="display:none;margin-top:8px;padding:9px 11px;border-radius:10px;background:#fdecec;border:1px solid #d33;color:#b00;font-weight:800;font-size:13px"></div>
    <div class="muted" style="margin-top:6px;font-size:12px">If the client weighs it (not us), tap "Client weighs" to finish with 0.</div>
    <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">
      <button class="btn" onclick="saveWeigh(${t.id})">✅ Save weighbridge</button>
      <button class="btn ghost" onclick="$('#tf-gross').value=0;$('#tf-tare').value=0;tfNet();saveWeigh(${t.id})">Client weighs — finish (0)</button>
    </div>`);
}
async function saveWeigh(id){
  const t = S.trips.find(x=>x.id===id); if(!t) return;
  if(await blockIfCleared(t)) return;
  /* 0 is a VALID weight — some jobs are weighed by the client, not us. Only block a truly blank entry. */
  const gv=($('#tf-gross').value||'').trim(), tv=($('#tf-tare').value||'').trim();
  if(gv==='' && tv===''){ toast('⚠️ Enter the weight — or tap "Client weighs" to finish with 0'); return; }
  const gross = Number(gv)||0, tare = Number(tv)||0;
  /* NET can never be negative: gross is the FULL truck, tare the EMPTY one. Block the save
     and tell the driver plainly rather than letting a wrong-way-round weight reach the office. */
  if(!netIsValid(gross, tare)){
    tfNet();
    const swap = await lrConfirm('NET weight is negative (' + (gross-tare) + ' kg).\n\nGROSS = the FULL truck (heavier).\nTARE = the EMPTY truck (lighter).\n\nThey look entered the wrong way round. Swap them?\n\nGROSS ' + tare + ' kg  ·  TARE ' + gross + ' kg  ·  NET ' + (tare-gross) + ' kg', {okText:'Swap them', cancelText:'Let me re-enter'});
    if(!swap) return;
    tfSwapWeights();
    return saveWeigh(id);
  }
  /* a disposal trip cannot close without the facility's receipt — that receipt IS the
     evidence for this trip, and each trip has its own */
  /* 2 Oct 2026 (Michelle): receipt photo made OPTIONAL — never blocks the save. A missing
     receipt still shows under the driver's 🔧 To fix tab (fixNeeds) so it can be added later. */
  if(isDisposalTrip(t) && !tripHasReceiptPhoto(t)){
    toast('Saved without receipt photo — add it later under 🔧 To fix');
  }
  closeSheet(); toast('Saving weighbridge…');
  /* upload the scale photos to Drive, then attach weight + photos to the existing trip */
  const jobtag = t.jobId ? t.jobId : ('T'+t.id);
  const newPhotos = []; const cnt = {gross:0, tare:0};
  for(const p of tripPhotos){
    if(p.kind!=='gross' && p.kind!=='tare') continue;
    cnt[p.kind]++;
    try{
      const rec = await api('addPhoto', {b64:p.full.split(',')[1], name:(p.kind==='gross'?'GROSS':'TARE')+'-'+jobtag+'-'+cnt[p.kind]+'.jpg'});
      if(rec && rec.id){
        rec.kind = p.kind; newPhotos.push(rec);
        PhotoDB.put({id:rec.id, full:p.full, thumb:p.thumb, clientId:t.clientId, driverId:t.driverId, date:t.date, createdAt:Date.now()}).catch(()=>{});
      }
    }catch(e){}
  }
  const patch = {
    weight: {gross, tare, net: gross-tare, ticket:(t.weight && t.weight.ticket)||''},
    photos: (t.photos||[]).concat(newPhotos),
  };
  /* Time Weigh = first weight photo's capture time — photo-stamped and locked like every other time */
  const wts = tripPhotos.filter(p=>(p.kind==='gross'||p.kind==='tare') && p.ts).map(p=>p.ts);
  if(wts.length && !t.tWeight) patch.tWeight = Math.min.apply(null, wts);
  await api('updateTrip', {id, patch});
  tripPhotos = [];
  render(); toast('⚖️ Weighbridge saved — office updated ✅');
}

function openJobDetail(id){
  const j = S.jobs.find(x=>x.id===id); if(!j) return;
  const c = client(j.clientId), d = driver(j.driverId), ty = ttype(j.task);
  const isDriver = S.role.kind==='driver';
  const mine = isDriver && j.driverId===S.role.driverId;
  const site = cSite(c, j.siteIdx);
  const person = jobContact(j);
  openSheet(sheetTitle(`Job #${j.id} <span class="chip st-${j.status}">${STATUS_LABEL[j.status]}</span>`) + `
    <div class="card" style="box-shadow:none; background:var(--bg); margin:8px 0">
      <div class="title" style="font-weight:800; font-size:15px">${esc(c.name)} <span class="tag ${c.type}">${c.type.toUpperCase()}</span></div>
      <div class="muted" style="margin-top:4px">📍 ${esc(site.label)}${site.label?' — ':''}${esc(site.addr)}</div>
      ${person?`<div class="muted">👤 ${esc(person.name)} ${person.phone?'· '+esc(person.phone):''}</div>`:''}
      <div class="muted" style="margin-top:6px">🛠️ ${esc(ty?ty.label:j.task)} · ${esc(j.binSize)} · ${esc(j.waste)}</div>
      ${j.dumpTo?`<div class="muted">♻️ Dump to: ${esc(j.dumpTo)}</div>`:''}
      ${j.instructions?`<div class="muted" style="margin-top:6px">📝 ${esc(j.instructions)}</div>`:''}
      ${S.role.kind==='operator' && Number(j.otherFeeAmount)>0?`<div class="muted" style="margin-top:6px">➕ Others — ${esc(j.otherFeeReason||'')} · +${money(j.otherFeeAmount)}</div>`:''}
      <div class="muted" style="margin-top:6px">🚛 ${d?esc(d.name):'Unassigned'} · ${fmtDate(j.date)}${j.startedAt?` · ▶️ started ${fmtTime12(j.startedAt)}`:''}</div>
      <div class="muted" style="margin-top:6px">💵 Base pay: <b>${ty && !ty.perKm ? money(ty.base) : '$1.50 × km'}</b></div>
    </div>
    ${person && person.phone?`<a href="https://wa.me/65${esc(person.phone)}" target="_blank" style="text-decoration:none"><button class="btn wa" style="margin-bottom:8px">💬 WhatsApp ${esc(person.name||c.name)}</button></a>`:''}
    ${mine && j.status==='assigned' ? `<button class="btn" onclick="acceptJob(${j.id})">▶️ Accept job</button>` : ''}
    ${mine && j.status==='in_progress' ? `<button class="btn" onclick="closeSheet(); openTripForm({jobId:${j.id}})">📋 Log trip / DO for this job</button>` : ''}
    ${S.role.kind==='operator' && j._bydriver ? (j._confirmed
      ? `<div class="card" style="box-shadow:none; background:var(--brand-soft); color:var(--brand); margin:8px 0; padding:10px 12px; font-weight:700; font-size:13px">✅ Added by ${esc(j._driver||'driver')} · confirmed by office${j._confirmedAt?' · '+fmtDate(j._confirmedAt.slice(0,10)):''}</div>`
      : `<div class="card" style="box-shadow:none; background:#fdf3dd; margin:8px 0; padding:11px 12px">
          <div style="font-weight:800; color:var(--amber); font-size:13px">⚠️ Added by ${esc(j._driver||'driver')} — needs confirming</div>
          <div class="muted" style="margin-top:5px">Driver set this job themselves. Check the client, job type and price below, then confirm.</div>
          <div style="margin-top:6px; font-weight:700">🛠️ ${esc(jobTypeLabel(j))} · 💵 <b>${money(jobPay(j))}</b></div>
          <div style="margin-top:9px"><button class="btn" onclick="confirmDriverJob(${j.id})">✅ Confirm this job</button></div>
        </div>`) : ''}
    ${S.role.kind==='operator' && j.status!=='void' ? `
      <button class="btn" style="margin:8px 0 2px" onclick="closeSheet(); openJobForm(null, ${j.id})">✏️ Edit job <span style="font-weight:600; opacity:.8">${j.status==='done'?'(finished — corrections flow to the console)':'(office correction)'}</span></button>` : ''}
    ${S.role.kind==='operator' && j.status!=='void' ? `
      <label class="f">REASSIGN DRIVER</label>
      <div class="row">
        <select id="jd-driver" class="grow">${DRIVERS.map(x=>`<option value="${x.id}" ${x.id===j.driverId?'selected':''}>${esc(x.name)}</option>`).join('')}</select>
        <button class="btn slim" onclick="reassignJob(${j.id})">Save</button>
      </div>
      <div style="margin-top:10px"><button class="btn danger" onclick="voidJob(${j.id})">🚫 Void job</button></div>` : ''}`);
}
async function acceptJob(id){
  const now = Date.now();
  const startedAt = new Date(now).toTimeString().slice(0,5); /* moment the driver pressed Accept */
  closeSheet();
  if(id===-1 && isTestMode()){
    Object.assign(testJob(), {status:'in_progress', startedAt, acceptedAtMs:now});
    render(); openTripForm({jobId:id}); return;
  }
  await api('updateJob', {id, patch:{status:'in_progress', startedAt, acceptedAtMs:now}});
  render();
  toast(`Job accepted at ${fmtTime12(startedAt)} — safe driving! 🚛`);
  openTripForm({jobId:id}); /* straight into the job — no second tap needed */
}
function fmtTime12(t){
  if(!t) return '';
  let [h,m] = t.split(':').map(Number);
  const ap = h>=12 ? 'PM' : 'AM'; h = h%12 || 12;
  return h + ':' + String(m).padStart(2,'0') + ' ' + ap;
}
async function reassignJob(id){
  const driverId = Number($('#jd-driver').value);
  closeSheet();
  await api('updateJob', {id, patch:{driverId, _driver: driver(driverId).name}});
  render(); toast('Job reassigned to '+driver(driverId).name);
}
async function voidJob(id){
  if(id===-1 && isTestMode()){
    testJob().status='void'; TEST_TRIP=null; render(); toast('Test job cleared from this session'); return;
  }
  const invoiced = S.trips.some(t=>t.jobId===id && t.invoiced);
  if(invoiced){ await lrInfo('This job has an invoiced trip and cannot be cancelled.'); return; }
  const isDriver = S.role.kind==='driver';
  const msg = isDriver
    ? 'Cancel this job? Use this if the client cancelled. It drops off your list tomorrow and the office keeps a record — you do not need to do anything else.'
    : 'Void this job? It stays on record in the Trips sheet (marked VOID) for dispute purposes, but disappears from active lists.';
  const ok = await lrConfirm(msg, {okText: isDriver ? 'Cancel job' : 'Void job', cancelText: 'Keep job', danger:true});
  if(!ok) return;
  /* drivers are NOT asked for a reason — cancelling is one tap; the office reconciles it later */
  const reason = isDriver ? 'Client cancelled' : ((await lrPrompt('Reason for voiding (optional):', ''))||'').trim();
  closeSheet();
  const by = isDriver ? ((driver(S.role.driverId)||{}).name || 'driver') : 'office';
  await api('voidJob', {id, voidedOn:TODAY, reason, by});
  render(); toast(isDriver ? 'Job cancelled — office notified' : 'Job voided');
}
/* operator confirms a job a driver added themselves — records who/when in the shared state
   (persists in the Supabase app_state blob, syncs to every device). Frontend-only, no schema change. */
async function confirmDriverJob(id){
  closeSheet();
  await api('updateJob', {id, patch:{_confirmed:true, _confirmedAt:new Date().toISOString()}});
  render(); toast('Driver job confirmed ✅');
}

/* #24: when set, the job form is EDITING an existing un-accepted job instead of adding one */
let JF_EDIT = null;
let JF_PREFILL = null;   /* the planned order this Add-job form was opened from (31 Aug 2026) */
let JF_PENDING = null;   /* handed to the next openJobForm() call, then consumed */
function openJobForm(presetClientId, editJobId){
  if(isTestMode()){ toast('Test Driver cannot create shared jobs'); return; }
  /* the same form serves both roles. A DRIVER adding their own job doesn't pick a driver
     (it's them) and doesn't set surcharges (those are office fees) — everything else is
     identical, and the job they create flows through the exact same accept→e-DO→weigh path. */
  const isDriver = S.role.kind==='driver';
  const editJob = editJobId!=null ? S.jobs.find(x=>x.id===editJobId) : null;
  JF_EDIT = editJob || null;
  JF_PREFILL = JF_PENDING; JF_PENDING = null;   /* consume a prefill queued by openJobFromOrder */
  if(editJob) presetClientId = editJob.clientId; /* prefill the client type-ahead */
  openSheet(sheetTitle(isDriver ? 'Add a job' : (editJob ? `Edit job #${editJob.id}` : 'Assign a job')) + `
    <p class="muted">${isDriver
      ? 'Add a job you\'re doing that wasn\'t assigned to you. It goes to your list and the office sees it too.'
      : 'This replaces the WhatsApp message to the driver. Client, yard and contact pull from the CRM database.'}</p>
    <label class="f">JOB DATE <span style="font-weight:600">(defaults to today${isDriver?'':' — pick ahead to schedule in advance'})</span></label>
    <input type="date" id="jf-date" value="${editJob ? esc(editJob.date||TODAY) : TODAY}">
    <label class="f">CLIENT <span style="font-weight:600">(type to search)</span></label>
    <input id="jf-client" list="jf-clientlist" autocomplete="off" placeholder="Type customer name…" oninput="jfClientChanged()" value="${presetClientId?esc((client(presetClientId)||{}).name||''):''}">
    <datalist id="jf-clientlist">${pickableClients().map(c=>`<option value="${esc(c.name)}"></option>`).join('')}</datalist>
    <label class="f">YARD / ADDRESS</label>
    <select id="jf-site" onchange="jfSiteChanged()"></select>
    <label class="f">CONTACT PERSON <span style="font-weight:600">(from the CRM)</span></label>
    <select id="jf-contact"></select>
    <label class="f">ON-SITE CONTACT FOR THIS JOB <span style="font-weight:600">(optional — overrides the contact above, for this job only)</span></label>
    <div class="grid2">
      <div><input id="jf-cname-ovr" placeholder="Name (optional)" value="${editJob?esc(editJob.contactName||''):''}"></div>
      <div><input id="jf-cphone-ovr" inputmode="tel" placeholder="Phone (optional)" value="${editJob?esc(editJob.contactPhone||''):''}"></div>
    </div>
    <label class="f">JOB TYPE &amp; PRICE <span style="font-weight:600">(${isDriver?'your pay for this job':'the driver sees this price'} — set per site)</span></label>
    <select id="jf-jobtype" onchange="jfJobTypeChanged()">${jobTypeOptions(presetClientId||S.clients[0].id, 0)}</select>
    <div id="jf-qtywrap" style="display:none;margin-top:6px">
      <label class="f" id="jf-qtylabel">HOW MANY 660L BINS AT THIS LOCATION? <span style="font-weight:600">(the price above is per bin)</span></label>
      <input type="number" id="jf-qty" min="1" step="1" value="${editJob&&editJob.binQty?editJob.binQty:1}" onchange="jfPriceHint()" oninput="jfPriceHint()">
    </div>
    <div class="muted" id="jf-pricehint" style="margin-top:4px"></div>
    ${isDriver ? '' : `<label class="f">DRIVER · VEHICLE</label>
    <select id="jf-driver">${driverSelectOptions()}</select>`}
    <div class="grid2">
      <div><label class="f">BIN TYPE</label>
        <select id="jf-size">${binOptions().map(s=>`<option>${esc(s)}</option>`).join('')}</select></div>
      <div><label class="f">WASTE TYPE</label>
        <select id="jf-waste">${selOpts(wasteOptions(), wasteOptions()[0])}</select></div>
    </div>
    <label class="f">DUMPING LOCATION <span style="font-weight:600">(shows as "Dispose to" on the driver's job)</span></label>
    <select id="jf-dump" onchange="autoDistance();jfPriceHint()"><option value="">— select —</option>${dumpSelectHTML(editJob?editJob.dumpTo:'', isLirichClient(presetClientId||S.clients[0].id))}</select>
    <label class="f">DISTANCE — YARD ➜ DUMPING (KM) <span style="font-weight:600">(auto-estimated, adjust if needed)</span></label>
    <input type="number" id="jf-dist" step="0.1" min="0" placeholder="auto" value="${editJob&&editJob.distance?editJob.distance:''}">
    ${isDriver ? '' : `<label class="f">SURCHARGES / EXTRA FEES (TICK IF ANY) <span style="font-weight:600">(added to driver pay; editable after the job is done)</span></label>
    <div id="jf-sur">${SURCHARGES.map(s=>`
      <label class="checkline"><input type="checkbox" value="${s.id}" ${editJob&&(editJob.surcharges||[]).includes(s.id)?'checked':''}> ${esc(s.label)}
        <span class="amt">+${money(s.amt)}</span></label>`).join('')}
      <label class="checkline"><input type="checkbox" id="jf-other" onchange="jfOtherFeeToggled()" ${editJob&&(editJob.otherFeeReason||Number(editJob.otherFeeAmount)>0)?'checked':''}> Others</label>
      <div id="jf-other-fields" class="grid2" style="display:none;margin:4px 0 8px">
        <div><label class="f">REASON</label><input id="jf-other-reason" maxlength="120" placeholder="Reason for extra pay" value="${editJob?esc(editJob.otherFeeReason||''):''}"></div>
        <div><label class="f">AMOUNT ($)</label><input id="jf-other-amount" type="number" min="0.01" step="0.01" placeholder="0.00" value="${editJob&&Number(editJob.otherFeeAmount)>0?Number(editJob.otherFeeAmount):''}"></div>
      </div></div>`}
    <div class="muted" id="jf-sync" style="margin-top:4px">Options come from the "Customer DB" tab of the Google Sheet.</div>
    <label class="f">${isDriver?'NOTES':'INSTRUCTIONS FOR DRIVER'}</label>
    <textarea id="jf-notes" rows="2" placeholder="Gate code, contact on site, timing…">${editJob?esc(editJob.instructions||''):''}</textarea>
    <div style="margin-top:16px"><button class="btn" onclick="saveJob()">${isDriver?'Add job':(editJob?'Save changes':'Assign job')}</button></div>`);
  jfClientChanged();
  jfOtherFeeToggled();
  /* edit mode: apply the remaining stored values once the selects exist (jfClientChanged
     already restored site/contact/jobtype from JF_EDIT) */
  if(editJob){
    if($('#jf-driver')) $('#jf-driver').value = String(editJob.driverId);
    if($('#jf-size') && editJob.binSize) $('#jf-size').value = editJob.binSize;
    if($('#jf-waste') && editJob.waste) $('#jf-waste').value = editJob.waste;
    if($('#jf-dump')) $('#jf-dump').value = editJob.dumpTo || '';
    jfJobTypeChanged(true); /* show the qty box + live price, keep the saved bin type */
  }
  refreshJobFormOptions();
}
function jfOtherFeeToggled(){
  const cb=$('#jf-other'), fields=$('#jf-other-fields');
  if(fields) fields.style.display=cb&&cb.checked?'grid':'none';
}
/* live-refresh the pulldowns from the Google Sheet while the form is open */
function refreshJobFormOptions(){
  fetchSheetDB().then(ok=>{
    const note = $('#jf-sync');
    /* B5b (20 Oct 2026): there is no Google Sheet any more - this is Supabase, and on 20 Oct
       this exact path was failing while the quota was exhausted. Say what is actually wrong,
       and say that the job can still be saved, because now it can (see B2 in saveJob). */
    if(!ok){ if(note) note.textContent = '⚠️ Cannot reach the customer list right now - you can still type the name and save the job.'; return; }
    const keep = (sel, rebuild)=>{
      const el = $(sel); if(!el) return;
      const v = el.value; el.innerHTML = rebuild;
      if([...el.options].some(o=>o.value===v || o.text===v)) el.value = v;
    };
    keep('#jf-driver', driverSelectOptions());
    keep('#jf-size', binOptions().map(s=>`<option>${esc(s)}</option>`).join(''));
    keep('#jf-waste', selOpts(wasteOptions()));
    keep('#jf-dump', '<option value="">— select at trip time —</option>'+dumpSelectHTML('', isLirichClient(jfClientId())));
    const dl = $('#jf-clientlist');
    if(dl){ dl.innerHTML = pickableClients().map(c=>`<option value="${esc(c.name)}"></option>`).join(''); jfClientChanged(); }
    if(note) note.textContent = '✅ Options synced live from the Google Sheet ("Customer DB" tab).';
  });
}
/* resolve the typed customer name in the type-ahead back to a client id */
function jfClientId(){
  const v=($('#jf-client').value||'').trim().toLowerCase();
  const c=pickableClients().find(x=>(x.name||'').toLowerCase()===v);
  return c?c.id:'';
}
function jfClientChanged(){
  const c = client(jfClientId());
  if(!c) return; /* still typing / no exact customer match yet */
  $('#jf-site').innerHTML = (c.sites||[]).map((s,i)=>
    `<option value="${i}">${esc(s.label)}${s.label?' — ':''}${esc(s.addr)}</option>`).join('')
    || '<option value="0">— no address on file —</option>';
  $('#jf-contact').innerHTML = (c.contacts||[]).map((p,i)=>
    `<option value="${i}">${esc(p.name)}${p.phone?' · '+esc(p.phone):''}</option>`).join('')
    || '<option value="0">— no contact on file —</option>';
  /* #24 edit mode: restore the job's saved site/contact before pricing the job type */
  if(JF_EDIT && JF_EDIT.clientId===c.id){
    $('#jf-site').value = String(JF_EDIT.siteIdx||0);
    $('#jf-contact').value = String(JF_EDIT.contactIdx||0);
  }
  /* a job opened from a planned order restores here too: refreshJobFormOptions() re-runs this
     function once the Sheet answers, and would otherwise wipe the prefill */
  if(JF_PREFILL && $('#jf-site') && $('#jf-site').options.length > (JF_PREFILL.siteIdx||0))
    $('#jf-site').value = String(JF_PREFILL.siteIdx||0);
  const wantType = (JF_EDIT && JF_EDIT.clientId===c.id) ? JF_EDIT.jobType
                 : (JF_PREFILL ? JF_PREFILL.jobType : undefined);
  if($('#jf-jobtype')) $('#jf-jobtype').innerHTML = jobTypeOptions(c.id, Number($('#jf-site').value)||0, wantType); /* prices are per-site */
  autoDistance();
  jfRefreshDump();   /* switching to/from Lirich re-labels the dumping list with prices */
  jfJobTypeChanged(!!JF_PREFILL);   /* keepBin: the order's bin type wins over the default */
  if(JF_PREFILL){
    const P = JF_PREFILL, set = (sel,v) => {
      const el = $(sel);
      if(el && v && [...el.options].some(x=>x.value===v || x.text===v)) el.value = v;
    };
    set('#jf-size', P.binType); set('#jf-waste', P.waste);
    if($('#jf-date') && P.date) $('#jf-date').value = P.date;
    if($('#jf-qty') && P.binQty>1) $('#jf-qty').value = String(P.binQty);
    if($('#jf-notes') && P.notes && !$('#jf-notes').value.trim()) $('#jf-notes').value = P.notes;
    jfPriceHint();
  }
}
/* re-price when the yard/address changes — the same client can charge differently per site */
function jfSiteChanged(){
  autoDistance();
  const c = client(jfClientId());
  if(c && $('#jf-jobtype')) $('#jf-jobtype').innerHTML = jobTypeOptions(c.id, Number($('#jf-site').value)||0);
  jfJobTypeChanged();
}
/* Compactor / 660L pre-fill the matching bin type (still changeable — an odd job must
   never become impossible to record), and 660L reveals the bin-count box. */
function jfJobTypeChanged(keepBin){
  const jt = $('#jf-jobtype') ? $('#jf-jobtype').value : '';
  const want = JOBTYPE_BIN[jt];
  const sizeSel = $('#jf-size');
  /* keepBin = reopening a saved job: never overwrite a bin type the operator chose */
  if(want && !keepBin && sizeSel && [...sizeSel.options].some(o=>o.value===want)) sizeSel.value = want;
  const wrap = $('#jf-qtywrap');
  if(wrap){
    /* v84 (20 Nov 2026, Michelle/office): a DRIVER no longer sets a trip count on a Dump job - each
       trip is its own job with its own DO and weight, so the NEA record and the pay always match
       (18 Oct: one Dump typed as 5 trips carried 1 trip of NEA data and was later re-keyed as 4 more,
       paying 9). The 660L bin count stays. The office (operator mode) keeps the box. */
    const on = QTY_JOB_TYPES.includes(jt) && !(jt==='Dump' && S.role.kind==='driver');
    wrap.style.display = on ? 'block' : 'none';
    /* the box counts bins for 660L and trips for Dump - say which, so nobody guesses */
    const qlab = $('#jf-qtylabel');
    if(qlab && on) qlab.innerHTML = (jt==='Dump')
      ? 'HOW MANY TRIPS? <span style="font-weight:600">(the price above is per trip)</span>'
      : 'HOW MANY 660L BINS AT THIS LOCATION? <span style="font-weight:600">(the price above is per bin)</span>';
    if(!on && $('#jf-qty')) $('#jf-qty').value = 1;
  }
  jfPriceHint();
}
/* what the driver will actually be paid for this job, shown live while the form is filled */
function jfUnitPrice(){
  const sel = $('#jf-jobtype') && $('#jf-jobtype').selectedOptions[0];
  const base = sel ? (Number(sel.dataset.price)||0) : 0;
  return isLirichClient(jfClientId()) ? dumpRate($('#jf-dump') ? $('#jf-dump').value : '') : base;
}
function jfQty(){
  const jt = $('#jf-jobtype') ? $('#jf-jobtype').value : '';
  if(!QTY_JOB_TYPES.includes(jt)) return 1;
  if(jt==='Dump' && S.role.kind==='driver') return 1;   /* v84: one Dump job = one trip for drivers */
  return Math.max(1, Math.floor(Number(($('#jf-qty')||{}).value)||1));
}
function jfPriceHint(){
  const el = $('#jf-pricehint'); if(!el) return;
  const unit = jfUnitPrice(), qty = jfQty(), lir = isLirichClient(jfClientId());
  const dump = $('#jf-dump') ? $('#jf-dump').value : '';
  let msg;
  if(lir && !dump) msg = 'Lirich job — pick a dumping location to set the price.';
  else if(lir && !unit) msg = `No Dump rate set yet for ${dump} — add it in the operator console.`;
  else if(qty > 1) msg = `${money(unit)} x ${qty} ${$('#jf-jobtype')&&$('#jf-jobtype').value==='Dump'?'trips':'bins'} = ${money(unit*qty)}`;
  else msg = lir ? `Priced by dumping location (${dump}): ${money(unit)}` : '';
  el.textContent = msg;
}
async function saveJob(){
  if(isTestMode()){ toast('Test Driver cannot save shared jobs'); return; }
  const isDriver = S.role.kind==='driver';
  /* a driver adding a job assigns it to themselves; the operator picks the driver */
  const driverId = isDriver ? S.role.driverId : Number($('#jf-driver').value);
  const cid = jfClientId();
  const c = client(cid);
  /* B2 (20 Oct 2026): this used to refuse the save outright. A customer added in the console
     Master data does not reach this blob until master.upsert mirrors it, so on 20 Oct two
     drivers could not book real work that was standing in front of them. The job is now kept
     with the typed name and flagged _crmPending; the office attaches the real CRM record from
     the console (collection.set_customer), which already patches the name through. */
  const typedClient = (($('#jf-client') || {}).value || '').trim();
  if(!c && !typedClient){ toast('⚠️ Type the customer name'); return; }
  const jobType = $('#jf-jobtype').value;
  /* price rules (11 Aug 2026): a Lirich job is priced by its dumping location, not by
     the pickup site; a 660L job is priced per bin. Everything else is the site price. */
  const unitPrice = jfUnitPrice();
  const binQty = jfQty();
  const price = Math.round(unitPrice * binQty * 100) / 100;
  /* B4 (20 Oct 2026): 71 trips are priced $0. A zero price is legitimate for some work, so
     this warns and still saves rather than blocking - but it can no longer happen unnoticed.
     A customer that is not in the blob yet has no price to find, so that case is not nagged. */
  if(!(price > 0) && c){
    const ok = await lrConfirm('This job is priced $0.00, so it will pay nothing.\n\nSave it anyway?',
      {okText:'Save at $0', cancelText:'Go back and fix'});
    if(!ok) return;
  }
  const cOvrName = ($('#jf-cname-ovr').value||'').trim();
  const cOvrPhone = ($('#jf-cphone-ovr').value||'').trim();
  let otherFeeReason='', otherFeeAmount=0;
  if(!isDriver && $('#jf-other') && $('#jf-other').checked){
    otherFeeReason = ($('#jf-other-reason').value||'').trim();
    otherFeeAmount = Number($('#jf-other-amount').value);
    if(!otherFeeReason){ toast('⚠️ Add a reason for the Other fee'); return; }
    if(!Number.isFinite(otherFeeAmount) || otherFeeAmount<=0){ toast('⚠️ Enter an Other fee amount greater than $0'); return; }
    otherFeeAmount = Math.round(otherFeeAmount*100)/100;
  }
  const j = {
    clientId: cid,
    siteIdx: Number($('#jf-site').value)||0, contactIdx: Number($('#jf-contact').value)||0,
    contactName: cOvrName, contactPhone: cOvrPhone, /* per-job on-site contact override (blank = use CRM contact) */
    jobType, price, unitPrice, binQty,
    surcharges: $$('#jf-sur input:checked:not(#jf-other)').map(i=>i.value), /* driver form has none → [] */
    binSize: $('#jf-size').value, waste: $('#jf-waste').value || 'General',
    dumpTo: $('#jf-dump').value,
    distance: Number($('#jf-dist').value) || 0,
    instructions: $('#jf-notes').value.trim(),
    driverId,
    status:'assigned', date: $('#jf-date').value || TODAY, createdAt: TODAY+'T'+new Date().toTimeString().slice(0,5),
  };
  if(!isDriver){ j.otherFeeReason=otherFeeReason; j.otherFeeAmount=otherFeeAmount; }
  if(isDriver) j._bydriver = true; /* so the office can see this one was added by the driver, not assigned */
  if(JF_PREFILL && !JF_EDIT) j._order = JF_PREFILL.order_no; /* links the job back to its planned order */
  /* denormalised display fields for the Google Sheet "Jobs" tab */
  j._client = c ? c.name : typedClient; j._addr = cSite(c, j.siteIdx).addr;
  if(!c) j._crmPending = true; /* office must attach the CRM record - see B2 above */
  j._contact = (jobContact(j)||{}).name || ''; j._contactPhone = (jobContact(j)||{}).phone || '';
  j._driver = driver(driverId).name; j._task = jobType;
  if(isTestDriver(driverId)) j._test = true; /* keeps the test account out of the Sheet + reports */
  /* #24: EDIT an existing un-accepted job — patch it instead of adding a new one */
  if(JF_EDIT){
    const target = S.jobs.find(x=>x.id===JF_EDIT.id);
    /* Michelle, 14 Aug 2026: the OFFICE may correct a job at any stage, including a finished
       one — that is how a console problem gets fixed from the app. Drivers still cannot edit
       a job once it is under way; a voided job is never editable. */
    if(target && isDriver && target.status!=='assigned'){
      JF_EDIT = null; closeSheet();
      await lrInfo('This job has already been accepted — only the office can change it now.');
      render(); return;
    }
    const editId = JF_EDIT.id; JF_EDIT = null;
    delete j.status; delete j.createdAt; /* keep the original status + created time */
    closeSheet(); toast('Saving changes…');
    await api('updateJob', {id: editId, patch: j});
    /* The console reads the TRIP, not the job — so an office correction on a finished job
       must also patch the trip fields the SSOT mirrors, or the change would never reach
       Collections/DO. Weight, times and photos are the driver's record and stay untouched. */
    const tr = S.trips.find(x=>x.jobId===editId);
    if(tr){
      const tpatch = {
        clientId: j.clientId, jobSiteIdx: j.siteIdx, jobType: j.jobType,
        waste: j.waste, disposeTo: j.dumpTo, price: j.price, binQty: j.binQty,
        distance: j.distance, surcharges: j.surcharges,
        ...(isDriver?{}:{otherFeeReason:j.otherFeeReason||'',otherFeeAmount:Number(j.otherFeeAmount)||0}),
        _client: j._client, _addr: j._addr, _type: j.jobType || tr._type,
      };
      tpatch._surch = surchargeSummary({...tr,...tpatch});
      tpatch._pay = tripPay({...tr,...tpatch});
      await api('updateTrip', {id: tr.id, patch: tpatch});
      toast('✅ Job + DO updated — console will show the change');
    }
    render();
    toast(`Job #${editId} updated ✅ — the driver sees the new details`);
    return;
  }
  closeSheet(); toast('Saving job to database…');
  JF_PREFILL = null;
  await api('addJob', {job:j});
  render();
  toast(isDriver ? 'Job added to your list ✅ — the office can see it too' : `Job assigned to ${driver(driverId).name} ✅ — it's on their phone now`);
}

/* ============================================================
   DRIVER · JOB CARD
   ============================================================ */
/* Official DRIVER DAILY JOB CARD print — matches the paper template (08 Operations Samples
   "2) driver job card.jpeg"): SN | Customer & Location | Bin In/Out | Time Start/End |
   Dispose To | Tonnage | Trip Charge | Remarks, with totals + signature blocks. */
/* fixed driver -> vehicle assignment (Michelle, 31 Jul 2026) — mirrors the operator console JC_VEH */
const DRIVER_VEHICLE = {'KARTHIK':'XE5457Y','SATHISH':'XE6221D','LIU':'XE8496P','KUMAR':'XE4491D','YAOJUN':'XE7126P','YAO JUN':'XE7126P'};
function driverVehicle(name){
  const k=(name||'').trim().toUpperCase().replace(/\s+/g,' ');
  return DRIVER_VEHICLE[k] || DRIVER_VEHICLE[k.replace(/ /g,'')] || '';
}
function jobCardHTML(driverId, date){
  const d = driver(driverId) || {name:''};
  const trips = driverTrips(driverId, date);
  const rows = [];
  trips.forEach((t,i)=>{
    const c = client(t.clientId);
    const j = t.jobId ? S.jobs.find(x=>x.id===t.jobId) : null;
    const addr = j ? (cSite(client(j.clientId), j.siteIdx)||{}).addr||'' : '';
    const ton = (t.tonnage!=null && t.tonnage!=='') ? t.tonnage : (t.weight!=null ? t.weight : '');
    rows.push(`<tr><td class="c">${i+1}</td><td>${esc(c?c.name:'')}${addr?`<div class="jc-sub">${esc(addr)}</div>`:''}</td>
      <td class="c">${esc(t.binIn||'')}</td><td class="c">${esc(t.binOut||'')}</td>
      <td class="c">${esc(t.timeStart||'')}</td><td class="c">${esc(t.timeEnd||'')}</td>
      <td class="c">${esc(t.disposeTo||(j&&j.dumpTo)||'')}</td><td class="c">${esc(ton)}</td>
      <td class="r">${tripIsRejected(t)?`<s>${tripPay(t)?money(tripPay(t)):''}</s>`:(tripPay(t)?money(tripPay(t)):'')}</td><td>${esc(t.remarks||'')}${tripIsRejected(t)?`<div class="jc-sub"><b>REJECTED</b>${tripRejectReason(t)?' — '+esc(tripRejectReason(t)):''}</div>`:''}</td></tr>`);
  });
  for(let i=trips.length;i<10;i++){ rows.push(`<tr class="blank"><td class="c">${i+1}</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>`); }
  return `<!doctype html><html><head><meta charset="utf-8"><title>Driver Daily Job Card — ${esc(d.name)} ${esc(fmtDate(date))}</title>
  <style>
    body{font-family:Arial,Helvetica,sans-serif; color:#111; max-width:860px; margin:18px auto; padding:0 14px; font-size:12.5px}
    .jc-co{font-weight:800; font-size:15px; text-align:center}
    .jc-title{font-weight:800; font-size:13.5px; text-align:center; text-decoration:underline; margin:2px 0 10px}
    .jc-head{display:flex; justify-content:space-between; gap:18px; margin:8px 0 10px}
    .jc-head .f{flex:1} .jc-head b{display:inline-block; min-width:64px}
    .jc-line{border-bottom:1px solid #333; display:inline-block; min-width:150px; padding:0 4px}
    table.jc{width:100%; border-collapse:collapse; font-size:12px}
    table.jc th, table.jc td{border:1px solid #444; padding:5px 6px; vertical-align:top}
    table.jc th{background:#f0f0f0; font-size:11px; text-transform:uppercase}
    td.c{text-align:center} td.r{text-align:right}
    .jc-sub{font-size:10.5px; color:#555}
    tr.blank td{height:26px}
    .jc-tot{display:flex; gap:26px; margin-top:10px; font-size:12.5px}
    .jc-tot b{margin-right:6px}
    .jc-sig{display:flex; gap:26px; margin-top:26px}
    .jc-sig .s{flex:1} .jc-sig .l{border-top:1px solid #333; margin-top:34px; font-size:11px; color:#444; padding-top:3px}
    .jc-note{margin-top:14px; font-size:10.5px; font-style:italic; color:#555}
    .jc-actions{margin:14px 0; display:flex; gap:10px}
    .jc-actions button{padding:9px 15px; border-radius:8px; border:none; font-weight:700; font-size:13px; cursor:pointer}
    .jc-print{background:#050A30; color:#fff} .jc-close{background:#eee}
    @media print{ .jc-actions{display:none} body{margin:0; max-width:none} }
  </style></head><body>
    <div class="jc-actions"><button class="jc-print" onclick="window.print()">🖨️ Print / Save as PDF</button><button class="jc-close" onclick="window.close()">Close</button></div>
    <div class="jc-co">LIRICH RESOURCES PTE LTD</div>
    <div class="jc-title">DRIVER DAILY JOB CARD</div>
    <div class="jc-head">
      <div class="f"><b>DRIVER:</b> <span class="jc-line">${esc(d.name)}</span></div>
      <div class="f"><b>VEHICLE:</b> <span class="jc-line">${esc(driverVehicle(d.name)||'')||'&nbsp;'}</span></div>
      <div class="f"><b>DATE:</b> <span class="jc-line">${esc(fmtDate(date))}</span></div>
    </div>
    <table class="jc">
      <tr><th rowspan="2">SN</th><th rowspan="2">Customer &amp; Location</th><th colspan="2">Bin No.</th><th colspan="2">Time</th><th rowspan="2">Dispose To</th><th rowspan="2">Tonnage</th><th rowspan="2">Trip Charge</th><th rowspan="2">Remarks</th></tr>
      <tr><th>In</th><th>Out</th><th>Start</th><th>End</th></tr>
      ${rows.join('')}
    </table>
    <div class="jc-tot">
      <div><b>TOTAL TRIPS OF DAY:</b> ${trips.length}</div>
      <div><b>TOTAL TRIP CHARGE:</b> ${money(payOf(trips))}</div>
      <div><b>MILEAGE START:</b> ______</div>
      <div><b>MILEAGE END:</b> ______</div>
    </div>
    <div class="jc-sig">
      <div class="s"><div class="l">DRIVER SIGNATURE</div></div>
      <div class="s"><div class="l">CHECKED BY</div></div>
      <div class="s"><div class="l">APPROVED BY</div></div>
    </div>
    <div class="jc-note">Generated from the Lirich driver app — completed jobs for the day. Please submit the job card when finishing work.</div>
  </body></html>`;
}
/* Job Card day being viewed; null = today. The card stays a PER-DAY document because that is
   what the official printed job card is — the driver just gets to page back over the fix
   window instead of being pinned to today (Michelle, 1 Sep 2026). */
let jcDay = null;
function jcDays(){ const out=[]; for(let i=0;i<DRIVER_FIX_DAYS;i++) out.push(shiftDay(TODAY,-i)); return out; }
function jcChip(ds){
  const W = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const d = new Date(ds + 'T12:00:00');
  return W[d.getDay()] + ' ' + d.getDate() + '/' + (d.getMonth()+1);
}
function jcPick(ds){ jcDay = ds; render(); }
function printJobCard(){
  const w = window.open('', '_blank');
  if(!w){ toast('⚠️ Pop-up blocked — allow pop-ups to print the job card'); return; }
  w.document.write(jobCardHTML(S.role.driverId, jcDay || TODAY));
  w.document.close();
}
function vJobCard(){
  const d = driver(S.role.driverId);
  const day = jcDay || TODAY;
  const trips = driverTrips(d.id, day);
  const isDriver = S.role.kind === 'driver';
  /* count what is still fixable on each day, so a DO missed last Tuesday is visible from the
     chip row without the driver tapping through all seven days looking for it */
  const gaps = ds => driverTrips(d.id, ds).filter(t => !t.doNo && !driverFixLock(t)).length;
  $('#main').innerHTML = `
    <div class="card">
      <h2>📋 Daily Job Card — ${esc(d.name)} · ${fmtDate(day)}</h2>
      ${isDriver ? `<div class="muted" style="margin:2px 0 8px">Look back ${DRIVER_FIX_DAYS} days and fix anything you missed — until the office checks it.</div>` : ''}
      <div style="display:flex;gap:6px;overflow-x:auto;padding:2px 0 10px">
        ${jcDays().map(x=>{
          const g = isDriver ? gaps(x) : 0;
          return `<button class="btn ${x===day?'':'ghost'} slim" style="white-space:nowrap" onclick="jcPick('${x}')">${x===TODAY?'Today':jcChip(x)}${g?` <span class="tag" style="background:#fdf3dd;color:var(--amber)">${g}</span>`:''}</button>`;
        }).join('')}
      </div>
      <div style="margin:4px 0 10px"><button class="btn slim" onclick="printJobCard()">🖨️ Print job card (official format)</button></div>
      <table class="jt">
        <thead><tr><th>#</th><th>CUSTOMER / BIN</th><th>TIME</th><th class="right" style="text-align:right">CHARGE</th></tr></thead>
        <tbody>
        ${trips.map((t,i)=>{
          const c = client(t.clientId), ty = ttype(t.typeId);
          /* weighbridge phase 2: finished trips live here now, so the driver adds the
             back-at-yard weight from the Job Card. Only weighable jobs (not Sell/Dump/vessel). */
          const needsWeight = (t.weight == null) && t.doType!=='vessel';
          const lock = isDriver ? driverFixLock(t) : 'notyours';
          return `<tr onclick="openTripDetail(${t.id})" style="cursor:pointer">
            <td>${i+1}</td>
            <td><b>${esc(c?c.name:'?')}</b><br><span class="muted">${esc(ty?ty.label:'')}${t.binOut?' · out '+esc(t.binOut):''}${t.binIn?' · in '+esc(t.binIn):''} · ${doLabel(t)}</span>${isDriver && needsWeight ? `<br><button class="btn slim" style="margin-top:6px" onclick="event.stopPropagation(); openWeighForm(${t.id})">⚖️ Add weight</button>` : ''}${isDriver && !lock ? `<br><button class="btn ghost slim" style="margin-top:6px" onclick="event.stopPropagation(); openTripDetail(${t.id})">✏️ Fix${t.doNo?'':' — add DO no.'}</button>` : ''}${isDriver && lock==='reviewed' && !tripIsRejected(t) ? '<br><span class="muted">🔒 checked by the office</span>' : ''}${tripIsRejected(t) ? `<br><span class="tag" style="background:#fdeaea; color:#b4231f; font-weight:800">REJECTED — NOT PAID</span>${tripRejectReason(t)?`<br><span class="muted">✏️ ${esc(tripRejectReason(t))}</span>`:''}` : ''}</td>
            <td>${esc(t.timeStart||'—')}<br>${esc(t.timeEnd||'')}</td>
            <td style="text-align:right">${tripIsRejected(t)?`<span style="text-decoration:line-through; color:var(--muted)">${money(tripPay(t))}</span>`:`<b>${money(tripPay(t))}</b>`}</td>
          </tr>`;
        }).join('') || `<tr><td colspan="4"><div class="empty">No trips logged on ${fmtDate(day)}.${day===TODAY?' Open a job from My Jobs to start.':''}</div></td></tr>`}
        </tbody>
        ${trips.length?`<tfoot><tr><td colspan="3">Total trip charge</td><td style="text-align:right; color:var(--brand)">${money(payOf(trips))}</td></tr></tfoot>`:''}
      </table>
    </div>`;
}

/* ============================================================
   TRIP / DO FORM (core screen)
   ============================================================ */
/* ================= v104 (Michelle 16 Dec 2026: "don't want temporary fix") =================
   SAVED ON THE PHONE FIRST. Until v103 a job being filled in lived only in the open form:
   closing it (backdrop tap, X, back gesture) threw it away, and saveTrip() closed the form
   BEFORE talking to the server, so a failed send lost everything too - and on a resumed job a
   photo or signature that failed to upload was dropped without a word while the screen said
   "Sent". Now every field, photo and the signature of an open job is written to this phone's
   own database (IndexedDB, store lirich-drafts) as it is entered, and is only removed when the
   server has confirmed the whole save. Nothing here talks to the server. */
const DraftDB = {
  NAME:'lirich-drafts', STORE:'kv', _db:null, ok:false, keys:new Set(), failed:new Set(),
  open(){
    if(this._db) return Promise.resolve(this._db);
    return new Promise((res, rej)=>{
      let rq; try{ rq = indexedDB.open(this.NAME, 1); }catch(e){ return rej(e); }
      rq.onupgradeneeded = ()=>{ rq.result.createObjectStore(this.STORE); };
      rq.onsuccess = ()=>{ this._db = rq.result; this.ok = true; res(this._db); };
      rq.onerror = ()=>rej(rq.error);
    });
  },
  _tx(mode, fn){
    return this.open().then(db=>new Promise((res, rej)=>{
      const tx = db.transaction(this.STORE, mode); const st = tx.objectStore(this.STORE);
      let out; try{ out = fn(st); }catch(e){ return rej(e); }
      tx.oncomplete = ()=>res(out && 'result' in out ? out.result : undefined);
      tx.onerror = ()=>rej(tx.error); tx.onabort = ()=>rej(tx.error);
    }));
  },
  get(k){ return this._tx('readonly', st=>st.get(k)).catch(()=>null); },
  put(k, v){ this.keys.add(k); if(v && v.failed) this.failed.add(k); else this.failed.delete(k);
    return this._tx('readwrite', st=>st.put(v, k)).then(()=>true).catch(()=>false); },
  del(k){ this.keys.delete(k); this.failed.delete(k);
    return this._tx('readwrite', st=>st.delete(k)).then(()=>true).catch(()=>false); },
  /* on open: learn which jobs hold a draft (so the job card can say so) and drop drafts older than 14 days */
  async boot(){
    try{
      const db = await this.open(); const cut = Date.now() - 14*86400e3;
      await new Promise(res=>{
        const tx = db.transaction(this.STORE, 'readwrite'); const st = tx.objectStore(this.STORE);
        const rq = st.openCursor();
        rq.onsuccess = ()=>{ const c = rq.result; if(!c) return;
          const v = c.value || {};
          if((v.savedAt||0) < cut) c.delete();
          else { this.keys.add(c.key); if(v.failed) this.failed.add(c.key); }
          c.continue(); };
        tx.oncomplete = res; tx.onerror = res; tx.onabort = res;
      });
    }catch(e){}
    try{ if(navigator.storage && navigator.storage.persist) navigator.storage.persist(); }catch(e){}
  },
};
const draftKey = jobId => 'job:' + jobId;
let DRAFT_JOB = null, DRAFT_T = null, DRAFT_RESTORING = false;
function draftActiveJob(){
  const el = $('#tf-job'); if(!el || !$('#overlay') || !$('#overlay').classList.contains('open')) return null;
  if(!(S.role && S.role.kind==='driver') || isTestMode()) return null;
  const id = Number(el.value)||0; return id > 0 ? id : null;
}
function draftCollect(){
  const fields = {};
  $('#sheet').querySelectorAll('input, select, textarea').forEach(el=>{
    if(!el.id || el.type==='file' || el.type==='hidden') return;
    fields[el.id] = (el.type==='checkbox' || el.type==='radio') ? {c: !!el.checked} : {v: el.value};
  });
  const cv = $('#tf-sig-pad');
  let sig = '';
  try{ if(cv && cv._hasInk) sig = cv.toDataURL('image/png'); }catch(e){}
  return {v:1, savedAt: Date.now(), fields, sig,
    photos: (tripPhotos||[]).map(p=>({id:p.id, full:p.full, thumb:p.thumb, kind:p.kind, ts:p.ts}))};
}
function draftSaveNow(extra){
  const job = draftActiveJob(); if(!job || DRAFT_RESTORING) return Promise.resolve(false);
  clearTimeout(DRAFT_T); DRAFT_T = null;
  return DraftDB.put(draftKey(job), Object.assign(draftCollect(), {jobId: job}, extra||{}));
}
function draftSaveSoon(){
  if(DRAFT_RESTORING || !draftActiveJob()) return;
  clearTimeout(DRAFT_T); DRAFT_T = setTimeout(()=>{ draftSaveNow(); }, 400);
}
/* called once the driver's job form is on screen */
async function draftAttach(job){
  if(!job || job._ephemeral || !(S.role && S.role.kind==='driver') || isTestMode()) return;
  DRAFT_JOB = job.id;
  const d = await DraftDB.get(draftKey(job.id));
  if(DRAFT_JOB !== job.id || draftActiveJob() !== job.id) return;   /* form changed while reading */
  draftShowStoredSignature();
  if(!d) return;
  DRAFT_RESTORING = true;
  try{
    Object.keys(d.fields||{}).forEach(id=>{
      const el = document.getElementById(id); if(!el || !$('#sheet').contains(el)) return;
      const f = d.fields[id];
      if('c' in f) el.checked = !!f.c; else if(f.v != null) el.value = f.v;
    });
    if(Array.isArray(d.photos) && d.photos.length){
      const have = new Set(tripPhotos.map(p=>p.id));
      d.photos.forEach(p=>{ if(p && p.full && !have.has(p.id)) tripPhotos.push(p); });
    }
    try{ renderFormThumbs(); }catch(e){}
    try{ updateTimesDisplay(); }catch(e){}
    try{ if(typeof manTimesSync==='function') manTimesSync(); }catch(e){}
    if(d.sig){
      const cv = $('#tf-sig-pad');
      if(cv){ await new Promise(res=>{ const im = new Image();
        im.onload = ()=>{ try{ cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height); cv._hasInk = true; }catch(e){} res(); };
        im.onerror = res; im.src = d.sig; });
        const hint = $('#tf-sig-hint'); if(hint) hint.style.display = 'none';
        const ov = $('#tf-sig-stored'); if(ov) ov.remove(); }
    }
    const note = document.createElement('div');
    note.className = 'card'; note.id = 'tf-draft-note';
    note.style.cssText = 'background:#fff7e8;border:1px solid var(--amber);margin-bottom:8px;font-size:13px';
    note.innerHTML = d.failed
      ? '<b>⚠️ NOT SENT YET.</b> Everything you entered is kept on this phone. Check it, then press <b>Done</b> again.'
      : '📱 Restored from this phone — what you entered earlier is back, signature included.';
    const edo = $('#sheet').querySelector('.edo'); if(edo) edo.parentNode.insertBefore(note, edo);
  }finally{ DRAFT_RESTORING = false; }
}
/* handover item 17: the pad used to reopen blank even when a signature was already with the office.
   Show the stored one over the pad; signing again is a deliberate tap. (An image drawn INTO the
   canvas from another origin would make it unreadable later, so it is laid over the top instead.) */
function draftShowStoredSignature(){
  const cv = $('#tf-sig-pad'); if(!cv || $('#tf-sig-stored')) return;
  const sg = (existingTripPhotos||[]).filter(p=>p && p.kind==='signature' && (p.thumb||p.url)).pop();
  if(!sg) return;
  const wrap = cv.parentNode; if(getComputedStyle(wrap).position==='static') wrap.style.position = 'relative';
  const ov = document.createElement('div'); ov.id = 'tf-sig-stored';
  ov.style.cssText = 'position:absolute; inset:0; background:#fff; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; z-index:2; border-radius:inherit';
  ov.innerHTML = '<img src="'+esc(sg.thumb||sg.url)+'" alt="signature" style="max-width:92%; max-height:68%; object-fit:contain">'
    + '<div style="font-size:12px; font-weight:700; color:var(--brand)">✅ Signed — already with the office</div>'
    + '<button type="button" class="btn ghost slim" onclick="this.parentNode.remove()">✍️ Sign again</button>';
  wrap.appendChild(ov);
}
document.addEventListener('input',  e=>{ if(e.target && $('#sheet') && $('#sheet').contains(e.target)) draftSaveSoon(); }, true);
document.addEventListener('change', e=>{ if(e.target && $('#sheet') && $('#sheet').contains(e.target) && e.target.type!=='file') draftSaveSoon(); }, true);
['mouseup','touchend'].forEach(ev=>document.addEventListener(ev, e=>{ if(e.target && e.target.id==='tf-sig-pad') draftSaveSoon(); }, true));
document.addEventListener('visibilitychange', ()=>{ if(document.hidden) draftSaveNow(); });
window.addEventListener('pagehide', ()=>{ draftSaveNow(); });
let LAST_PHOTO_FAILS = [];
/* v105: SENDS ITSELF. When a new job's send fails, the exact request (photos and signature inside it)
   is kept with the draft. It is tried again when signal returns, when the app is reopened and once a
   minute while the app is on screen - the driver does not have to press Done twice. The server already
   folds a second trip for the same job into the first, so a repeat can never make a duplicate DO. */
let LAST_ADDTRIP = null, API_QUIET = false, DRAFT_RESENDING = false;
function newOpId(){
  let dev = 'dev'; try{ dev = localStorage.getItem('lirich-dev-id') || 'dev'; }catch(e){}
  return String(dev).slice(0, 24) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
async function draftResendAll(){
  if(DRAFT_RESENDING || TRIP_SAVING || !navigator.onLine || !DraftDB.failed.size) return;
  if(!(S.auth && S.role && S.role.kind==='driver') || isTestMode()) return;
  DRAFT_RESENDING = true;
  try{
    for(const k of [...DraftDB.failed]){
      const d = await DraftDB.get(k);
      if(!d || !d.resend || !d.resend.payload) continue;         /* nothing that can go by itself: driver presses Done */
      if(draftActiveJob() === d.jobId) continue;                 /* the driver has this job open right now */
      if((d.tries||0) >= 30) continue;                           /* stop trying alone; the card stays red */
      let res = null;
      API_QUIET = true;
      try{ res = await api('addTrip', d.resend.payload); }
      catch(e){
        await DraftDB.put(k, Object.assign({}, d, {failed: true, tries: (d.tries||0)+1, err: String((e && e.message) || e).slice(0, 200)}));
        continue;
      }
      finally{ API_QUIET = false; }
      if(mutationEntity(res, 'trip')){
        await DraftDB.del(k);
        try{ toast('✅ Sent to office — the job that was waiting on this phone has gone through'); render(); }catch(e){}
      }
    }
  }catch(e){}
  finally{ DRAFT_RESENDING = false; API_QUIET = false; }
}
window.addEventListener('online', ()=>{ setTimeout(draftResendAll, 1500); });
document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) setTimeout(draftResendAll, 1200); });
setInterval(()=>{ if(!document.hidden) draftResendAll(); }, 60000);

let tripPhotos = [];
let existingTripPhotos = []; /* already-uploaded photos when resuming a saved-for-later trip (Drive-hosted, read-only) */
function openTripForm(opts){
  tripPhotos = [];
  existingTripPhotos = [];
  const job = opts.jobId ? jobById(opts.jobId) : null;
  /* a job still open with a trip already against it = the driver tapped "Save" earlier — resume it */
  const draft = (S.role.kind==='driver' && job) ? (job._ephemeral ? TEST_TRIP : S.trips.find(t=>t.jobId===job.id)) : null;
  const presetClient = job ? job.clientId : (opts.clientId || S.clients[0].id);
  const presetType = job ? job.task : 'col_m';
  const cli = job ? clientForJob(job) : client(presetClient);

  /* ---- DRIVER: the screen mirrors the paper Service Engagement Form (e-DO), so the
     driver fills in the same boxes in the same order they already know from the pad.
     Photos sit beside the field they evidence. Weight is NOT here — it stays phase 2. ---- */
  if(S.role.kind === 'driver'){
    const flow = jobFlow(job);
    if(draft) existingTripPhotos = draft.photos||[];
    /* photo blocks are placed next to the field they document; `placed` tracks which kinds
       have been rendered so any kind not explicitly positioned still gets an input below —
       a photo slot must never silently go missing for a job type. */
    const placed = new Set();
    const shot = (k) => {
      const s = flow.photos.find(p=>p.k===k);
      if(!s) return '';
      placed.add(k);
      return `<div class="edo-shot">
        <label class="f" style="margin-top:0">${s.label} <span style="font-weight:600">· ${s.hint}</span></label>
        <input type="file" accept="image/*" multiple id="tf-photo-${k}" onchange="onPhotoAdd(this,'${k}')">
        <div class="thumbs" id="tf-thumbs-${k}"></div></div>`;
    };
    const doShot = shot('do');
    const binInShot = shot('in');
    const binOutShot = shot('out');
    const restShots = flow.photos.filter(s=>!placed.has(s.k)).map(s=>`
      <div class="edo-shot">
        <label class="f" style="margin-top:0">${s.label} <span style="font-weight:600">· ${s.hint}</span></label>
        <input type="file" accept="image/*" multiple id="tf-photo-${s.k}" onchange="onPhotoAdd(this,'${s.k}')">
        <div class="thumbs" id="tf-thumbs-${s.k}"></div></div>`).join('');
    const binRow = (k) => {
      const isOut = k==='out';
      return `<div class="edo-bins-r">
        <div class="edo-bins-k">Bin ${isOut?'Out':'In'}</div>
        <div class="edo-bins-v"><input type="text" id="tf-bin${isOut?'out':'in'}"
          placeholder="${isOut?'7022':'R08'}" autocapitalize="characters"
          value="${esc(draft?(isOut?draft.binOut:draft.binIn)||'':'')}"></div>
      </div>`;
    };
    const isVessel = !!(cli && cli.type==='vessel');
    openSheet(sheetTitle(draft ? 'Continue job' : 'Job — e-DO') + `
      <input type="hidden" id="tf-job" value="${job?job.id:''}">
      <input type="hidden" id="tf-draft" value="${draft?draft.id:''}">
      ${job && job._ephemeral ? '<div class="card" style="background:#fff7e8;border:1px solid var(--amber)"><b>TEST ONLY</b> — selected photos stay in this browser session and disappear on reload. Nothing is uploaded or sent to the office.</div>' : ''}
      ${draft ? `<div class="muted" style="margin-bottom:8px">📝 Picking up where you left off — photos are marked ${job && job._ephemeral ? 'HELD' : 'SENT'}.</div>` : ''}

      <div class="edo">
        <div class="edo-head">
          <div class="edo-brand">
            <img src="edo-logo-gold.png" alt="Lirich Resources" class="edo-logo" width="789" height="363">
            <div class="edo-tag">(Enrichment of Resources)</div>
            <div class="edo-cn">利瑞资源私人有限公司</div>
          </div>
          <div class="edo-co">
            <b>LIRICH RESOURCES PTE LTD</b>
            <span>23 Gul Drive, Singapore 629471</span>
            <span>Tel: 6793 0173 &nbsp;Fax: 6793 2309</span>
          </div>
        </div>

        ${flow.noDO ? '' : `
        <div class="edo-nobar">
          <span class="lbl">No. ${isVessel?'V':'DO'}</span>
          <input type="number" id="tf-dono" placeholder="—" value="${draft&&draft.doNo?draft.doNo:''}">
        </div>`}

        <div class="edo-field"><span class="k">COMPANY NAME</span>
          <span class="v">${esc(cli?cli.name:'—')}</span></div>
        ${job ? `<div class="edo-field"><span class="k">SITE</span>
          <span class="v">${esc(cSite(cli, job.siteIdx).addr||'—')}</span></div>` : `
        <div class="edo-field"><span class="k">COMPANY</span>
          <select id="tf-client" style="flex:1">${S.clients.map(c=>`<option value="${c.id}" ${c.id===presetClient?'selected':''}>${esc(c.name)}</option>`).join('')}</select></div>`}
        <div class="edo-field"><span class="k">DATE OF COLLECTION</span>
          <span class="v">${fmtDate(job?job.date:TODAY)}</span></div>
        ${flow.noDO ? '' : `
        <div class="edo-field"><span class="k">VEHICLE NO.</span>
          <input type="text" id="tf-vehicle" placeholder="XE6221D" autocapitalize="characters"
            style="text-transform:uppercase" value="${esc((draft&&draft.vehicleNo)||lastVehicleForDriver(S.role.driverId))}"></div>
        <div class="muted" style="font-size:10.5px; margin-top:3px">Your truck — change it if you're on a different one today.</div>`}

        ${flow.noDO ? '' : `${doShot}
        <div class="muted" id="tf-ocr" style="margin-top:6px">Snap the ${isVessel?'V':'DO'} slip — the app reads the number into the box above. Check it's right.</div>`}

        <div class="edo-sef">SERVICE ENGAGEMENT FORM (SEF)</div>
        <div class="edo-jd">JOB DESCRIPTION</div>
        <div class="edo-body">
          <div class="edo-gd">GARBAGE DISPOSAL :</div>
          <div class="edo-collected">We have collected
            <b>${job&&job.binSize?('1 × '+esc(job.binSize)):'—'}</b>
            ${isVessel?'container of:':'open top container of:'}</div>

          ${(!flow.noDO && !isVessel) ? wasteChecksHTML('tf',
              draft ? (draft.wasteTypes&&draft.wasteTypes.length?draft.wasteTypes:[draft.waste||''])
                    : (job ? [job.waste||''] : []),
              draft?draft.wasteOther||'':'') : ''}

          ${(!flow.noDO && isVessel) ? `
          ${vesselFieldsHTML('tfv', draft?draft.vessel:null)}
          <label class="f">REMARKS <span style="font-weight:600">(if any)</span></label>
          <input type="text" id="tf-remarks" placeholder="Optional" value="${esc(draft?draft.remarks||'':'')}">` : ''}

          ${flow.bins.length ? `<div class="edo-bins">${flow.bins.map(binRow).join('')}</div>` : ''}
          ${binInShot}${binOutShot}${restShots}
        </div>

        ${S.role.kind==='operator' ? surClaimHTML(job, draft) : '' /* v97 27 Nov 2026 (Qris): drivers no longer see or tick extra charges */}
        ${flow.noDO ? '' : `
        <div class="edo-confirm">Checked &amp; confirmed by:</div>
        <div class="thumbs" id="tf-thumbs-signature"></div>
        ${signaturePadHTML('tf', draft?draft.sigName||'':'', draft?draft.sigPosition||'':'')}
        <div class="edo-sig-cap">Customer Signature and Company Stamp</div>`}

        <div class="edo-foot">Lirich e-DO · logged from the driver's phone</div>
      </div>

      <div class="card" id="tf-times" style="box-shadow:none; background:var(--bg); margin:12px 0 4px; padding:10px 12px; font-size:13px">
        ⏱️ Times are logged automatically from your photos.</div>
      <div class="card" id="tf-mantimes" style="box-shadow:none; background:var(--bg); margin:4px 0; padding:10px 12px">
        <div style="font-weight:700; margin-bottom:2px">⌨️ Type the times yourself</div>
        <div class="muted" style="margin-bottom:6px">Only needed when a photo did not set the time. A photo time always wins.</div>
        <div class="grid2">
          <div><label class="f">TIME IN</label>${timeInput('tfm-in', 'manTimesSync()')}</div>
          <div><label class="f">TIME OUT</label>${timeInput('tfm-out', 'manTimesSync()')}</div>
        </div>
        <div class="muted" id="tfm-hint" style="margin-top:6px"></div>
      </div>
      ${job && job.price ? `<div class="payline"><span>${job._ephemeral ? 'Copied job pay (test only)' : 'Pay for this job'}</span><span>${money(jobPay(job))}</span></div>` : ''}
      <div style="margin-top:14px"><button class="btn" onclick="saveTrip(true)">${job && job._ephemeral ? '✅ Finish local test' : '✅ Done — send to office'}</button></div>
      <div style="margin-top:8px"><button class="btn ghost" onclick="saveTrip(false)">${job && job._ephemeral ? '💾 Keep in this session' : "💾 Save — I'll finish later (e.g. waiting for the DO)"}</button></div>`);
    if(draft && draft.timeInTyped)  setTimeSel('#tfm-in',  draft.timeInTyped);
    if(draft && draft.timeOutTyped) setTimeSel('#tfm-out', draft.timeOutTyped);
    updateTimesDisplay();
    renderFormThumbs();
    if(!flow.noDO) sigPadInit('tf');
    draftAttach(job);
    return;
  }

  /* ---- OPERATOR: full form ---- */
  openSheet(sheetTitle('Log trip / Delivery Order') + `
    ${job?`<p class="muted">Linked to Job #${job.id} — saving marks it done.</p>`:''}
    <input type="hidden" id="tf-job" value="${job?job.id:''}">
    <label class="f">CUSTOMER</label>
    <select id="tf-client" onchange="tfClientChanged()">${S.clients.map(c=>`<option value="${c.id}" ${c.id===presetClient?'selected':''}>${esc(c.name)}</option>`).join('')}</select>
    <label class="f">TASK TYPE (SETS PAY)</label>
    <select id="tf-type" onchange="tfTypeChanged()">${TRIP_TYPES.map(t=>`<option value="${t.id}" ${t.id===presetType?'selected':''}>${esc(t.label)} — ${t.perKm?'$1.50/km':money(t.base)}</option>`).join('')}</select>
    <div class="muted" id="tf-note" style="margin-top:4px"></div>
    <div class="grid2">
      <div><label class="f">BIN OUT (FULL — BACK TO YARD)</label>
        <input type="text" id="tf-binout" placeholder="e.g. 7022" style="text-transform:uppercase"></div>
      <div><label class="f">BIN IN (EMPTY — TO CLIENT)</label>
        <input type="text" id="tf-binin" placeholder="e.g. R08" style="text-transform:uppercase"></div>
    </div>
    <div class="grid2">
      <div><label class="f">TIME START</label>${timeInput('tf-ts')}</div>
      <div><label class="f">TIME END</label>${timeInput('tf-te')}</div>
    </div>
    <div class="grid3">
      <div><label class="f">DISPOSE TO</label>
        <select id="tf-dispose"><option value="">— select —</option>${selOpts(dumpOptions(), job?job.dumpTo:'')}</select></div>
      <div><label class="f">TONNAGE (t)</label><input type="number" id="tf-ton" step="0.1" min="0" placeholder="0.0"></div>
      <div><label class="f">DISTANCE (km)</label><input type="number" id="tf-dist" step="0.1" min="0" placeholder="0" value="${job&&job.distance?job.distance:''}" oninput="calcFormPay()"></div>
    </div>
    ${S.role.kind==='operator' ? `<label class="f">SURCHARGES</label>
    <div id="tf-sur">${SURCHARGES.map(s=>`
      <label class="checkline"><input type="checkbox" value="${s.id}" onchange="calcFormPay()"> ${esc(s.label)}
        <span class="amt">+${money(s.amt)}</span></label>`).join('')}</div>` : ''}
    <label class="f">DELIVERY ORDER</label>
    <div class="seg" id="tf-dotype">
      <button class="${!cli || cli.type!=='vessel'?'on':''}" data-v="land" onclick="segPick(this,'#tf-dotype')">Company (land · DO no.)</button>
      <button class="${cli && cli.type==='vessel'?'on':''}" data-v="vessel" onclick="segPick(this,'#tf-dotype')">Vessel (V no.)</button>
    </div>
    <label class="f">DO / V NUMBER <span style="font-weight:600">(required — from the paper form: scan 🔍 or type it)</span></label>
    <input type="number" id="tf-dono" placeholder="e.g. 24119">
    <label class="f">WEIGHING TICKET (OPTIONAL)</label>
    <div class="grid3">
      <div><label class="f" style="margin-top:0">GROSS (kg)</label><input type="number" id="tf-gross" min="0" oninput="tfNet()"></div>
      <div><label class="f" style="margin-top:0">TARE (kg)</label><input type="number" id="tf-tare" min="0" oninput="tfNet()"></div>
      <div><label class="f" style="margin-top:0">NET (kg)</label><input type="number" id="tf-net" min="0" readonly></div>
    </div>
    <label class="f">PHOTOS — DO + PSA PASS</label>
    <input type="file" accept="image/*" id="tf-photo" onchange="onPhotoAdd(this)">
    <div class="muted" id="tf-ocr" style="margin-top:6px">📷 Snap the paper DO — the app reads it in the background; the office checks the details.</div>
    <div class="thumbs" id="tf-thumbs"></div>
    <label class="f">REMARKS</label>
    <input type="text" id="tf-remarks" placeholder="Optional">
    <div class="payline"><span>Trip pay</span><span id="tf-pay">$0.00</span></div>
    <div style="margin-top:12px"><button class="btn" onclick="saveTrip(true)">Save trip &amp; DO</button></div>`);
  tfTypeChanged();
}
function tfClientChanged(){
  const c = client($('#tf-client').value);
  const seg = c.type==='vessel' ? 'vessel' : 'land';
  $$('#tf-dotype button').forEach(b=>b.classList.toggle('on', b.dataset.v===seg));
}

function tfTypeChanged(){
  const ty = ttype($('#tf-type').value);
  $('#tf-note').textContent = ty.note || '';
  calcFormPay();
}
function tfNet(){
  const g = Number($('#tf-gross').value)||0, t = Number($('#tf-tare').value)||0;
  const net = (g && t) ? (g-t) : '';
  const box = $('#tf-net'); if(box) box.value = net;
  /* a negative net means gross and tare were entered the wrong way round — the loaded
     truck can never weigh less than the empty one. Show it in red and block the save. */
  const bad = (net !== '' && net < 0);
  const warn = $('#tf-netwarn');
  [ '#tf-gross', '#tf-tare', '#tf-net' ].forEach(sel=>{
    const el = $(sel); if(!el) return;
    el.style.borderColor = bad ? '#d33' : '';
    el.style.background  = bad ? '#fdecec' : '';
    el.style.color       = bad ? '#b00' : '';
  });
  if(warn){
    warn.style.display = bad ? 'block' : 'none';
    warn.innerHTML = bad
      ? '⚠️ NET is negative (' + net + ' kg) — GROSS and TARE look swapped. GROSS is the FULL truck, TARE is the EMPTY truck.'
        + '<div style="margin-top:8px"><button type="button" class="btn" style="padding:7px 13px;font-size:13px" onclick="tfSwapWeights()">🔁 Swap GROSS and TARE</button></div>'
      : '';
  }
  return !bad;
}
/* one tap to correct the commonest weighbridge slip: the two figures keyed the wrong way round */
function tfSwapWeights(){
  const g = $('#tf-gross'), t = $('#tf-tare');
  if(!g || !t) return;
  const gv = g.value; g.value = t.value; t.value = gv;
  tfNet();
}
/* shared guard so no weight path can ever store a negative net */
function netIsValid(gross, tare){ return (Number(gross)||0) - (Number(tare)||0) >= 0; }
function tfFormTrip(){
  const jobId = $('#tf-job') && $('#tf-job').value;
  const job = jobId ? S.jobs.find(j=>String(j.id)===String(jobId)) : null;
  return {
    typeId: $('#tf-type').value,
    distance: $('#tf-dist').value,
    surcharges: $$('#tf-sur input:checked').map(i=>i.value),
    ...(job?{price:job.price,otherFeeAmount:job.otherFeeAmount}:{}),
  };
}
function calcFormPay(){
  const el = $('#tf-pay');
  if(el && $('#tf-type')) el.textContent = money(tripPay(tfFormTrip()));
}
async function onPhotoAdd(input, kind){
  kind = kind || 'do';
  const files = input.files ? Array.from(input.files) : [];
  if(!files.length) return;
  const st = $('#tf-ocr'); if(st) st.textContent = 'Adding photo…';
  try{
    for(const f of files){
      const [raw, buf] = await Promise.all([
        new Promise((res, rej)=>{ const fr = new FileReader(); fr.onload = ()=>res(fr.result); fr.onerror = rej; fr.readAsDataURL(f); }),
        (f.arrayBuffer ? f.arrayBuffer() : Promise.resolve(null)).catch(()=>null),
      ]);
      const full  = await shrinkImage(raw, 1600, .85);
      const thumb = await shrinkImage(raw, 240, .7);
      /* append — multiple photos allowed per slot. ts prefers the photo's own EXIF capture
         time (so a photo picked from the gallery after the fact still carries the real
         moment it was taken, not when the driver got around to uploading it); falls back
         to now for a fresh camera shot or when EXIF is absent/unreadable. */
      const exifMs = buf ? readExifDateMs(buf) : null;
      tripPhotos.push({id:'p'+Date.now().toString(36)+Math.random().toString(36).slice(2,6), full, thumb, kind, ts: exifMs || Date.now()});
    }
    input.value = '';
    renderFormThumbs();
    updateTimesDisplay();
    draftSaveSoon();
    /* read the DO photo now so the DO number + bins show up for a quick check */
    if(kind==='do'){
      const idx = tripPhotos.findIndex(p=>p.kind==='do');
      if(idx>=0) scanDO(idx);
    }else if(kind==='gross' || kind==='tare'){
      const idx = tripPhotos.map(p=>p.kind).lastIndexOf(kind); /* OCR the most recently added photo */
      if(idx>=0) scanWeight(idx, kind);
    }else if(st){ st.textContent = ''; }
  }catch(e){
    /* 30 Nov 2026: "could not read that photo file" told the driver nothing and reads as "the app
       will not let me take a photo". The usual cause is a phone saving in HEIC / High efficiency,
       which Chrome cannot draw into a canvas; the second is the phone being out of space. Say
       both, and say what to do about it. */
    if(st) st.innerHTML = '⚠️ <b>That photo could not be read.</b><br>' +
      'If your camera is set to <b>High efficiency / HEIF</b>, change it to <b>JPEG</b> in the ' +
      'camera settings and take it again. If the phone is low on storage, free some space. ' +
      'Tell the office either way.';
  }
}
/* read-only live summary of the photo-stamped times on the driver form */
function updateTimesDisplay(){
  const box = $('#tf-times'); if(!box) return;
  const job = ($('#tf-job') && $('#tf-job').value) ? jobById(Number($('#tf-job').value)) : null;
  const flow = jobFlow(job);
  /* always show the DATE alongside the time: a gallery photo from another day used to
     render as a perfectly ordinary "10:00 AM" with nothing to give it away */
  const t12 = ms => {
    if(!ms) return '—';
    const off = tsOffDay(ms);
    return `<b${off?' style="color:var(--red)"':''}>${fmtStamp(ms)}</b>${off?' <span class="chip st-void">OTHER DAY</span>':''}`;
  };
  const acc = job && job.acceptedAtMs ? job.acceptedAtMs : 0;
  let rows = [`<div>▶️ Accepted: ${t12(acc)}</div>`];
  if(flow.start){ /* Exchange: whichever kind is start/end drives the label */
    const kLabel = k => k==='in' ? 'bin in' : 'bin out';
    rows.push(`<div>🟢 Start (${kLabel(flow.start)}): ${t12(firstTs(flow.start))}</div>`);
    rows.push(`<div>🔴 End (${kLabel(flow.end)}): ${t12(firstTs(flow.end))}</div>`);
  }else if(flow.mark){ /* Collect / Delivery */
    rows.push(`<div>⏺️ ${flow.markLabel}: ${t12(firstTs(flow.mark))}</div>`);
  }else if(flow.fixed){ /* Sell / Dump — no DO, bin-on-site photo = finish */
    rows.push(`<div>✅ Finish (bin photo): ${t12(firstTs('bin'))} <span class="muted">· fixed price, no wait/OT</span></div>`);
  }
  const tw = Math.min(firstTs('gross')||Infinity, firstTs('tare')||Infinity);
  if(tw !== Infinity) rows.push(`<div>⚖️ Weighed: ${t12(tw)}</div>`);
  /* one loud banner if ANY attached photo was taken on a different day to the job */
  const offCount = tripPhotos.filter(p=>tsOffDay(p.ts)).length;
  const banner = offCount ? `<div class="edo-daywarn">⚠️ ${offCount} photo${offCount===1?'':'s'} taken on a different day to this job (${fmtDate(formJobDate())}). The office will see this flagged.</div>` : '';
  box.innerHTML = `<div style="font-weight:700; margin-bottom:4px">⏱️ Logged times (from the photos)</div>${rows.join('')}${banner}`;
  manTimesSync();
}
/* 12 Nov 2026 — bin photos are optional, so a great many e-DOs went out with empty time
   boxes. The driver can now type the times. A photo-stamped time still wins; a typed one
   is used only where the photo left a blank. This keeps the hint under the two boxes
   honest about which of the two is about to be used. */
function manTimesSync(){
  const hint = $('#tfm-hint'); if(!hint) return;
  const job = ($('#tf-job') && $('#tf-job').value) ? jobById(Number($('#tf-job').value)) : null;
  const flow = jobFlow(job);
  const p = photoTimes(flow);
  /* Sell / Dump have no bin-in photo — their start is the moment the job was accepted */
  if(flow.fixed && job && job.acceptedAtMs) p.start = job.acceptedAtMs;
  const srcWord = flow.fixed ? 'when you accepted the job' : 'the photo';
  const typedIn = getTimeSel('tfm-in'), typedOut = getTimeSel('tfm-out');
  const bits = [];
  if(p.start) bits.push('Time in comes from ' + srcWord + ' (' + msToHM(p.start) + ')' + (typedIn ? ' — what you typed is kept as a note only' : ''));
  else bits.push(typedIn ? '✅ Time in: ' + typedIn + ' (yours)' : '⚠️ No time in yet — add a photo or type it');
  if(p.end) bits.push('Time out comes from the photo (' + msToHM(p.end) + ')' + (typedOut ? ' — what you typed is kept as a note only' : ''));
  else bits.push(typedOut ? '✅ Time out: ' + typedOut + ' (yours)' : '⚠️ No time out yet — add a photo or type it');
  const fin = p.start ? msToHM(p.start) : typedIn, fout = p.end ? msToHM(p.end) : typedOut;
  if(fin && fout && fout < fin) bits.push('⚠️ Time out is earlier than time in — check them');
  hint.innerHTML = bits.map(b=>'<div>'+b+'</div>').join('');
}
/* the photo-stamped start/end for this job's flow, in ms (0 where there is no photo) */
function photoTimes(flow){
  if(flow.start){ const a = firstTs(flow.start), b = firstTs(flow.end);
    return (a && b && b < a) ? {start: b, end: a} : {start: a, end: b}; }   /* v105: earlier first */
  if(flow.mark)  return {start: firstTs(flow.mark), end: 0};
  if(flow.fixed) return {start: 0, end: firstTs('bin')};
  return {start: 0, end: 0};
}
function photoThumbHTML(p){
  const off = tsOffDay(p.ts);
  return `<div class="thumb-cell">
      <div style="position:relative">
        <img src="${p.thumb}" alt="photo" style="cursor:pointer${off?'; outline:2px solid var(--red); outline-offset:-2px':''}" onclick="viewFormPhoto('${p.id}')">
        <button class="icon-btn" style="position:absolute; top:-9px; right:-9px; background:var(--card); border-radius:50%; box-shadow:var(--shadow); font-size:10px; padding:3px 7px" onclick="removePhoto('${p.id}')">✕</button>
      </div>
      <div class="thumb-stamp ${off?'off':''}">${off?'⚠️ ':''}${fmtStamp(p.ts)}</div>
    </div>`;
}
function removePhoto(id){ tripPhotos = tripPhotos.filter(p=>p.id!==id); renderFormThumbs(); updateTimesDisplay(); draftSaveSoon(); }
function alreadySentThumbHTML(p){
  return `<div style="position:relative">
      <img src="${p.thumb||p.url}" alt="photo" style="opacity:.75; cursor:pointer" onclick="viewFormPhoto('${p.id}')">
      <span class="tag" style="position:absolute; bottom:2px; left:2px; font-size:8px; background:var(--brand); color:#fff">${isTestMode()?'HELD':'SENT'}</span>
    </div>`;
}
/* Full-screen viewer for photos in the trip form. When the DO-number OCR misses,
   the driver taps the uploaded photo, reads the number off the enlarged image and
   types it in manually. Tap the image to toggle zoom; pinch also works. */
function viewFormPhoto(id){
  const p = tripPhotos.find(x=>x.id===id) || existingTripPhotos.find(x=>x && x.id===id);
  if(!p) return;
  const src = p.full || p.url || p.thumb;
  if(!src){ toast('Photo not available'); return; }
  const old = document.getElementById('photo-zoom-ov'); if(old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'photo-zoom-ov';
  ov.style.cssText = 'position:fixed; inset:0; z-index:9999; background:rgba(6,10,20,.96); overflow:auto; -webkit-overflow-scrolling:touch';
  ov.innerHTML = `
    <div style="position:sticky; top:0; z-index:2; display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 14px; background:rgba(6,10,20,.88)">
      <span style="color:#fff; font-weight:700; font-size:13px">🔍 Tap the photo to zoom in / out</span>
      <button class="btn slim" style="background:#fff; color:var(--brand)" onclick="document.getElementById('photo-zoom-ov').remove()">✕ Close</button>
    </div>
    <img src="${src}" id="photo-zoom-img" alt="photo" style="display:block; width:100%; cursor:zoom-in">`;
  document.body.appendChild(ov);
  const img = ov.querySelector('#photo-zoom-img');
  img.addEventListener('click', function(){
    if(img.style.width === '250%'){ img.style.width='100%'; img.style.cursor='zoom-in'; }
    else { img.style.width='250%'; img.style.cursor='zoom-out'; }
  });
}
function renderFormThumbs(){
  /* driver form: one thumbs div per photo section — already-sent photos (resumed drafts) show first, read-only */
  ['do','out','in','bin','gross','tare','signature'].forEach(k=>{
    const div = $('#tf-thumbs-'+k);
    if(!div) return;
    const already = existingTripPhotos.filter(p=>p.kind===k).map(alreadySentThumbHTML).join('');
    const fresh = tripPhotos.filter(p=>p.kind===k).map(photoThumbHTML).join('');
    div.innerHTML = already + fresh;
  });
  const allDiv = $('#tf-thumbs');
  if(allDiv){ /* operator combined view + manual OCR button */
    allDiv.innerHTML = tripPhotos.map(photoThumbHTML).join('')
      + (tripPhotos.some(p=>p.kind==='do') ? `<button class="btn ghost slim" style="align-self:center" onclick="scanDO(tripPhotos.findIndex(p=>p.kind==='do'))">🔍 Read DO number</button>` : '');
  }
}

/* ---------------- OCR (Tesseract.js, in-browser) ---------------- */
const OCR_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
function ensureOCR(){
  if(window.Tesseract) return Promise.resolve();
  const st = $('#tf-ocr'); if(st) st.textContent = 'Loading OCR engine (first time needs internet)…';
  return new Promise((res, rej)=>{
    const s = document.createElement('script');
    s.src = OCR_CDN;
    s.onload = res;
    s.onerror = ()=>rej(new Error('OCR engine failed to load — check internet connection'));
    document.head.appendChild(s);
  });
}
async function scanDO(i){
  const p = tripPhotos[i]; if(!p) return;
  const st = $('#tf-ocr');
  try{
    await ensureOCR();
    if(st) st.textContent = 'Reading DO… 0%';
    const {data} = await Tesseract.recognize(p.full, 'eng', {logger: m=>{
      if(m.status==='recognizing text' && st) st.textContent = 'Reading DO… ' + Math.round(m.progress*100) + '%';
    }});
    const filled = parseDO(data.text || '');
    if(st) st.textContent = filled.length
      ? '✅ Auto-filled from DO: ' + filled.join(', ') + ' — please double-check.'
      : '⚠️ Couldn\'t recognise any fields on this photo — fill in manually.';
    calcFormPay();
  }catch(e){
    if(st) st.textContent = '⚠️ ' + (e.message || 'OCR failed — fill in manually.');
  }
}
/* pure digit-scale reader — prefers "###kg", falls back to the first number on the photo.
   Comma is a thousands separator here (same convention as the DO gross/tare parser), not a decimal —
   weighbridge LED displays read whole kilograms, and trucks commonly weigh 4-5 digits.
   LED dot-matrix digits often OCR as look-alike letters, so the group BEFORE "kg" tolerates
   them and maps back: O→0 I/l→1 Z→2 S→5 G→6 B→8. The "kg" itself can misread as k9/kq. */
function parseWeightText(text){
  const t = text||'';
  const unfuzz = s => s.replace(/[oO]/g,'0').replace(/[Il|]/g,'1').replace(/[zZ]/g,'2')
                       .replace(/[sS]/g,'5').replace(/[gG]/g,'6').replace(/[bB]/g,'8').replace(/,/g,'');
  const m = t.match(/([\d,oOIl|zZsSgGbB]{2,7})\s*k\s?[g9q]/i);
  if(m){ const n = Number(unfuzz(m[1])); if(!isNaN(n) && n>0) return n; }
  const any = t.match(/[\d,]{2,7}/); /* fallback stays strict digits — no letter guessing without the kg anchor */
  return any ? Number(any[0].replace(/,/g,'')) : null;
}
/* the weighbridge display is a red LED dot-matrix panel — isolate the red pixels
   (digits AND the "kg" are all red) into clean black-on-white for a far better read.
   Downscale first so the LED dots merge into solid strokes, then upscale for OCR. */
async function redLedImage(dataURL){
  const im = await loadImage(dataURL);
  const half = document.createElement('canvas');
  half.width = Math.max(1, Math.round(im.width/2)); half.height = Math.max(1, Math.round(im.height/2));
  half.getContext('2d').drawImage(im, 0, 0, half.width, half.height);
  const cx = half.getContext('2d');
  const d = cx.getImageData(0, 0, half.width, half.height), a = d.data;
  for(let i=0; i<a.length; i+=4){
    const r=a[i], g=a[i+1], b=a[i+2];
    const led = r>90 && r>1.4*g && r>1.4*b;
    a[i]=a[i+1]=a[i+2] = led ? 0 : 255;
  }
  cx.putImageData(d, 0, 0);
  const out = document.createElement('canvas');
  out.width = half.width*3; out.height = half.height*3;
  const ox = out.getContext('2d');
  ox.imageSmoothingEnabled = true;
  ox.drawImage(half, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}
async function scanWeight(i, kind){
  const p = tripPhotos[i]; if(!p) return;
  const st = $('#tf-ocr');
  const label = kind === 'gross' ? 'Gross' : 'Tare';
  try{
    await ensureOCR();
    if(st) st.textContent = `Reading ${label.toLowerCase()} weight…`;
    /* pass 1: red-LED isolated image; pass 2 fallback: the raw photo */
    let val = null;
    try{
      const led = await redLedImage(p.full);
      const r1 = await Tesseract.recognize(led, 'eng');
      val = parseWeightText(r1.data.text || '');
    }catch(e){}
    if(val == null){
      const {data} = await Tesseract.recognize(p.full, 'eng', {logger: m=>{
        if(m.status==='recognizing text' && st) st.textContent = `Reading ${label.toLowerCase()} weight… ` + Math.round(m.progress*100) + '%';
      }});
      val = parseWeightText(data.text || '');
    }
    const input = $('#tf-'+kind);
    if(val!=null && input){ input.value = val; tfNet(); }
    if(st) st.textContent = val!=null
      ? `✅ ${label} read: ${val} kg — please check.`
      : `⚠️ Couldn't read the ${label.toLowerCase()} weight — enter it manually.`;
  }catch(e){
    if(st) st.textContent = '⚠️ ' + (e.message || 'OCR failed — enter manually.');
  }
}
/* PURE parser (no DOM). Best-effort — everything the office can confirm in the CRM.
   VESSEL: DO/V number only. LAND: DO number + bin numbers (best guess) + times/weights. */
function parseDOData(text){
  const T = (text||'').replace(/\r/g, '');
  const low = T.toLowerCase();
  const out = {};
  /* DO/V number — ONLY from the printed "No. DO ####" / "No. V ####" label, and the
     number must sit right after it. No random-number fallback (blank beats wrong). */
  const vM  = low.match(/\bno\.?\s*v\b[^\d]{0,4}(\d{4,6})/);
  const doM = low.match(/\bno\.?\s*d\.?\s*o\b\.?[^\d]{0,4}(\d{4,6})/) || low.match(/\bd\.?\s*o\b[^\d]{0,4}(\d{4,6})/);
  if(vM){ out.doNo = Number(vM[1]); out.doType = 'vessel'; }
  else if(doM){ out.doNo = Number(doM[1]); out.doType = 'land'; }
  /* VESSEL → the V number only (the rest is handwritten; office keys it in) */
  if(out.doType === 'vessel') return out;

  /* LAND → best-guess the operational fields (office confirms in the CRM) */
  const cl = S.clients.find(c=>{
    if(/lirich/i.test(c.name)) return false;
    const words = c.name.toLowerCase().split(/\s+/).filter(w=>w.length>3 && !['pte','ltd'].includes(w));
    return words.length && words.every(w=>low.includes(w));
  });
  if(cl) out.clientId = cl.id;
  /* bins — try the labels first, then fall back to any bin-shaped numbers on the form */
  const BINPAT = '(7\\s?\\d{3}|[rl]\\s?\\d{2,3})';
  const outM = low.match(new RegExp('bin\\s*out\\W{0,18}?' + BINPAT));
  const inM  = low.match(new RegExp('bin\\s*in\\W{0,18}?' + BINPAT));
  if(outM) out.binOut = outM[1].replace(/\s/g,'').toUpperCase();
  if(inM)  out.binIn  = inM[1].replace(/\s/g,'').toUpperCase();
  if(!out.binOut && !out.binIn){
    /* tolerant of how OCR renders handwriting: lowercase r/l, a stray space */
    const found = [...new Set((T.match(/\b(7\s?\d{3}|[rl]\s?\d{2,3})\b/gi) || []).map(x=>x.replace(/\s/g,'').toUpperCase()))];
    if(found[0]) out.binIn  = found[0];
    if(found[1]) out.binOut = found[1];
  }
  /* weights */
  const g  = low.match(/gross[^\d]{0,14}([\d,]{3,7})/);
  const ta = low.match(/tare[^\d]{0,14}([\d,]{3,7})/);
  if(g)  out.gross = Number(g[1].replace(/,/g,''));
  if(ta) out.tare  = Number(ta[1].replace(/,/g,''));
  const to = low.match(/([\d.]+)\s*(?:tonnes?|tons?|mt)\b/);
  if(to && Number(to[1]) < 40) out.tonnage = Number(to[1]);
  /* times */
  const times = T.match(/\b(?:[01]?\d|2[0-3])[:.][0-5]\d\b/g) || [];
  if(times[0]) out.timeStart = times[0].replace('.',':').padStart(5,'0');
  if(times[1]) out.timeEnd   = times[1].replace('.',':').padStart(5,'0');
  if(low.includes('wdl')) out.disposeTo = 'WDL';
  else if(low.includes('nea')) out.disposeTo = 'NEA';
  return out;
}
/* operator's inline fill: apply parsed fields to the open form (only empty ones) */
function parseDO(text){
  const d = parseDOData(text);
  const filled = [];
  const setIf = (sel, val, label)=>{ const el = $(sel); if(el && val && !el.value){ el.value = val; filled.push(label); } };
  if(d.clientId && $('#tf-client') && $('#tf-client').value !== d.clientId){
    $('#tf-client').value = d.clientId; tfClientChanged(); filled.push('customer');
  }
  if(d.doNo && $('#tf-dono') && !$('#tf-dono').value){
    $('#tf-dono').value = d.doNo;
    if(d.doType) $$('#tf-dotype button').forEach(b=>b.classList.toggle('on', b.dataset.v===d.doType));
    filled.push((d.doType==='vessel'?'V':'DO') + ' no ' + d.doNo);
  }
  setIf('#tf-binout', d.binOut, 'bin out '+(d.binOut||''));
  setIf('#tf-binin',  d.binIn,  'bin in '+(d.binIn||''));
  if(d.gross) setIf('#tf-gross', d.gross, 'gross');
  if(d.tare)  setIf('#tf-tare',  d.tare,  'tare');
  if(d.gross || d.tare) tfNet();
  if(d.tonnage) setIf('#tf-ton', d.tonnage, 'tonnage');
  if(d.timeStart && !getTimeSel('tf-ts') && setTimeSel('#tf-ts', d.timeStart)) filled.push('time start');
  if(d.timeEnd && !getTimeSel('tf-te') && setTimeSel('#tf-te', d.timeEnd)) filled.push('time end');
  if(d.disposeTo) setIf('#tf-dispose', d.disposeTo, 'dispose to');
  return filled;
}
/* driver's BACKGROUND read — runs AFTER the trip is saved (driver never waits).
   Fills operator/DB-side fields that are still blank so the office can review OCR
   quality; the DO number is the reliable one, the rest is best-effort. */
async function backgroundEnrich(tripId, doPhoto){
  if(!doPhoto) return; /* only the DO photo is read — the bin photo is record-only */
  try{
    await ensureOCR();
    const {data} = await Tesseract.recognize(doPhoto.full, 'eng');
    const d = parseDOData(data.text || '');
    const t = S.trips.find(x=>x.id===tripId);
    if(!t) return;
    const p = {};
    if(!t.doNo && d.doNo){ p.doNo = d.doNo; if(d.doType) p.doType = d.doType; }
    if(!t.binOut && d.binOut) p.binOut = d.binOut;
    if(!t.binIn && d.binIn) p.binIn = d.binIn;
    /* times are NOT taken from OCR — they come from photo capture timestamps (tamper-proof) */
    if(!t.tonnage && d.tonnage) p.tonnage = d.tonnage;
    if(!t.disposeTo && d.disposeTo) p.disposeTo = d.disposeTo;
    if((!t.weight || !t.weight.gross) && d.gross && d.tare)
      p.weight = {gross:d.gross, tare:d.tare, net:d.gross-d.tare, ticket:''};
    if(Object.keys(p).length) await api('updateTrip', {id:tripId, patch:p});
  }catch(e){ /* best-effort — office completes from the photo if this fails */ }
}
/* final=true → "Done" (finalises the job); final=false → "Save" (keeps the job open so the
   driver can resume later, e.g. still waiting on the signed/office DO). Operator saves are
   always final — there's no draft concept on that side. */
let TRIP_SAVING = false; /* one submission per job: blocks a double-tap creating a 2nd trip */
async function saveTrip(final){
  if(TRIP_SAVING){ toast('⏳ Already saving — one moment'); return; }
  TRIP_SAVING = true;
  /* v104: snapshot first, send second. The snapshot is removed only when the whole save is confirmed. */
  const dj = draftActiveJob(); let snap = null;
  if(dj){ snap = Object.assign(draftCollect(), {jobId: dj}); await DraftDB.put(draftKey(dj), snap); }
  LAST_PHOTO_FAILS = []; LAST_ADDTRIP = null;
  try{
    await saveTripInner(final);
    if(dj){
      const stillOpen = draftActiveJob() === dj;        /* a required box stopped the save - form is still up */
      if(stillOpen){ /* nothing sent; the draft stays as it is */ }
      else if(LAST_PHOTO_FAILS.length){
        /* the job reached the office but some photos / the signature did not: keep exactly those */
        const sigFailed = LAST_PHOTO_FAILS.some(p=>p.kind==='signature');
        await DraftDB.put(draftKey(dj), Object.assign({}, snap, {savedAt: Date.now(), failed: true,
          photos: LAST_PHOTO_FAILS.filter(p=>p.kind!=='signature').map(p=>({id:p.id, full:p.full, thumb:p.thumb, kind:p.kind, ts:p.ts})),
          sig: sigFailed ? snap.sig : ''}));
        toast('⚠️ ' + LAST_PHOTO_FAILS.length + ' photo(s) NOT sent — kept on this phone. Open the job and press Done again.');
        render();
      }
      else { await DraftDB.del(draftKey(dj)); render(); }
    }
  }catch(e){
    if(dj && snap){
      const again = (LAST_ADDTRIP && LAST_ADDTRIP.action==='addTrip') ? {payload: LAST_ADDTRIP.payload} : null;
      await DraftDB.put(draftKey(dj), Object.assign({}, snap, {savedAt: Date.now(), failed: true, tries: 0, resend: again, err: String((e && e.message) || e).slice(0, 200)}));
      try{ toast(again ? '⚠️ NOT SENT YET — kept on this phone. It will send by itself when there is signal.'
                       : '⚠️ NOT SENT — everything is kept on this phone. Open the job and press Done again.'); }catch(_){}
      try{ render(); }catch(_){}
    }
    throw e;
  } finally { TRIP_SAVING = false; }
}
async function saveTripInner(final){
  const isDriver = S.role.kind==='driver';
  const jobId = $('#tf-job').value ? Number($('#tf-job').value) : null;
  const job = jobId ? jobById(jobId) : null;
  if(job && job._ephemeral){
    const previous = TEST_TRIP && TEST_TRIP.photos ? TEST_TRIP.photos : [];
    TEST_TRIP = {id:-1, jobId:job.id, date:TODAY, photos:previous.concat(tripPhotos),
      doNo:Number((($('#tf-dono')||{}).value))||0,
      binIn:((($('#tf-binin')||{}).value)||'').trim().toUpperCase(),
      binOut:((($('#tf-binout')||{}).value)||'').trim().toUpperCase(),
      vehicleNo:((($('#tf-vehicle')||{}).value)||'').trim().toUpperCase()};
    if(final) job.status='done';
    closeSheet(); render();
    toast(`Test only — ${TEST_TRIP.photos.length} photo(s) held in this browser session. Nothing uploaded.`);
    return;
  }
  const draftId = Number((($('#tf-draft')||{}).value))||0;
  /* ONE TRIP PER JOB (Michelle, 14 Aug 2026). The draft id is captured when the form opens;
     if a trip already exists for this job — another tab, a slow double-tap, a second device —
     we patch THAT trip instead of adding a second one. The server enforces the same rule. */
  const draft = (draftId ? S.trips.find(x=>x.id===draftId) : null)
             || (jobId ? S.trips.find(x=>x.jobId===jobId) : null);
  const clientId = job ? job.clientId : ($('#tf-client') ? $('#tf-client').value : S.clients[0].id);
  const c = job ? clientForJob(job) : client(clientId);
  /* weight is captured only in phase 2 now — these fields only exist on the operator's own form */
  const gross = Number((($('#tf-gross')||{}).value))||0, tare = Number((($('#tf-tare')||{}).value))||0;
  const hasWeight = gross>0 && tare>0;
  const doNoInput = Number((($('#tf-dono')||{}).value)) || 0;

  let doTypeV, typeId, surcharges, disposeTo, tonnage, distance, remarks, surchargeClaims = [], otherClaim = null;
  let timeStart = '', timeEnd = '', tAccept = 0, tDO = 0, tBinOut = 0, tBinIn = 0, tEnd = 0;
  let timeInTyped = '', timeOutTyped = '', timeStartSrc = '', timeEndSrc = '';
  if(isDriver){
    /* driver: photos are the record AND the clock — times can never be typed.
       Neither Save nor Done requires a photo to be present yet — DO/bin photos can be
       added later (gallery pick, EXIF-dated) without blocking the job from being finished.
       Weighing (phase 2) still won't unlock until the required bin photos eventually exist. */
    const flow = jobFlow(job);
    doTypeV = (c && c.type==='vessel') ? 'vessel' : 'land';
    typeId = job ? job.task : (doTypeV==='vessel' ? 'psa' : 'col_m');
    surcharges = job ? (job.surcharges||[]) : []; /* surcharges are set by the office at job start */
    { const lockedS = [...new Set([...surcharges, ...((draft && draft.surcharges) || [])])];
      const cl = readSurClaims(lockedS); if(cl.error){ toast(cl.error); return; }
      surchargeClaims = cl.claims; otherClaim = cl.other; }
    disposeTo = job ? (job.dumpTo||'') : '';
    tonnage = 0;
    distance = job ? (Number(job.distance)||0) : 0;
    remarks = ((($('#tf-remarks')||{}).value)||'').trim(); /* vessel SEF remarks (land form has none) */
    /* photo-stamped times — a resumed draft keeps its original times; only a kind with no
       saved time yet picks one up from this session's photos */
    tAccept = (job && job.acceptedAtMs) || (draft&&draft.tAccept) || 0;
    tDO = (draft&&draft.tDO) || firstTs('do');
    tBinOut = (draft&&draft.tBinOut) || firstTs('out');
    tBinIn = (draft&&draft.tBinIn) || firstTs('in');
    if(flow.start){              /* Exchange: whichever kind is start/end drives the time */
      let tStart = flow.start==='out'?tBinOut:tBinIn, tE = flow.end==='out'?tBinOut:tBinIn;
      if(tStart && tE && tE < tStart){ const sw = tStart; tStart = tE; tE = sw; }   /* v105 */
      timeStart = msToHM(tStart); timeEnd = msToHM(tE); tEnd = tE;
    }else if(flow.mark){          /* Collect (bin out) / Delivery (bin in) */
      const tM = flow.mark==='out'?tBinOut:tBinIn;
      timeStart = msToHM(tM); tEnd = tM;
    }else if(flow.fixed){        /* Sell / Dump: no DO — Accept + bin-on-site photo = finish */
      tEnd = (draft&&draft.tEnd) || firstTs('bin');
      timeStart = msToHM(tAccept); timeEnd = msToHM(tEnd);
    }
    /* 12 Nov 2026 — typed times fill whatever the photos left blank. Photo wins where it
       exists; the typed value is still stored so the office can see both. No swapping is
       done here — the e-DO builder already applies the earlier-time-is-time-in rule. */
    timeInTyped  = getTimeSel('tfm-in');
    timeOutTyped = getTimeSel('tfm-out');
    timeStartSrc = timeStart ? (flow.fixed ? 'accept' : 'photo') : '';
    timeEndSrc   = timeEnd   ? 'photo' : '';
    if(!timeStart && timeInTyped){  timeStart = timeInTyped;  timeStartSrc = 'driver'; }
    if(!timeEnd   && timeOutTyped){ timeEnd   = timeOutTyped; timeEndSrc   = 'driver'; }
    /* DO number filled by background OCR after save, or by the office from the photo */
  }else{
    doTypeV = $('#tf-dotype .on').dataset.v;
    if(!doNoInput){
      toast(`⚠️ Enter the ${doTypeV==='vessel'?'V':'DO'} number from the paper form — scan it with 🔍 or type it`);
      return;
    }
    typeId = $('#tf-type').value;
    surcharges = $$('#tf-sur input:checked').map(i=>i.value);
    disposeTo = $('#tf-dispose').value;
    tonnage = Number($('#tf-ton').value)||0;
    distance = Number($('#tf-dist').value)||0;
    remarks = $('#tf-remarks').value.trim();
    timeStart = getTimeSel('tf-ts'); timeEnd = getTimeSel('tf-te');
    timeStartSrc = timeStart ? 'operator' : ''; timeEndSrc = timeEnd ? 'operator' : '';
  }
  const binOut = ((($('#tf-binout')||{}).value)||'').trim().toUpperCase();
  const binIn = ((($('#tf-binin')||{}).value)||'').trim().toUpperCase();
  const vehicleNo = ((($('#tf-vehicle')||{}).value)||'').trim().toUpperCase();
  /* 22 Nov 2026 (Michelle): a job finished with no bin number is the single biggest hole in the
     bin ledger - 44% of collections over 30 days carry none. The box has always been on the form
     and has always been optional. It is now required to FINISH a job whose flow declares one, with
     one deliberate way out: "no bin" plus a reason, which is written into the remarks instead of
     being silently skipped. A hard block with no escape makes drivers type rubbish, which is worse
     than a blank. Saving for later is never blocked - only Done.
     Only a job type with its own entry in JOB_FLOW is checked. Anything unknown falls back to the
     Exchange form, and guessing that an unrecognised job owes two bin numbers would block work
     nobody has decided about yet. */
  if(isDriver && final){
    const binFlow = (job && JOB_FLOW[job.jobType]) || null;
    const need = binFlow ? (binFlow.bins||[]).filter(k => !(k==='out' ? binOut : binIn)) : [];
    if(need.length){
      const which = need.map(k => k==='out' ? 'Bin Out' : 'Bin In').join(' and ');
      const why = await lrPrompt(which + ' is missing.\n\nGo back and type the bin number on the '
                + 'form, or write here why there is no bin (for example "compactor, no bin"):', '',
                {okText:'No bin \u2014 save reason', cancelText:'Go back'});
      if(why === null) return;
      if(!String(why).trim()){ await lrInfo('Please type the bin number on the form, or give a reason.'); return; }
      remarks = (remarks ? remarks + ' \u00b7 ' : '') + 'NO BIN: ' + String(why).trim();
    }
  }
  const wasteRead = isDriver ? readWasteChecks('tf') : null;
  const waste = wasteRead ? (wasteRead.display || (job?(job.waste||''):'')) : (job ? (job.waste||'') : '');
  const wasteTypes = wasteRead ? wasteRead.types : [];
  const wasteOther = wasteRead ? wasteRead.other : '';
  const vessel = (isDriver && c && c.type==='vessel') ? readVesselFields('tfv') : null;
  const sig = isDriver ? readSignature('tf') : null;
  const sigName = sig?sig.name:'', sigPosition = sig?sig.position:'';
  /* signature image rides the same photo pipeline (Drive storage + PhotoDB cache), tagged its own kind */
  const sigCanvas = isDriver ? $('#tf-sig-pad') : null;
  if(sigCanvas && sigCanvas._hasInk){
    tripPhotos.push({id:'sig'+Date.now().toString(36), full:sigCanvas.toDataURL('image/png'), thumb:sigCanvas.toDataURL('image/png'), kind:'signature', ts:Date.now()});
  }
  /* order Bin IN → Bin OUT → DO → record → weight → signature — matches the form's capture order, named in Drive by kind */
  const kindOrder = {in:0, out:1, do:2, bin:3, gross:4, tare:5, signature:6};
  const photosToUpload = tripPhotos.slice().sort((a,b)=>(kindOrder[a.kind]??9)-(kindOrder[b.kind]??9));
  closeSheet();

  if(draft){
    /* resuming a saved-for-later trip: upload only the NEW photos (existing ones already sent),
       then a minimal patch — never touches office-owned fields like weight/tonnAdj/invoiced */
    toast(photosToUpload.length ? `Saving ${photosToUpload.length} new photo(s)…` : 'Saving…');
    const jobtag = jobId || ('T'+draft.id);
    const PFX = {do:'DO', out:'BINOUT', in:'BININ', bin:'BIN', gross:'GROSS', tare:'TARE', signature:'SIG'};
    const cnt = {}; existingTripPhotos.forEach(p=>{ const k=PFX[p.kind]||'DO'; cnt[k]=(cnt[k]||0)+1; });
    const newPhotoRecords = [];
    for(const p of photosToUpload){
      const k = PFX[p.kind]||'DO'; cnt[k]=(cnt[k]||0)+1;
      try{
        const rec = await api('addPhoto', {b64:p.full.split(',')[1], name:k+'-'+jobtag+'-'+cnt[k]+'.jpg'});
        if(rec && rec.id){ rec.kind = p.kind; rec.ts = p.ts || 0; newPhotoRecords.push(rec);
          PhotoDB.put({id:rec.id, full:p.full, thumb:p.thumb, clientId, driverId:draft.driverId, date:draft.date, createdAt:Date.now()}).catch(()=>{}); }
        else LAST_PHOTO_FAILS.push(p);
      }catch(e){ LAST_PHOTO_FAILS.push(p); }
    }
    const patch = {
      binOut, binIn, vehicleNo, timeStart, timeEnd, tAccept, tDO, tBinOut, tBinIn, tEnd,
      timeInTyped, timeOutTyped, timeStartSrc, timeEndSrc,
      doNo: doNoInput, doType: doTypeV, waste, wasteTypes, wasteOther, vessel, remarks,
      sigName, sigPosition, photos: existingTripPhotos.concat(newPhotoRecords), final,
      ...(isDriver ? {surchargeClaims, otherClaim} : {}),
    };
    let st;
    try{
      st = await api('updateTrip', {id: draft.id, patch});
    }catch(e){
      /* v101: the server no longer pretends to save a trip it does not have. Send the whole trip
         (with the photos and signature already uploaded above) as a new one instead. */
      if(!/trip_missing/.test(String(e && e.message || e))) throw e;
      const full = Object.assign({}, draft, patch);
      delete full.id; delete full._unsynced; delete full.tServer;
      st = await api('addTrip', {trip: full, final});
      const saved = mutationEntity(st, 'trip');
      if(saved){ S.trips = S.trips.filter(x=>x!==draft && !(x.jobId && x.jobId===saved.jobId && x.id!==saved.id)); upsertCompact(S.trips, saved, 'id'); persist(); }
    }
    render();
    toast(final ? '✅ Sent to office — thanks!' : "💾 Progress saved — resume anytime from My Jobs");
    const doPhoto = photosToUpload.find(p=>p.kind==='do');
    if(doPhoto){ const saved = mutationEntity(st, 'trip'); if(saved) backgroundEnrich(saved.id, doPhoto); }
    return;
  }

  const t = {
    driverId: isDriver ? S.role.driverId : 1,
    date: TODAY, clientId, typeId,
    jobType: job ? (job.jobType||'') : '',
    price: job && job.price != null ? job.price : null,
    /* 660L jobs are priced per bin — price above is already unit x qty; qty is kept
       so the job card and the SSOT can show how many bins were handled (11 Aug 2026) */
    binQty: job && job.binQty ? job.binQty : null,
    binOut, binIn, vehicleNo,
    timeStart, timeEnd,
    /* where each of the two times came from: 'photo' (EXIF / upload), 'driver' (typed on
       the phone) or 'operator'. Kept for the dMRV evidence trail — a declared time is not
       the same class of evidence as a photo-stamped one. */
    timeStartSrc, timeEndSrc, timeInTyped, timeOutTyped,
    /* raw photo-capture timestamps (ms) — the office does wait/OT maths in Sheets */
    tAccept, tDO, tBinOut, tBinIn, tEnd, tWeight: 0,
    disposeTo, tonnage, tonnAdj: 0, distance, surcharges, remarks,
    surchargeClaims, otherClaim,
    vesselFlow: isVesselCertJob(job) || undefined,             /* v106: times came from ARRIVED / FINISHED photos */
    otherFeeReason: job ? (job.otherFeeReason||'') : '', otherFeeAmount: job ? (Number(job.otherFeeAmount)||0) : 0,
    doType: doTypeV, doNo: doNoInput,
    waste, wasteTypes, wasteOther, vessel, sigName, sigPosition,
    photos: [],
    weight: hasWeight ? {gross, tare, net: gross-tare, ticket:''} : null,
    weightAdj: 0,
    needTicket: hasWeight,
    /* so the server can size/locate a bin it's never seen before, the moment a driver logs it */
    jobBinSize: job ? (job.binSize||'') : '', jobSiteIdx: job ? (job.siteIdx||0) : 0,
    invoiced: false, jobId,
  };
  if(isTestDriver(t.driverId)) t._test = true; /* keeps the test account out of the Sheet + reports */
  /* denormalised display fields for the Google Sheet "Trips" tab */
  const d = driver(t.driverId), ty = ttype(t.typeId);
  t._client = c ? c.name : ''; t._sales = c ? (c.salesRep||'') : '';
  t._addr = c ? cSite(c, job ? job.siteIdx : 0).addr : '';
  t._driver = d.name;
  t._type = t.jobType || (ty ? ty.label : t.typeId);
  t._charge = (t.price != null ? t.price : '');
  t._surch = surchargeSummary(t);
  t._pay = tripPay(t);
  t.photosB64 = photosToUpload.map(p=>p.full.split(',')[1]);
  t.photoKinds = photosToUpload.map(p=>p.kind || 'do');
  t.photoTs = photosToUpload.map(p=>p.ts || 0); /* keep each photo's own capture time on the record */
  toast(photosToUpload.length ? `Saving trip + ${photosToUpload.length} photo(s)…` : 'Saving trip to database…');
  const st = await api('addTrip', {trip:t, final});
  const saved = mutationEntity(st, 'trip');
  if(!saved) throw new Error('Trip saved but the server did not return its record');
  /* cache full-res locally under the Drive ids so this device can view offline */
  (saved.photos||[]).forEach((ph,i)=>{
    const local = photosToUpload[i];
    if(ph && local) PhotoDB.put({id:ph.id, full:local.full, thumb:local.thumb, clientId:saved.clientId,
      driverId:saved.driverId, date:saved.date, createdAt:Date.now()}).catch(()=>{});
  });
  render();
  toast(isDriver
    ? (final ? '✅ Sent to office! Back at the yard, tap ⚖️ Add weight on this job.' : "💾 Progress saved — resume anytime from My Jobs")
    : `Trip saved — ${doLabel(saved)} · pay ${money(tripPay(saved))} ✅`);
  /* driver: OCR the DO photo in the BACKGROUND and fill the office's fields — driver never waits */
  if(isDriver){
    const doPhoto = photosToUpload.find(p=>p.kind==='do');
    if(doPhoto) backgroundEnrich(saved.id, doPhoto); /* Sell/Dump have no DO — skip OCR */
  }
}
function doLabel(t){ return (t.doType==='vessel' ? 'V ' : 'DO ') + (t.doNo || '⚠️ pending'); }
/* CRM read-out of the photo-stamped times (locked — the driver can't set these) */
function tripTimesHTML(t){
  /* 30 Nov 2026 (Michelle): this panel used to print one blanket heading - "Times - locked, from
     driver's photos" - over every row, whatever the row actually was. On a job with no photos the
     only row is "Accepted", which is stamped when the driver taps Accept and has nothing to do
     with a photo, so the card claimed photographic evidence for a button press. Worse, a time the
     driver TYPED was never shown here at all: the typed fallback below only ran when there were no
     rows, and "Accepted" is always a row, so it never ran. Drivers typed a time, saw nothing, and
     assumed it had not saved.

     Every row now says where its own time came from, and a typed time is shown as a typed time. */
  const f  = m => m ? fmtTime12(msToHM(m)) : '';
  const SRC_PHOTO = '<span class="muted">· from the photo</span>';
  const SRC_APP   = '<span class="muted">· stamped by the app</span>';
  const SRC_TYPED = '<span class="muted">· typed by the driver</span>';
  const jt = t.jobType || '';
  const rows = [];
  /* a photo time always wins; a typed one is shown only where no photo stamped that slot */
  const slot = (icon, label, ms, typed) => {
    if(ms)    rows.push(`${icon} ${label} <b>${f(ms)}</b> ${SRC_PHOTO}`);
    else if(typed) rows.push(`${icon} ${label} <b>${fmtTime12(typed)}</b> ${SRC_TYPED}`);
  };
  if(t.tAccept) rows.push(`▶️ Accepted <b>${f(t.tAccept)}</b> ${SRC_APP}`);
  if(t.tDO)     rows.push(`📄 DO photo <b>${f(t.tDO)}</b> ${SRC_PHOTO}`);
  if(jt==='Collect'){ slot('⏺️','Collected (bin out, full)', t.tBinOut, t.timeEnd||t.timeStart); }
  else if(jt==='Delivery'){ slot('⏺️','Delivered (bin in, empty)', t.tBinIn, t.timeStart||t.timeEnd); }
  else if(jt==='Sell' || jt==='Dump'){ slot('✅','Finished (bin photo)', t.tEnd, t.timeEnd); }
  else { /* Exchange or legacy: bin IN (empty, start) then bin OUT (full, end) */
    slot('🟢','Time IN (bin in, empty)',  t.tBinIn,  t.timeStart);
    slot('🔴','Time OUT (bin out, full)', t.tBinOut, t.timeEnd);
  }
  if(t.tWeight) rows.push(`⚖️ Weighed <b>${f(t.tWeight)}</b> ${SRC_PHOTO}`);
  /* a job whose working times are missing altogether should say so, not look complete */
  const hasWork = rows.some(r => !/Accepted/.test(r));
  if(!rows.length) return '';
  if(!hasWork) rows.push('⚠️ <b>No time in or time out yet</b> <span class="muted">· add a photo, or type the times under FIX THIS JOB</span>');
  return `<div style="margin-top:8px; font-size:12.5px; border-left:3px solid var(--brand); padding:2px 0 2px 9px">
    ⏱️ <b>Times</b> <span class="muted">— a photo time cannot be edited; a typed one can</span><br>${rows.join(' &nbsp;·&nbsp; ')}</div>`;
}
function openTripDetail(id){
  const t = S.trips.find(x=>x.id===id); if(!t) return;
  dfPhotos = []; /* fresh sheet — never carry a photo over from the last trip opened */
  const c = client(t.clientId), d = driver(t.driverId), ty = ttype(t.typeId);
  openSheet(sheetTitle(`Trip · ${doLabel(t)} <span class="tag ${t.doType==='vessel'?'vessel':''}">${String(t.doType||'land').toUpperCase()}</span>`) + `
    <div class="card" style="box-shadow:none; background:var(--bg); margin:8px 0">
      <div class="title" style="font-weight:800">${esc(c?c.name:'?')}</div>
      <div class="muted" style="margin-top:4px">${esc(d.name)} · ${fmtDate(t.date)}</div>
      <div class="muted" style="margin-top:6px">🛠️ ${esc(jobTypeName(t.jobType)||(ty?ty.label:''))}${t.binOut?' · bin out '+esc(t.binOut):''}${t.binIn?' · bin in '+esc(t.binIn):''}</div>
      ${t.waste?`<div class="muted">🗑️ ${esc(t.waste)}</div>`:''}
      ${S.role.kind==='operator' && Number(t.otherFeeAmount)>0?`<div class="muted">➕ Others — ${esc(t.otherFeeReason||'')} · +${money(t.otherFeeAmount)}</div>`:''}
      ${tripTimesHTML(t)}
      ${t.disposeTo || t.tonnage || t.tonnAdj ? `<div class="muted">♻️ ${t.disposeTo?'Dispose to '+esc(t.disposeTo)+' · ':''}tonnage ${t.tonnage||0}${t.tonnAdj?` <b>${t.tonnAdj>0?'+':''}${t.tonnAdj}</b> = <b>${tonnTotal(t)} t</b> <span class="tag">ADJUSTED</span>`:' t'}</div>`:''}
      ${S.role.kind==='operator' && t.surcharges.length?`<div class="muted">➕ ${t.surcharges.map(s=>esc(SURCHARGES.find(x=>x.id===s)?.label)).join(', ')}</div>`:''}
      ${t.vessel?`<div class="muted">🚢 ${esc(t.vessel.name||'Vessel')} — ${VESSEL_CATS.map(v=>t.vessel[v.k]?v.label.slice(0,1)+':'+t.vessel[v.k]+'m³':'').filter(Boolean).join(' · ')||'no categories'}</div>`:''}
      ${t.weight?`<div class="muted">⚖️ Ticket ${esc(t.weight.ticket)} — gross ${t.weight.gross} / tare ${t.weight.tare}${t.weightAdj?` <b>${t.weightAdj>0?'+':''}${t.weightAdj}</b>`:''} = net <b>${weightNet(t)} kg</b>${t.weightAdj?' <span class="tag">ADJUSTED</span>':''}</div>`:''}
      ${t.remarks?`<div class="muted">📝 ${esc(t.remarks)}</div>`:''}
      ${(t.photos||[]).some(p=>p && p.archived)?`<div class="muted">📷 ${t.photos.length} photo(s) incl. signature saved with the office.</div>`:''}
      ${t.photos.length && !t.photos.some(p=>p && p.archived)?`<div class="thumbs">${t.photos.map(p=> typeof p==='string'
        ? `<img src="${p}">`
        : `<img src="${p.thumb}" style="cursor:pointer" onclick="openPhotoView('${p.id}')">`).join('')}</div>
        <div class="muted" style="margin-top:4px">Tap a photo to open the full-size DO from the archive.</div>`:''}
      <div style="margin-top:8px" class="pay">Pay: ${money(tripPay(t))}</div>
    </div>
    ${(t.doType && (t.jobType!=='Sell' && t.jobType!=='Dump')) ? `
    <div class="row" style="margin-bottom:10px">
      <button class="btn ghost slim" onclick="openDOPrint(${t.id})">🖨️ View / Print Digital DO</button>
      ${S.role.kind==='operator' ? `<button class="btn ghost slim" onclick="emailDOPrompt(${t.id})">✉️ Email DO to client</button>` : ''}
    </div>` : ''}
    ${S.role.kind==='driver' && t.driverId===S.role.driverId && !driverFixLock(t) ? `
    <label class="f">✏️ FIX THIS JOB ${t.doNo?'':'<span class="tag" style="background:#fdf3dd;color:var(--amber)">DO NUMBER MISSING</span>'}</label>
    <div class="muted" style="margin-bottom:8px">Correct anything that went in wrongly. You have ${DRIVER_FIX_DAYS} days from the job date, until the office checks it. Every change is saved against your name.</div>
    <label class="f">DO / V NUMBER <span style="font-weight:600">— exactly as printed on the paper</span></label>
    <input type="text" id="df-dono" value="${esc(String(t.doNo||''))}" style="text-transform:uppercase" placeholder="e.g. 24942, or STE-DS-43317 on an ST form">
    <div class="grid2">
      <div><label class="f">BIN OUT <span style="font-weight:600">(full — leaving client)</span></label><input type="text" id="df-binout" value="${esc(t.binOut||'')}" style="text-transform:uppercase"></div>
      <div><label class="f">BIN IN <span style="font-weight:600">(empty — at client)</span></label><input type="text" id="df-binin" value="${esc(t.binIn||'')}" style="text-transform:uppercase"></div>
    </div>
    <div class="grid2">
      <div><label class="f">GROSS (kg) <span style="font-weight:600">full truck</span></label><input type="number" id="df-gross" value="${t.weight?t.weight.gross:''}" oninput="dfNet()"></div>
      <div><label class="f">TARE (kg) <span style="font-weight:600">empty truck</span></label><input type="number" id="df-tare" value="${t.weight?t.weight.tare:''}" oninput="dfNet()"></div>
    </div>
    <div id="df-net" class="muted" style="margin-top:4px"></div>
    <div class="grid2">
      <div><label class="f">TIME IN <span style="font-weight:600">${t.tBinIn?'— set by your photo':'— if you took no photo'}</span></label>
        <input type="time" id="df-tin" value="${esc(t.timeStart||'')}" ${t.tBinIn?'disabled':''}></div>
      <div><label class="f">TIME OUT <span style="font-weight:600">${t.tBinOut||t.tEnd?'— set by your photo':'— if you took no photo'}</span></label>
        <input type="time" id="df-tout" value="${esc(t.timeEnd||'')}" ${(t.tBinOut||t.tEnd)?'disabled':''}></div>
    </div>
    <div class="muted" style="margin-top:-2px;margin-bottom:8px">A photo always wins. Where a photo stamped the time it is greyed out here, because that time is the evidence. Type a time only where there is no photo.</div>
    <label class="f">📷 ADD A PHOTO <span style="font-weight:600">— e.g. the DO you did not manage to shoot</span></label>
    <select id="df-photokind" style="margin-bottom:6px">
      <option value="do">📄 DO / paper</option>
      <option value="in">🟢 Bin IN (empty, at client) — sets time in</option>
      <option value="out">🔴 Bin OUT (full, leaving) — sets time out</option>
    </select>
    <div class="muted" style="margin-top:-2px;margin-bottom:6px">The time comes from the photo itself, so a shot taken earlier still carries the moment it was taken.</div>
    <input type="file" accept="image/*" multiple id="df-photo" onchange="dfPhotoAdd(this)">
    <div class="thumbs" id="df-thumbs"></div>
    <div style="margin-top:12px"><button class="btn" onclick="saveDriverFix(${t.id})">💾 Save my corrections</button></div>` : ''}
    ${S.role.kind==='driver' && t.driverId===S.role.driverId && driverFixLock(t) ? `
    <div class="muted" style="margin-top:10px">🔒 ${driverFixLock(t)==='reviewed'
      ? 'The office has checked this DO, so it is now their record. Tell them if something is still wrong.'
      : driverFixLock(t)==='cleared'
        ? 'This DO is checked and already paid, so it is closed.'
        : driverFixLock(t)==='pending'
          ? 'This job is already complete. Anything still MISSING can be filled in from the 🔧 To fix tab; to change something already filled in, ask the office.'
          : 'You can fix your own jobs for ' + DRIVER_FIX_DAYS + ' days. This one is older, so please ask the office.'}</div>` : ''}
    ${S.role.kind==='operator' ? `
    <label class="f">✏️ OPERATOR — COMPLETE / CORRECT THIS TRIP ${t.doNo?'':'<span class="tag" style="background:#fdf3dd;color:var(--amber)">DO NUMBER PENDING</span>'}</label>
    <div class="grid3">
      <div><label class="f">DO / V NUMBER</label><input type="number" id="te-dono" value="${t.doNo||''}" placeholder="from photo"></div>
      <div><label class="f">TONNAGE (t)</label><input type="number" id="te-ton" step="0.01" value="${t.tonnage||''}"></div>
      <div><label class="f">ADJUSTMENT (t)</label><input type="number" id="te-adj" step="0.01" value="${t.tonnAdj||''}" placeholder="+/-"></div>
    </div>
    <div class="grid3">
      <div><label class="f">GROSS (kg)</label><input type="number" id="te-gross" value="${t.weight?t.weight.gross:''}"></div>
      <div><label class="f">TARE (kg)</label><input type="number" id="te-tare" value="${t.weight?t.weight.tare:''}"></div>
      <div><label class="f">WEIGHT ADJ (kg)</label><input type="number" id="te-wadj" step="0.1" value="${t.weightAdj||''}" placeholder="+/-"></div>
    </div>
    <div class="grid2">
      <div><label class="f">BIN OUT <span style="font-weight:600">(full — leaving client)</span></label><input type="text" id="te-binout" value="${esc(t.binOut||'')}" style="text-transform:uppercase"></div>
      <div><label class="f">BIN IN <span style="font-weight:600">(empty — at client)</span></label><input type="text" id="te-binin" value="${esc(t.binIn||'')}" style="text-transform:uppercase"></div>
    </div>
    <label class="f">VEHICLE NO.</label>
    <input type="text" id="te-vehicle" value="${esc(t.vehicleNo||'')}" style="text-transform:uppercase" placeholder="e.g. XE6221D">
    <div class="grid2">
      <div><label class="f">DISTANCE (km)</label><input type="number" id="te-dist" step="0.1" value="${t.distance||''}"></div>
      <div><label class="f">NET WEIGHT (kg) <span style="font-weight:600">auto</span></label><input type="text" value="${weightNet(t)}" disabled></div>
    </div>
    <div class="grid2">
      <div><label class="f">TIME START</label>${timeInput('te-ts')}</div>
      <div><label class="f">TIME END</label>${timeInput('te-te')}</div>
    </div>
    <label class="f">CUSTOMER</label>
    <select id="te-client">${S.clients.map(x=>`<option value="${x.id}" ${x.id===t.clientId?'selected':''}>${esc(x.name)}</option>`).join('')}</select>
    ${t.doType==='vessel' ? '' : `<label class="f">WASTE TYPE <span style="font-weight:600">(tick all that apply)</span></label>
    ${wasteChecksHTML('te', t.wasteTypes && t.wasteTypes.length ? t.wasteTypes : (t.waste?[t.waste]:[]), t.wasteOther||'')}`}
    <label class="f">DISPOSE TO</label>
    <select id="te-dispose"><option value="">—</option>${selOpts(dumpOptions(), t.disposeTo)}</select>
    <label class="f">💵 DRIVER PAY / FEE ($) <span style="font-weight:600">— basic pay for this trip (surcharges add on top)</span></label>
    <input type="number" id="te-price" step="0.01" value="${t.price!=null?t.price:''}" placeholder="${t.price==null?'(using rate sheet)':''}">
    <label class="f" style="opacity:.6">TRIP TYPE (only used if no fee above)</label>
    <select id="te-type">${TRIP_TYPES.map(x=>`<option value="${x.id}" ${x.id===t.typeId?'selected':''}>${esc(x.label)} — ${x.perKm?'$1.50/km':money(x.base)}</option>`).join('')}</select>
    <label class="f">SURCHARGES</label>
    <div id="te-sur">${SURCHARGES.map(s=>`
      <label class="checkline"><input type="checkbox" value="${s.id}" ${(t.surcharges||[]).includes(s.id)?'checked':''}> ${esc(s.label)}
        <span class="amt">+${money(s.amt)}</span></label>`).join('')}</div>
    ${t.doType==='vessel' ? `
    <label class="f">🚢 VESSEL DETAILS <span style="font-weight:600">(key in from the DO photo)</span></label>
    ${vesselFieldsHTML('tev', t.vessel)}` : ''}
    <label class="f">REMARKS</label>
    <input type="text" id="te-remarks" value="${esc(t.remarks||'')}">
    <label class="checkline" style="margin-top:8px"><input type="checkbox" id="te-inv" ${t.invoiced?'checked':''}> Marked as invoiced</label>
    <div style="margin-top:12px"><button class="btn" onclick="saveTripEdit(${t.id})">💾 Save corrections</button></div>` : ''}`);
  if(S.role.kind==='operator'){ setTimeSel('#te-ts', t.timeStart); setTimeSel('#te-te', t.timeEnd); }
  if(S.role.kind==='driver') dfNet(); /* show the NET line straight away, before any typing */
}
async function saveTripEdit(id){
  if(await blockIfCleared(S.trips.find(x=>x.id===id))) return;
  const t = S.trips.find(x=>x.id===id); if(!t) return;
  const gross = Number($('#te-gross').value)||0, tare = Number($('#te-tare').value)||0;
  const typeId = $('#te-type').value;
  const surcharges = $$('#te-sur input:checked').map(i=>i.value);
  const distance = Number($('#te-dist').value)||0;
  const clientId = $('#te-client').value;
  const price = $('#te-price').value==='' ? null : Number($('#te-price').value);
  const c = client(clientId), dv = driver(t.driverId), ty = ttype(typeId);
  const patch = {
    doNo: Number($('#te-dono').value) || t.doNo || 0,
    tonnage: Number($('#te-ton').value)||0,
    tonnAdj: Number($('#te-adj').value)||0,
    weightAdj: Number($('#te-wadj').value)||0,
    price,
    distance, typeId, surcharges, clientId,
    binOut: ($('#te-binout').value||'').trim().toUpperCase(),
    binIn: ($('#te-binin').value||'').trim().toUpperCase(),
    vehicleNo: ($('#te-vehicle').value||'').trim().toUpperCase(),
    timeStart: getTimeSel('te-ts'), timeEnd: getTimeSel('te-te'),
    ...(function(){ const w = readWasteChecks('te'); return w ? {waste:w.display, wasteTypes:w.types, wasteOther:w.other} : {}; })(),
    disposeTo: $('#te-dispose').value,
    remarks: ($('#te-remarks').value||'').trim(),
    invoiced: $('#te-inv').checked,
    weight: (gross && tare) ? {gross, tare, net: gross-tare, ticket:(t.weight && t.weight.ticket)||''} : t.weight,
  };
  /* vessel details (operator keys them in from the DO photo) */
  if(t.doType==='vessel'){ const v = readVesselFields('tev'); if(v) patch.vessel = v; }
  /* refresh the denormalised fields the Trips sheet reads */
  patch._client = c ? c.name : t._client;
  patch._sales = c ? (c.salesRep||'') : t._sales;
  patch._type = t.jobType || (ty ? ty.label : typeId);
  patch._charge = price!=null ? price : '';
  patch._surch = surchargeSummary({...t,...patch});
  patch._pay = tripPay({...t,...patch,price, typeId, distance, surcharges}); /* price wins if set */
  await api('updateTrip', {id, patch});
  render(); toast('Trip updated — Trips sheet refreshed ✅');
  openTripDetail(id);
}

/* ---- driver self-correction, deliberately narrower than the operator form above ----
   The driver gets DO number, bins, weight and photos: the fields they hold the evidence for.
   They do NOT get tonnage/weight ADJUSTMENTS, price, client or trip type. An adjustment is the
   audit record of a MEASURED difference against what was recorded — handing that to the person
   being paid on the result would hollow out the control. Corrections here change the record to
   match the paper; adjustments stay with the office. */
let dfPhotos = [];
function dfNet(){
  const el = $('#df-net'); if(!el) return;
  const g = Number((($('#df-gross')||{}).value))||0, tr = Number((($('#df-tare')||{}).value))||0;
  if(!g && !tr){ el.innerHTML = ''; return; }
  const net = g - tr;
  el.innerHTML = net < 0
    ? `<b style="color:var(--red)">NET ${net} kg — that cannot be right.</b> GROSS is the FULL truck, so it must be the bigger number.<br><button class="btn ghost slim" style="margin-top:6px" onclick="dfSwap()">🔁 Swap GROSS and TARE</button>`
    : `NET <b>${net} kg</b>`;
}
function dfSwap(){
  const g = $('#df-gross'), tr = $('#df-tare'); if(!g || !tr) return;
  const a = g.value; g.value = tr.value; tr.value = a; dfNet();
}
async function dfPhotoAdd(input){
  const files = input.files ? Array.from(input.files) : [];
  if(!files.length) return;
  const box = $('#df-thumbs'); if(box) box.innerHTML = '<span class="muted">Adding photo…</span>';
  try{
    for(const f of files){
      /* 30 Nov 2026: the fix panel used to stamp an added photo with the moment Save was
         pressed, throwing away the capture time the trip form has always read. A DO shot at
         09:40 and uploaded at 16:00 was filed as 16:00. */
      const [raw, buf] = await Promise.all([
        new Promise((res,rej)=>{ const fr = new FileReader(); fr.onload=()=>res(fr.result); fr.onerror=rej; fr.readAsDataURL(f); }),
        (f.arrayBuffer ? f.arrayBuffer() : Promise.resolve(null)).catch(()=>null),
      ]);
      const exifMs = buf ? readExifDateMs(buf) : null;
      dfPhotos.push({ full: await shrinkImage(raw,1600,.85), thumb: await shrinkImage(raw,240,.7),
                      ts: exifMs || Date.now(), fromExif: !!exifMs });
    }
    input.value = '';
    if(box) box.innerHTML = dfPhotos.map(p=>`<img src="${p.thumb}">`).join('');
  }catch(e){
    if(box) box.innerHTML = '<span class="muted">⚠️ That photo could not be read. If your ' +
      'camera is set to High efficiency / HEIF, switch it to JPEG and try again, or tell the office.</span>';
  }
}
async function saveDriverFix(id){
  const t = S.trips.find(x=>x.id===id); if(!t) return;
  /* re-check the gate at SAVE time, not only at render — the reference data can refresh while
     this sheet is open, so the office may have ticked Reviewed since it was drawn */
  if(await blockDriverFix(t)) return;
  const gross = Number((($('#df-gross')||{}).value))||0;
  const tare  = Number((($('#df-tare')||{}).value))||0;
  if(gross && tare && gross - tare < 0){
    await lrInfo('NET weight cannot be negative.\n\nGROSS is the FULL truck and TARE is the empty one, so GROSS must be the bigger number. Tap "Swap GROSS and TARE" if they went in the wrong way round.');
    return;
  }
  const doNo = ((($('#df-dono')||{}).value)||'').trim().toUpperCase();
  const patch = {
    binOut: ((($('#df-binout')||{}).value)||'').trim().toUpperCase(),
    binIn:  ((($('#df-binin')||{}).value)||'').trim().toUpperCase(),
  };
  /* ⚠ doNo is TEXT here on purpose. The operator form uses Number(), which cannot express a
     third-party serial — and many of these jobs never had a Lirich DO at all: the evidence is
     ST Marine's own D/S form (STE-DS-43317), a TuasOne receipt, a T3 slip. That is precisely
     why Liu's jobs looked like they were "missing" a DO when nothing was missing. */
  if(doNo) patch.doNo = /^[0-9]+$/.test(doNo) ? Number(doNo) : doNo;
  if(gross && tare) patch.weight = {gross, tare, net: gross-tare, ticket:(t.weight && t.weight.ticket)||''};
  /* 30 Nov 2026 (Michelle): a driver who took no photo had no way to put the times right after
     saving - the panel had no time boxes at all, so a job finished with no time in and no time
     out and stayed that way. He can type them here. A photo time is never overwritten: the box
     is disabled where one exists, and this ignores anything typed into it even so. */
  const tin  = ((($('#df-tin') ||{}).value)||'').trim();
  const tout = ((($('#df-tout')||{}).value)||'').trim();
  if(tin  && !t.tBinIn)            patch.timeStart = tin;
  if(tout && !(t.tBinOut||t.tEnd)) patch.timeEnd   = tout;
  const _fin  = (patch.timeStart || t.timeStart || msToHM(t.tBinIn));
  const _fout = (patch.timeEnd   || t.timeEnd   || msToHM(t.tBinOut||t.tEnd));
  if(_fin && _fout && _fout < _fin){
    await lrInfo('Time out is earlier than time in.\n\nCheck the two times - a job cannot finish before it started.');
    return;
  }
  if(dfPhotos.length){
    const kindPick = ((($('#df-photokind')||{}).value)||'do');
    const kept = (t.photos||[]).slice();
    for(let i=0;i<dfPhotos.length;i++){
      try{
        const rec = await api('addPhoto', {b64: dfPhotos[i].full.split(',')[1], name:'FIX-'+id+'-'+Date.now()+'-'+i+'.jpg'});
        if(rec && rec.id){
          /* the photo's own capture time, and the slot the driver said it belongs to, so a bin
             photo added late sets the time it is evidence of instead of being filed as a DO */
          rec.kind = kindPick; rec.ts = dfPhotos[i].ts || Date.now(); kept.push(rec);
          if(kindPick==='in'  && !t.tBinIn)  patch.tBinIn  = rec.ts;
          if(kindPick==='out' && !t.tBinOut) patch.tBinOut = rec.ts;
          if(kindPick==='do'  && !t.tDO)     patch.tDO     = rec.ts;
          PhotoDB.put({id:rec.id, full:dfPhotos[i].full, thumb:dfPhotos[i].thumb, clientId:t.clientId, driverId:t.driverId, date:t.date, createdAt:Date.now()}).catch(()=>{});
        }
      }catch(e){ /* a failed upload must never lose the field corrections below it */ }
    }
    patch.photos = kept;
  }
  await api('updateTrip', {id, patch});
  dfPhotos = [];
  render();
  toast('Saved — that goes straight to the office ✅');
  openTripDetail(id);
}

/* ============================================================
   DIGITAL DELIVERY ORDER — printable copy matching the paper forms
   ============================================================ */
/* the print window is written into a blank tab, so it has no base URL of its own —
   the logo must be an absolute href or it silently renders as a broken image */
const LOGO_URL = new URL('edo-logo-gold.png', location.href).href;
const DO_LETTERHEAD = `
  <div class="doh">
    <img class="doh-logo" src="${LOGO_URL}" alt="Lirich Resources">
    <div class="doh-co">
      <div class="doh-name">LIRICH RESOURCES PTE LTD</div>
      <div class="doh-tag">(Enrichment of Resources)</div>
      <div class="doh-addr">23 Gul Drive, Singapore 629471<br>
      Tel: 6793 0173 &nbsp; Fax: 6793 2309<br>
      UEN: 201434521G &nbsp; <a href="https://www.lirichgroup.com">www.lirichgroup.com</a></div>
    </div>
  </div>`;
function doPrintHTML(t){
  const c = client(t.clientId), d = driver(t.driverId);
  const job = S.jobs.find(j=>j.id===t.jobId);
  const jobLocation = job ? cSite(client(job.clientId), job.siteIdx).addr : '';
  const disposalSite = t.disposeTo || (job && job.dumpTo) || '';
  const sigPhoto = (t.photos||[]).find(p=>p && p.kind==='signature');
  const isVessel = t.doType==='vessel';
  const noLabel = isVessel ? 'No. V' : 'No. DO';
  const dateStr = fmtDate(t.date);
  const sigBlock = `
    <div class="do-sig-row">
      <div class="do-sig-box">
        ${sigPhoto ? `<img class="do-sig-img" src="${sigPhoto.url||sigPhoto.thumb}">` : ''}
        <div class="do-sig-line"></div>
        <div class="do-sig-label">Customer / Duty Officer Signature</div>
        <div class="do-sig-meta">Name: ${esc(t.sigName||'_____________________')}</div>
        <div class="do-sig-meta">Position: ${esc(t.sigPosition||'_____________________')}</div>
      </div>
      <div class="do-sig-box">
        <div class="do-sig-meta" style="margin-top:56px">Collected by (Driver): <b>${esc(d?d.name:'')}</b></div>
        <div class="do-sig-meta">Vehicle No.: <b>${esc(t.vehicleNo||'—')}</b></div>
        <div class="do-sig-meta">Time In: <b>${esc(t.timeStart?fmtTime12(t.timeStart):'—')}</b> &nbsp; Time Out: <b>${esc(t.timeEnd?fmtTime12(t.timeEnd):'—')}</b></div>
      </div>
    </div>`;
  const body = isVessel ? `
    <div class="do-field"><b>VESSEL NAME</b> : ${esc(t.vessel?t.vessel.name||'':'')} &nbsp;&nbsp; <b>VOYAGE NO.</b> : ${esc(t.vessel&&t.vessel.voyage?t.vessel.voyage:'—')}</div>
    <div class="do-field"><b>LOCATION</b> : ${esc(t.vessel?t.vessel.location||'':'')} &nbsp;&nbsp; <b>DATE</b> : ${dateStr}</div>
    <div class="do-sef-title">SERVICE ENGAGEMENT FORM (SEF)</div>
    <table class="do-table">
      <tr><th>TYPE OF WASTE</th><th>REMARKS (IF ANY)</th></tr>
      <tr><td>
        <table class="do-cats">
          ${VESSEL_CATS.map(cat=>`<tr><td>${cat.k.length===1?('Cat '+cat.k.toUpperCase()+' : '+esc(cat.label.split('·')[1]||cat.label)):esc(cat.label)}</td><td>${t.vessel&&t.vessel[cat.k]?t.vessel[cat.k]:'—'} m³</td></tr>`).join('')}
          ${t.vessel&&t.vessel.oth&&t.vessel.othDesc?`<tr><td>Others — what</td><td>${esc(t.vessel.othDesc)}</td></tr>`:''}
          <tr><td><b>Total</b></td><td><b>${t.vessel?t.vessel.total||0:0} m³</b></td></tr>
        </table>
      </td><td style="vertical-align:top">${esc(t.remarks||'')}</td></tr>
    </table>
    <div class="do-field" style="margin-top:10px">I hereby certified that the waste information stated above is correct.</div>
  ` : `
    <div class="do-field"><b>COMPANY NAME</b> : ${esc(c?c.name:'')}</div>
    <div class="do-field"><b>JOB LOCATION</b> : ${esc(jobLocation||'—')}</div>
    <div class="do-field"><b>DISPOSAL SITE</b> : ${esc(disposalSite||'—')}</div>
    <div class="do-field"><b>DATE OF COLLECTION</b> : ${dateStr}</div>
    <div class="do-sef-title">SERVICE ENGAGEMENT FORM (SEF)</div>
    <div class="do-jd-title">JOB DESCRIPTION</div>
    <div class="do-field">GARBAGE DISPOSAL: We have collected the following open top container of:</div>
    <div class="do-waste-list">${(t.wasteTypes&&t.wasteTypes.length?t.wasteTypes:(t.waste?[t.waste]:[])).map(w=>`<div>☑ ${esc(w)}</div>`).join('') || '<div class="muted">(none ticked)</div>'}
      ${t.wasteOther?`<div>☑ Others: ${esc(t.wasteOther)}</div>`:''}</div>
    <table class="do-bin-table">
      <tr><td>Bin In</td><td><b>${esc(t.binIn||'—')}</b></td></tr>
      <tr><td>Bin Out</td><td><b>${esc(t.binOut||'—')}</b></td></tr>
    </table>
  `;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${noLabel} ${t.doNo||''} — ${esc(c?c.name:'')}</title>
  <style>
    body{font-family:Arial,Helvetica,sans-serif; color:#1a1a1a; max-width:720px; margin:20px auto; padding:0 16px}
    .doh{display:flex; align-items:center; justify-content:center; gap:14px; width:90%; margin:0 auto 14px; border-bottom:3px solid #111; padding-bottom:10px; text-align:left}
    .doh-logo{height:84px; width:30%; max-width:220px; object-fit:contain; flex:none}
    .doh-co{flex:1}
    .doh-name{font-weight:800; font-size:16px}
    .doh-tag{font-size:11px; font-style:italic; color:#444}
    .doh-addr{font-size:11px; color:#333; margin-top:2px}
    .doh-addr a{color:inherit; text-decoration:none}
    .do-no{float:right; font-size:18px; font-weight:800; color:#b0281c}
    .do-field{margin:8px 0; font-size:13.5px}
    .do-sef-title{background:#111; color:#fff; font-weight:800; padding:6px 10px; margin-top:14px; font-size:13px; -webkit-print-color-adjust:exact; print-color-adjust:exact}
    .do-jd-title{font-weight:800; margin-top:8px; font-size:12.5px}
    .do-waste-list{margin:8px 0; font-size:13px; line-height:1.7}
    .do-bin-table, .do-table{width:100%; border-collapse:collapse; margin-top:8px; font-size:13px}
    .do-bin-table td, .do-table td, .do-table th{border:1px solid #999; padding:6px 8px}
    .do-cats{width:100%; border-collapse:collapse}
    .do-cats td{border:none; padding:3px 4px; font-size:12.5px}
    .do-sig-row{display:flex; gap:24px; margin-top:26px}
    .do-sig-box{flex:1}
    .do-sig-img{max-width:220px; max-height:80px; display:block}
    .do-sig-blank{font-size:11.5px; color:#999; font-style:italic; height:60px; display:flex; align-items:center}
    .do-sig-line{border-top:1px solid #333; margin-top:4px; width:220px}
    .do-sig-label{font-size:10.5px; color:#555; margin-top:2px}
    .do-sig-meta{font-size:12px; margin-top:6px}
    .do-actions{margin:18px 0; display:flex; gap:10px}
    .do-actions button{padding:10px 16px; border-radius:8px; border:none; font-weight:700; font-size:13px; cursor:pointer}
    .do-print-btn{background:#050A30; color:#fff}
    .do-close-btn{background:#eee; color:#333}
    @media screen and (max-width:520px){body{padding:0 12px}.doh{width:100%;gap:10px}.doh-logo{height:64px;width:28%;max-width:140px}.doh-name{font-size:14px}}
    @media print{ .do-actions{display:none} body{margin:0; max-width:none} .do-sef-title{background:#111!important;color:#fff!important;-webkit-print-color-adjust:exact;print-color-adjust:exact} }
  </style></head>
  <body>
    <div class="do-actions"><button class="do-print-btn" onclick="window.print()">🖨️ Print / Save as PDF</button><button class="do-close-btn" onclick="window.close()">Close</button></div>
    ${DO_LETTERHEAD}
    <div class="do-no">${noLabel} ${t.doNo||'—'}</div>
    <div style="clear:both"></div>
    ${body}
    ${sigBlock}
    <div class="do-field" style="margin-top:18px; font-size:10.5px; color:#888">Digital copy generated by Lirich Resources</div>
  </body></html>`;
}
function openDOPrint(id){
  const t = S.trips.find(x=>x.id===id); if(!t) return;
  const w = window.open('', '_blank');
  if(!w){ toast('⚠️ Pop-up blocked — allow pop-ups to view the DO'); return; }
  w.document.write(doPrintHTML(t));
  w.document.close();
}
async function emailDOPrompt(id){
  const t = S.trips.find(x=>x.id===id); if(!t) return;
  const c = client(t.clientId);
  const suggested = (cContact(c,0) && cContact(c,0).email) || '';
  const to = await lrPrompt(`Email the digital DO to which address? (${c?c.name:''})`, suggested, {okText:'Send'});
  if(!to) return;
  toast('Sending DO…');
  try{
    const res = await api('emailDO', {to, subject:`${t.doType==='vessel'?'V':'DO'} ${t.doNo||''} — ${c?c.name:''}`, html: doPrintHTML(t)});
    toast(res && res.sent ? '✅ DO emailed to '+to : '⚠️ Could not send — check the Apps Script is authorised for Gmail');
  }catch(e){ toast('⚠️ '+(e.message||'Send failed')); }
}

/* ============================================================
   GOOGLE SHEET LIVE SYNC (demo bridge via Apps Script web app)
   Mirrors ALL trips into a Google Sheet on every save/adjustment,
   so the office can filter/pivot/report in Sheets on live data.
   ============================================================ */
function sheetRows(){
  const rows = [['Date','Driver','Truck','Client','Salesperson','Trip Type','DO No','Bin Out','Bin In','Time Start','Time End','Dispose To','Tonnage','Adjustment','Total (t)','Distance (km)','Surcharges','Pay (SGD)','DO Type','Photos']];
  S.trips.forEach(t=>{
    const d = driver(t.driverId), c = client(t.clientId), ty = ttype(t.typeId);
    rows.push([t.date, d?d.name:'', d?d.truck:'', c?c.name:'', c?(c.salesRep||''):'', ty?ty.label:'',
      t.doNo, t.binOut||'', t.binIn||'', t.timeStart||'', t.timeEnd||'', t.disposeTo||'',
      t.tonnage||0, t.tonnAdj||0, tonnTotal(t), t.distance||'',
      surchargeSummary(t),
      tripPay(t), t.doType, (t.photos||[]).length]);
  });
  return rows;
}
/* ============================================================
   REMOTE DATABASE (Google Sheets via Apps Script) — the shared
   state (jobs, trips, clients, bins, counters) lives centrally;
   localStorage is only this device's cache. All mutations go
   through api(); other devices pick changes up by polling.
   ============================================================ */
/* v102 (Michelle 9 Dec 2026, "C"): a driver's phone asks for its own data only (the server applies the
   same rule as slimForDriver) - about 0.6 MB instead of 11 MB. Operators and Test Driver get everything. */
function stateQS(){
  return (S.role && S.role.kind==='driver' && !isTestMode() && S.role.driverId!=null)
    ? '?state=1&driver=' + encodeURIComponent(S.role.driverId) : '?state=1';
}
function sharedOf(s){
  return {clients:s.clients, bins:s.bins, jobs:s.jobs, trips:s.trips, seq:s.seq, rev:s.rev||0};
}
function adoptShared(st){
  if(!st || !st.rev) return;
  /* v101 9 Dec 2026 (Yao Jun, Savills Green Hub): a full refresh used to replace every trip on the
     phone with the server's list, so a trip this phone had saved but the server never received
     vanished - signature and all. Trips the server does not have, belonging to this phone's driver
     and not yet acknowledged by the server, are now kept and shown until they reach the office. */
  const serverIds = new Set((st.trips||[]).map(t=>t && t.id));
  const serverJobs = new Set((st.trips||[]).filter(t=>t && t.jobId).map(t=>t.jobId));
  const mine = S.role && S.role.kind==='driver' ? S.role.driverId : null;
  const keep = (S.trips||[]).filter(t=>t && mine!=null && t.driverId===mine && !t.tServer
    && !serverIds.has(t.id) && !(t.jobId && serverJobs.has(t.jobId)));
  S.clients = st.clients; S.bins = st.bins; S.jobs = st.jobs;
  S.trips = (st.trips||[]).concat(keep.map(t=>Object.assign(t, {_unsynced:true})));
  S.seq = st.seq; S.rev = st.rev;
  migrate(S); persist();
}
function upsertCompact(list, item, key){
  if(!item) return;
  const i = list.findIndex(x=>x && x[key]===item[key]);
  if(i < 0) list.push(item); else list[i] = item;
}
function applyCompact(d, save){
  const r = (d && d.result) || (d && d.payload) || {};
  if(r.job) upsertCompact(S.jobs, r.job, 'id');
  if(r.trip) upsertCompact(S.trips, r.trip, 'id');
  if(r.bin) upsertCompact(S.bins, r.bin, 'no');
  if(Array.isArray(r.bins)) r.bins.forEach(b=>upsertCompact(S.bins, b, 'no'));
  if(r.client) upsertCompact(S.clients, r.client, 'id');
  if(d && d.seq) S.seq = d.seq;
  else if(r.seq) S.seq = r.seq;
  if(d && d.rev) S.rev = Number(d.rev);
  if(save !== false){ migrate(S); persist(); }
}
function mutationEntity(d, name){
  if(d && d.result && d.result[name]) return d.result[name];
  const list = d && d[name+'s'];
  return Array.isArray(list) && list.length ? list[list.length-1] : null;
}
async function api(action, payload){
  if(isTestMode()){
    toast('Test Driver cannot write to the shared database');
    throw new Error('test driver database write blocked');
  }
  const url = S.settings && S.settings.sheetUrl;
  if(!url){ toast('⚠️ No database URL configured'); throw new Error('no url'); }
  /* v105: each save has its own id (opId). Sent again with the same id, the server answers with the first
     result instead of applying it twice (server side from the Sunday 1 change; ignored before that). */
  if(action==='addTrip' || action==='updateTrip'){
    if(!(payload && payload.opId)) payload = Object.assign({opId: newOpId()}, payload||{});
    if(action==='addTrip') LAST_ADDTRIP = {action, payload};
  }
  if(!navigator.onLine){ if(!API_QUIET && !TRIP_SAVING) toast('⚠️ You are offline — change NOT saved. Reconnect and try again.'); throw new Error('offline'); }
  /* plain body (no headers) keeps this a "simple" request — no CORS preflight */
  const res = await fetch(url, {method:'POST', body: JSON.stringify(Object.assign({action, key: DEVICE_KEY, protocol:2}, payload||{}))});
  const raw = await res.text();
  let d;
  try{ d = JSON.parse(raw); }
  catch(e){ toast('⚠️ Database script is outdated — paste the new google-sheet-sync.gs and redeploy'); throw new Error('outdated script'); }
  if(d.error){ if(!API_QUIET && !/trip_missing/.test(String(d.error))) toast('⚠️ Database: ' + d.error); throw new Error(d.error); }
  if(d.rev && Array.isArray(d.jobs) && Array.isArray(d.trips)) adoptShared(d); /* old server */
  else if(d.rev) applyCompact(d); /* compact mutation response */
  return d;
}
let remoteReady = false;
let lastRemotePollAt = 0;
/* B5 (20 Oct 2026): pollRemote ended in catch(e){}, so every failed sync was invisible -
   including the hour on 20 Oct when the database was unhealthy and taps did nothing. */
let LAST_SYNC_OK_AT = 0;
let LAST_SYNC_ERR = null;
function syncAgeLabel(){
  if(!LAST_SYNC_OK_AT) return 'not synced yet';
  var m = Math.round((Date.now()-LAST_SYNC_OK_AT)/60000);
  return m < 1 ? 'synced just now' : ('synced ' + m + ' min ago');
}
async function bootRemote(){
  const url = S.settings && S.settings.sheetUrl;
  if(!url || !navigator.onLine) return;
  try{
    /* A returning device already has a revisioned local cache. Ask for only the
       missing changes; pollRemote falls back to the full state when the server's
       retained delta window cannot cover that revision. */
    if(S.rev && S.auth){
      await pollRemote(true);
      remoteReady = true;
      render();
      return;
    }
    const st = await (await fetch(dbGet(stateQS()))).json();
    if(st.empty){
      /* first device online initialises the central database with its local data */
      await api('initState', {state: sharedOf(S)});
    }else{
      adoptShared(st);
    }
    remoteReady = true;
    render();
  }catch(e){ /* stay on cached data */ }
}
async function pollRemote(force){
  try{
    const url = S.settings && S.settings.sheetUrl;
    if(!url || !S.auth || !navigator.onLine) return;
    if(document.hidden && !force) return;
    const minAge = S.role && S.role.kind==='driver' ? DRIVER_BACKGROUND_POLL_MS : OPERATOR_POLL_MS;
    if(!force && Date.now()-lastRemotePollAt < minAge) return;
    lastRemotePollAt = Date.now();
    const r = await (await fetch(dbGet('?rev=1'))).json();
    /* v103 (10 Dec 2026): a driver phone that holds no jobs and no trips at all is broken, not idle -
       Yao Jun's phone was up to date with the server yet empty, so it only ever asked for new changes.
       It now reloads its own data in that case. */
    const emptyDriver = !!(S.role && S.role.kind==='driver' && !isTestMode() && !(S.trips||[]).length && !(S.jobs||[]).length);
    if(emptyDriver && r.rev){ HEALTH.healed = (HEALTH.healed||0) + 1; S.rev = 0; }
    if(r.rev && r.rev !== S.rev){
      const delta = await (await fetch(dbGet('?changes=1&since='+encodeURIComponent(S.rev||0)))).json();
      if(delta && !delta.full_required && Array.isArray(delta.changes)){
        delta.changes.forEach(ch=>applyCompact({rev:ch.rev, payload:ch.payload}, false));
        S.rev = Number(delta.rev || S.rev); migrate(S); persist(); render();
      }else{
        const st = await (await fetch(dbGet(stateQS()))).json();
        if(st.rev){ adoptShared(st); render(); }
      }
    }
    LAST_SYNC_OK_AT = Date.now(); LAST_SYNC_ERR = null;
  }catch(e){
    LAST_SYNC_ERR = {at: Date.now(), msg: String((e && e.message) || e)};
    window.__SYNC = {okAt: LAST_SYNC_OK_AT, err: LAST_SYNC_ERR};
    /* only speak up on a sync the driver asked for (app reopened, pull to refresh) so a flaky
       background poll does not nag, but a real outage is never silent again */
    if(force){ try{ toast('⚠️ Cannot reach the database - ' + syncAgeLabel() + '. Work is saved on this phone.'); }catch(_){} }
  }
}

/* ---- pull the "Customer DB" tab → dropdown options + CRM merge ---- */
async function fetchSheetDB(){
  const url = S.settings && S.settings.sheetUrl;
  if(!url) return false;
  try{
    const res = await fetch(dbGet('?db=1'));
    if(!res.ok) throw 0;
    const d = await res.json();
    if(!d || !Array.isArray(d.clients)) throw 0;
    /* merge clients (name, yards, contact, per-job pricing) into the CRM — never deletes */
    let added = 0;
    d.clients.forEach(row=>{
      if(!row.name) return;
      let c = S.clients.find(x=>x.name.toLowerCase() === row.name.toLowerCase());
      if(!c){
        c = {id:'c'+Date.now().toString(36)+Math.random().toString(36).slice(2,5),
             name:row.name, type:'land', salesRep:'', sites:[], contacts:[], prices:{}};
        S.clients.push(c); added++;
      }
      let site = row.addr ? c.sites.find(s=>s.addr.toLowerCase() === row.addr.toLowerCase()) : null;
      if(row.addr && !site){
        site = {label:'Yard '+(c.sites.length+1), addr:row.addr, prices:{}};
        c.sites.push(site); added++;
      }
      if(row.contact || row.phone){
        if(!c.contacts.some(p=>p.name===(row.contact||'') && p.phone===(row.phone||'')))
          c.contacts.push({name:row.contact||'', phone:row.phone||''});
      }
      /* pricing is per SITE (same client can charge differently at different addresses) —
         falls back to the client level only for a row with no address on file */
      if(row.prices && Object.keys(row.prices).length){
        if(site) site.prices = row.prices;
        else c.prices = row.prices;
      }
    });
    if(added && remoteReady && !isTestMode()) api('replaceClients', {clients:S.clients}).catch(()=>{});
    /* merge bin numbers + sizes from the "Bin DB" tab — never touches live status/location,
       that only ever comes from a driver's trip or an operator override */
    let binsAdded = 0;
    (d.bins||[]).forEach(row=>{
      if(!row.no) return;
      let b = S.bins.find(x=>x.no===row.no);
      if(!b){
        S.bins.push({no:row.no, size:row.size||'', status:'unknown', clientId:null, siteIdx:0, source:'seed', firstSeen:TODAY});
        binsAdded++;
      }else if(!b.size && row.size){
        b.size = row.size; binsAdded++;
      }
    });
    if(binsAdded && remoteReady && !isTestMode()) api('replaceBins', {bins:S.bins}).catch(()=>{});
    /* reference lists for the pulldowns (drivers/vehicles, bin types, waste, dumping) */
    const seenD = new Set();
    S.sheetDB = {
      drivers: (d.drivers||[]).filter(x=>{
        const k = (x.name+'|'+x.vehicle).toLowerCase();
        if(!x.name || seenD.has(k)) return false; seenD.add(k); return true;
      }),
      binTypes: [...new Set((d.binTypes||[]).filter(Boolean))],
      wasteTypes: [...new Set((d.wasteTypes||[]).filter(Boolean))],
      dumpLocations: [...new Set((d.dumpLocations||[]).filter(Boolean))],
      /* DOs reviewed by the office AND paid in a locked salary period — frozen from here on */
      clearedDOs: (d.clearedDOs||[]).map(x=>String(x).toUpperCase()),
    };
    persist();
    return true;
  }catch(e){ return false; }
}
/* bin sizes for the job form = the sizes that actually exist in the bin fleet
   (Bin DB / Bin Inventory "Size" column) — you can't request a size Lirich doesn't own.
   Falls back to the Lists tab, then built-ins, only while the fleet has no sizes yet. */
function binOptions(){
  /* fleet sizes UNION the operator-maintained bin_type list (ref_lists in the SSOT) —
     so the office can offer sizes/equipment (e.g. 3 ft, Compactor) even before the
     individual assets are registered in the Bin DB. Non-numeric labels sort last. */
  const extra = (S.sheetDB && S.sheetDB.binTypes) ? S.sheetDB.binTypes : [];
  const all = [...new Set([...S.bins.map(b=>(b.size||'').trim()), ...extra.map(s=>String(s).trim())].filter(Boolean))]
    .sort((a,b)=>{
      const na=parseFloat(a), nb=parseFloat(b);
      const ka=Number.isFinite(na)?na:1e9, kb=Number.isFinite(nb)?nb:1e9;
      return ka-kb || a.localeCompare(b);
    });
  return all.length ? all : BIN_SIZES;
}
/* dropdown builders — Google Sheet lists first, built-in fallbacks otherwise */
function wasteOptions(){
  return (S.sheetDB && S.sheetDB.wasteTypes && S.sheetDB.wasteTypes.length)
    ? S.sheetDB.wasteTypes
    : ['General Waste','Wood Waste','Metal Waste','Plastic Waste','Hardcore Waste'];
}
function dumpOptions(){
  /* one list, two sources: the operator's dump-location list and the priced disposal
     sites. Union + dedupe so a rate can never exist for a place the driver cannot pick,
     and a place can never be picked that has no rate row (11 Aug 2026). */
  const listed = (S.sheetDB && S.sheetDB.dumpLocations) ? S.sheetDB.dumpLocations : [];
  const priced = disposalSites().map(s=>s.addr).filter(Boolean);
  const all = [...new Set([...listed, ...priced].map(s=>String(s).trim()).filter(Boolean))];
  return all.length ? all.sort((a,b)=>a.localeCompare(b))
                    : ['Lirich Resources Pte Ltd','NEA','WDL','Bee Joo','Kim Hock'];
}
function driverSelectOptions(selectedId){
  /* just the 5 drivers by name — vehicles are no longer tracked (drivers swap trucks) */
  return DRIVERS.map(d=>`<option value="${d.id}" ${d.id===selectedId?'selected':''}>${esc(d.name)}</option>`).join('');
}
function selOpts(list, selected){
  return list.map(o=>`<option ${o===selected?'selected':''}>${esc(o)}</option>`).join('');
}

/* ---- auto distance: yard address → dumping location (free OSM geocoding, cached) ---- */
const DUMP_ADDR = { /* dumping sites are usually named, not addressed — map the known ones */
  'lirich resources pte ltd': '23 Gul Drive Singapore',
  'nea': 'Tuas South Avenue 3 Singapore',
  'bee joo': '5 Sungei Kadut Street 6 Singapore',
  'kim hock': '11 Kranji Crescent Singapore',
  'wah & hua': '17 Kallang Junction Singapore',
  'asia recycling resources pte ltd': '16 Gul Crescent Singapore',
  'hcg environmental pte ltd': '8 Tuas View Circuit Singapore',
  't3 resources pte ltd': '16 Gul Street 3 Singapore',
  'lanco construction & engineering pte ltd': '25 Tuas Avenue 4 Singapore',
};
async function geocode(addr){
  if(!addr) return null;
  const key = addr.toLowerCase().trim();
  const q = DUMP_ADDR[key] || addr;
  let cache = {};
  try{ cache = JSON.parse(localStorage.getItem('lirich-geo')||'{}'); }catch(e){}
  if(cache[key]) return cache[key];
  try{
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=sg&q='+encodeURIComponent(q));
    const j = await r.json();
    if(j && j[0]){
      cache[key] = {lat:+j[0].lat, lon:+j[0].lon};
      localStorage.setItem('lirich-geo', JSON.stringify(cache));
      return cache[key];
    }
  }catch(e){}
  return null;
}
function havKm(a, b){
  const R = 6371, dLa = (b.lat-a.lat)*Math.PI/180, dLo = (b.lon-a.lon)*Math.PI/180;
  const x = Math.sin(dLa/2)**2 + Math.cos(a.lat*Math.PI/180)*Math.cos(b.lat*Math.PI/180)*Math.sin(dLo/2)**2;
  return 2*R*Math.asin(Math.sqrt(x));
}
async function autoDistance(){
  const el = $('#jf-dist'); if(!el) return;
  if(JF_EDIT && el.value){ return; } /* editing: keep the job's saved distance unless cleared */
  const c = client(jfClientId()); if(!c) return;
  const addr = cSite(c, Number($('#jf-site').value)||0).addr;
  const dump = $('#jf-dump') ? $('#jf-dump').value : '';
  if(!addr || !dump){ el.placeholder = 'auto (pick yard + dumping first)'; return; }
  el.placeholder = 'calculating…';
  const [A, B] = await Promise.all([geocode(addr), geocode(dump)]);
  if(A && B){
    el.value = Math.round(havKm(A, B) * 1.35 * 10) / 10; /* ×1.35 ≈ road vs straight line */
    el.placeholder = '';
  }else{
    el.placeholder = 'auto failed — type km';
  }
}
/* time entry: driver types digits, colon inserts itself (1111 → 11:11) + AM/PM */
function fmtTimeTyping(el){
  const d = el.value.replace(/\D/g, '').slice(0, 4); /* keep only up to 4 digits */
  el.value = d.length <= 2 ? d : d.slice(0, d.length - 2) + ':' + d.slice(d.length - 2);
}
function timeInput(id, onChange){
  const extra = onChange ? ('; ' + onChange) : '';
  return `<div class="row" style="gap:4px">
    <input type="text" id="${id}-t" placeholder="--:--" inputmode="numeric" maxlength="5" style="flex:1.4"
      oninput="fmtTimeTyping(this)${extra}">
    <select id="${id}-ap" style="flex:1" ${onChange?`onchange="${onChange}"`:''}><option>AM</option><option>PM</option></select>
  </div>`;
}
/* read the typed time into 24h "HH:MM"; accepts 9:41 / 941 / 22:40 (24h trusted as-is) */
function getTimeSel(id){
  const el = $('#'+id+'-t'); if(!el) return '';
  const m = el.value.trim().match(/^(\d{1,2})[:.]?(\d{2})$/);
  if(!m) return '';
  let h = Number(m[1]);
  if(h < 13){ h = h % 12; if($('#'+id+'-ap').value === 'PM') h += 12; }
  return String(h).padStart(2,'0') + ':' + m[2];
}
/* set the field from a 24h "HH:MM" (used by OCR auto-fill) */
function setTimeSel(idSel, val){
  const id = idSel.replace('#','');
  const el = $('#'+id+'-t'); if(!el || !val) return false;
  const [h, m] = val.split(':').map(Number);
  el.value = (h % 12 || 12) + ':' + String(m).padStart(2,'0');
  $('#'+id+'-ap').value = h >= 12 ? 'PM' : 'AM';
  return true;
}

/* ============================================================
   DO PHOTO ARCHIVE (IndexedDB-backed)
   ============================================================ */
let doSearch = '', doArchCache = null, doArchStats = '';
async function openDOArchive(){
  /* the shared trips carry the Drive photo links — every device sees all DOs */
  const recs = [];
  S.trips.forEach(t=>{
    (t.photos||[]).forEach(p=>{
      if(typeof p === 'string') return;
      recs.push({id:p.id, thumb:p.thumb, url:p.url||null, doNo:t.doNo, label:doLabel(t), tripId:t.id,
        clientId:t.clientId, driverId:t.driverId, date:t.date, createdAt:t.id});
    });
  });
  /* legacy photos stored only on this device */
  try{
    (await PhotoDB.all()).forEach(r=>{
      if(!recs.some(x=>x.id===r.id)) recs.push(r);
    });
  }catch(e){}
  doArchCache = recs.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
  const driveCount = doArchCache.filter(r=>r.url).length;
  doArchStats = `${doArchCache.length} DO photo${doArchCache.length===1?'':'s'} · ${driveCount} in Google Drive (folder "Lirich Ops DO Photos")`;
  renderDOArchive();
}
function renderDOArchive(){
  const recs = doArchCache || [];
  const q = doSearch.toLowerCase();
  const list = recs.filter(r=>{
    if(!q) return true;
    const c = client(r.clientId);
    return String(r.doNo||'').includes(q) || (c && c.name.toLowerCase().includes(q));
  });
  openSheet(sheetTitle('📁 DO photo archive') + `
    <input type="text" id="doa-q" placeholder="🔍 DO number or client…" value="${esc(doSearch)}"
      oninput="doSearch=this.value; renderDOArchive(); const el=$('#doa-q'); el.focus(); el.setSelectionRange(el.value.length,el.value.length)">
    <div class="muted" style="margin:8px 0">Showing ${list.length} of ${recs.length} · 💾 ${doArchStats}</div>
    <div class="bin-grid" style="grid-template-columns:repeat(auto-fill,minmax(96px,1fr))">
      ${list.map(r=>`
        <div style="cursor:pointer" onclick="openPhotoView('${r.id}')">
          <img src="${r.thumb}" style="width:100%; aspect-ratio:3/4; object-fit:cover; border-radius:10px; border:1px solid var(--line)">
          <div style="font-size:10.5px; font-weight:800; margin-top:3px">${r.label || 'DO '+(r.doNo||'—')}</div>
          <div class="muted" style="font-size:9.5px">${esc(((client(r.clientId)||{}).name||'')).slice(0,18)}</div>
        </div>`).join('') || '<div class="empty" style="grid-column:1/-1">No DO photos yet — they land here automatically when drivers save trips with photos.</div>'}
    </div>`);
}
async function openPhotoView(id){
  /* prefer the shared Drive copy; fall back to this device's local cache */
  let rec = null, trip = null;
  for(const t of S.trips){
    const p = (t.photos||[]).find(x=>x && x.id===id);
    if(p){ rec = {full:p.url, doNo:t.doNo, label:doLabel(t), clientId:t.clientId, driverId:t.driverId, date:t.date}; trip = t; break; }
  }
  const local = await PhotoDB.get(id).catch(()=>null);
  if(local){ rec = rec || local; rec.full = local.full; } /* local full-res beats Drive URL */
  if(!rec || !rec.full){ toast('Photo not available — check internet'); return; }
  const c = client(rec.clientId), d = driver(rec.driverId);
  openSheet(sheetTitle(`${rec.label || 'DO '+(rec.doNo||'—')}`) + `
    <img src="${rec.full}" style="width:100%; border-radius:12px; border:1px solid var(--line)">
    <div class="muted" style="margin-top:10px">
      ${c?esc(c.name)+' · ':''}${fmtDate(rec.date)}${d?' · '+esc(d.name):''}
    </div>
    ${trip?`<div style="margin-top:10px"><button class="btn ghost" onclick="openTripDetail(${trip.id})">📋 Open linked trip</button></div>`:''}
    <div style="margin-top:8px"><button class="btn ghost" onclick="openDOArchive()">← Back to archive</button></div>`);
}

/* ============================================================
   BINS
   ============================================================ */
let binFilter = 'all', binSearch = '';
function vBins(){
  const counts = {};
  BIN_STATUS.forEach(s=>counts[s.id] = S.bins.filter(b=>b.status===s.id).length);
  const list = S.bins.filter(b=>
    (binFilter==='all' || b.status===binFilter) &&
    (!binSearch || b.no.toLowerCase().includes(binSearch.toLowerCase())));
  $('#main').innerHTML = `
    <input type="text" class="search" placeholder="🔍 Search bin no…" value="${esc(binSearch)}"
      oninput="binSearch=this.value; vBins(); this.focus(); this.setSelectionRange(this.value.length,this.value.length)">
    <div class="ftabs">
      <button class="${binFilter==='all'?'on':''}" onclick="binFilter='all'; render()">All (${S.bins.length})</button>
      ${BIN_STATUS.map(s=>`<button class="${binFilter===s.id?'on':''}" onclick="binFilter='${s.id}'; render()">${s.label} (${counts[s.id]})</button>`).join('')}
    </div>
    <div class="card">
      <div class="bin-grid">${list.map(b=>`
        <button class="bin-cell ${BIN_STATUS.find(s=>s.id===b.status).cls}" onclick="openBinDetail('${b.no}')">${b.no}${b.size?`<small>${esc(b.size)}</small>`:''}</button>`).join('')
        || '<div class="empty" style="grid-column:1/-1">No bins match.</div>'}</div>
      <div class="legend">
        <span><span class="dot" style="background:#9aa0a6"></span>Unverified</span>
        <span><span class="dot" style="background:var(--brand)"></span>Yard</span>
        <span><span class="dot" style="background:var(--amber)"></span>At client</span>
      </div>
    </div>`;
}
function openBinDetail(no){
  const b = binByNo(no);
  const c = b.clientId ? client(b.clientId) : null;
  const isOp = S.role.kind==='operator';
  openSheet(sheetTitle(`Bin ${esc(b.no)}${b.size?' · '+esc(b.size):''}`) + `
    <div class="muted" style="margin-bottom:8px">
      Status: <b>${BIN_STATUS.find(s=>s.id===b.status).label}</b>
      ${c?` — at <b>${esc(c.name)}</b>`:''}
      ${b.source==='driver'?` <span class="tag">ADDED FROM DRIVER LOG</span>`:''}
    </div>
    ${isOp?`
    <label class="f">SET STATUS</label>
    <div class="seg" id="bd-status">${BIN_STATUS.map(s=>
      `<button class="${b.status===s.id?'on':''}" data-s="${s.id}" onclick="segPick(this,'#bd-status'); $('#bd-cli-wrap').style.display=this.dataset.s==='client'?'block':'none'">${s.label}</button>`).join('')}</div>
    <div id="bd-cli-wrap" style="display:${b.status==='client'?'block':'none'}">
      <label class="f">AT CLIENT</label>
      <select id="bd-client">${S.clients.map(x=>`<option value="${x.id}" ${x.id===b.clientId?'selected':''}>${esc(x.name)}</option>`).join('')}</select>
    </div>
    <label class="f">SIZE <span style="font-weight:600">(from Bin DB or a job — fix if wrong)</span></label>
    <input type="text" id="bd-size" value="${esc(b.size||'')}" placeholder="e.g. 10ft">
    <div style="margin-top:14px"><button class="btn" onclick="saveBin('${b.no}')">Save bin</button></div>`
    : '<p class="muted">Only the office can edit bin status.</p>'}`);
}
async function saveBin(no){
  const status = $('#bd-status .on').dataset.s;
  const patch = {
    status,
    clientId: status==='client' ? $('#bd-client').value : null,
    siteIdx: 0,
    size: $('#bd-size').value.trim(),
  };
  closeSheet();
  await api('updateBin', {no, patch});
  render(); toast(`Bin ${no} updated`);
}

/* ============================================================
   OPERATOR · EARNINGS
   ============================================================ */
let earnDate = TODAY;
function vEarnings(){
  const trips = tripsOn(earnDate);          /* per-driver sections — test driver still listed */
  const total = payOf(realOnly(trips));     /* ...but the payable total is real trips only */
  $('#main').innerHTML = `
    <div class="card row">
      <div class="grow"><label class="f" style="margin-top:0">CONSOLIDATE DATE</label>
        <input type="date" value="${earnDate}" onchange="earnDate=this.value; render()"></div>
      <div class="kpi green" style="box-shadow:none; padding:6px 10px"><div class="num">${money(total)}</div><div class="lbl">GRAND TOTAL</div></div>
    </div>
    ${DRIVERS.filter(d=>!d.test || trips.some(t=>t.driverId===d.id)).map(d=>{
      const tr = trips.filter(t=>t.driverId===d.id);
      return `<details class="drv" ${tr.length?'open':''}>
        <summary>${avatarHTML(d)}
          <div class="grow"><div class="title" style="font-weight:800; font-size:13.5px">${esc(d.name)}</div>
          <div class="sub muted">${tr.length} trip${tr.length===1?'':'s'}</div></div>
          <div class="pay">${money(payOf(tr))}</div></summary>
        <div class="body">
          ${tr.map(t=>{
            const c = client(t.clientId), ty = ttype(t.typeId);
            return `<div class="item tap" onclick="openTripDetail(${t.id})">
              <div class="grow"><div class="title" style="font-size:12.5px">${esc(c?c.name:'?')} · ${doLabel(t)}</div>
              <div class="sub">${esc(ty?ty.label:'')}${t.surcharges.length?' +'+t.surcharges.length+' surcharge(s)':''}</div></div>
              <div class="pay">${money(tripPay(t))}</div></div>`;
          }).join('') || '<div class="empty">No trips this day.</div>'}
        </div>
      </details>`;
    }).join('')}
    <div class="card">
      <h2>💼 By salesperson <span class="muted" style="font-weight:600">(commission allocation · ${fmtDate(earnDate)})</span></h2>
      ${SALES.map(sp=>{
        const cids = S.clients.filter(c=>c.salesRep===sp).map(c=>c.id);
        const tr = trips.filter(t=>cids.includes(t.clientId));
        const tonn = Math.round(tr.reduce((a,t)=>a+tonnTotal(t),0)*100)/100;
        return `<div class="item">
          <span class="avatar" style="background:var(--violet)">${initials(sp)}</span>
          <div class="grow">
            <div class="title">${sp}</div>
            <div class="sub">${cids.length} client${cids.length===1?'':'s'} · ${tr.length} trip${tr.length===1?'':'s'} · ${tonn} t (adjusted)</div>
          </div>
          <div class="pay">${money(payOf(tr))}</div>
        </div>`;
      }).join('')}
      <p class="muted" style="margin:8px 0 0">Trip value shown; invoice value per client contract lives in Xero — tonnage is the allocation basis.</p>
    </div>
    <div class="card">
      <h2>📤 Export</h2>
      <div class="row">
        <button class="btn ghost" onclick="exportDayCSV()">⬇️ Export day (CSV for Xero)</button>
        <button class="btn blue" onclick="exportDOsCSV()">⬇️ Export DOs for invoicing</button>
      </div>
      <div style="margin-top:8px"><button class="btn" onclick="openDOArchive()">📁 DO photo archive</button></div>
    </div>
    <div class="card">
      <h2>📊 Central database (Supabase)</h2>
      <p class="muted">All jobs, trips, bins and clients live in one shared database — every phone reads and writes it.
      The spreadsheet's <b>Trips</b> and <b>Jobs</b> tabs are always-current views for filtering and reports;
      DO photos are in the Drive folder "Lirich Ops DO Photos".</p>
      <div class="muted" style="margin-top:6px">Status: ${remoteReady ? '🟢 connected · revision '+(S.rev||0) : (navigator.onLine ? '🟡 connecting…' : '🔴 offline — showing this device\'s cached copy')}</div>
      <div class="row" style="margin-top:10px">
        <button class="btn ghost" onclick="pollRemote(true).then(()=>{render(); toast('Refreshed from database')})">↻ Refresh now</button>
      </div>
      <label class="f">DATABASE URL (APPS SCRIPT WEB APP)</label>
      <input type="text" id="es-sheet" value="${esc(S.settings.sheetUrl||'')}">
      <div style="margin-top:8px"><button class="btn ghost slim" onclick="S.settings.sheetUrl=$('#es-sheet').value.trim(); persist(); bootRemote(); toast('Database URL saved')">💾 Save URL</button></div>
    </div>`;
}
function downloadCSV(name, rows){
  const csv = rows.map(r=>r.map(c=>{
    c = String(c??'');
    return /[",\n]/.test(c) ? '"'+c.replace(/"/g,'""')+'"' : c;
  }).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv'}));
  a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
function exportDayCSV(){
  const trips = tripsOn(earnDate);
  const rows = [['Date','Driver','Client','Salesperson','Trip Type','DO No','Bin Out','Bin In','Tonnage (t)','Adjustment (t)','Total (t)','Distance (km)','Surcharges','Pay (SGD)']];
  trips.forEach(t=>{
    const d = driver(t.driverId), c = client(t.clientId), ty = ttype(t.typeId);
    rows.push([t.date, d.name, c?c.name:'', c?c.salesRep||'':'', ty?ty.label:'', t.doNo, t.binOut, t.binIn,
      t.tonnage||'', t.tonnAdj||'', tonnTotal(t)||'', t.distance||'', surchargeSummary(t), tripPay(t).toFixed(2)]);
  });
  rows.push(['','','','','','','','','','','','','TOTAL', payOf(trips).toFixed(2)]);
  downloadCSV(`lirich-earnings-${earnDate}.csv`, rows);
  toast('Earnings CSV downloaded');
}
function exportDOsCSV(){
  const trips = tripsOn(earnDate);
  const rows = [['ContactName','InvoiceNumber','InvoiceDate','Description','Quantity','UnitAmount','DO Type','Vessel','Net Weight (kg)']];
  trips.forEach(t=>{
    const c = client(t.clientId), ty = ttype(t.typeId);
    rows.push([c?c.name:'', 'DO-'+t.doNo, t.date,
      `Waste collection — ${ty?ty.label:''}${t.binOut?', bin '+t.binOut:''}${t.weight?', ticket '+t.weight.ticket:''}`,
      tonnTotal(t)||1, '', t.doType, t.vessel?t.vessel.name:'', t.weight?t.weight.net:'']);
  });
  downloadCSV(`lirich-DOs-${earnDate}.csv`, rows);
  toast('DO export downloaded — set unit prices in Xero');
}

/* ============================================================
   OPERATOR · CRM
   ============================================================ */
let crmSearch = '';
function vCRM(){
  const list = S.clients.filter(c=>!crmSearch || c.name.toLowerCase().includes(crmSearch.toLowerCase()));
  $('#main').innerHTML = `
    <input type="text" class="search" placeholder="🔍 Search clients…" value="${esc(crmSearch)}"
      oninput="crmSearch=this.value; vCRM(); this.focus(); this.setSelectionRange(this.value.length,this.value.length)">
    <div class="row" style="margin-bottom:10px">
      <button class="btn ghost slim" onclick="openImportSheet()">⬆️ Import clients (Excel / Google Sheets)</button>
    </div>
    <div class="card">
      ${list.map(c=>{
        const binsOn = S.bins.filter(b=>b.clientId===c.id).length;
        const tr = realOnly(S.trips.filter(t=>t.clientId===c.id)).length;
        return `<div class="item tap" onclick="openClientDetail('${c.id}')">
          <div class="grow">
            <div class="title">${esc(c.name)} <span class="tag ${c.type}">${c.type.toUpperCase()}</span>
              ${c.salesRep?`<span class="tag vessel">💼 ${esc(c.salesRep)}</span>`:''}</div>
            <div class="sub">📍 ${esc(cSite(c,0).addr)}${c.sites && c.sites.length>1?` · +${c.sites.length-1} more yard${c.sites.length>2?'s':''}`:''}</div>
            <div class="sub">${binsOn} bin${binsOn===1?'':'s'} on site · ${tr} trip${tr===1?'':'s'}</div>
          </div>
          <span class="icon-btn">›</span>
        </div>`;
      }).join('') || '<div class="empty">No clients match.</div>'}
    </div>`;
}
function openClientDetail(id){
  const c = client(id);
  const binsOn = S.bins.filter(b=>b.clientId===id);
  const tr = realOnly(S.trips.filter(t=>t.clientId===id)); /* client history is the real business only — */
  const jobs = realOnly(S.jobs.filter(j=>j.clientId===id)); /* test-account jobs + trips are both excluded */
  const billable = payOf(tr);
  const tonnage = tr.reduce((a,t)=>a+tonnTotal(t),0);
  const timeline = [
    ...jobs.map(j=>({when:j.createdAt, html:`🗂️ Job #${j.id} — ${esc(ttype(j.task)?.label||'')} <span class="chip st-${j.status}">${STATUS_LABEL[j.status]}</span>`})),
    ...tr.map(t=>({when:t.date+'T'+(t.timeStart||'00:00'), html:`📋 ${doLabel(t)} — ${esc(ttype(t.typeId)?.label||'')} · ${tonnTotal(t)?tonnTotal(t)+' t'+(t.tonnAdj?' (adj '+(t.tonnAdj>0?'+':'')+t.tonnAdj+')':'')+' · ':''}${money(tripPay(t))}${t.photos&&t.photos.length?' · 📷'+t.photos.length:''} <span class="tag" style="cursor:pointer" onclick="event.stopPropagation(); openTripDetail(${t.id})">OPEN</span>`})),
  ].sort((a,b)=>b.when.localeCompare(a.when));
  openSheet(sheetTitle(esc(c.name)) + `
    <div class="muted"><span class="tag ${c.type}">${c.type.toUpperCase()}</span>
      ${c.salesRep?` <span class="tag vessel">💼 Salesperson: ${esc(c.salesRep)}</span>`:''}</div>
    <label class="f">YARDS / ADDRESSES</label>
    ${(c.sites||[]).map(s=>`<div class="muted">📍 ${esc(s.label)}${s.label?' — ':''}${esc(s.addr)}</div>`).join('') || '<div class="muted">None on file</div>'}
    <label class="f">CONTACT PERSONS</label>
    ${(c.contacts||[]).map(p=>`<div class="muted">👤 ${esc(p.name)}${p.phone?' · '+esc(p.phone):''}</div>`).join('') || '<div class="muted">None on file</div>'}
    <div class="kpis" style="margin-top:12px">
      <div class="kpi amber" style="box-shadow:none; background:var(--bg)"><div class="num">${binsOn.length}</div><div class="lbl">BINS ON SITE</div></div>
      <div class="kpi green" style="box-shadow:none; background:var(--bg)"><div class="num">${money(billable)}</div><div class="lbl">TRIP VALUE (${tr.length} TRIPS)</div></div>
      <div class="kpi blue" style="box-shadow:none; background:var(--bg)"><div class="num">${Math.round(tonnage*100)/100}</div><div class="lbl">TOTAL TONNAGE (ADJUSTED)</div></div>
      <div class="kpi" style="box-shadow:none; background:var(--bg)"><div class="num" style="font-size:15px; padding-top:6px"><button class="btn ghost slim" onclick="doSearch='${esc(c.name.split(' ')[0])}'; openDOArchive()">📁 DO photos</button></div><div class="lbl">ARCHIVE</div></div>
    </div>
    ${binsOn.length?`<label class="f">BINS ON SITE</label><div class="row" style="flex-wrap:wrap">${binsOn.map(b=>
      `<button class="bin-cell b-client" style="width:64px" onclick="closeSheet(); openBinDetail('${b.no}')">${b.no}<small>${b.size}</small></button>`).join('')}</div>`:''}
    <label class="f">HISTORY</label>
    <div>${timeline.map(x=>`<div class="item"><div class="grow"><div class="sub" style="font-size:12.5px">${x.html}</div></div></div>`).join('') || '<div class="empty">No history yet.</div>'}</div>
    <div class="row" style="margin-top:14px">
      ${cContact(c,0) && cContact(c,0).phone?`<a href="https://wa.me/65${esc(cContact(c,0).phone)}" target="_blank" style="text-decoration:none; flex:1"><button class="btn wa">💬 WhatsApp</button></a>`:''}
      <button class="btn" onclick="closeSheet(); openJobForm('${c.id}')">＋ Assign job</button>
    </div>`);
}
function openClientForm(){
  openSheet(sheetTitle('Add client') + `
    <label class="f">COMPANY NAME</label><input type="text" id="cf-name" placeholder="Company Pte Ltd">
    <label class="f">YARD LABEL + ADDRESS <span style="font-weight:600">(add more yards via import or later)</span></label>
    <div class="grid2">
      <input type="text" id="cf-sitelabel" placeholder="Main yard">
      <input type="text" id="cf-addr" placeholder="Street, Singapore">
    </div>
    <div class="grid2">
      <div><label class="f">CONTACT PERSON</label><input type="text" id="cf-contact"></div>
      <div><label class="f">PHONE (SG)</label><input type="text" id="cf-phone" placeholder="8xxxxxxx"></div>
    </div>
    <label class="f">SALESPERSON (FOR COMMISSION)</label>
    <select id="cf-sales"><option value="">— none —</option>${SALES.map(s=>`<option>${s}</option>`).join('')}</select>
    <label class="f">TYPE</label>
    <div class="seg" id="cf-type">
      <button class="on" data-v="land">Land (company)</button>
      <button data-v="vessel" onclick="segPick(this,'#cf-type')">Vessel (ship)</button>
    </div>
    <div style="margin-top:16px"><button class="btn" onclick="saveClient()">Add client</button></div>`);
  $$('#cf-type button')[0].onclick = function(){ segPick(this, '#cf-type'); };
}
async function saveClient(){
  const name = $('#cf-name').value.trim();
  if(!name){ toast('Enter the company name'); return; }
  const contact = $('#cf-contact').value.trim();
  const phone = $('#cf-phone').value.trim().replace(/\D/g,'');
  const c = {
    id:'c'+Date.now().toString(36), name,
    type: $('#cf-type .on').dataset.v,
    salesRep: $('#cf-sales').value,
    sites: [{label: $('#cf-sitelabel').value.trim() || 'Main', addr: $('#cf-addr').value.trim()}],
    contacts: (contact||phone) ? [{name:contact, phone}] : [],
  };
  closeSheet();
  await api('addClient', {client:c});
  render();
  toast(name+' added to CRM');
}

/* ---------------- client import (Excel CSV / Google Sheets) ----------------
   One row per client+address+contact combination; rows with the same client
   name merge into one client with multiple yards and contacts. */
function parseCSV(text){
  const rows = []; let row = [], cur = '', inQ = false;
  for(let i=0; i<text.length; i++){
    const ch = text[i];
    if(inQ){
      if(ch==='"'){ if(text[i+1]==='"'){ cur+='"'; i++; } else inQ = false; }
      else cur += ch;
    }
    else if(ch==='"') inQ = true;
    else if(ch===','){ row.push(cur); cur=''; }
    else if(ch==='\n' || ch==='\r'){
      if(ch==='\r' && text[i+1]==='\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    }
    else cur += ch;
  }
  if(cur !== '' || row.length){ row.push(cur); rows.push(row); }
  return rows.filter(r=>r.some(c=>c.trim() !== ''));
}
function applyClientRows(rows){
  if(rows.length < 2) throw new Error('No data rows found');
  const head = rows[0].map(h=>h.trim().toLowerCase());
  const col = name => head.indexOf(name);
  const iName = col('client'), iType = col('type'), iSales = col('salesperson'),
        iLbl = col('address label'), iAddr = col('address'),
        iCN = col('contact name'), iCP = col('contact phone');
  if(iName < 0 || iAddr < 0) throw new Error('CSV needs at least "Client" and "Address" columns');
  let created = 0, merged = 0;
  rows.slice(1).forEach(r=>{
    const name = (r[iName]||'').trim(); if(!name) return;
    let c = S.clients.find(x=>x.name.toLowerCase() === name.toLowerCase());
    if(!c){
      c = {id:'c'+Date.now().toString(36)+Math.random().toString(36).slice(2,5), name,
           type:'land', salesRep:'', sites:[], contacts:[]};
      S.clients.push(c); created++;
    }else merged++;
    if(iType>=0 && (r[iType]||'').trim()) c.type = /vessel/i.test(r[iType]) ? 'vessel' : 'land';
    if(iSales>=0 && (r[iSales]||'').trim()) c.salesRep = r[iSales].trim();
    const addr = (r[iAddr]||'').trim();
    if(addr && !c.sites.some(s=>s.addr.toLowerCase()===addr.toLowerCase()))
      c.sites.push({label:(iLbl>=0 && r[iLbl]||'').trim() || 'Yard '+(c.sites.length+1), addr});
    const cn = (iCN>=0 && r[iCN]||'').trim(), cp = ((iCP>=0 && r[iCP]||'')+'').replace(/\D/g,'');
    if((cn||cp) && !c.contacts.some(p=>p.name.toLowerCase()===cn.toLowerCase() && p.phone===cp))
      c.contacts.push({name:cn, phone:cp});
  });
  persist(); render();
  if(remoteReady) api('replaceClients', {clients:S.clients}).catch(()=>{});
  return {created, mergedRows: merged};
}
function importClientsCSV(file){
  if(!file) return;
  const fr = new FileReader();
  fr.onload = ()=>{
    try{
      const res = applyClientRows(parseCSV(fr.result));
      closeSheet();
      toast(`✅ Imported — ${res.created} new client${res.created===1?'':'s'}, ${res.mergedRows} row${res.mergedRows===1?'':'s'} merged into existing`);
    }catch(e){ toast('⚠️ ' + e.message); }
  };
  fr.readAsText(file);
}
async function importFromSheet(){
  let url = ($('#gs-url').value||'').trim();
  if(!url){ toast('Paste the Google Sheet link first'); return; }
  /* normal share links → CSV export endpoint */
  const m = url.match(/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/);
  if(m && !/format=csv|output=csv/.test(url)) url = `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv`;
  try{
    const res = await fetch(url);
    if(!res.ok) throw new Error('Sheet not reachable — is it shared as "Anyone with the link" or published to web?');
    const out = applyClientRows(parseCSV(await res.text()));
    closeSheet();
    toast(`✅ Imported from Google Sheet — ${out.created} new, ${out.mergedRows} merged`);
  }catch(e){ toast('⚠️ ' + (e.message || 'Could not fetch that sheet')); }
}
function downloadTemplate(){
  downloadCSV('lirich-clients-template.csv', [
    ['Client','Type','Salesperson','Address Label','Address','Contact Name','Contact Phone'],
    ['Eng Lee Logistics Pte Ltd','land','Patrick','Gul Circle yard','9 Gul Circle','Jacky','84118884'],
    ['Eng Lee Logistics Pte Ltd','land','Patrick','Tuas yard','15 Tuas Ave 8','Mei Ling','91234567'],
    ['New Client Pte Ltd','land','Kevin','Main','1 Example Road','Contact Person','81234567'],
  ]);
  toast('Template downloaded — fill it in Excel or Google Sheets');
}
function openImportSheet(){
  openSheet(sheetTitle('Import clients from Excel / Google Sheets') + `
    <p class="muted">One row per address + contact combination. Rows with the same client name
    merge into a single client with multiple yards and contact persons. Re-importing updates
    existing clients instead of duplicating them.</p>
    <button class="btn ghost" onclick="downloadTemplate()">📄 Download CSV template</button>
    <label class="f">UPLOAD CSV (EXCEL: SAVE AS → CSV · SHEETS: FILE → DOWNLOAD → CSV)</label>
    <input type="file" accept=".csv,text/csv" onchange="importClientsCSV(this.files[0])">
    <label class="f">OR PASTE A GOOGLE SHEET LINK (SHARED: ANYONE WITH THE LINK)</label>
    <input type="text" id="gs-url" placeholder="https://docs.google.com/spreadsheets/…">
    <div style="margin-top:10px"><button class="btn" onclick="importFromSheet()">🔗 Fetch from Google Sheet</button></div>`);
}

/* ============================================================
   DRIVER · MY PAY
   ============================================================ */
function daysAgoStr(n){
  const d = new Date(); d.setDate(d.getDate()-n);
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
/* ============================================================
   DRIVER · LEAVE (Michelle, 20 Nov 2026 — v84)
   AL / SL / HL applied for here; SL and HL need a photo of the MC / hospital document.
   The office decides in the console (HR > Leave). Needs internet — a leave request is not
   queued offline, so the driver knows straight away whether it reached the office.
   ============================================================ */
const LEAVE_T = {AL:'Annual leave (AL)', SL:'Sick leave / MC (SL)', HL:'Hospitalisation (HL)'};
const LEAVE_ST = {'Pending':['#8a6209','#fdf3dd','Waiting for office'], 'Awaiting information':['#b4231f','#fde8e7','Office has a question'],
  'Approved':['#1f7a3a','#e6f4ea','Approved'], 'Rejected':['#b4231f','#fde8e7','Not approved'], 'Cancelled':['#6e7691','#eef0f4','Cancelled']};
let LEAVE = {code:null, data:null, loading:false, err:null};
function leaveCode(){ return FLEET_CODE[S.role && S.role.driverId]; }
async function fetchLeave(){
  const code = leaveCode();
  if(!code){ LEAVE = {code:null, data:null, loading:false, err:'Leave is for fleet drivers only.'}; return; }
  if(!navigator.onLine){ LEAVE.err = 'You are offline - connect to see your leave.'; return; }
  LEAVE.loading = true;
  try{
    const d = await (await fetch(dbGet('?leave=1&driver='+code))).json();
    LEAVE = {code, data:d && !d.error ? d : null, loading:false, err:(d && d.error)||null};
  }catch(e){ LEAVE = {code, data:null, loading:false, err:'Could not load leave - check internet.'}; }
}
function leaveDaysCount(from, to, half){
  if(!from || !to || to < from) return 0;
  if(half) return 0.5;
  let n = 0; const d = new Date(from+'T00:00:00Z'), e = new Date(to+'T00:00:00Z');
  for(; d <= e; d.setUTCDate(d.getUTCDate()+1)) if(d.getUTCDay()!==0) n++;
  return n;
}
function vLeave(){
  const code = leaveCode();
  if(!LEAVE.data && !LEAVE.loading && !LEAVE.err){ fetchLeave().then(()=>{ if(curTab()==='leave') render(); }); }
  const D = LEAVE.data;
  const card = (k)=>{
    const ent = D && D.entitlement ? D.entitlement[k.toLowerCase()] : null;
    const tk = D ? (D.taken[k]||0) : 0, pd = D ? (D.pending[k]||0) : 0;
    const left = ent==null ? null : Math.max(0, ent - tk);
    return `<div class="kpi ${k==='AL'?'green':k==='SL'?'blue':'amber'}">
      <div class="num">${left==null?'—':left}</div>
      <div class="lbl">${k} DAYS LEFT${ent==null?' · NOT SET':' OF '+ent}</div>
      <div class="lbl" style="opacity:.8">TAKEN ${tk}${pd?' · WAITING '+pd:''}</div></div>`;
  };
  const rows = (D && D.requests) || [];
  $('#main').innerHTML = `
    <div class="hero"><div class="lbl">MY LEAVE ${D?D.year:''}</div>
      <div style="margin-top:8px"><button class="btn" onclick="openLeaveForm()" ${code?'':'disabled'}>＋ Apply for leave</button></div></div>
    <div class="kpis">${card('AL')}${card('SL')}${card('HL')}</div>
    ${LEAVE.loading ? '<div class="card muted">Loading…</div>' : ''}
    ${LEAVE.err ? `<div class="card" style="background:#fde8e7">${esc(LEAVE.err)} <button class="btn slim" onclick="LEAVE.err=null;LEAVE.data=null;render()">Try again</button></div>` : ''}
    <h2 style="margin:6px 2px 10px; font-size:16px">📅 My requests</h2>
    ${rows.length ? rows.map(r=>{
      const st = LEAVE_ST[r.status] || ['#333','#eee',r.status];
      const dates = r.date_from===r.date_to ? fmtDate(r.date_from)+(r.half_day?' ('+r.half_day+')':'') : fmtDate(r.date_from)+' – '+fmtDate(r.date_to);
      const open = r.status==='Pending' || r.status==='Awaiting information';
      return `<div class="card">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <b>${esc(LEAVE_T[r.leave_type]||r.leave_type)}</b>
          <span class="chip" style="background:${st[1]};color:${st[0]};font-weight:800">${esc(st[2])}</span>
        </div>
        <div class="sub" style="margin-top:4px">${esc(dates)} · ${r.days} day${r.days==1?'':'s'}${r.docs?' · 📎 '+r.docs:''} · ${esc(r.reference)}</div>
        ${r.note ? `<div class="sub" style="margin-top:4px;white-space:pre-wrap">${esc(r.note)}</div>` : ''}
        ${r.decision_note ? `<div style="margin-top:6px;padding:8px;border-radius:8px;background:${st[1]};color:${st[0]}"><b>Office:</b> ${esc(r.decision_note)}</div>` : ''}
        ${open ? `<div style="display:flex;gap:8px;margin-top:8px">
          ${r.status==='Awaiting information' ? `<button class="btn slim" onclick="openLeaveReply('${esc(r.reference)}')">✍️ Answer</button>` : ''}
          <button class="btn slim ghost" onclick="cancelLeave('${esc(r.reference)}')">Cancel request</button></div>` : ''}
      </div>`;}).join('') : (D ? '<div class="card muted">No leave requests yet.</div>' : '')}
    <div class="muted" style="font-size:12px;margin:8px 2px">Sundays are not counted. Approved leave can only be cancelled by the office.</div>`;
}
function leaveDocInput(){
  return `<label class="f">Photo of MC / hospital document <span id="lv-docreq" class="muted"></span></label>
    <input type="file" accept="image/*" multiple id="lv-docs" onchange="document.getElementById('lv-docn').textContent=this.files.length?this.files.length+' photo(s) attached':''">
    <div id="lv-docn" class="muted" style="font-size:12px"></div>`;
}
function openLeaveForm(){
  const t0 = TODAY;
  openSheet(`<h2>Apply for leave</h2>
    <label class="f">Type</label>
    <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px">
      ${Object.keys(LEAVE_T).map((k,i)=>`<label style="display:flex;gap:8px;align-items:center;font-weight:700"><input type="radio" name="lv-type" value="${k}" ${i===0?'checked':''} onchange="leaveFormUpd()"> ${LEAVE_T[k]}</label>`).join('')}
    </div>
    <div style="display:flex;gap:8px">
      <div class="grow"><label class="f">From</label><input type="date" id="lv-from" value="${t0}" onchange="leaveFormUpd()"></div>
      <div class="grow"><label class="f">To</label><input type="date" id="lv-to" value="${t0}" onchange="leaveFormUpd()"></div>
    </div>
    <div id="lv-halfwrap"><label class="f">Half day?</label>
      <select id="lv-half" onchange="leaveFormUpd()"><option value="">No - full day</option><option value="AM">Morning (AM)</option><option value="PM">Afternoon (PM)</option></select></div>
    <label class="f">Note (optional)</label><textarea id="lv-note" rows="2" maxlength="300" placeholder="e.g. clinic name, reason"></textarea>
    ${leaveDocInput()}
    <div id="lv-days" style="font-weight:800;margin:10px 0"></div>
    <div id="lv-err" style="color:#b4231f;font-weight:700;margin-bottom:8px"></div>
    <div style="display:flex;gap:8px"><button class="btn ghost" onclick="closeSheet()">Cancel</button><button class="btn grow" id="lv-send" onclick="submitLeave()">Send to office</button></div>`);
  leaveFormUpd();
}
function leaveFormUpd(){
  const t = (document.querySelector('input[name=lv-type]:checked')||{}).value;
  const f = $('#lv-from').value, to = $('#lv-to').value;
  if(to < f) $('#lv-to').value = f;
  const same = $('#lv-from').value === $('#lv-to').value;
  $('#lv-halfwrap').style.display = same ? '' : 'none'; if(!same) $('#lv-half').value = '';
  $('#lv-docreq').textContent = (t==='SL'||t==='HL') ? '(required)' : '(not needed for AL)';
  const n = leaveDaysCount($('#lv-from').value, $('#lv-to').value, $('#lv-half').value);
  $('#lv-days').textContent = n ? n + ' day' + (n==1?'':'s') + ' (Sundays not counted)' : 'Those dates are all Sundays';
}
async function leaveFiles(input){
  const out = [];
  for(const f of Array.from((input && input.files) || []).slice(0,3)){
    const raw = await new Promise((res,rej)=>{ const r = new FileReader(); r.onload=()=>res(r.result); r.onerror=rej; r.readAsDataURL(f); });
    const small = await shrinkImage(raw, 1600, .8);
    out.push({name:f.name||'mc.jpg', mime:'image/jpeg', b64:String(small).split(',')[1]});
  }
  return out;
}
async function submitLeave(){
  const err = m=>{ $('#lv-err').textContent = m; };
  const t = (document.querySelector('input[name=lv-type]:checked')||{}).value;
  const from = $('#lv-from').value, to = $('#lv-to').value, half = $('#lv-half').value || null;
  if(!t || !from || !to) return err('Pick the type and dates.');
  if(!leaveDaysCount(from, to, half)) return err('Those dates are all Sundays.');
  const inp = $('#lv-docs');
  if((t==='SL'||t==='HL') && !(inp.files && inp.files.length)) return err('Attach a photo of the MC / hospital document.');
  if(!navigator.onLine) return err('You are offline - connect and try again.');
  const btn = $('#lv-send'); btn.disabled = true; btn.textContent = 'Sending…';
  try{
    const docs = await leaveFiles(inp);
    const sid = (window.__lvSid = window.__lvSid || ('lv'+Date.now().toString(36)+Math.random().toString(36).slice(2,6)));
    const d = await api('leaveSubmit', {driver:leaveCode(), leave_type:t, date_from:from, date_to:to, half_day:half, note:$('#lv-note').value, docs, submission_id:sid});
    window.__lvSid = null;
    closeSheet(); toast('✅ Leave sent to the office ('+d.reference+')');
    LEAVE.data = null; await fetchLeave(); render();
  }catch(e){ btn.disabled = false; btn.textContent = 'Send to office'; err(String(e && e.message || e)); }
}
function openLeaveReply(ref){
  openSheet(`<h2>Answer the office</h2><div class="muted" style="margin-bottom:8px">${esc(ref)}</div>
    <label class="f">Your answer</label><textarea id="lv-note" rows="3" maxlength="300"></textarea>
    ${leaveDocInput()}
    <div id="lv-err" style="color:#b4231f;font-weight:700;margin:8px 0"></div>
    <div style="display:flex;gap:8px"><button class="btn ghost" onclick="closeSheet()">Cancel</button><button class="btn grow" id="lv-send" onclick="replyLeave('${esc(ref)}')">Send</button></div>`);
  $('#lv-docreq').textContent = '(if asked)';
}
async function replyLeave(ref){
  const btn = $('#lv-send'); btn.disabled = true;
  try{
    const docs = await leaveFiles($('#lv-docs'));
    await api('leaveReply', {driver:leaveCode(), reference:ref, note:$('#lv-note').value, docs});
    closeSheet(); toast('✅ Sent to the office'); LEAVE.data = null; await fetchLeave(); render();
  }catch(e){ btn.disabled = false; $('#lv-err').textContent = String(e && e.message || e); }
}
async function cancelLeave(ref){
  if(!confirm('Cancel leave request '+ref+'?')) return;
  try{ await api('leaveCancel', {driver:leaveCode(), reference:ref}); toast('Leave request cancelled'); LEAVE.data = null; await fetchLeave(); render(); }
  catch(e){}
}

function vMyPay(){
  const d = driver(S.role.driverId);
  const all = driverTrips(d.id);
  const today = all.filter(t=>t.date===TODAY);
  const wk = daysAgoStr(6), mo = daysAgoStr(29);
  const week = all.filter(t=>t.date>=wk);
  const last30 = all.filter(t=>t.date>=mo);
  /* v101: drivers are paid by month - show this month so far and the last full month */
  const thisM = TODAY.slice(0,7), lastM = firstOfLastMonth().slice(0,7);
  const monthName = ym => new Date(ym+'-01T00:00:00').toLocaleString('en-SG',{month:'long'});
  const thisMonth = all.filter(t=>String(t.date||'').slice(0,7)===thisM);
  const lastMonth = all.filter(t=>String(t.date||'').slice(0,7)===lastM);
  const byDate = {};
  last30.forEach(t=>{ (byDate[t.date] = byDate[t.date]||[]).push(t); });
  const dates = Object.keys(byDate).sort().reverse();
  $('#main').innerHTML = `
    <div class="hero">
      <div class="lbl">MY PAY TODAY — ${esc(d.name).toUpperCase()}</div>
      <div class="num">${money(payOf(today))}</div>
      <div class="lbl">${today.length} trip${today.length===1?'':'s'} today</div>
    </div>
    <div class="kpis">
      <div class="kpi green"><div class="num">${money(payOf(thisMonth))}</div><div class="lbl">${monthName(thisM).toUpperCase()} SO FAR · ${thisMonth.length} TRIP${thisMonth.length===1?'':'S'}</div></div>
      <div class="kpi blue"><div class="num">${money(payOf(lastMonth))}</div><div class="lbl">${monthName(lastM).toUpperCase()} (FULL MONTH) · ${lastMonth.length} TRIP${lastMonth.length===1?'':'S'}</div></div>
    </div>
    <h2 style="margin:6px 2px 10px; font-size:16px">📅 Last 30 days</h2>
    ${dates.map(date=>`
      <div class="card">
        <h2>${fmtDate(date)} <span class="muted" style="font-weight:700; margin-left:auto">${money(payOf(byDate[date]))}</span></h2>
        ${byDate[date].map(t=>{
          const c = client(t.clientId);
          return `<div class="item tap" onclick="openTripDetail(${t.id})">
            <div class="grow"><div class="title" style="font-size:12.5px">${esc(c?c.name:'?')} · ${doLabel(t)}</div>
            <div class="sub">${esc(t.jobType || (ttype(t.typeId)||{}).label || '')}${S.role.kind==='operator' && (t.surcharges||[]).length?' · +'+t.surcharges.length+' charge(s)':''}</div></div>
            <div class="pay">${money(tripPay(t))}</div></div>`;
        }).join('')}
      </div>`).join('') || '<div class="card empty">No trips in the last 30 days.</div>'}
    ${S.role.kind==='operator' ? `<div class="card">
      <h2>💵 Extra charge rates</h2>
      <table class="jt"><tbody>${SURCHARGES.map(s=>`<tr><td>${esc(s.label)}</td><td style="text-align:right"><b>+${money(s.amt)}</b></td></tr>`).join('')}</tbody></table>
    </div>` : ''}`;
}

/* ---------------- demo DO photo (so the archive isn't empty) ----------------
   Draws a fake scanned Delivery Order for the seed trip (Kumar/Radha, DO 24119)
   and stores it in PhotoDB. Also a handy OCR test target. */
async function seedDemoPhoto(){
  try{
    if(await PhotoDB.get('p-demo-24119')) return;
    const cv = document.createElement('canvas'); cv.width = 800; cv.height = 1000;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fdfcf8'; ctx.fillRect(0,0,800,1000);
    ctx.fillStyle = '#111'; ctx.font = 'bold 34px Arial';
    ctx.fillText('RADHA EXPORTS PTE LTD', 60, 90);
    ctx.font = '22px Arial';
    ctx.fillText('118 Pioneer Rd L1, Singapore', 60, 128);
    ctx.font = 'bold 30px Arial';
    ctx.fillText('DELIVERY ORDER  No: 24119', 60, 200);
    ctx.font = '26px Arial';
    ['Date: 30/06/2026','','Bin Out: R08        Bin In: 7022','Waste: General',
     'Time In: 09:10     Time Out: 10:05','Dispose To: WDL','',
     'WEIGHING TICKET LR23141','Gross: 17,970 kg','Tare: 15,770 kg','Net: 2,200 kg','',
     'Driver: Kumar   Truck: XE5876P','','Received by: ____________________']
      .forEach((l,i)=>ctx.fillText(l, 60, 260+i*44));
    const full = cv.toDataURL('image/jpeg', .9);
    const tcv = document.createElement('canvas'); tcv.width = 180; tcv.height = 225;
    tcv.getContext('2d').drawImage(cv, 0, 0, 180, 225);
    const thumb = tcv.toDataURL('image/jpeg', .7);
    await PhotoDB.put({id:'p-demo-24119', full, thumb, tripId:1, doNo:24119,
      clientId:'c2', driverId:3, date:TODAY, createdAt:1});
    const t1 = S.trips.find(t=>t.doNo===24119);
    if(t1 && !t1.photos.length){ t1.photos = [{id:'p-demo-24119', thumb}]; persist(); }
  }catch(e){ /* photo demo is best-effort */ }
}

/* ---------------- v102 (Michelle 9 Dec 2026, "A"): phone health report ----------------
   On every open (and hourly, and a few seconds after a script error) a driver's phone tells the office
   its build, storage, unsent work, last sync and recent errors. The office sees it on the Lirich OS
   console (Phones) and gets a WhatsApp alert, so a stuck phone is found before the driver complains.
   Small (about 1 KB), silent, never blocks the app; nothing personal beyond the driver's name. */
const HEALTH = {errors:[], last:0, t:null};
function healthDeviceId(){
  try{ let id = localStorage.getItem('lirich-dev-id');
    if(!id){ id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2,8); localStorage.setItem('lirich-dev-id', id); }
    return id; }catch(e){ return 'nostore'; }
}
function healthNote(m, at){
  try{ HEALTH.errors.push({t:Date.now(), m:String(m||'').slice(0,200), at:String(at||'').slice(0,60)}); HEALTH.errors = HEALTH.errors.slice(-8);
    clearTimeout(HEALTH.t); HEALTH.t = setTimeout(()=>reportHealth('error'), 5000); }catch(_){}
}
window.addEventListener('error', e=>healthNote(e && e.message, e && ((e.filename||'').split('/').pop()+':'+(e.lineno||''))));
window.addEventListener('unhandledrejection', e=>{ const r = e && e.reason; const m = String((r && r.message) || r || '');
  if(/offline|trip_missing|test driver/i.test(m)) return; healthNote(m, 'promise'); });
async function reportHealth(reason){
  try{
    if(!S.auth || !S.role || S.role.kind!=='driver' || isTestMode()) return;
    if(!navigator.onLine || !S.settings || !S.settings.sheetUrl) return;
    if(reason==='error' && Date.now()-HEALTH.last < 120000) return;
    if(reason==='poll' && Date.now()-HEALTH.last < 55*60000) return;
    HEALTH.last = Date.now();
    let est = null;
    try{ if(navigator.storage && navigator.storage.estimate){ const q = await navigator.storage.estimate(); est = {usedMB: Math.round((q.usage||0)/1048576), quotaMB: Math.round((q.quota||0)/1048576)}; } }catch(_){}
    let lsKB = null; try{ lsKB = Math.round(((localStorage.getItem(DB.KEY)||'').length)/1024); }catch(_){}
    let ch = 'stable'; try{ ch = localStorage.getItem('lirich-channel') || 'stable'; }catch(_){}
    const me = S.role.driverId, d = driver(me);
    const info = {reason, build: APP_BUILD, channel: ch, at: new Date().toISOString(), roleIdType: typeof me, healed: HEALTH.healed||0,
      standalone: !!((window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone),
      ua: String(navigator.userAgent||'').slice(0,180), sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
      lsKB, storageFull: !!STORAGE_FULL, idbOk: !!StateIDB.ok, storage: est,
      trips: (S.trips||[]).length, jobs: (S.jobs||[]).length,
      unsynced: (S.trips||[]).filter(t=>t && t._unsynced).length,
      drafts: DraftDB.keys.size, notSent: DraftDB.failed.size,
      openJobs: (S.jobs||[]).filter(j=>j && j.driverId===me && (j.status==='assigned'||j.status==='in_progress')).length,
      rev: S.rev||0, lastSyncOk: LAST_SYNC_OK_AT ? new Date(LAST_SYNC_OK_AT).toISOString() : null,
      syncErr: LAST_SYNC_ERR ? {at: new Date(LAST_SYNC_ERR.at).toISOString(), msg: String(LAST_SYNC_ERR.msg).slice(0,160)} : null,
      errors: HEALTH.errors};
    await fetch(S.settings.sheetUrl, {method:'POST', body: JSON.stringify({action:'health', key: DEVICE_KEY,
      device: healthDeviceId(), driverId: me, name: d ? d.name : '', build: APP_BUILD, info})});
  }catch(e){ /* health reporting must never get in the way */ }
}

/* ---------------- v102 (Michelle 9 Dec 2026, "F"): staged release ----------------
   rollout.json (next to the app) lists the drivers who get the next build first:
     {"beta": {"build": "v103", "drivers": [5]}}
   Those phones load app-beta.js from their next open; everyone else stays on app.js. Once the
   beta has run a day without trouble, app-beta.js is copied over app.js and the list is emptied.
   index.html falls back to app.js if app-beta.js is missing. */
async function checkRollout(){
  try{
    if(!S.auth || !S.role || S.role.kind!=='driver' || !navigator.onLine) return;
    const r = await fetch('rollout.json?t=' + Date.now(), {cache:'no-store'});
    if(!r.ok) return;
    const j = await r.json();
    const b = j && j.beta;
    const on = !!(b && b.build && Array.isArray(b.drivers) && b.drivers.map(Number).includes(Number(S.role.driverId)));
    localStorage.setItem('lirich-channel', on ? 'beta' : 'stable');
  }catch(e){}
}

/* ---------------- boot ---------------- */
/* personal driver links (?u=d1 … ?u=d5) lock this device to that driver;
   the lock is remembered so it survives Add to Home Screen */
try{
  const uParam = new URLSearchParams(location.search).get('u');
  const lu = uParam ? USERS.find(x=>x.id===uParam && x.role==='driver') : null;
  if(lu){
    S.settings.lockUser = uParam;
    /* the personal link IS the sign-in now that drivers have no PIN — open it and you're
       straight into your own jobs. An existing session is left alone rather than hijacked. */
    if(!S.auth){ S.auth = {userId:lu.id}; S.role = {kind:'driver', driverId:lu.driverId}; }
    persist();
  }
}catch(e){}
/* never boot into an operator preview — start clean */
if(S.viewAs){ delete S.viewAs; if(S.auth && S.auth.userId==='op') S.role={kind:'operator',driverId:null}; persist(); }
render();
/* v102 (B): before talking to the server, take the IndexedDB copy if it is newer than what
   localStorage gave us (a failed localStorage save leaves an older copy behind). */
(async function(){
  try{
    if(typeof indexedDB !== 'undefined'){
      const x = await StateIDB.get();
      StateIDB.ok = true;
      if(x && x.bins && x.seq && Number(x._savedAt||0) > Number(DB.loadedSavedAt||0) + 1000){
        const keep = {settings: S.settings, auth: S.auth, role: S.role, tab: S.tab};
        S = migrate(x);
        if(!S.auth && keep.auth){ S.auth = keep.auth; S.role = keep.role; }
        if(keep.settings && keep.settings.lockUser) S.settings.lockUser = keep.settings.lockUser;
        render();
      }
    }
  }catch(e){ StateIDB.ok = false; }
  StateIDB.ready = true;
  StateIDB.schedule(S);
  try{ await DraftDB.boot(); if(DraftDB.keys.size) render(); setTimeout(draftResendAll, 4000); }catch(e){}
  try{ await bootRemote(); }catch(e){}
  reportHealth('open');
  checkRollout();
})();
setInterval(()=>reportHealth('poll'), 10*60000);
fetchSheetDB();                     /* dropdown options from "Customer DB" tab */
setInterval(()=>pollRemote(false), 60000); /* operators: 1 min; drivers: 15 min while visible */
setInterval(()=>{ if(S.role && S.role.kind==='driver' && !document.hidden) fetchFleetOrders(); }, 60000); /* driver helper enforces its own 3 h cache (FLEET_ORDERS_CACHE_MS) */
document.addEventListener('visibilitychange', ()=>{
  if(!document.hidden && S.auth){
    pollRemote(true);
    if(S.role && S.role.kind==='driver') fetchFleetOrders(true);
  }
});
window.addEventListener('online', ()=>{ toast('Back online — syncing'); bootRemote(); });
