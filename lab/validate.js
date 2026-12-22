/* ============================================================
 * lab/validate.js — validador de planos de corte.
 *
 * Um número bonito só vale se o plano for executável. Confere:
 *   1. cada peça dentro da chapa e na MEDIDA pedida;
 *   2. vizinhas nunca a menos de `kerf` (a serra come esse material);
 *   3. layout cortável por guilhotina, já contando o kerf de cada corte;
 *   4. nada some nem duplica: posicionadas + de fora = pedidas;
 *   5. veio respeitado, com o veio de CADA chapa;
 *   6. nº de chapas dentro do estoque de cada tamanho.
 * As peças do caso precisam ter nomes únicos (um por linha).
 * ============================================================ */
'use strict';

const EPS = 1e-3;
const grainOf = v => (v == null ? 'v' : v);

// Qualquer corte válido serve: subconjunto de layout guilhotinável também é.
function guillotinable(rects, kerf) {
  if (rects.length <= 1) return true;
  for (const [axis, dim] of [['x', 'w'], ['y', 'h']]) {
    const s = rects.slice().sort((a, b) => a[axis] - b[axis]);
    let end = s[0][axis] + s[0][dim];
    for (let i = 1; i < s.length; i++) {
      if (s[i][axis] >= end + kerf - EPS) return guillotinable(s.slice(0, i), kerf) && guillotinable(s.slice(i), kerf);
      end = Math.max(end, s[i][axis] + s[i][dim]);
    }
  }
  return false;
}

function validate(cs, result) {
  const errs = [], used = {}, kerf = cs.kerf || 0;
  const same = (a, b) => Math.abs(a - b) < EPS;
  result.sheets.forEach((s, si) => {
    const err = m => errs.push(`chapa ${si + 1}: ${m}`);
    const rows = cs.stock.filter(r => r.material === s.material && r.width === s.W && r.length === s.H && grainOf(r.grain) === s.grain);
    const key = [s.material, s.W, s.H, s.grain].join('|');
    used[key] = (used[key] || 0) + 1;
    if (used[key] > rows.reduce((a, r) => a + r.qty, 0)) err(`estoque estourado (${key})`);
    const rects = s.placements.map(p => ({ x: p.x, y: p.y, w: p.realW, h: p.realH, name: p.name }));
    rects.forEach((r, i) => {
      if (r.x < -EPS || r.y < -EPS || r.x + r.w > s.W + EPS || r.y + r.h > s.H + EPS) err(`${r.name} sai da chapa`);
      for (let j = i + 1; j < rects.length; j++) {
        const q = rects[j];
        if (r.x < q.x + q.w + kerf - EPS && q.x < r.x + r.w + kerf - EPS &&
            r.y < q.y + q.h + kerf - EPS && q.y < r.y + r.h + kerf - EPS) err(`${r.name} e ${q.name} a menos do kerf`);
      }
      const p = cs.panels.find(x => x.name === r.name);
      if (!p || p.material !== s.material) { err(`${r.name} não é deste material`); return; }
      const straight = same(r.w, p.width) && same(r.h, p.length), turned = same(r.w, p.length) && same(r.h, p.width);
      if (!straight && !turned) err(`${r.name} saiu ${r.w}×${r.h}, pedida ${p.width}×${p.length}`);
      // chapa e peça com o MESMO veio → peça como cadastrada; veios cruzados → girada
      else if (p.grain && s.grain && !(p.grain === s.grain ? straight : turned)) err(`${r.name} contra o veio`);
    });
    if (!guillotinable(rects, kerf)) err('layout não é cortável por guilhotina');
  });
  cs.panels.forEach(p => {
    const n = result.sheets.reduce((a, s) => a + s.placements.filter(q => q.name === p.name).length, 0) +
      result.unplaced.filter(q => q.name === p.name).length;
    if (n !== p.qty) errs.push(`peça ${p.name}: pedidas ${p.qty}, no plano ${n}`);
  });
  return { ok: !errs.length, errs };
}

function metrics(result) {
  const fills = result.sheets.map(s => s.placements.reduce((a, p) => a + p.realW * p.realH, 0) / (s.W * s.H)).sort((a, b) => b - a);
  return { sheets: fills.length, unplaced: result.unplaced.length, fills, fillStr: fills.map(f => (f * 100).toFixed(1)).join(' / ') };
}

module.exports = { validate, metrics };
