/* Lot maps in the sales packets (owner, 2026-12-21).
   The Cliffs map editor (first built as a Claude artifact) now lives in the hub. A packet can carry a lot map:
   sales-packets/{id}.lotMap = { map, dev, page, fills:[{m,x,y}], sold:[lot], chart (JSON text: Firestore cannot hold nested rows), builtAt, by }.
   - fills: lots recoloured by hand (yellow / green), x,y in the base picture's own pixels
   - sold: lots with a red circle. Signing a selection sheet adds the lot here by itself (LotMap.markSold, from selections.html)
   - page: which page of the packet PDF is the map; saving rebuilds the packet PDF with that page redrawn.
    - green: the map's own lot colour, so "Make lot green" puts a lot back the way the plan drew it (owner, 2026-12-21); default = the Cliffs green.
  To add a development's map: put its picture in lotmaps/, list where each lot's number circle is (base pixels) in MAPS. */
(function(){
'use strict';

const MAPS = {
  cliffs: {
    name: 'The Cliffs', dev: 'CL', base: 'lotmaps/cliffs-base.png', chart: true,
    lots: {"1":[3398,1153],"2":[3557,1170],"3":[3555,1395],"4":[3398,1789],"5":[3250,2164],"6":[3188,2309],"7":[3122,2442],"8":[3003,2562],"9":[2874,2669],"10":[2739,2552],"11":[2552,2415],"12":[2288,2533],"13":[2132,2548],"14":[1996,2477],"15":[1892,2305],"16":[1684,2243],"17":[1521,2388],"18":[1557,2574],"19":[1713,2751],"20":[1845,2852],"21":[2038,2938],"22":[2242,2951],"23":[2380,2859],"24":[2643,2842],"25":[2510,2934],"26":[2377,3035],"27":[2228,3156],"28":[2104,3296],"92":[2437,3498],"93":[2544,3392],"94":[2670,3298],"95":[2801,3201],"96":[2934,3109],"97":[3064,3005],"98":[3207,2905],"99":[3339,2778],"100":[3418,2575],"101":[3577,2599],"102":[3728,2738],"103":[3990,2687],"104":[4054,2403],"105":[3889,2234],"106":[3721,2224],"107":[3584,2173],"108":[3745,2048],"109":[3808,1857],"110":[3851,1698],"111":[3915,1547],"112":[3993,1386],"113":[3894,1102],"114":[3705,1004],"115":[4208,877],"116":[4030,1097]},
    // matches the owner's "The Cliffs Lot Map 17x11 12-7.pdf" (chart rows 19, 23, 111 from that PDF); fills from the artifact editor (its fills were saved on a 4400 px layout: x 1.25 here)
    init: {
      sold: [1, 5, 7, 28, 109],
      fills: [{"m":"green","x":2565,"y":3351},{"m":"green","x":2505,"y":3384},{"m":"green","x":3113,"y":2631},{"m":"green","x":2988,"y":2609},{"m":"green","x":2923,"y":3159},{"m":"yellow","x":1765,"y":2764},{"m":"yellow","x":1688,"y":2718}],
      chart: {"note":true,"rev":2,"tables":[{"title":"PHASE 1 PARCEL CHART","rows":[["4","2.16","94198.54"],["10","0.36","15627.31"],["11","3.65","158937.19"],["15","1.78","77645.69"],["16","0.50","21832.61"],["19","0.35","15400.00"],["23","0.50","21278.00"],["24","0.37","16210.63"],["25","0.35","15400.00"],["26","0.37","16240.82"],["27","0.39","16897.10"],["92","0.35","15191.06"]]},{"title":"PHASE 1 PARCEL CHART","rows":[["97","0.64","27733.71"],["98","0.82","35519.25"],["100","0.54","23579.58"],["101","0.61","26691.21"],["102","1.13","49181.14"],["110","0.64","27805.82"],["111","0.51","25232.00"],["113","0.61","26710.35"],["114","1.12","48981.23"],["116","0.55","24168.49"]]}],"models":{"show":true,"title":"AVAILABLE MODEL HOMES","rows":[["Rexmont","404 Cannon Way","113"],["Artisan","422 Cannon Way","98"],["Rivet","105 Charcoal Way","102"]]}}
    }
  },
  // Alden on 6 (Womelsdorf; owner, 2026-12-21): Pioneer's 8-14-26 plan with the new logo top-left (typed title, line and township line
  // taken off). Development code A6 (owner, 2026-12-21): signing an A6 home marks its lot sold here too. No parcel chart (sq ft is on the lots).
  on6: {
    name: 'Alden on 6', dev: 'A6', base: 'lotmaps/alden-on-6-base.png', chart: false, circle: [250,242,234], green: [212,232,154],
    lots: {"1":[689,2466],"2":[713,2304],"3":[746,2162],"4":[774,2025],"5":[1221,1859],"6":[1376,1798],"7":[1510,1738],"8":[1672,1701],"9":[1826,1667],"10":[1977,1633],"11":[2128,1598],"12":[2285,1557],"13":[2432,1516],"14":[2570,1472],"15":[2729,1422],"16":[2898,1382],"17":[3061,1382],"18":[3278,1388],"19":[3324,1595],"20":[3388,1761],"21":[3344,1930],"22":[3353,2066],"23":[3032,2434],"24":[2903,2476],"25":[2776,2519],"26":[2648,2568],"27":[2527,2602],"28":[2400,2637],"29":[2268,2673],"30":[2149,2708],"31":[2022,2736],"32":[1900,2772],"33":[1773,2808],"34":[1641,2838],"35":[1116,2475],"36":[1242,2521],"37":[1385,2500],"38":[1528,2464],"39":[1654,2429],"40":[1809,2391],"41":[1944,2333],"42":[2087,2293],"43":[2264,2245],"44":[2436,2193],"45":[2576,2160],"46":[2745,2108],"47":[2861,2062],"48":[2951,1970],"49":[2922,1807],"50":[2774,1830],"51":[2622,1849],"52":[2474,1899],"53":[2308,1955],"54":[2135,1993],"55":[1990,2039],"56":[1849,2074],"57":[1707,2099],"58":[1574,2158],"59":[1437,2204],"60":[1308,2245],"61":[1163,2309]},
    init: { sold: [], fills: [], chart: null }
  },
  // Alden West (owner, 2026-12-21): Pioneer's plan (scan was upside down) turned, cleaned to flat colours, title block off,
  // Alden West logo on the right + Alden Homes logo bottom right. 48 lots. Development code AW (owner, 2026-12-21)
  // Signing an AW home marks its lot sold. No parcel chart (sq ft is on the lots).
  west: {
    name: 'Alden West', dev: 'AW', base: 'lotmaps/alden-west-base.png', chart: false, green: [196,204,108],
    lots: {"1":[1614,1624],"2":[1853,1517],"3":[1999,1531],"4":[2072,1559],"5":[2202,1568],"6":[2308,1588],"7":[2416,1605],"8":[2526,1611],"9":[2642,1616],"10":[2751,1620],"11":[2881,1622],"12":[3063,1662],"13":[3201,1755],"14":[3239,2050],"15":[3214,2167],"16":[2962,2359],"17":[2796,2381],"18":[2703,2357],"19":[2595,2332],"20":[2488,2312],"21":[2375,2314],"22":[2226,2304],"23":[2129,2283],"24":[2022,2256],"25":[1912,2236],"26":[1798,2223],"27":[1670,2213],"28":[1519,1995],"29":[1807,3266],"30":[1740,3351],"31":[1833,3587],"32":[1610,3447],"33":[1506,3438],"34":[1367,3432],"35":[1274,3438],"36":[1013,3591],"37":[949,3729],"38":[958,4037],"39":[1108,4120],"40":[1291,4232],"41":[1445,4191],"42":[1555,4177],"43":[1646,4169],"44":[1874,4122],"45":[2029,4078],"46":[2129,3942],"47":[2255,3881],"48":[2313,3783]},
    init: { sold: [], fills: [], chart: null }
  }
};

const COLORS = { yellow:[255,255,0], green:[132,192,119], red:[225,30,30], white:[255,255,255] };
const CIRCLE = { red:true, white:true };
const MAX_PX = 16e6;   // iPhone / iPad canvases stop at 16.7 million pixels
const clone = o => JSON.parse(JSON.stringify(o));
const lotKey = v => String(v == null ? '' : v).toLowerCase().replace(/lot|#|\s/g, '').replace(/^0+(?=\d)/, '');
const esc = v => String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');

/* ---------- drawing ---------- */
const bases = {};
function loadBase(cfg){
  if(!bases[cfg.base]) bases[cfg.base] = new Promise((ok, no)=>{
    const im = new Image(); im.onload = ()=>ok(im); im.onerror = ()=>no(new Error('The map picture didn\'t load')); im.src = cfg.base;
  });
  return bases[cfg.base];
}
async function makeR(cfg, canvas){
  const im = await loadBase(cfg);
  const sc = Math.min(1, Math.sqrt(MAX_PX / (im.naturalWidth * im.naturalHeight)));
  const cv = canvas || document.createElement('canvas');
  const W = cv.width = Math.round(im.naturalWidth * sc), H = cv.height = Math.round(im.naturalHeight * sc);
  const ctx = cv.getContext('2d', { willReadFrequently:true });
  const K = W / 4400;
  return { cfg, im, cv, ctx, W, H, sc, S: W / 792, K, R: Math.max(3, Math.round(3*K)), GROW: Math.max(4, Math.round(4*K)), img:null, dark:null };
}
function markDark(R, x0, y0, x1, y1){
  const d = R.img.data, W = R.W;
  for(let y=y0; y<=y1; y++) for(let x=x0; x<=x1; x++){ const i=(y*W+x)*4; R.dark[y*W+x] = (d[i]+d[i+1]+d[i+2]) < 330 ? 1 : 0; }
}
function blocked(R, q){
  const W = R.W, H = R.H, x = q % W, y = (q - x) / W, r = R.R;
  for(let yy=Math.max(0,y-r); yy<=Math.min(H-1,y+r); yy++){ const row = yy*W;
    for(let xx=Math.max(0,x-r); xx<=Math.min(W-1,x+r); xx++) if(R.dark[row+xx]) return true; }
  return false;
}
const lum = (r,g,b)=>r+g+b;
/* flood fill from (px,py) in canvas pixels; same rules as the artifact editor */
function fill(R, px, py, m){
  const { W, H, K, ctx } = R, d = R.img.data, target = (m === 'white' && R.cfg.circle) || (m === 'green' && R.cfg.green) || COLORS[m], circle = !!CIRCLE[m];
  px = Math.round(px); py = Math.round(py);
  if(px<0 || py<0 || px>=W || py>=H) return { ok:false, msg:'That spot is off the map.' };
  const i0 = (py*W+px)*4, src = [d[i0], d[i0+1], d[i0+2]];
  const near = (i, tol)=>Math.abs(d[i]-src[0])<=tol && Math.abs(d[i+1]-src[1])<=tol && Math.abs(d[i+2]-src[2])<=tol;
  if(Math.max(Math.abs(src[0]-target[0]), Math.abs(src[1]-target[1]), Math.abs(src[2]-target[2])) < 30) return { ok:false, same:true, msg:'That spot is already that color.' };
  if(lum(...src) < 150) return { ok:false, msg:'That spot is a line or a number. Click inside the colored area.' };
  const isWhite = src[0]>230 && src[1]>230 && src[2]>230, isRed = src[0]>180 && src[1]<90 && src[2]<90;
  if(circle && !(m==='red' ? isWhite : isRed)) return { ok:false, msg: m==='red' ? 'Click inside a white number circle to mark it sold.' : 'Click inside a red circle to take the sold mark off.' };
  if(!circle && ((src[0]>235 && src[1]>235 && src[2]>235) || isRed)) return { ok:false, msg:'That\'s a number circle. Use "Mark sold" for circles, or click the open part of the lot.' };
  const LIMIT = (circle ? 30000 : 600000) * K * K;
  const seen = new Uint8Array(W*H), region = [];
  let x0=px, x1=px, y0=py, y1=py;
  if(!circle && blocked(R, py*W+px)) return { ok:false, msg:'Too close to a line. Click a bit further into the lot.' };
  const stack = [py*W+px]; seen[py*W+px] = 1;
  while(stack.length){
    const p = stack.pop(); region.push(p);
    if(region.length > LIMIT) return { ok:false, msg: circle ? 'That isn\'t a number circle.' : 'That area is too big to be one lot. Click inside a single lot.' };
    const x = p % W, y = (p - x) / W;
    if(x<x0) x0=x; if(x>x1) x1=x; if(y<y0) y0=y; if(y>y1) y1=y;
    for(const q of [x>0?p-1:-1, x<W-1?p+1:-1, y>0?p-W:-1, y<H-1?p+W:-1]){
      if(q>=0 && !seen[q] && near(q*4,45) && (circle || !blocked(R, q))){ seen[q]=1; stack.push(q); }
    }
  }
  if(circle){ const bw=x1-x0, bh=y1-y0;
    if(bw>90*K || bh>90*K || bw<8*K || bh<8*K || Math.max(bw,bh) > 1.6*Math.min(bw,bh)) return { ok:false, msg:'That isn\'t a number circle.' }; }
  const sL = lum(...src);
  const back = m === 'green' && R.orig;   // maps with their own lot colour: green = put the lot back the way the plan drew it
  const recolor = q=>{ const i=q*4, v = lum(d[i],d[i+1],d[i+2]) / sL;
    if(back){ const o = R.orig; d[i]=o[i]; d[i+1]=o[i+1]; d[i+2]=o[i+2]; return; }
    d[i]=Math.min(255,target[0]*v); d[i+1]=Math.min(255,target[1]*v); d[i+2]=Math.min(255,target[2]*v); };
  const extra = [];
  if(!circle){ let front = region.slice();
    for(let k=0; k<R.GROW; k++){ const next=[];
      for(const p of front){ const x=p%W;
        for(const q of [x>0?p-1:-1, x<W-1?p+1:-1, p-W, p+W]) if(q>=0 && q<W*H && !seen[q] && near(q*4,45)){ seen[q]=1; region.push(q); next.push(q); } }
      front = next; } }
  for(const p of region){ const x=p%W;
    for(const q of [x>0?p-1:-1, x<W-1?p+1:-1, p-W, p+W]) if(q>=0 && q<W*H && !seen[q] && near(q*4,120)){ seen[q]=2; extra.push(q); } }
  if(circle){ const cx=(x0+x1)/2, cy=(y0+y1)/2, r=Math.max(x1-x0,y1-y0)/2 - 1;
    for(let y=y0; y<=y1; y++) for(let x=x0; x<=x1; x++){ const q=y*W+x; if(seen[q]) continue;
      if((x-cx)**2+(y-cy)**2 <= r*r && near(q*4,70)){ seen[q]=2; extra.push(q); } } }
  for(const q of region) recolor(q);
  for(const q of extra) recolor(q);
  if(back){ // the yellow left on the edge pixels along the lot's lines (owner, 2026-12-21: green must match the untouched lots)
    const o = R.orig, r = 3;
    for(let y=Math.max(0,y0-r); y<=Math.min(H-1,y1+r); y++) for(let x=Math.max(0,x0-r); x<=Math.min(W-1,x1+r); x++){ const q=y*W+x, i=q*4;
      if(seen[q] || (d[i]===o[i] && d[i+1]===o[i+1] && d[i+2]===o[i+2])) continue;
      let nearLot = false;
      for(let yy=Math.max(0,y-r); yy<=Math.min(H-1,y+r) && !nearLot; yy++) for(let xx=Math.max(0,x-r); xx<=Math.min(W-1,x+r); xx++) if(seen[yy*W+xx]){ nearLot = true; break; }
      if(nearLot){ d[i]=o[i]; d[i+1]=o[i+1]; d[i+2]=o[i+2]; } } }
  const ux0=Math.max(0,x0-3), uy0=Math.max(0,y0-3), ux1=Math.min(W-1,x1+3), uy1=Math.min(H-1,y1+3);
  ctx.putImageData(R.img, 0, 0, ux0, uy0, ux1-ux0+1, uy1-uy0+1);
  markDark(R, ux0, uy0, ux1, uy1);
  return { ok:true };
}
/* the lot's circle: is it white or red right now? (the middle holds the number, so look just above / below it) */
function circleAt(R, lot){
  const c = R.cfg.lots[lot]; if(!c) return null;
  const d = R.img.data, s = R.sc;
  for(const [dx,dy] of [[0,-17],[0,17],[-16,0],[16,0],[-12,-12],[12,12],[-12,12],[12,-12],[0,-11],[0,11]]){
    const x = Math.round((c[0]+dx)*s), y = Math.round((c[1]+dy)*s), i = (y*R.W+x)*4;
    if(d[i]>230 && d[i+1]>230 && d[i+2]>230) return { x, y, state:'white' };
    if(d[i]>180 && d[i+1]<90 && d[i+2]<90) return { x, y, state:'red' };
  }
  return null;
}
function setSold(R, lot, want){
  const c = circleAt(R, lot); if(!c) return false;
  if((c.state === 'red') === !!want) return true;
  return fill(R, c.x, c.y, want ? 'red' : 'white').ok;
}

/* parcel chart (positions in points on the 792 pt wide sheet, as in the artifact editor) */
const TBL_X = [60.0, 156.9], COLW = [27.6, 29.0, 30.5], Y0 = 99.8, TITLE_H = 9.8, HEAD_H = 10.5, ROW_H = 9.715, MAX_ROWS = 14;
const AREA = { x:57, y:97, w:192, h:215 }, MAX_MODELS = 5, M_COLW = [48, 92, 44.2];
function withCommas(v){ const t = String(v||'').replace(/,/g,'').trim();
  if(!/^\d+(\.\d*)?$/.test(t)) return String(v||''); return String(Math.round(parseFloat(t))).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function drawChart(R, chart){
  if(!R.cfg.chart || !chart) return;
  const { ctx, S } = R;
  const cellText = (text, x, y, w, h, size)=>{
    let f = size; do { ctx.font = `bold ${f*S}px Arial, Helvetica, sans-serif`; if(ctx.measureText(text).width <= (w-2)*S) break; f -= 0.1; } while(f > 3);
    ctx.fillStyle = '#000'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, (x + w/2)*S, (y + h/2 + 0.2)*S); };
  const table = (x, y0, cols, title, heads, rows)=>{
    const tw = cols.reduce((a,b)=>a+b, 0), n = rows.length, yH = y0 + TITLE_H, yR = yH + HEAD_H, yEnd = yR + n*ROW_H;
    ctx.fillStyle = '#ffbf7f'; ctx.fillRect(x*S, y0*S, tw*S, (TITLE_H+HEAD_H)*S);
    ctx.fillStyle = '#ffff00'; ctx.fillRect(x*S, yR*S, tw*S, n*ROW_H*S);
    ctx.strokeStyle = '#000'; ctx.lineWidth = 0.25*S; ctx.beginPath(); ctx.rect(x*S, y0*S, tw*S, (yEnd-y0)*S);
    for(const yy of [yH, yR]){ ctx.moveTo(x*S, yy*S); ctx.lineTo((x+tw)*S, yy*S); }
    for(let i=1; i<n; i++){ const yy = yR + i*ROW_H; ctx.moveTo(x*S, yy*S); ctx.lineTo((x+tw)*S, yy*S); }
    let cx = x; for(let c=0; c<cols.length-1; c++){ cx += cols[c]; ctx.moveTo(cx*S, yH*S); ctx.lineTo(cx*S, yEnd*S); }
    ctx.stroke();
    cellText(title, x, y0, tw, TITLE_H, 5.2);
    cx = x; heads.forEach((h,c)=>{ cellText(h, cx, yH, cols[c], HEAD_H, 4.6); cx += cols[c]; });
    rows.forEach((vals, r)=>{ cx = x; vals.forEach((v,c)=>{ if(v) cellText(v, cx, yR + r*ROW_H, cols[c], ROW_H, 5.0); cx += cols[c]; }); });
    return yEnd;
  };
  ctx.fillStyle = '#fff'; ctx.fillRect(AREA.x*S, AREA.y*S, AREA.w*S, AREA.h*S);
  let maxRows = 0;
  (chart.tables || []).slice(0, 2).forEach((t, ti)=>{
    const rows = t.rows.slice(0, MAX_ROWS); maxRows = Math.max(maxRows, rows.length);
    table(TBL_X[ti], Y0, COLW, t.title, ['Lot Number','Area (acres)','Area (sq.ft.)'], rows.map(r=>[r[0] ? 'LOT: '+r[0] : '', r[1], withCommas(r[2])]));
  });
  let yNext = Y0 + TITLE_H + HEAD_H + maxRows*ROW_H + 5;
  if(chart.note){ const ny = yNext + 2; yNext = ny + 7;
    ctx.fillStyle = '#e11e1e'; ctx.beginPath(); ctx.arc(62.6*S, ny*S, 2.6*S, 0, Math.PI*2); ctx.fill();
    ctx.font = `bold ${6.5*S}px Arial, Helvetica, sans-serif`; ctx.fillStyle = '#000'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText('Red dot = Sold', 67.5*S, (ny+0.3)*S); }
  const md = chart.models;
  if(md && md.show && md.rows.length)
    table(TBL_X[0], yNext + 2, M_COLW, md.title, ['Model','Address','Lot Number'], md.rows.slice(0, MAX_MODELS).map(r=>[r[0], r[1], r[2] ? 'LOT: '+r[2] : '']));
}

/* draw the whole map for a saved state onto R's canvas */
function paint(R, state){
  R.ctx.drawImage(R.im, 0, 0, R.W, R.H);
  R.img = R.ctx.getImageData(0, 0, R.W, R.H);
  R.orig = R.cfg.green ? new Uint8ClampedArray(R.img.data) : null;   // the plan's own colours, for "Make lot green"
  R.dark = new Uint8Array(R.W*R.H); markDark(R, 0, 0, R.W-1, R.H-1);
  for(const f of state.fills || []) fill(R, f.x*R.sc, f.y*R.sc, f.m);
  const sold = new Set((state.sold || []).map(lotKey));
  for(const lot of Object.keys(R.cfg.lots)) setSold(R, lot, sold.has(lotKey(lot)));
  drawChart(R, state.chart);
}
function stateOf(p){
  const lm = p && p.lotMap; if(!lm || !MAPS[lm.map]) return null;
  return { map: lm.map, dev: lm.dev || MAPS[lm.map].dev, page: lm.page || 1, fills: lm.fills || [], sold: lm.sold || [], chart: typeof lm.chart === 'string' ? JSON.parse(lm.chart) : (lm.chart || null) };
}
function fresh(mapId){ const cfg = MAPS[mapId]; return { map: mapId, dev: cfg.dev, page: 1, ...clone(cfg.init || { fills:[], sold:[], chart:null }) }; }

/* trim the white border so the map fills the sheet */
function cropped(R){
  const d = R.ctx.getImageData(0, 0, R.W, R.H).data, W = R.W, H = R.H;
  let x0=W, y0=H, x1=-1, y1=-1;
  for(let y=0; y<H; y+=2){ const row=y*W;
    for(let x=0; x<W; x+=2){ const i=(row+x)*4; if(d[i]<235 || d[i+1]<235 || d[i+2]<235){ if(x<x0)x0=x; if(x>x1)x1=x; if(y<y0)y0=y; if(y>y1)y1=y; } } }
  if(x1 < 0) return R.cv;
  const pad = Math.round(4*R.S);
  x0=Math.max(0,x0-pad); y0=Math.max(0,y0-pad); x1=Math.min(W-1,x1+pad); y1=Math.min(H-1,y1+pad);
  const c = document.createElement('canvas'); c.width = x1-x0+1; c.height = y1-y0+1;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(R.cv, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
  return c;
}
const jpgBytes = c=>new Promise(ok=>c.toBlob(b=>b.arrayBuffer().then(a=>ok(new Uint8Array(a))), 'image/jpeg', 0.92));
function pdfLib(){
  if(window.PDFLib) return Promise.resolve(window.PDFLib);
  return new Promise((ok, no)=>{ const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
    s.onload = ()=>ok(window.PDFLib); s.onerror = ()=>no(new Error('The PDF tool didn\'t load')); document.head.appendChild(s); });
}
function placeOn(page, img, pw, ph){
  const m = 0.25*72, sc = Math.min((pw-2*m)/img.width, (ph-2*m)/img.height), iw = img.width*sc, ih = img.height*sc;
  page.drawImage(img, { x:(pw-iw)/2, y:(ph-ih)/2, width:iw, height:ih });
}

/* redraw the map page inside the packet PDF, upload it and save the map on the packet */
async function rebuild(p, state, opt){
  const { db, storage, by } = opt;
  const cfg = MAPS[state.map];
  const R = await makeR(cfg); paint(R, state);
  const L = await pdfLib(), jpg = await jpgBytes(cropped(R));
  const doc = await L.PDFDocument.load(await fetch(p.fileUrl).then(r=>{ if(!r.ok) throw new Error('The packet PDF didn\'t load'); return r.arrayBuffer(); }));
  const n = doc.getPageCount(), idx = Math.min(Math.max(1, state.page || 1), n) - 1;
  const { width, height } = doc.getPage(idx).getSize();
  const img = await doc.embedJpg(jpg);
  doc.removePage(idx);
  placeOn(doc.insertPage(idx, [width, height]), img, width, height);
  const ref = storage.ref().child(`sales-packets/${p.id}/${p.fileName || 'packet.pdf'}`);
  await ref.put(new Blob([await doc.save()], { type:'application/pdf' }), { contentType:'application/pdf', cacheControl:'no-cache' });  // no-cache: browsers check for the redrawn map
  const url = await ref.getDownloadURL(), now = new Date().toISOString();
  const lotMap = { map: state.map, dev: state.dev, page: idx + 1, fills: state.fills, sold: state.sold.map(String), chart: state.chart ? JSON.stringify(state.chart) : null, builtAt: now, by: by || '' };
  await db.collection('sales-packets').doc(p.id).update({ fileUrl: url, uploadedAt: now, lotMap });
  return lotMap;
}

/* a selection sheet was signed: mark that lot sold on every packet map of the development (runs in the background) */
async function markSold(dev, lot, by){
  dev = String(dev || '').toUpperCase(); const k = lotKey(lot);
  if(!dev || !k || !window.firebase) return 0;
  const db = firebase.firestore(), storage = firebase.storage();
  const snap = await db.collection('sales-packets').where('lotMap.dev', '==', dev).get();
  let n = 0;
  for(const d of snap.docs){
    const p = { id: d.id, ...d.data() }, st = stateOf(p); if(!st) continue;
    const lots = Object.keys(MAPS[st.map].lots);
    if(!lots.some(l=>lotKey(l) === k) || st.sold.some(l=>lotKey(l) === k)) continue;
    st.sold = st.sold.concat(String(lot));
    await rebuild(p, st, { db, storage, by });
    n++;
  }
  return n;
}

/* ---------- the editor (Sales Packets app) ---------- */
const CSS = `
#lmEd{position:fixed;inset:0;z-index:2147483000;background:#e9ebe7;display:flex;flex-direction:column;font:14px/1.4 -apple-system,"Segoe UI","Helvetica Neue",Arial,sans-serif;color:#33363a}
#lmEd header{background:#fff;border-bottom:1px solid #d4d2c8;padding:10px 14px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#lmEd h2{font-size:16px;margin:0 12px 0 0;color:#4B4F54}
#lmEd .g{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
#lmEd .sep{width:1px;height:26px;background:#d4d2c8;margin:0 4px}
#lmEd button,#lmEd select{font:inherit;font-size:13px;border:1px solid #d4d2c8;background:#fff;border-radius:3px;padding:6px 11px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;color:#33363a}
#lmEd [hidden]{display:none!important}
#lmEd button:disabled{opacity:.45;cursor:default}
#lmEd button.mode[aria-pressed="true"]{border-color:#4B4F54;box-shadow:inset 0 0 0 1px #4B4F54;background:#f5f4ef}
#lmEd button.pri{background:#4B4F54;border-color:#4B4F54;color:#fff;font-weight:600}
#lmEd .sw{width:14px;height:14px;border-radius:3px;border:1px solid rgba(0,0,0,.35)}
#lmEd .sw.dot{border-radius:50%}
#lmEd .st{padding:6px 14px;font-size:13px;color:#6b6f72;background:#fff;border-bottom:1px solid #d4d2c8;min-height:31px}
#lmEd .st.warn{color:#b3452f}
#lmEd main{flex:1;display:flex;min-height:0;position:relative}
#lmEd .wrap{flex:1;min-width:0;overflow:auto;position:relative}
#lmEd canvas{display:block;margin:8px auto;cursor:crosshair;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.12)}
#lmEd aside{width:380px;background:#fff;border-left:1px solid #d4d2c8;overflow:auto;padding:12px 14px}
#lmEd aside[hidden]{display:none}
#lmEd aside h3{font-size:13px;margin:16px 0 6px}
#lmEd aside table{width:100%;border-collapse:collapse}
#lmEd aside th{font-size:11px;color:#6b6f72;text-align:left;font-weight:600;padding:2px 3px}
#lmEd aside td{padding:2px 3px}
#lmEd aside input[type=text]{width:100%;font:inherit;font-size:13px;padding:4px 6px;border:1px solid #d4d2c8;border-radius:3px}
#lmEd aside input.bad{border-color:#c98a2b;background:#fff7ed}
#lmEd aside .x{padding:2px 7px;border:none;color:#6b6f72;background:none}
#lmEd .ra{display:flex;gap:6px;margin-top:6px;flex-wrap:wrap}
#lmEd .hint{font-size:12px;color:#6b6f72;margin:6px 0}
#lmEd .sold{font-size:12px;color:#6b6f72;margin-top:4px}
#lmEd .busy{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#6b6f72;background:rgba(233,235,231,.7)}
@media (max-width:760px){ #lmEd .sep{display:none} #lmEd header{padding:8px 10px;gap:6px} #lmEd aside{box-sizing:border-box;position:absolute;right:0;top:0;bottom:0;width:min(380px,100%);box-shadow:-4px 0 20px rgba(0,0,0,.15)} }
`;
function edit(p, opt){
  if(!document.getElementById('lmCss')){ const s = document.createElement('style'); s.id = 'lmCss'; s.textContent = CSS; document.head.appendChild(s); }
  const start = stateOf(p) || fresh(opt.mapId || 'cliffs');
  let st = clone(start), saved = JSON.stringify(st), undo = [], mode = 'yellow', zoom = 1, fitZ = 1, R = null, busy = false;
  const cfg = MAPS[st.map];
  const el = document.createElement('div'); el.id = 'lmEd';
  el.innerHTML = `<header>
    <h2>${esc(cfg.name)} lot map</h2>
    <div class="g" role="group" aria-label="Click tool">
      <button class="mode" data-mode="yellow" aria-pressed="true"><span class="sw" style="background:#ffff00"></span>Make lot yellow</button>
      <button class="mode" data-mode="green" aria-pressed="false"><span class="sw" style="background:rgb(${(cfg.green || COLORS.green).join()})"></span>Make lot green</button>
      <button class="mode" data-mode="red" aria-pressed="false"><span class="sw dot" style="background:#e11e1e"></span>Mark sold</button>
      <button class="mode" data-mode="white" aria-pressed="false"><span class="sw dot" style="background:#fff"></span>Unmark sold</button>
    </div><span class="sep"></span>
    <div class="g"><button data-a="undo" disabled>Undo</button><button data-a="chart" ${cfg.chart ? "" : "hidden"}>Edit chart</button><button data-a="signed" ${st.dev ? '' : 'hidden'} title="Mark every lot whose selection sheet is signed">Mark signed homes sold</button>
      <button data-a="out" aria-label="Zoom out">−</button><button data-a="fit">Fit</button><button data-a="in" aria-label="Zoom in">+</button></div>
    <span class="sep"></span>
    <div class="g"><select data-a="size" aria-label="Page size for the map download">
      <option value="11x8.5">Letter 8.5×11</option><option value="17x11" selected>Tabloid 11×17</option><option value="24x18">18×24</option><option value="36x24">24×36</option><option value="48x36">36×48</option></select>
      <button data-a="pdf">Download the map</button></div>
    <span class="sep"></span>
    <div class="g"><button data-a="close">Close</button><button class="pri" data-a="save" disabled>Save to the packet</button></div>
  </header>
  <div class="st">Pick a tool, then click a lot (to recolor it) or a number circle (to mark it sold). Signed selection sheets mark their lot sold by themselves.</div>
  <main><div class="wrap"><canvas></canvas><div class="busy">Loading the map…</div></div>
  <aside hidden><h3 style="margin-top:4px">Parcel chart</h3>
    <p class="hint">Type in the boxes and the chart on the map updates. An orange box means the acres and sq. ft. don't agree (1 acre = 43,560 sq. ft.).</p>
    <div class="tb"></div>
    <label style="display:flex;gap:6px;align-items:center;margin-top:14px;font-size:13px"><input type="checkbox" class="note"> Show "Red dot = Sold" under the chart</label></aside></main>`;
  document.body.appendChild(el);
  document.documentElement.style.overflow = 'hidden';
  const $ = s=>el.querySelector(s), cv = $('canvas'), wrap = $('.wrap'), stEl = $('.st'), aside = $('aside');
  const say = (m, warn)=>{ stEl.textContent = m; stEl.className = 'st' + (warn ? ' warn' : ''); };
  const showBusy = m=>{ let b = $('.busy'); if(m){ if(!b){ b = document.createElement('div'); b.className = 'busy'; wrap.appendChild(b); } b.textContent = m; } else if(b) b.remove(); };
  const dirty = ()=>JSON.stringify(st) !== saved;
  const buttons = ()=>{ $('[data-a=undo]').disabled = !undo.length || busy; const s = $('[data-a=save]'); s.disabled = busy || (!dirty() && !!p.lotMap); s.textContent = busy ? 'Saving…' : (dirty() || !p.lotMap ? 'Save to the packet' : 'Saved'); };
  const applyZoom = ()=>{ cv.style.width = Math.round(R.W*zoom)+'px'; cv.style.height = Math.round(R.H*zoom)+'px'; };
  const computeFit = ()=>{ fitZ = Math.min((wrap.clientWidth-16)/R.W, (wrap.clientHeight-16)/R.H); };
  const redraw = ()=>{ paint(R, st); };
  const push = ()=>{ undo.push(JSON.stringify(st)); };

  function mismatch(row){ const a = parseFloat(row[1]), f = parseFloat(String(row[2]).replace(/,/g,''));
    return isFinite(a) && isFinite(f) && f > 0 && Math.abs(a - f/43560) > 0.015; }
  function panel(){
    const ch = st.chart; if(!ch){ $('.tb').innerHTML = '<p class="hint">This map has no chart.</p>'; return; }
    const md = ch.models || (ch.models = { show:false, title:'AVAILABLE MODEL HOMES', rows:[] });
    $('.tb').innerHTML = ch.tables.map((t, ti)=>`
      <h3>${ti===0 ? 'Left' : 'Right'} table <span style="font-weight:400;color:#6b6f72;font-size:12px">${t.rows.length} rows</span></h3>
      <input type="text" data-t="${ti}" data-title value="${esc(t.title)}" aria-label="Table title">
      <table><thead><tr><th>Lot</th><th>Acres</th><th>Sq. ft.</th><th></th></tr></thead><tbody>
      ${t.rows.map((r, ri)=>`<tr>${[0,1,2].map(c=>`<td><input type="text" data-t="${ti}" data-r="${ri}" data-c="${c}" value="${esc(r[c])}" class="${c>0 && mismatch(r) ? 'bad' : ''}"></td>`).join('')}
        <td><button class="x" data-del="${ti}:${ri}" aria-label="Remove row">✕</button></td></tr>`).join('')}</tbody></table>
      <div class="ra"><button data-add="${ti}" ${t.rows.length>=MAX_ROWS ? 'disabled' : ''}>+ Add row</button><button data-sort="${ti}">Sort by lot</button><button data-calc="${ti}">Fill acres from sq. ft.</button></div>`).join('') + `
      <h3>Model homes table</h3>
      <label style="display:flex;gap:6px;align-items:center;font-size:13px"><input type="checkbox" data-mshow ${md.show ? 'checked' : ''}> Show on map</label>
      <input type="text" data-mtitle value="${esc(md.title)}" aria-label="Model table title" style="margin-top:6px">
      <table><thead><tr><th>Model</th><th>Address</th><th>Lot</th><th></th></tr></thead><tbody>
      ${md.rows.map((r, ri)=>`<tr>${[0,1,2].map(c=>`<td><input type="text" data-mr="${ri}" data-mc="${c}" value="${esc(r[c])}"></td>`).join('')}<td><button class="x" data-mdel="${ri}" aria-label="Remove row">✕</button></td></tr>`).join('')}</tbody></table>
      <div class="ra"><button data-madd ${md.rows.length>=MAX_MODELS ? 'disabled' : ''}>+ Add model</button></div>
      <p class="sold">Sold lots: ${st.sold.length ? st.sold.slice().sort((a,b)=>parseFloat(a)-parseFloat(b)).join(', ') : 'none'}</p>`;
    $('.note').checked = !!ch.note;
  }
  // chart typing: redraw only the chart (the map under it doesn't change)
  let chartPushed = false;
  const chartChanged = ()=>{ if(!chartPushed){ push(); chartPushed = true; setTimeout(()=>{ chartPushed = false; }, 1500); } drawChart(R, st.chart); buttons(); };
  $('.tb').addEventListener('input', e=>{
    const t = e.target, ch = st.chart; if(!ch) return;
    if('mtitle' in t.dataset){ ch.models.title = t.value; return chartChanged(); }
    if('mshow' in t.dataset){ ch.models.show = t.checked; return chartChanged(); }
    if(t.dataset.mr !== undefined){ ch.models.rows[+t.dataset.mr][+t.dataset.mc] = t.value.trim(); return chartChanged(); }
    if(!t.dataset.t) return;
    const tb = ch.tables[+t.dataset.t];
    if('title' in t.dataset) tb.title = t.value;
    else { const row = tb.rows[+t.dataset.r]; row[+t.dataset.c] = t.value.trim();
      t.closest('tr').querySelectorAll('input').forEach((inp, c)=>{ if(c>0) inp.classList.toggle('bad', mismatch(row)); }); }
    chartChanged();
  });
  $('.tb').addEventListener('click', e=>{
    const b = e.target.closest('button'); if(!b) return; const ch = st.chart; push();
    if(b.dataset.mdel !== undefined) ch.models.rows.splice(+b.dataset.mdel, 1);
    else if('madd' in b.dataset) ch.models.rows.push(['','','']);
    else if(b.dataset.del){ const [ti, ri] = b.dataset.del.split(':').map(Number); ch.tables[ti].rows.splice(ri, 1); }
    else if(b.dataset.add) ch.tables[+b.dataset.add].rows.push(['','','']);
    else if(b.dataset.sort) ch.tables[+b.dataset.sort].rows.sort((a,c)=>(parseFloat(a[0])||0)-(parseFloat(c[0])||0));
    else if(b.dataset.calc) ch.tables[+b.dataset.calc].rows.forEach(r=>{ const f = parseFloat(String(r[2]).replace(/,/g,'')); if(isFinite(f) && f>0) r[1] = (f/43560).toFixed(2); });
    else { undo.pop(); return; }
    panel(); drawChart(R, st.chart); buttons();
  });
  $('.note').addEventListener('change', e=>{ push(); st.chart.note = e.target.checked; drawChart(R, st.chart); buttons(); });

  el.querySelectorAll('.mode').forEach(b=>b.onclick = ()=>{ mode = b.dataset.mode; el.querySelectorAll('.mode').forEach(x=>x.setAttribute('aria-pressed', String(x===b))); });
  cv.addEventListener('click', e=>{
    if(!R || busy) return;
    const r = cv.getBoundingClientRect();
    const px = (e.clientX - r.left) * R.W / r.width, py = (e.clientY - r.top) * R.H / r.height;
    if(cfg.chart && px >= AREA.x*R.S && px <= (AREA.x+AREA.w)*R.S && py >= AREA.y*R.S && py <= (AREA.y+AREA.h)*R.S){
      if(aside.hidden) $('[data-a=chart]').click(); say('Change the chart in the panel on the right.'); return; }
    const bx = px / R.sc, by = py / R.sc;
    if(CIRCLE[mode]){
      // a known lot circle: the lot goes on (or off) the sold list
      let best = null, bd = 60;
      for(const [lot, c] of Object.entries(cfg.lots)){ const dd = Math.hypot(c[0]-bx, c[1]-by); if(dd < bd){ bd = dd; best = lot; } }
      if(best){
        const on = st.sold.some(l=>lotKey(l) === lotKey(best));
        if(mode === 'red' && on) return say('Lot ' + best + ' is already marked sold.');
        if(mode === 'white' && !on) return say('Lot ' + best + ' isn\'t marked sold.', true);
        push();
        st.sold = mode === 'red' ? st.sold.concat(best) : st.sold.filter(l=>lotKey(l) !== lotKey(best));
        setSold(R, best, mode === 'red');
        say((mode === 'red' ? 'Lot ' + best + ' marked sold.' : 'Sold mark taken off lot ' + best + '.') + ' Press "Save to the packet" to keep it.');
        panel(); buttons(); return;
      }
    }
    const res = fill(R, px, py, mode);
    if(!res.ok) return say(res.msg, true);
    push(); st.fills.push({ m: mode, x: Math.round(bx), y: Math.round(by) });
    say({ yellow:'Lot turned yellow.', green:'Lot turned green.', red:'Marked sold.', white:'Sold mark removed.' }[mode] + ' Press "Save to the packet" to keep it.');
    buttons();
  });
  const close = ()=>{ el.remove(); document.documentElement.style.overflow = ''; };
  el.querySelector('header').addEventListener('click', async e=>{
    const a = e.target.closest('[data-a]') && e.target.closest('[data-a]').dataset.a; if(!a || !R) return;
    if(a === 'undo' && undo.length){ st = JSON.parse(undo.pop()); showBusy('Undoing…'); await new Promise(r=>setTimeout(r, 20)); redraw(); showBusy(''); panel(); say('Undone.'); buttons(); }
    else if(a === 'signed'){
      try{
        const snap = await opt.db.collection('jobs').where('community', '==', st.dev).get();
        const have = new Set(st.sold.map(lotKey)), add = [];
        snap.docs.forEach(d=>{ const j = d.data(); if(!j.selectionSheet) return;
          const lot = Object.keys(cfg.lots).find(l=>lotKey(l) === lotKey(j.lot)); if(lot && !have.has(lotKey(lot))){ have.add(lotKey(lot)); add.push(lot); } });
        if(!add.length) return say('Every signed home is already marked sold.');
        push(); st.sold = st.sold.concat(add); add.forEach(l=>setSold(R, l, true)); panel(); buttons();
        say('Marked sold: lot ' + add.join(', ') + '. Press "Save to the packet" to keep it.');
      } catch(err){ console.error(err); say('Couldn\'t read the homes: ' + err.message, true); }
    }
    else if(a === 'chart'){ aside.hidden = !aside.hidden; computeFit(); zoom = fitZ; applyZoom(); }
    else if(a === 'in'){ zoom = Math.min(zoom*1.4, 1.5); applyZoom(); }
    else if(a === 'out'){ zoom = Math.max(zoom/1.4, fitZ*0.6); applyZoom(); }
    else if(a === 'fit'){ computeFit(); zoom = fitZ; applyZoom(); }
    else if(a === 'close'){ if(dirty() && !confirm('Close without saving these map changes?')) return; close(); }
    else if(a === 'pdf'){
      say('Building the PDF… this can take a few seconds.');
      try{
        const [pw, ph] = $('[data-a=size]').value.split('x').map(n=>Number(n)*72);
        const L = await pdfLib(), doc = await L.PDFDocument.create(), img = await doc.embedJpg(await jpgBytes(cropped(R)));
        placeOn(doc.addPage([pw, ph]), img, pw, ph);
        const url = URL.createObjectURL(new Blob([await doc.save()], { type:'application/pdf' }));
        const aEl = document.createElement('a'); aEl.href = url; aEl.download = `${cfg.name} Lot Map ${pw/72}x${ph/72}.pdf`; document.body.appendChild(aEl); aEl.click(); aEl.remove();
        setTimeout(()=>URL.revokeObjectURL(url), 60000); say('Downloaded.');
      } catch(err){ console.error(err); say('The PDF couldn\'t be made: ' + err.message, true); }
    }
    else if(a === 'save'){
      if(!p.fileUrl) return say('This packet has no PDF yet. Upload the packet first.', true);
      const pg = p.lotMap ? (p.lotMap.page || 1) : Number(prompt('Which page of the packet is the lot map? (The map will be drawn on that page.)', '1'));
      if(!pg || pg < 1) return;
      st.page = pg; busy = true; buttons(); showBusy('Saving the map into the packet…');
      try{
        const lm = await rebuild(p, st, opt);
        p.lotMap = lm; saved = JSON.stringify(st);
        say('Saved. The sales packet now shows this map on page ' + lm.page + '.');
        if(opt.onSaved) opt.onSaved(lm);
      } catch(err){ console.error(err); say('Saving didn\'t go through: ' + err.message + '. Try again in a moment.', true); }
      busy = false; showBusy(''); buttons();
    }
  });
  window.addEventListener('beforeunload', e=>{ if(document.getElementById('lmEd') && dirty()){ e.preventDefault(); e.returnValue = ''; } });

  (async ()=>{
    try{
      R = await makeR(cfg, cv); redraw();
      showBusy(''); computeFit(); zoom = fitZ; applyZoom(); panel(); buttons();
      if(!p.lotMap) say('This is the map as it was in the map editor. Check it over, then press "Save to the packet" to put it in the packet.');
    } catch(err){ showBusy(''); say(err.message, true); }
  })();
  return { close };
}

window.LotMap = { MAPS, edit, rebuild, markSold, stateOf, fresh, _test: { makeR, paint, circleAt } };
})();
