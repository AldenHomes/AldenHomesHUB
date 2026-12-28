/* SEE IT IN THE ROOM (owner, 2026-12-28): Selections → a master bath question → "See it in the room" opens a picture of a master bath
   built from what this home has picked (mirror, shower / tub, tile look, door, faucets, finish) with the question's own choices beside it.
   A WALK THROUGH THE ROOM (owner, same day: "see everything changing and once mirrors are chosen they would stay … then it would ask about the
   tub or shower"): the whole room stays on screen, one question after another (`STEPS`), each pick stays in the picture, a list of all of it at the end.
   Tap a choice = try it in the picture; "Choose" presses the page's own choice button, so prices / rules / sync stay in one place.
   The picture is a stack of see-through layers in room-photos/mbath/ (rendered ahead of time; the 3D room lives in .claude/roomview/).
   EVERY BATHROOM (owner, 2026-12-28): `ROOMS`. The master has two sinks (room-photos/mbath/); the main, third and powder baths share a one-sink room with
   a toilet (room-photos/bath1/) and borrow the master's shower, door and shower faucet layers; the powder bath has a wall and door instead of a shower.
   The master's toilet question is shown in the one-sink room, close up on the toilet. FIRST VERSION: only on sheets whose buyer name starts with "Test" (`on`). Cabinets, countertop, floor, wall color and typed tile aren't
   real picks in the hub, so they are samples the rep can flip through (kept on this device). Uses selections.html's globals. */
window.RoomView = (function(){
  const DIR = 'room-photos/', V = "?v=2";
  // each bathroom and its questions
  const ROOMS = { mbath:{ name:'Master bath', dir:'mbath', two:1, size:'mmirror', mir:'b277', sh:'b256', lav:'b278', sf:'b270', sp:'b272', rod:'b268', wc:'b273', tile:'b523w' },
    bath2:{ name:'Main bath', dir:'bath1', mir:'b317', sh:'b300', lav:'b318', sf:'b310', sp:'b312', rod:'b308', wc:'b313', tile:'b523x' },
    bath3:{ name:'Third bath', dir:'bath1', mir:'b357', sh:'b340', lav:'b358', sf:'b350', sp:'b352', rod:'b348', wc:'b353', tile:'b523y' },
    powder:{ name:'Powder bath', dir:'bath1', mir:'b383', lav:'b384', wc:'b379' } };
  Object.keys(ROOMS).forEach(k=>{ const m = ROOMS[k]; m.id = k; m.col = 'col_' + k; m.fin = 'fin_' + k; if(m.sh) m.door = 'door_' + k; });
  const roomOf = id=>Object.values(ROOMS).find(m=>['size', 'mir', 'sh', 'door', 'fin', 'col', 'lav', 'sf', 'sp', 'wc'].some(k=>m[k] === id));
  // where each kind of layer sits in the 3200 x 2000 picture (same numbers the pictures were rendered with)
  const BOX = { wall:[0,0,3200,2000], floor:[0,1520,3200,480], cab:[500,1160,1240,600], top:[500,1040,1240,190], mir:[540,480,1240,620], sh:[1960,60,1240,1860], dr:[1960,60,1240,1860],
    fit:[2690,380,380,730], spa:[2690,480,380,800], spt:[2760,1240,260,150], lav:[690,940,980,260], hw:[500,290,1440,1420] };
  const BOX1 = { cab:[1060,1160,720,600], top:[1040,1060,740,180], mir:[1140,460,560,640], lav:[1240,1000,360,200], hw:[1060,290,880,1350], wc:[560,1140,440,680], close:[1960,0,1240,1920] };   // the one-sink room, where it differs
  const ORDER = ['wall', 'floor', 'sh', 'close', 'wc', 'cab', 'top', 'mir', 'hw', 'lav', 'fit', 'spa', 'spt', 'dr'];
  const VIEWS = { room:[50, 50, 1], vanity:[36, 42, 1.9], sinks:[27, 51, 4.2], shower:[80, 50, 1.65], fit:[89, 38, 2.3] }, VIEWS1 = { ...VIEWS, vanity:[44, 47, 1.9], sinks:[44, 55, 5], toilet:[23, 74, 2.5] }, WCVIEW = [20, 73, 3];
  const ZOOM = { size:'vanity', mir:'vanity', lav:'sinks', col:'vanity', fin:'vanity', sh:'shower', door:'shower', sf:'fit', sp:'fit', wc:'toilet' }, kindOf = id=>{ const m = roomOf(id); return Object.keys(ZOOM).find(k=>m && m[k] === id); };
  const SAMPLE = { wall:['Walls', { white:'Soft white', greige:'Warm greige', sage:'Sage', blue:'Misty blue' }], tile:['Shower tile', { marble:'Marble look', subway:'White subway', sand:'Sand stone', slate:'Charcoal slate' }],
    cab:['Cabinets', { oak:'Natural wood', white:'White', sage:'Sage green', navy:'Navy' }], top:['Countertop', { quartz:'White quartz', granite:'Granite', black:'Honed black' }], floor:['Floor', { oak:'Light oak', gray:'Gray oak', tile:'Stone-look tile', dark:'Dark walnut' }] };
  const DOT = { white:'#f2f0ec', greige:'#d3c7b6', sage:'#a9b39b', blue:'#aebfc9', marble:'linear-gradient(120deg,#f6f5f3 40%,#c9ccd0 48%,#f3f2f0 56%)', subway:'#fbfaf7', sand:'#d9cab2', slate:'#55585b', oak:'#cfa878', navy:'#2c3a4d', quartz:'#f6f5f2', granite:'#b9b2a9', black:'#2a2a2c', gray:'#a79f94', tile:'#d5d2cb', dark:'#6b4630' };
  const GUESS = { wall:[[/sage|green|olive/i, 'sage'], [/blue|navy|mist/i, 'blue'], [/greige|beige|tan|taupe|gr[ae]y|cream|sand/i, 'greige'], [/white/i, 'white']], tile:[[/marble|carrara|calacatta/i, 'marble'], [/subway|3 ?x ?6|4 ?x ?1[26]/i, 'subway'], [/sand|beige|tan|cream|travertine/i, 'sand'], [/slate|charcoal|black|gr[ae]y|graphite/i, 'slate'], [/white/i, 'subway']] };
  const FITS = { Gibson:'ch bn black', Glyde:'ch bn black', Voss:'ch bn brass orb', Align:'ch bn brass black', '90 Degree':'ch bn', Doux:'ch bn black', Brantford:'ch bn orb', Eva:'ch bn orb' };
  // the order of the questions: [question, short name, what it asks]
  const STEPS = m=>[['size', 'Mirror size', 'One large mirror, or two?'], ['mir', m.two ? 'Mirrors' : 'Mirror', 'Which mirror do you like?'], ['sh', 'Shower or tub', 'Shower or tub?'], ['door', 'Shower door', 'Glass door or curtain?'], ['fin', 'Finish', 'What finish for the faucets and hardware?'], ['col', 'Faucet style', 'Which faucet style?'], ['lav', m.two ? 'Sink faucets' : 'Sink faucet', m.two ? 'Which sink faucets?' : 'Which sink faucet?'], ['sf', 'Shower faucet', 'Which shower faucet?'], ['wc', 'Toilet', 'Which toilet?']].filter(x=>m[x[0]]).map(x=>[m[x[0]], x[1], x[2]]);
  const seen = {};   // steps kept or chosen this visit, per sheet
  const steps = (L, m)=>STEPS(m || rm).filter(([id])=>{ const q = qById(id); return q && asked(q, L) && !(/^door_/.test(id) && tileShower(L, (m || rm).id)) && choices(q, L).length > 0; });
  let rm = ROOMS.mbath;   // the bathroom on screen
  let cur = null;   // { q, i (choice being tried, -1 = the standard, null = what's picked), view }
  const on = L=>!!L && /^\s*test\b/i.test(L.name || '');
  const can = (q, L)=>!!(roomOf(q.id) && on(L));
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
    const L = withTry(L0), M = rm, s = store(L0), o = {}, info = [];
    const fin = bathFin(L, M.id), finName = FIN_LABEL[fin] || 'Chrome', say = (t, v, got)=>info.push([t, v, got]);
    // samples: what was typed on the sheet if a word matches, else the rep's flip, else the first one
    const smp = (k, words)=>{ if(s[k]) return s[k]; const g = words && (GUESS[k] || []).find(([re])=>re.test(words)); return g ? g[1] : Object.keys(SAMPLE[k][1])[0]; };
    o.smp = { wall:smp('wall', typed('b780c', L)), tile:smp('tile', M.tile ? typed(M.tile, L) : ''), cab:smp('cab'), top:smp('top'), floor:smp('floor') };
    const ly = { wall:'wall-' + o.smp.wall, floor:'floor-' + o.smp.floor, cab:'cab-' + o.smp.cab, top:'top-' + o.smp.top, hw:'hw-' + fin };
    // collection: picked, or the one a faucet pick belongs to
    const col = lab(M.col, L), lv = lab(M.lav, L), sf = lab(M.sf, L), sp = lab(M.sp, L), nm = c=>(Object.keys(FITS).find(n=>c && String(c.t).startsWith(n)) || '');
    const C = nm(col) || (cur && cur.q === M.sf ? nm(sf) || nm(lv) : nm(lv) || nm(sf)) || nm(sp) || 'Align', okFin = n=>FITS[n].split(' ').includes(fin) ? fin : 'ch';
    say('Finish', finName + (pick1(M.fin, L) == null ? ' (standard)' : ''), true);
    const lq = qById(M.lav), lvOk = lv && (!col || nm(lv) === C), lm = lvOk ? lv : lq.c.find(c=>nm(c) === C);
    if(lm){ ly.lav = 'lav-' + lm.model + '-' + okFin(nm(lm)); say(M.two ? 'Sink faucets' : 'Sink faucet', lm.t.replace(/ \([^)]*\)$/, ''), !!lvOk); }
    // mirrors
    const m = lab(M.mir, L), two = !!M.two && pick1('mmirror', L) === 1, mt = m ? m.t : '', shape = /round/i.test(mt) ? 'round' : /rectangle/i.test(mt) ? 'rect' : 'plate', n = two ? 2 : 1;
    ly.mir = shape === 'plate' ? 'mir-plate' + n : 'mir-' + shape + n + '-' + (/gold/i.test(mt) ? 'gold' : /silver/i.test(mt) ? 'silver' : 'blk');
    say(two ? 'Mirrors' : 'Mirror', (M.two ? (two ? 'Two smaller' : 'One large') + ' · ' : '') + (shape === 'plate' ? 'standard plate mirror' : mt.toLowerCase()), true);
    // toilet: in the one-sink room; the master's own picture has none, so its toilet question borrows that room
    const wi = pick1(M.wc, L), wt = qById(M.wc); if(wt) say('Toilet', String(wt.c[wi == null ? 0 : wi].show || wt.c[wi == null ? 0 : wi].t), true);
    const borrow = !!M.two && !!cur && cur.q === M.wc && !cur.done; if(M.dir === 'bath1' || borrow) ly.wc = 'wc-' + (wi == null ? 0 : wi);
    if(borrow){ ly.mir = ly.mir.replace(/(plate|rect|round)2/, '$11'); }
    const own = borrow ? 'bath1' : M.dir, done = ()=>{ Object.keys(ly).forEach(k=>{ ly[k] = (/^(sh|dr|fit|spa|spt)$/.test(k) ? 'mbath' : own) + '/' + ly[k]; }); o.ly = ly; o.info = info; if(okFin(C) !== fin) info.push(['Note', C + ' isn’t made in ' + finName.toLowerCase() + ', so its faucets show in chrome', true]); return o; };
    if(!M.sh){ ly.close = 'close-' + o.smp.wall; return done(); }
    // shower or tub
    const sq = qById(M.sh), sd = stdOf(sq, L), si = pick1(M.sh, L) == null ? (sd && sd.idx >= 0 ? sd.idx : 0) : pick1(M.sh, L), KIND = ['s60', 'ts60', 'tile-bfg', 'tile-btile', 'tile-btile', 'tile-bfg', 'stts', 'fgw', 'tile-tub', 't18-tub'], kd = KIND[si] || 's60', tub = /ts60|fgw|tub/.test(kd), tiled = /^t(ile|18)-/.test(kd);
    ly.sh = 'sh-' + kd + (tiled ? '-' + o.smp.tile : ''); o.tiled = tiled;
    say(tub ? 'Tub' : 'Shower', String(sq.c[si].show || sq.c[si].t) + (/^4'/.test(sq.c[si].t) ? ' (drawn 5 feet wide)' : ''), true);
    // door or curtain
    const di = pick1(M.door, L), door = tileShower(L, M.id) ? 'frameless' : di == null ? 'curtain' : ['framed', 'frameless', 'semi'][di], ri = pick1(M.rod, L), rod = ri == null ? 'ch' : ['ch', 'black', 'bn', 'orb'][ri];
    ly.dr = 'dr-' + (tub ? 'dtb' : 'dsh') + '-' + door + '-' + (door === 'curtain' ? rod : fin); say('Enclosure', door === 'curtain' ? 'Curtain rod (standard)' : { framed:'Framed', frameless:'Frameless', semi:'Semi-frameless' }[door] + ' glass door', true);
    // shower fittings
    const sfOk = sf && (!col || nm(sf) === C), sc = sfOk ? nm(sf) : C, rain = sfOk && /large round/i.test(sf.t);
    ly.fit = 'fit-' + (sc === 'Glyde' && rain ? 'GlydeRain' : sc.replace(' ', '')) + '-' + okFin(sc); if(tub) ly.spt = 'spt-' + sc.replace(' ', '') + '-' + okFin(sc);
    const spOk = sp && (!col || nm(sp) === C); if(spOk) ly.spa = 'spa-' + (/Voss|90/.test(nm(sp)) ? 'spasq' : 'spard') + '-' + okFin(nm(sp));
    say('Shower faucet', (sfOk ? sf.t : sc + (tub ? ' - Tub/shower faucet' : ' - Shower faucet')).replace(/ \([^)]*\)$/, '') + (spOk ? ' + vertical spa' : ''), !!sfOk);
    return done();
  }
  const url = n=>DIR + n + '.webp' + V;
  function paint(el, ly){ ORDER.forEach((k, z)=>{ const n = ly[k] || '', old = [...el.querySelectorAll(`img[data-k="${k}"]:not([data-old])`)][0]; if(old && old.dataset.n === n) return;
    const gone = ()=>{ if(old){ old.dataset.old = 1; if(k !== 'wall') old.style.opacity = 0; setTimeout(()=>old.remove(), 420); } };
    if(!n){ gone(); return; }
    const im = new Image(), b = (/^bath1/.test(n) && BOX1[k]) || BOX[k]; im.dataset.k = k; im.dataset.n = n; im.alt = ''; im.draggable = false;
    im.style.cssText = `left:${b[0] / 32}%;top:${b[1] / 20}%;width:${b[2] / 32}%;height:${b[3] / 20}%;z-index:${z};opacity:0`;
    const show = ()=>{ im.offsetWidth; im.style.opacity = 1; gone(); }; let tries = 0; im.onload = show; im.onerror = ()=>{ if(tries++ < 2) setTimeout(()=>{ im.src = url(n) + '&r=' + tries; }, 1200 * tries); else gone(); };
    im.src = url(n); old ? old.after(im) : el.appendChild(im); }); }
  function choices(q, L){
    const std = stdOf(q, L), cs = choicesOf(q, L).filter(c=>!c.side && !c.txt), out = [], none = !picks(q, L).length;
    if(/^door_/.test(q.id) && tileShower(L, roomOf(q.id).id)) return [{ i:-1, t:'Frameless glass door', sub:'Included with the tile shower', on:true }];
    if(std && !(std.idx >= 0) && !/picked at selections/i.test(std.label) && !cs.some(c=>c.t === std.label)) out.push({ i:-1, t:/^door_/.test(q.id) ? 'Curtain rod, no glass door' : String(std.label), sub:'Standard', on:none });
    cs.forEach(c=>{ const isStd = std && (std.idx === c.i || std.label === c.t); out.push({ i:c.i, t:c.show || c.t, img:tileImg(q, c, L), p:isStd ? 0 : choicePrice(q, c.i, L) * (typeof priceMult === 'function' ? priceMult(q, withTry(L)) : 1), tbd:c.p == null && !isStd, sub:(L.answers[q.id + '#' + c.i] || {}).auto ? 'Same as the master bath' : isStd ? 'Standard' : '', on:!!(L.answers[q.id + '#' + c.i] || {}).qty || (none && isStd) }); });
    return out;
  }
  const css = `#roomV{position:fixed;inset:0;z-index:9000;background:#F5F5F2;display:flex;flex-direction:column;color:var(--ink,#33363a);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
  #roomV *{box-sizing:border-box;} #roomV button{font:inherit;color:inherit;cursor:pointer;} #roomV button:focus-visible{outline:3px solid var(--copper,#A0715A);outline-offset:2px;}
  .rv-top{display:flex;align-items:center;gap:12px;padding:calc(10px + env(safe-area-inset-top)) 18px 10px;} .rv-top b{font-size:18px;} .rv-top .sp{flex:1;} .rv-x{border:1px solid #dcdad2;background:#fff;border-radius:20px;padding:9px 16px;font-weight:600;white-space:nowrap;}
  .rv-main{flex:1;min-height:0;display:flex;gap:18px;padding:0 18px 12px;} .rv-left{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;}
  .rv-pic{position:relative;overflow:hidden;border-radius:16px;background:#e9e6df;box-shadow:0 14px 40px rgba(40,38,30,.18);flex:none;} .rv-in{position:absolute;inset:0;transition:transform .55s cubic-bezier(.3,.7,.2,1);transform-origin:0 0;} .rv-in img{position:absolute;display:block;transition:opacity .38s;user-select:none;-webkit-user-drag:none;max-width:none;}
  .rv-tag{position:absolute;left:12px;top:12px;z-index:30;background:rgba(30,31,33,.82);color:#fff;border-radius:9px;padding:6px 11px;font-size:13.5px;font-weight:600;max-width:70%;}
  .rv-zoom{position:absolute;right:12px;bottom:12px;z-index:30;border:none;background:rgba(255,255,255,.94);border-radius:18px;padding:9px 15px;font-size:13.5px !important;font-weight:600 !important;box-shadow:0 2px 10px rgba(0,0,0,.22);}
  .rv-foot{display:flex;gap:9px;} .rv-foot .bk{flex:none !important;width:auto !important;background:#eeede8 !important;color:#33363a !important;padding:13px 18px !important;} .rv-sub{margin:-5px 0 11px;color:#6b6e72;font-size:13.5px;line-height:1.4;}
  .rv-sum{border:1px solid #e2e0d9;border-radius:12px;padding:9px 11px;margin-bottom:8px;display:flex;align-items:center;gap:10px;font-size:14.5px;font-weight:600;line-height:1.3;} .rv-sum span{flex:1;} .rv-sum small{display:block;color:#6b6e72;font-weight:500;font-size:12.5px;} .rv-sum button{border:none;background:none;color:var(--copper,#A0715A) !important;font-weight:700 !important;font-size:13.5px !important;padding:8px;}
  .rv-views{display:flex;gap:7px;flex-wrap:wrap;justify-content:center;} .rv-views button{border:1px solid #dcdad2;background:#fff;border-radius:18px;padding:8px 11px;font-size:13px;font-weight:600;} .rv-views button.ok:not(.on){color:#3f7a4e !important;border-color:#b9cfbd;} .rv-views button.on{background:var(--navy,#4B4F54);border-color:var(--navy,#4B4F54);color:#fff !important;}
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
    const kd = kindOf(cur.q), v = rm.two && kd === 'wc' && !cur.done ? WCVIEW : (rm.two ? VIEWS : VIEWS1)[cur.zoom && !cur.done ? ZOOM[kd] : 'room'], k = v[2], cl = c=>Math.max(100 / k / 2, Math.min(100 - 100 / k / 2, c)), x = cl(v[0]), y = cl(v[1]); el.querySelector('.rv-in').style.transform = `scale(${k}) translate(${-(x - 50 / k)}%,${-(y - 50 / k)}%)`; }
  const priceOf = c=>view === 'customer' || c.i < 0 ? '' : c.tbd ? 'price to come' : c.p ? (c.p < 0 ? '− ' : '+ ') + money(Math.abs(c.p)) : '';
  const swatches = (o, ks)=>ks.map(k=>{ const [t, m] = SAMPLE[k]; return `<div class="rv-s"><span>${t}: <b>${m[o.smp[k]]}</b></span>${Object.keys(m).map(v=>`<button type="button" data-rv-smp="${k}|${v}" class="${o.smp[k] === v ? 'on' : ''}" style="background:${DOT[v]}" aria-label="${t}: ${m[v]}" title="${m[v]}"></button>`).join('')}</div>`; }).join('');
  function pills(l){ const done = seen[l.id] || {}; el.querySelector('.rv-views').innerHTML = steps(l).map(([id, t])=>{ const ok = done[id] || picks(qById(id), l).length; return `<button type="button" data-rv-step="${id}" class="${cur.q === id && !cur.done ? 'on' : ''} ${ok ? 'ok' : ''}">${ok ? '✓ ' : ''}${t}</button>`; }).join('') + `<button type="button" data-rv-step="done" class="${cur.done ? 'on' : ''}">All of it</button>`; const on = el.querySelector('.rv-views .on'); if(on && on.scrollIntoView) on.scrollIntoView({ block:'nearest', inline:'center' }); }
  function draw(){
    const l = lead(), o = look(l), li = el.querySelector('.rv-list'), ft = el.querySelector('.rv-foot'), y = li.scrollTop, open = !!li.querySelector('.rv-more[open]'), lock = locked(l), tag = el.querySelector('.rv-tag'), zm = el.querySelector('.rv-zoom');
    paint(el.querySelector('.rv-in'), o.ly); pills(l);
    if(cur.done){
      tag.textContent = 'Your ' + rm.name.toLowerCase(); zm.style.display = 'none';
      li.innerHTML = `<h3>Your ${rm.name.toLowerCase()}</h3><p class="rv-sub">Everything as it’s picked now.</p>${steps(l).map(([id, t])=>{ const on = choices(qById(id), l).filter(c=>c.on)[0]; return `<div class="rv-sum">${on && on.img ? `<img src="${esc(on.img)}" alt="" style="width:44px;height:40px;object-fit:contain;flex:none">` : ''}<span><small>${t}</small>${on ? esc(pn(on.t)) : '<i style="font-style:normal;color:#9a6a1c">Not picked yet</i>'}</span>${lock ? '' : `<button type="button" data-rv-step="${id}">Change</button>`}</div>`; }).join('')}
        <details class="rv-more" ${open ? 'open' : ''}><summary>Try other room colors</summary><p>Samples, only to picture it. These don’t change the sheet.</p>${swatches(o, Object.keys(SAMPLE).filter(k=>k !== 'tile' || o.tiled))}</details>`;
      ft.innerHTML = '<button type="button" class="bk" data-rv-back="1">Back</button><button type="button" data-rv-close="1">Done</button>'; fit(); return;
    }
    const q = qById(cur.q), st = STEPS(rm).find(x=>x[0] === cur.q), cs = choices(q, l), tr = cur.i == null ? cs.find(c=>c.on) : cs.find(c=>c.i === cur.i), sl = steps(l), at = sl.findIndex(x=>x[0] === cur.q), last = at === sl.length - 1;
    tag.textContent = tr ? pn(tr.t) : 'Nothing picked yet'; zm.style.display = rm.two && cur.q === rm.wc ? 'none' : ''; zm.textContent = cur.zoom ? 'Whole room' : 'Zoom in';
    li.innerHTML = `<h3>${esc(st ? st[2] : qTitle(q))}</h3>${view !== 'customer' && q.v1 && l.quoteOk && !q.col ? '<p class="rv-sub">This one is part of the confirmed price. Changing it means confirming the price again.</p>' : ''}<div class="rv-opts">${cs.map(c=>`<button type="button" class="rv-o ${tr && tr.i === c.i ? 'try' : ''}" data-rv-try="${c.i}">${c.img ? `<img src="${esc(c.img)}" alt="">` : ''}<span>${esc(pn(c.t))}<small>${[c.on ? '<span class="pk">✓ Picked</span>' : '', esc(c.sub), esc(priceOf(c))].filter(Boolean).join(' · ')}</small></span></button>`).join('')}</div>
      ${cur.q === rm.sh && o.tiled ? swatches(o, ['tile']) + '<p class="rv-sub" style="margin-top:4px">The tile is a sample. The real one is typed on the sheet.</p>' : ''}
      <details class="rv-more" ${open ? 'open' : ''}><summary>What’s in this picture</summary><p>A typical ${rm.name.toLowerCase()}, not this home’s floor plan. Shapes are close; the small photos are the real products.</p>
      <dl>${o.info.map(([t, v, g])=>`<dt>${esc(t)}</dt><dd>${esc(pn(v))}${g ? '' : ' <i>· a sample, not picked yet</i>'}</dd>`).join('')}</dl>
      <p style="margin-top:12px"><b>Room colors</b> are samples, only to picture it. They don’t change the sheet.</p>${swatches(o, ['wall', 'cab', 'top', 'floor'])}</details>`;
    li.scrollTop = cur.top ? 0 : y; cur.top = false;
    const same = !tr || tr.on, nx = last || at < 0 ? 'finish' : 'next';
    ft.innerHTML = `${at > 0 ? '<button type="button" class="bk" data-rv-back="1">Back</button>' : ''}<button type="button" data-rv-choose="1">${lock || same ? !tr && !lock ? 'Skip for now' : nx === 'finish' ? 'See it all' : 'Keep it, next question' : 'Choose this one'}</button>`;
    fit();
  }
  function step(d){ const l = lead(), sl = steps(l); let i = cur.done ? sl.length : sl.findIndex(x=>x[0] === cur.q); if(i < 0) i = d > 0 ? sl.length - 1 : 1; i += d; cur = i >= sl.length ? { q:cur.q, i:null, done:true } : { q:sl[Math.max(0, i)][0], i:null, top:true }; draw(); }
  function open(id){
    L = leads.find(x=>x.id === cur0()); const fr = /^first:(.+)/.exec(id); rm = fr ? ROOMS[fr[1]] : roomOf(id) || ROOMS.mbath; if(L && fr) id = (steps(L)[0] || [rm.mir])[0]; if(!L || !qById(id)) return; cur = { q:id, i:null, top:true };
    if(!document.getElementById('rvCss')){ const s = document.createElement('style'); s.id = 'rvCss'; s.textContent = css; document.head.appendChild(s); }
    close(true); el = document.createElement('div'); el.id = 'roomV'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'See it in the room');
    el.innerHTML = `<div class="rv-top"><b>${rm.name}</b><span class="sp"></span><button type="button" class="rv-x" data-rv-close="1">Back to the list</button></div><div class="rv-main"><div class="rv-left"><div class="rv-pic"><div class="rv-in"></div><div class="rv-tag"></div><button type="button" class="rv-zoom" data-rv-zoom="1"></button></div><div class="rv-views"></div></div><aside class="rv-side"><div class="rv-list"></div><div class="rv-go"><div class="rv-foot"></div></div></aside></div>`;
    document.body.appendChild(el); document.documentElement.style.overflow = 'hidden'; draw(); el.querySelector('[data-rv-close]').focus();
    ahead();
  }
  // fetch the pictures for this question's other choices, so a tap changes the room at once
  function ahead(){ if(!cur || cur.done) return; const k = cur.i, l = lead(), ns = new Set(); choices(qById(cur.q), l).forEach(c=>{ cur.i = c.i; Object.values(look(l).ly).forEach(n=>ns.add(n)); }); cur.i = k; setTimeout(()=>ns.forEach(n=>{ new Image().src = url(n); }), 450); }
  function close(quiet){ if(el) el.remove(); el = null; if(!quiet) cur = null; document.documentElement.style.overflow = ''; }
  const cur0 = ()=>window.RoomView.lead();
  function choose(){
    const l = lead(), q = qById(cur.q), i = cur.i, c = i == null ? null : choices(q, l).find(x=>x.i === i);
    if(c && !c.on && !locked(l)){
      // a stand-in for the page's own button does the choosing (one-pick rules, price, copies to the other baths, sync); the room stays open
      const b = document.createElement('button'); b.type = 'button'; b.style.display = 'none'; if(i < 0) b.dataset.std = q.id; else b.dataset.btTog = q.id + '#' + i;
      document.getElementById('root').appendChild(b); b.click(); b.remove();
      if(!choices(q, lead()).some(x=>x.i === i && x.on)){ toast('That one couldn’t be saved. Pick it in the list.'); cur.i = null; draw(); return; }
    }
    if(c || choices(q, lead()).some(x=>x.on)) (seen[l.id] = seen[l.id] || {})[q.id] = 1;
    step(1); ahead();
  }
  document.addEventListener('click', e=>{ const t = e.target.closest && e.target.closest('[data-room-view],[data-rv-close],[data-rv-try],[data-rv-step],[data-rv-back],[data-rv-zoom],[data-rv-choose],[data-rv-smp]'); if(!t) return; const d = t.dataset; e.preventDefault(); e.stopPropagation();
    if(d.roomView) open(d.roomView); else if(!el) return; else if(d.rvClose) close(); else if(d.rvTry != null){ cur.i = +d.rvTry; draw(); } else if(d.rvStep){ cur = d.rvStep === 'done' ? { q:cur.q, i:null, done:true } : { q:d.rvStep, i:null, top:true }; draw(); ahead(); } else if(d.rvBack){ step(-1); ahead(); } else if(d.rvZoom){ cur.zoom = !cur.zoom; draw(); } else if(d.rvChoose) choose();
    else if(d.rvSmp){ const [k, v] = d.rvSmp.split('|'), l = lead(); try{ localStorage.setItem('roomSample:' + l.id, JSON.stringify({ ...store(l), [k]:v })); }catch(x){} draw(); } }, true);
  document.addEventListener('keydown', e=>{ if(!el) return; if(e.key === 'Escape'){ e.stopPropagation(); close(); } else if(!cur.done && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')){ e.preventDefault(); e.stopPropagation(); const cs = choices(qById(cur.q), lead()), k = cs.findIndex(c=>cur.i == null ? c.on : c.i === cur.i), n = cs[(k + (e.key === 'ArrowRight' ? 1 : -1) + cs.length) % cs.length]; if(n){ cur.i = n.i; draw(); } } }, true);
  addEventListener('resize', ()=>el && fit());
  const start = (r, l)=>ROOMS[r.id] && on(l) && !locked(l) && steps(l, ROOMS[r.id]).length ? `<button type="button" class="btn sm primary noprint" data-room-view="first:${r.id}">Walk through this room</button>` : '';
  return { can, start, open, look, isOpen:()=>!!el, btn:(q, l)=>can(q, l) ? `<button type="button" class="btn sm rv-btn noprint" data-room-view="${esc(q.id)}">See it in the room</button>` : '', lead:()=>null, names:(l, k)=>{ const o = rm; rm = ROOMS[k || 'mbath']; const x = look(l).ly; rm = o; return x; } };
})();
