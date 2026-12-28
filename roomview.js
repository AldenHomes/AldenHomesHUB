/* SEE IT IN THE ROOM (owner, 2026-12-28): Selections → a master bath question → "See it in the room" opens a picture of a master bath
   built from what this home has picked (mirror, shower / tub, tile look, door, faucets, finish) with the question's own choices beside it.
   Tap a choice = try it in the picture; "Choose this one" presses the page's own choice button, so prices / rules / sync stay in one place.
   The picture is a stack of see-through layers in room-photos/mbath/ (rendered ahead of time; the 3D room lives in .claude/roomview/).
   FIRST VERSION: only on sheets whose buyer name starts with "Test" (`on`). Cabinets, countertop, floor, wall color and typed tile aren't
   real picks in the hub, so they are samples the rep can flip through (kept on this device). Uses selections.html's globals. */
window.RoomView = (function(){
  const DIR = 'room-photos/mbath/', V = '?v=1', RID = 'mbath';
  // where each kind of layer sits in the 3200 x 2000 picture (same numbers the pictures were rendered with)
  const BOX = { wall:[0,0,3200,2000], floor:[0,1520,3200,480], cab:[500,1160,1240,600], top:[500,1040,1240,190], mir:[600,480,1180,620], sh:[1960,60,1240,1860], dr:[1960,60,1240,1860],
    fit:[2690,380,380,730], spa:[2690,480,380,800], spt:[2760,1240,260,150], lav:[690,940,900,260], hw:[500,290,1440,1420] };
  const ORDER = ['wall', 'floor', 'sh', 'cab', 'top', 'mir', 'hw', 'lav', 'fit', 'spa', 'spt', 'dr'];
  const VIEWS = { room:['Whole room', 50, 50, 1], vanity:['Vanity', 36, 42, 1.9], sinks:['Sink up close', 27, 51, 4.2], shower:['Shower', 80, 50, 1.65], fit:['Shower fittings', 89, 38, 2.3] };
  const Q = { b277:'vanity', mmirror:'vanity', b278:'sinks', ['col_' + RID]:'room', ['fin_' + RID]:'room', b256:'shower', ['door_' + RID]:'shower', b270:'fit', b272:'fit' };
  const SAMPLE = { wall:['Walls', { white:'Soft white', greige:'Warm greige', sage:'Sage', blue:'Misty blue' }], tile:['Shower tile', { marble:'Marble look', subway:'White subway', sand:'Sand stone', slate:'Charcoal slate' }],
    cab:['Cabinets', { oak:'Natural wood', white:'White', sage:'Sage green', navy:'Navy' }], top:['Countertop', { quartz:'White quartz', granite:'Granite', black:'Honed black' }], floor:['Floor', { oak:'Light oak', gray:'Gray oak', tile:'Stone-look tile', dark:'Dark walnut' }] };
  const DOT = { white:'#f2f0ec', greige:'#d3c7b6', sage:'#a9b39b', blue:'#aebfc9', marble:'linear-gradient(120deg,#f6f5f3 40%,#c9ccd0 48%,#f3f2f0 56%)', subway:'#fbfaf7', sand:'#d9cab2', slate:'#55585b', oak:'#cfa878', navy:'#2c3a4d', quartz:'#f6f5f2', granite:'#b9b2a9', black:'#2a2a2c', gray:'#a79f94', tile:'#d5d2cb', dark:'#6b4630' };
  const GUESS = { wall:[[/sage|green|olive/i, 'sage'], [/blue|navy|mist/i, 'blue'], [/greige|beige|tan|taupe|gr[ae]y|cream|sand/i, 'greige'], [/white/i, 'white']], tile:[[/marble|carrara|calacatta/i, 'marble'], [/subway|3 ?x ?6|4 ?x ?1[26]/i, 'subway'], [/sand|beige|tan|cream|travertine/i, 'sand'], [/slate|charcoal|black|gr[ae]y|graphite/i, 'slate'], [/white/i, 'subway']] };
  const FITS = { Gibson:'ch bn black', Glyde:'ch bn black', Voss:'ch bn brass orb', Align:'ch bn brass black', '90 Degree':'ch bn', Doux:'ch bn black', Brantford:'ch bn orb', Eva:'ch bn orb' };
  let cur = null;   // { q, i (choice being tried, -1 = the standard, null = what's picked), view }
  const on = L=>!!L && /^\s*test\b/i.test(L.name || '');
  const can = (q, L)=>!!(Q[q.id] && on(L));
  const picks = (q, L)=>q.c.map((c, i)=>i).filter(i=>(L.answers[q.id + '#' + i] || {}).qty && !q.c[i].side && !q.c[i].txt);
  const pick1 = (id, L)=>{ const q = qById(id); const a = q ? picks(q, L) : []; return a.length ? a[0] : null; };
  const lab = (id, L)=>{ const q = qById(id), i = pick1(id, L); return q && i != null ? q.c[i] : null; };
  const store = L=>{ try{ return JSON.parse(localStorage.getItem('roomSample:' + L.id) || '{}'); }catch(e){ return {}; } };
  const typed = (id, L)=>{ const q = qById(id); return q ? q.c.map((c, i)=>(c.txt && (L.answers[id + '#' + i] || {}).label) || '').filter(Boolean)[0] || '' : ''; };
  // the sheet with the choice being tried put in
  function withTry(L){
    if(!cur || cur.i == null) return L;
    const a = { ...L.answers }, q = qById(cur.q); q.c.forEach((c, i)=>{ if(!c.side && !c.txt) delete a[q.id + '#' + i]; });
    if(cur.i >= 0) a[q.id + '#' + cur.i] = { qty:1, price:0 };
    return { ...L, answers:a };
  }
  function look(L0){
    const L = withTry(L0), s = store(L0), o = {}, info = [];
    const fin = bathFin(L, RID), finName = FIN_LABEL[fin] || 'Chrome', say = (t, v, got)=>info.push([t, v, got]);
    // samples: what was typed on the sheet if a word matches, else the rep's flip, else the first one
    const smp = (k, words)=>{ if(s[k]) return s[k]; const g = words && (GUESS[k] || []).find(([re])=>re.test(words)); return g ? g[1] : Object.keys(SAMPLE[k][1])[0]; };
    o.smp = { wall:smp('wall', typed('b780c', L)), tile:smp('tile', typed('b523w', L)), cab:smp('cab'), top:smp('top'), floor:smp('floor') };
    const ly = { wall:'wall-' + o.smp.wall, floor:'floor-' + o.smp.floor, cab:'cab-' + o.smp.cab, top:'top-' + o.smp.top, hw:'hw-' + fin };
    // collection: picked, or the one a faucet pick belongs to
    const col = lab('col_' + RID, L), lv = lab('b278', L), sf = lab('b270', L), sp = lab('b272', L), nm = c=>(Object.keys(FITS).find(n=>c && String(c.t).startsWith(n)) || '');
    const C = nm(col) || (cur && cur.q === 'b270' ? nm(sf) || nm(lv) : nm(lv) || nm(sf)) || nm(sp) || 'Align', okFin = n=>FITS[n].split(' ').includes(fin) ? fin : 'ch';
    say('Finish', finName + (pick1('fin_' + RID, L) == null ? ' (standard)' : ''), true);
    const lq = qById('b278'), lvOk = lv && (!col || nm(lv) === C), lm = lvOk ? lv : lq.c.find(c=>nm(c) === C);
    if(lm){ ly.lav = 'lav-' + lm.model + '-' + okFin(nm(lm)); say('Sink faucets', lm.t.replace(/ \([^)]*\)$/, ''), !!lvOk); }
    // mirrors
    const m = lab('b277', L), two = pick1('mmirror', L) === 1, mt = m ? m.t : '', shape = /round/i.test(mt) ? 'round' : /rectangle/i.test(mt) ? 'rect' : 'plate', n = two ? 2 : 1;
    ly.mir = shape === 'plate' ? 'mir-plate' + n : 'mir-' + shape + n + '-' + (/gold/i.test(mt) ? 'gold' : /silver/i.test(mt) ? 'silver' : 'blk');
    say(two ? 'Mirrors' : 'Mirror', (two ? 'Two smaller' : 'One large') + ' · ' + (shape === 'plate' ? 'standard plate mirror' : mt.toLowerCase()), true);
    // shower or tub
    const si = pick1('b256', L), KIND = ['s60', 'ts60', 'tile-bfg', 'tile-btile', 'tile-btile', 'tile-bfg', 'stts', 'fgw', 'tile-tub', 't18-tub'], kd = KIND[si == null ? 0 : si] || 's60', tub = /ts60|fgw|tub/.test(kd), tiled = /^t(ile|18)-/.test(kd);
    ly.sh = 'sh-' + kd + (tiled ? '-' + o.smp.tile : ''); o.tiled = tiled; const sq = qById('b256');
    say(tub ? 'Tub' : 'Shower', String((sq.c[si == null ? 0 : si].show || sq.c[si == null ? 0 : si].t)) + (/^4'/.test(sq.c[si == null ? 0 : si].t) ? ' (drawn 5 feet wide)' : ''), true);
    // door or curtain
    const di = pick1('door_' + RID, L), door = tileShower(L, RID) ? 'frameless' : di == null ? 'curtain' : ['framed', 'frameless', 'semi'][di], ri = pick1('b268', L), rod = ri == null ? 'ch' : ['ch', 'black', 'bn', 'orb'][ri];
    ly.dr = 'dr-' + (tub ? 'dtb' : 'dsh') + '-' + door + '-' + (door === 'curtain' ? rod : fin); say('Enclosure', door === 'curtain' ? 'Curtain rod (standard)' : { framed:'Framed', frameless:'Frameless', semi:'Semi-frameless' }[door] + ' glass door', true);
    // shower fittings
    const sfOk = sf && (!col || nm(sf) === C), sc = sfOk ? nm(sf) : C, rain = sfOk && /large round/i.test(sf.t);
    ly.fit = 'fit-' + (sc === 'Glyde' && rain ? 'GlydeRain' : sc.replace(' ', '')) + '-' + okFin(sc); if(tub) ly.spt = 'spt-' + sc.replace(' ', '') + '-' + okFin(sc);
    const spOk = sp && (!col || nm(sp) === C); if(spOk) ly.spa = 'spa-' + (/Voss|90/.test(nm(sp)) ? 'spasq' : 'spard') + '-' + okFin(nm(sp));
    say('Shower faucet', (sfOk ? sf.t : sc + (tub ? ' - Tub/shower faucet' : ' - Shower faucet')).replace(/ \([^)]*\)$/, '') + (spOk ? ' + vertical spa' : ''), !!sfOk);
    if(okFin(C) !== fin) info.push(['Note', C + ' isn’t made in ' + finName.toLowerCase() + ', so its faucets show in chrome', true]);
    o.ly = ly; o.info = info; return o;
  }
  const url = n=>DIR + n + '.webp' + V;
  function paint(el, ly){ ORDER.forEach((k, z)=>{ const n = ly[k] || '', old = [...el.querySelectorAll(`img[data-k="${k}"]:not([data-old])`)][0]; if(old && old.dataset.n === n) return;
    const gone = ()=>{ if(old){ old.dataset.old = 1; if(k !== 'wall') old.style.opacity = 0; setTimeout(()=>old.remove(), 420); } };
    if(!n){ gone(); return; }
    const im = new Image(), b = BOX[k]; im.dataset.k = k; im.dataset.n = n; im.alt = ''; im.draggable = false;
    im.style.cssText = `left:${b[0] / 32}%;top:${b[1] / 20}%;width:${b[2] / 32}%;height:${b[3] / 20}%;z-index:${z};opacity:0`;
    const show = ()=>{ im.offsetWidth; im.style.opacity = 1; gone(); }; let tries = 0; im.onload = show; im.onerror = ()=>{ if(tries++ < 2) setTimeout(()=>{ im.src = url(n) + '&r=' + tries; }, 1200 * tries); else gone(); };
    im.src = url(n); old ? old.after(im) : el.appendChild(im); }); }
  function choices(q, L){
    const std = stdOf(q, L), cs = choicesOf(q, L).filter(c=>!c.side && !c.txt), out = [], none = !picks(q, L).length;
    if(q.id === 'door_' + RID && tileShower(L, RID)) return [{ i:-1, t:'Frameless glass door', sub:'Included with the tile shower', on:true }];
    if(std && !(std.idx >= 0) && !/picked at selections/i.test(std.label) && !cs.some(c=>c.t === std.label)) out.push({ i:-1, t:/^door_/.test(q.id) ? 'Curtain rod, no glass door' : String(std.label), sub:'Standard', on:none });
    cs.forEach(c=>{ const isStd = std && (std.idx === c.i || std.label === c.t); out.push({ i:c.i, t:c.show || c.t, img:tileImg(q, c, L), p:isStd ? 0 : choicePrice(q, c.i, L) * (typeof priceMult === 'function' ? priceMult(q, withTry(L)) : 1), tbd:c.p == null && !isStd, sub:isStd ? 'Standard' : '', on:!!(L.answers[q.id + '#' + c.i] || {}).qty || (none && isStd) }); });
    return out;
  }
  const css = `#roomV{position:fixed;inset:0;z-index:9000;background:#F5F5F2;display:flex;flex-direction:column;color:var(--ink,#33363a);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
  #roomV *{box-sizing:border-box;} #roomV button{font:inherit;color:inherit;cursor:pointer;} #roomV button:focus-visible{outline:3px solid var(--copper,#A0715A);outline-offset:2px;}
  .rv-top{display:flex;align-items:center;gap:12px;padding:calc(10px + env(safe-area-inset-top)) 18px 10px;} .rv-top b{font-size:18px;} .rv-top .sp{flex:1;} .rv-x{border:1px solid #dcdad2;background:#fff;border-radius:20px;padding:9px 16px;font-weight:600;white-space:nowrap;}
  .rv-main{flex:1;min-height:0;display:flex;gap:18px;padding:0 18px 12px;} .rv-left{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;}
  .rv-pic{position:relative;overflow:hidden;border-radius:16px;background:#e9e6df;box-shadow:0 14px 40px rgba(40,38,30,.18);flex:none;} .rv-in{position:absolute;inset:0;transition:transform .55s cubic-bezier(.3,.7,.2,1);transform-origin:0 0;} .rv-in img{position:absolute;display:block;transition:opacity .38s;user-select:none;-webkit-user-drag:none;max-width:none;}
  .rv-tag{position:absolute;left:12px;top:12px;z-index:30;background:rgba(30,31,33,.82);color:#fff;border-radius:9px;padding:6px 11px;font-size:13.5px;font-weight:600;max-width:70%;}
  .rv-views{display:flex;gap:7px;flex-wrap:wrap;justify-content:center;} .rv-views button{border:1px solid #dcdad2;background:#fff;border-radius:18px;padding:8px 14px;font-size:13.5px;font-weight:600;} .rv-views button.on{background:var(--navy,#4B4F54);border-color:var(--navy,#4B4F54);color:#fff !important;}
  .rv-side{width:330px;flex:none;display:flex;flex-direction:column;background:#fff;border-radius:16px;box-shadow:0 14px 40px rgba(40,38,30,.14);overflow:hidden;} .rv-list{flex:1;overflow:auto;padding:14px;-webkit-overflow-scrolling:touch;} .rv-list h3{margin:0 0 10px;font:700 17px/1.25 inherit;font-size:17px;}
  .rv-o{display:flex;width:100%;align-items:center;gap:11px;text-align:left;border:2px solid #e2e0d9;background:#fff;border-radius:12px;padding:7px 9px;margin-bottom:8px;font-size:14.5px;font-weight:600;line-height:1.25;} .rv-o img{width:58px;height:52px;object-fit:contain;flex:none;} .rv-o small{display:block;color:#6b6e72;font-weight:500;font-size:12.5px;margin-top:2px;} .rv-o.try{border-color:var(--copper,#A0715A);background:#fbf6f2;} .rv-o .pk{color:#3f7a4e;font-weight:700;}
  .rv-go{padding:12px 14px calc(12px + env(safe-area-inset-bottom));border-top:1px solid #e2e0d9;} .rv-go button{width:100%;border:none;border-radius:24px;padding:13px;font-weight:700;font-size:16px;background:var(--copper,#A0715A);color:#fff !important;} .rv-go button[disabled]{background:#d9d6cd;cursor:default;}
  .rv-more{margin-top:14px;border-top:1px solid #e2e0d9;padding-top:10px;} .rv-more summary{cursor:pointer;font-weight:600;font-size:14px;padding:6px 0;} .rv-more p{margin:4px 0 8px;font-size:12.5px;color:#6b6e72;line-height:1.4;} .rv-more dl{margin:0;font-size:13px;line-height:1.35;} .rv-more dt{color:#6b6e72;margin-top:7px;} .rv-more dd{margin:0;font-weight:600;} .rv-more dd i{font-style:normal;font-weight:500;color:#9a6a1c;}
  .rv-s{margin:8px 0;font-size:13px;} .rv-s span{display:block;margin-bottom:4px;} .rv-s button{width:34px;height:34px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px #cfcdc5;margin-right:8px;padding:0;} .rv-s button.on{box-shadow:0 0 0 2.5px var(--copper,#A0715A);}
  @media (max-width:820px),(orientation:portrait){.rv-main{flex-direction:column;gap:8px;padding:0;} .rv-left{flex:none;gap:8px;} .rv-pic{border-radius:0;width:100% !important;height:auto !important;aspect-ratio:16/10;} .rv-side{width:auto;flex:1;min-height:0;border-radius:16px 16px 0 0;} .rv-opts{display:grid;grid-template-columns:repeat(auto-fill,minmax(155px,1fr));gap:8px;} .rv-o{margin:0;} .rv-views{flex-wrap:nowrap;justify-content:flex-start;overflow-x:auto;max-width:100%;padding:0 14px;} .rv-views button{flex:none;} .rv-o img{width:46px;height:46px;}}
  .rv-btn{margin:2px 0 10px;} @media print{#roomV{display:none !important;}} @media (prefers-reduced-motion:reduce){.rv-in,.rv-in img{transition:none;}}`;
  let el = null, L = null;
  const lead = ()=>leads.find(x=>x.id === (L && L.id)) || L;
  function fit(){ if(!el) return; const p = el.querySelector('.rv-pic'), b = el.querySelector('.rv-left'); if(!matchMedia('(max-width:820px),(orientation:portrait)').matches){ const w = Math.min(b.clientWidth, (b.clientHeight - 56) * 1.6); p.style.width = w + 'px'; p.style.height = w / 1.6 + 'px'; }else p.style.width = p.style.height = '';
    const v = VIEWS[cur.view], k = v[3], cl = c=>Math.max(100 / k / 2, Math.min(100 - 100 / k / 2, c)), x = cl(v[1]), y = cl(v[2]); el.querySelector('.rv-in').style.transform = `scale(${k}) translate(${-(x - 50 / k)}%,${-(y - 50 / k)}%)`; }
  function draw(){
    const l = lead(), q = qById(cur.q), o = look(l), cs = choices(q, l), tr = cur.i == null ? cs.find(c=>c.on) : cs.find(c=>c.i === cur.i), lock = locked(l), price = c=>view === 'customer' || c.i < 0 ? '' : c.tbd ? 'price to come' : c.p ? (c.p < 0 ? '− ' : '+ ') + money(Math.abs(c.p)) : '';
    paint(el.querySelector('.rv-in'), o.ly);
    el.querySelector('.rv-tag').textContent = tr ? pn(tr.t) : 'Nothing picked yet';
    el.querySelector('.rv-views').innerHTML = Object.entries(VIEWS).map(([k, v])=>`<button type="button" data-rv-view="${k}" class="${cur.view === k ? 'on' : ''}">${v[0]}</button>`).join('');
    const li = el.querySelector('.rv-list'), y = li.scrollTop, open = !!li.querySelector('.rv-more[open]');
    li.innerHTML = `<h3>${esc(qTitle(q))}</h3><div class="rv-opts">${cs.map(c=>`<button type="button" class="rv-o ${tr && tr.i === c.i ? 'try' : ''}" data-rv-try="${c.i}">${c.img ? `<img src="${esc(c.img)}" alt="">` : ''}<span>${esc(pn(c.t))}<small>${[c.on ? '<span class="pk">✓ Picked</span>' : '', esc(c.sub), esc(price(c))].filter(Boolean).join(' · ')}</small></span></button>`).join('')}</div>
      <details class="rv-more" ${open ? 'open' : ''}><summary>What’s in this picture</summary><p>A typical master bath, not this home’s floor plan. Shapes are close; the small photos are the real products.</p>
      <dl>${o.info.map(([t, v, g])=>`<dt>${esc(t)}</dt><dd>${esc(pn(v))}${g ? '' : ' <i>· a sample, not picked yet</i>'}</dd>`).join('')}</dl>
      <p style="margin-top:12px"><b>Samples</b>, only to picture it. These don’t change the sheet. Lights, cabinet pulls and the towel bar follow the bath’s finish.</p>
      ${Object.entries(SAMPLE).filter(([k])=>k !== 'tile' || o.tiled).map(([k, [t, m]])=>`<div class="rv-s"><span>${t}: <b>${m[o.smp[k]]}</b></span>${Object.keys(m).map(v=>`<button type="button" data-rv-smp="${k}|${v}" class="${o.smp[k] === v ? 'on' : ''}" style="background:${DOT[v]}" aria-label="${t}: ${m[v]}" title="${m[v]}"></button>`).join('')}</div>`).join('')}</details>`;
    li.scrollTop = y;
    const g = el.querySelector('.rv-go button'), same = !tr || tr.on; g.disabled = lock || same; g.textContent = lock ? 'This sheet is locked' : !tr ? 'Tap one to try it' : same ? 'This is what’s picked' : 'Choose this one';
    fit();
  }
  function open(id){
    L = leads.find(x=>x.id === cur0()); if(!L || !qById(id)) return; cur = { q:id, i:null, view:Q[id] || 'room' };
    if(!document.getElementById('rvCss')){ const s = document.createElement('style'); s.id = 'rvCss'; s.textContent = css; document.head.appendChild(s); }
    close(true); el = document.createElement('div'); el.id = 'roomV'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'See it in the room');
    el.innerHTML = `<div class="rv-top"><b>See it in the room</b><span class="sp"></span><button type="button" class="rv-x" data-rv-close="1">Back to the list</button></div><div class="rv-main"><div class="rv-left"><div class="rv-pic"><div class="rv-in"></div><div class="rv-tag"></div></div><div class="rv-views"></div></div><aside class="rv-side"><div class="rv-list"></div><div class="rv-go"><button type="button" data-rv-choose="1"></button></div></aside></div>`;
    document.body.appendChild(el); document.documentElement.style.overflow = 'hidden'; draw(); el.querySelector('[data-rv-close]').focus();
    // fetch this question's other pictures ahead, so a tap changes the room at once
    const keep = cur.i, names = new Set(); choices(qById(id), L).forEach(c=>{ cur.i = c.i; Object.values(look(L).ly).forEach(n=>names.add(n)); }); cur.i = keep; setTimeout(()=>names.forEach(n=>{ new Image().src = url(n); }), 500);
  }
  function close(quiet){ if(el) el.remove(); el = null; if(!quiet) cur = null; document.documentElement.style.overflow = ''; }
  const cur0 = ()=>window.RoomView.lead();
  function choose(){
    const l = lead(), q = qById(cur.q), i = cur.i; if(i == null || locked(l)) return;
    // the page's own button does the choosing (one-pick rules, price, copies to the other baths, sync)
    const b = i < 0 ? document.querySelector(`#root [data-std="${CSS.escape(q.id)}"]`) : document.querySelector(`#root [data-bt-tog="${CSS.escape(q.id + '#' + i)}"]`);
    close(); if(b && !b.disabled) b.click(); else toast('That one couldn’t be chosen from here. Pick it in the list.');
  }
  document.addEventListener('click', e=>{ const t = e.target.closest && e.target.closest('[data-room-view],[data-rv-close],[data-rv-try],[data-rv-view],[data-rv-choose],[data-rv-smp]'); if(!t) return; const d = t.dataset; e.preventDefault(); e.stopPropagation();
    if(d.roomView) open(d.roomView); else if(!el) return; else if(d.rvClose) close(); else if(d.rvTry != null){ cur.i = +d.rvTry; draw(); } else if(d.rvView){ cur.view = d.rvView; draw(); } else if(d.rvChoose) choose();
    else if(d.rvSmp){ const [k, v] = d.rvSmp.split('|'), l = lead(); try{ localStorage.setItem('roomSample:' + l.id, JSON.stringify({ ...store(l), [k]:v })); }catch(x){} draw(); } }, true);
  document.addEventListener('keydown', e=>{ if(!el) return; if(e.key === 'Escape'){ e.stopPropagation(); close(); } else if(e.key === 'ArrowRight' || e.key === 'ArrowLeft'){ e.preventDefault(); e.stopPropagation(); const cs = choices(qById(cur.q), lead()), k = cs.findIndex(c=>cur.i == null ? c.on : c.i === cur.i), n = cs[(k + (e.key === 'ArrowRight' ? 1 : -1) + cs.length) % cs.length]; if(n){ cur.i = n.i; draw(); } } }, true);
  addEventListener('resize', ()=>el && fit());
  return { can, open, look, isOpen:()=>!!el, btn:(q, l)=>can(q, l) ? `<button type="button" class="btn sm rv-btn noprint" data-room-view="${esc(q.id)}">See it in the room</button>` : '', lead:()=>null, names:l=>look(l).ly };
})();
