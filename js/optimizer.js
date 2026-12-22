/* ============================================================
 * optimizer.js — Plano de corte por aproveitamento (seccionadora).
 *
 * Corte guilhotinado bidimensional. A busca (createSearch) monta planos
 * com três empacotadores — tiras por knapsack (packStrips), faixas
 * (packShelf) e encaixe guloso BSSF (packOnce/packMaxFill) — e depois
 * desmonta e remonta partes do melhor plano enquanto houver tempo.
 *
 * Critério de escolha (better): menos peças fora, menos chapas e, daí em
 * diante, conforme a prioridade do usuário (aproveitamento x execução).
 *
 * Eixos da chapa: x = Largura (W), y = Comprimento (H).
 * ============================================================ */
(function (global) {
  'use strict';

  const EPS = 0.05;

  // Teto de chapas por grupo de material (= qty do estoque). Sem limite → Infinity.
  const sheetCap = o => (o && o.maxSheets != null && o.maxSheets > 0) ? o.maxSheets : Infinity;

  // Agrega linhas de estoque por DIMENSÃO (largura×comprimento), somando as
  // quantidades. Devolve os tamanhos do MENOR para o maior — chapas menores são
  // sobras de outros cortes e devem ser usadas antes de gastar uma chapa nova.
  function aggregateSizes(rows) {
    const by = {};
    (rows || []).forEach(s => {
      const W = s.width, H = s.length;
      if (!(W > 0 && H > 0)) return;
      const k = W + 'x' + H + '|' + (s.grain == null ? 'v' : s.grain); // veio diferente = chapa diferente
      if (!by[k]) by[k] = { W, H, qty: 0, grain: s.grain == null ? 'v' : s.grain, name: (s.name || '').trim() };
      by[k].qty += (s.qty > 0 ? s.qty : 0);
      if (!by[k].name && (s.name || '').trim()) by[k].name = (s.name || '').trim();
    });
    const arr = Object.values(by).filter(z => z.qty > 0);
    arr.sort((a, b) => (a.W * a.H) - (b.W * b.H)); // menores primeiro
    arr.forEach((z, i) => { z.id = i; });
    return arr;
  }
  // Roda um empacotador de 1 tamanho em CASCATA pelos tamanhos do grupo (menor
  // primeiro); o que não couber cai no próximo tamanho. runOnSize(items,W,H)
  // devolve { sheets, unplaced } respeitando o.maxSheets (definido aqui por tamanho).
  function runCascade(items, sizes, o, runOnSize) {
    let remaining = items;
    const sheets = [];
    for (const sz of sizes) {
      if (!remaining.length) break;
      if (!(sz.qty > 0)) continue;
      o.maxSheets = sz.qty;
      remaining.forEach(it => { it.__sg = sz.grain; }); // veio da chapa deste tamanho
      const res = runOnSize(remaining, sz.W, sz.H);
      for (const s of res.sheets) {
        s.stockName = sz.name || ''; // nome do estoque de origem
        s.grain = sz.grain; s.size = sz.id;
        sheets.push(s);
      }
      remaining = res.unplaced;
    }
    return { sheets, unplaced: remaining };
  }

  function expand(panels) {
    const items = [];
    panels.forEach(p => {
      for (let i = 0; i < p.qty; i++) {
        items.push({ w: p.width, h: p.length, material: p.material, name: p.name, grain: p.grain, bands: p.bands || {} });
      }
    });
    return items;
  }

  // Área real das peças de uma chapa (medida da peça, não do "slot").
  const sheetArea = s => s.placements.reduce((a, p) => a + (p.realW || p.w) * (p.realH || p.h), 0);

  function newSheet(material, W, H, index) {
    return { material, index, W, H, placements: [], free: [{ x: 0, y: 0, w: W, h: H }] };
  }

  // Acha o retângulo livre para a peça.
  //  mode 'bssf' = Best Short Side Fit (menor sobra do lado curto) — heurística principal
  //  mode 'tl'   = Top-Left (empurra a peça para o canto, formando um bloco compacto)
  function findFit(sheet, pw, ph, allowRotate, mode) {
    let best = null;
    const consider = (i, rotated, fw, fh) => {
      const r = sheet.free[i];
      let key1, key2;
      if (mode === 'tl') { key1 = r.y; key2 = r.x; }
      else if (mode === 'baf') { key1 = r.w * r.h - fw * fh; key2 = Math.min(r.w - fw, r.h - fh); }
      else { // BSSF: menor lado-curto restante; desempate pelo lado-longo
        key1 = Math.min(r.w - fw, r.h - fh);
        key2 = Math.max(r.w - fw, r.h - fh);
      }
      if (!best || key1 < best.key1 - 1e-6 || (Math.abs(key1 - best.key1) <= 1e-6 && key2 < best.key2)) {
        best = { rectIdx: i, rotated, key1, key2 };
      }
    };
    for (let i = 0; i < sheet.free.length; i++) {
      const r = sheet.free[i];
      if (pw <= r.w + 1e-6 && ph <= r.h + 1e-6) consider(i, false, pw, ph);
      if (allowRotate && ph <= r.w + 1e-6 && pw <= r.h + 1e-6) consider(i, true, ph, pw);
    }
    return best;
  }

  function splitRect(sheet, rectIdx, pw, ph, kerf, splitPref) {
    const r = sheet.free[rectIdx];
    sheet.free.splice(rectIdx, 1);
    const usedW = pw + kerf, usedH = ph + kerf;
    const remRight = r.w - usedW, remBottom = r.h - usedH;
    const rects = [];
    if (remRight > EPS && remBottom > EPS) {
      const horizBig = Math.max(r.w * remBottom, remRight * usedH);
      const vertBig = Math.max(remRight * r.h, usedW * remBottom);
      let cutVertical;
      if (splitPref === 'tall') cutVertical = true;        // sempre corte vertical (tira de altura cheia)
      else if (splitPref === 'wide') cutVertical = false;  // sempre corte horizontal (tira de largura cheia)
      else if (splitPref === 'maxrect') cutVertical = vertBig >= horizBig;
      else cutVertical = remRight >= remBottom;
      if (cutVertical) {
        // Corte vertical em r.x+pw (a serra come [r.x+pw, r.x+pw+kerf] na altura
        // toda): a coluna da peça vai só até pw. Usar usedW aqui deixava a peça
        // seguinte encostar na coluna da direita, com vão ZERO — corte impossível.
        rects.push({ x: r.x + usedW, y: r.y, w: remRight, h: r.h });
        rects.push({ x: r.x, y: r.y + usedH, w: pw, h: remBottom });
      } else {
        // Idem no corte horizontal: a faixa da peça tem altura ph, não usedH.
        rects.push({ x: r.x, y: r.y + usedH, w: r.w, h: remBottom });
        rects.push({ x: r.x + usedW, y: r.y, w: remRight, h: ph });
      }
    } else if (remRight > EPS) {
      rects.push({ x: r.x + usedW, y: r.y, w: remRight, h: r.h });
    } else if (remBottom > EPS) {
      rects.push({ x: r.x, y: r.y + usedH, w: r.w, h: remBottom });
    }
    rects.forEach(rc => { if (rc.w > EPS && rc.h > EPS) sheet.free.push(rc); });
  }

  // Funde retângulos livres adjacentes que compartilham uma aresta inteira,
  // para que a sobra contígua seja medida como um único retalho grande.
  function mergeFree(free) {
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < free.length && !merged; i++) {
        for (let j = i + 1; j < free.length; j++) {
          const a = free[i], b = free[j];
          // mesma coluna (x,w) e empilhados em y
          if (Math.abs(a.x - b.x) < EPS && Math.abs(a.w - b.w) < EPS &&
              (Math.abs(a.y + a.h - b.y) < EPS || Math.abs(b.y + b.h - a.y) < EPS)) {
            const y = Math.min(a.y, b.y);
            free.splice(j, 1); free.splice(i, 1); free.push({ x: a.x, y, w: a.w, h: a.h + b.h }); merged = true; break;
          }
          // mesma linha (y,h) e lado a lado em x
          if (Math.abs(a.y - b.y) < EPS && Math.abs(a.h - b.h) < EPS &&
              (Math.abs(a.x + a.w - b.x) < EPS || Math.abs(b.x + b.w - a.x) < EPS)) {
            const x = Math.min(a.x, b.x);
            free.splice(j, 1); free.splice(i, 1); free.push({ x, y: a.y, w: a.w + b.w, h: a.h }); merged = true; break;
          }
        }
      }
    }
  }

  // Linhas de corte possíveis nas bordas das peças (início e fim de cada tira do
  // eixo), dentro de (from, to), com as peças de cada lado.
  function cutLines(items, axis, from, to) {
    const dim = axis === 'x' ? 'w' : 'h';
    const strips = splitStrips(items, axis, 0), out = [];
    const flat = [].concat(...strips);
    let count = 0;
    const add = at => {
      if (at <= from + EPS || at >= to - EPS) return;
      if (out.length && Math.abs(out[out.length - 1].at - at) < 1e-6) return;
      out.push({ at, before: flat.slice(0, count), after: flat.slice(count) });
    };
    strips.forEach(st => {
      add(st[0][axis]);
      count += st.length;
      add(st.reduce((m, p) => Math.max(m, p[axis] + p[dim]), 0));
    });
    return out;
  }

  // Decomposição guilhotinada das SOBRAS que MAXIMIZA O MAIOR retalho único.
  // Em vez de descascar a maior área vazia (guloso, fragmenta), faz uma busca
  // recursiva por todos os cortes de lado-a-lado e escolhe a sequência que
  // deixa o MAIOR pedaço inteiro. Desempate em ordem de prioridade:
  //   1. Maior retalho único (maxA) — prioridade principal
  //   2. Menor número de fragmentos (count) — sobras mais inteiras
  //   3. Maior área total reaproveitável (total)
  // Memoiza por região+peças.
  function guillotineOffcuts(sheet) {
    if (!sheet.placements.length) return [{ x: 0, y: 0, w: sheet.W, h: sheet.H }];
    const placements = sheet.placements;
    // Muitas peças numa região → busca completa fica cara: cai no guloso.
    if (placements.length > 20) return guillotineOffcutsGreedy(sheet);
    const memo = new Map();
    function best(x, y, w, h, items) {
      if (w <= EPS || h <= EPS) return { rects: [], count: 0, maxA: 0, total: 0 };
      if (!items.length) { const a = w * h; return { rects: [{ x, y, w, h }], count: 1, maxA: a, total: a }; }
      const key = x.toFixed(1) + '|' + y.toFixed(1) + '|' + w.toFixed(1) + '|' + h.toFixed(1) + '|' + items.map(p => p.x.toFixed(0) + ',' + p.y.toFixed(0)).sort().join(';');
      const hit = memo.get(key); if (hit) return hit;
      let res = null;
      const consider = (ca, cb) => {
        const ra = best(ca.x, ca.y, ca.w, ca.h, ca.items);
        const rb = best(cb.x, cb.y, cb.w, cb.h, cb.items);
        const count = ra.rects.length + rb.rects.length;
        const maxA = Math.max(ra.maxA, rb.maxA), total = ra.total + rb.total;
        if (!res ||
            maxA > res.maxA + 1e-6 ||
            (Math.abs(maxA - res.maxA) <= 1e-6 && count < res.count) ||
            (Math.abs(maxA - res.maxA) <= 1e-6 && count === res.count && total > res.total + 1e-6)) {
          res = { rects: ra.rects.concat(rb.rects), count, maxA, total };
        }
      };
      cutLines(items, 'x', x, x + w).forEach(c =>
        consider({ x, y, w: c.at - x, h, items: c.before }, { x: c.at, y, w: x + w - c.at, h, items: c.after }));
      cutLines(items, 'y', y, y + h).forEach(c =>
        consider({ x, y, w, h: c.at - y, items: c.before }, { x, y: c.at, w, h: y + h - c.at, items: c.after }));
      if (!res) res = { rects: [], count: 0, maxA: 0, total: 0 }; // peça preenche a região
      memo.set(key, res);
      return res;
    }
    const r = best(0, 0, sheet.W, sheet.H, placements.slice());
    const out = r.rects.filter(rc => rc.w > EPS && rc.h > EPS);
    mergeFree(out);
    return out;
  }

  // Retalhos utilizáveis para POSICIONAR peças novas.
  //
  // guillotineOffcuts* decompõem a sobra pela GEOMETRIA pura: os retângulos
  // nascem encostados nas peças (x = p.x + p.w). Isso serve para EXIBIR a
  // sobra, mas não para encaixar peça nova — toda borda que faz divisa com
  // material ainda vai perder o kerf da serra ao ser separada. Sem descontar,
  // o packer encostava peças umas nas outras (ex.: uma de 36 e uma de 5 em
  // exatos 41 de tira), gerando um corte fisicamente impossível.
  //
  // Só as bordas INTERNAS descontam; borda da chapa já é aresta pronta.
  function usableFree(rects, W, H, k) {
    if (!(k > 0)) return rects;
    const out = [];
    for (const r of rects) {
      const dl = r.x > EPS ? k : 0;
      const dt = r.y > EPS ? k : 0;
      const dr = (r.x + r.w) < W - EPS ? k : 0;
      const db = (r.y + r.h) < H - EPS ? k : 0;
      const w = r.w - dl - dr, h = r.h - dt - db;
      if (w > EPS && h > EPS) out.push({ x: r.x + dl, y: r.y + dt, w, h });
    }
    return out;
  }
  // Atalhos: decompõe e já desconta o kerf das bordas internas.
  function freeGreedy(sheet, o) { return usableFree(guillotineOffcutsGreedy(sheet), sheet.W, sheet.H, o.kerf); }
  function freeExact(sheet, o) { return usableFree(guillotineOffcuts(sheet), sheet.W, sheet.H, o.kerf); }

  // Versão gulosa (rápida) — usada como fallback quando há muitas peças.
  function guillotineOffcutsGreedy(sheet) {
    const out = [];
    function decompose(x, y, w, h, items) {
      if (w <= EPS || h <= EPS) return;
      if (!items.length) { out.push({ x, y, w, h }); return; }
      const cands = [];
      cutLines(items, 'x', x, x + w).forEach(c =>
        cands.push({ a: { x, y, w: c.at - x, h, items: c.before }, b: { x: c.at, y, w: x + w - c.at, h, items: c.after } }));
      cutLines(items, 'y', y, y + h).forEach(c =>
        cands.push({ a: { x, y, w, h: c.at - y, items: c.before }, b: { x, y: c.at, w, h: y + h - c.at, items: c.after } }));
      if (!cands.length) return;
      const emptyArea = c => [c.a, c.b].reduce((s, r) => s + (r.items.length ? 0 : r.w * r.h), 0);
      const biggestEmpty = c => [c.a, c.b].reduce((m, r) => Math.max(m, r.items.length ? 0 : r.w * r.h), 0);
      // Tiebreaker extra: quando nenhum corte produz sub-região vazia, preferir o
      // que deixa MENOS peças no lado menor — tende a gerar menos fragmentos no
      // total ao isolar sub-problemas menores mais rapidamente.
      const minSideCount = c => Math.min(c.a.items.length, c.b.items.length);
      cands.sort((c1, c2) => (emptyArea(c2) - emptyArea(c1)) || (biggestEmpty(c2) - biggestEmpty(c1)) || (minSideCount(c1) - minSideCount(c2)));
      const c = cands[0];
      decompose(c.a.x, c.a.y, c.a.w, c.a.h, c.a.items);
      decompose(c.b.x, c.b.y, c.b.w, c.b.h, c.b.items);
    }
    if (!sheet.placements.length) return [{ x: 0, y: 0, w: sheet.W, h: sheet.H }];
    decompose(0, 0, sheet.W, sheet.H, sheet.placements.slice());
    mergeFree(out);
    return out.filter(r => r.w > EPS && r.h > EPS);
  }

  // Ordenações de peças usadas pelas estratégias de empacotamento.
  const ORDERS = {
    area: (a, b) => (b.w * b.h) - (a.w * a.h),
    maxside: (a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h),
    height: (a, b) => b.h - a.h || b.w - a.w,
    width: (a, b) => b.w - a.w || b.h - a.h,
    perim: (a, b) => (b.w + b.h) - (a.w + a.h),
  };
  const sig = it => it.name + '|' + it.w + '|' + it.h + '|' + (it.grain || '');

  // Agrupamento por tamanho aproximado (tolerância em cm). Peças cujo
  // comprimento E largura diferem por <= tol (mesmo veio) entram no mesmo
  // grupo e passam a usar a MAIOR medida do grupo (o excedente vira trim).
  // Isso nivela faixas/blocos → sobras inteiras maiores.
  const GROUP_TOL = 5;
  // Arredonda CADA dimensão independentemente para o topo do seu "cluster"
  // (valores a <= tol viram o maior). Assim peças de comprimento parecido
  // nivelam (mesma altura de faixa) mesmo tendo larguras diferentes.
  // Mapa valor → topo do seu cluster: valores cuja diferença ao primeiro do
  // cluster é <= tol viram o MAIOR do cluster (nivela medidas próximas).
  function clusterMaxMap(vals, tol) {
    const sorted = Array.from(new Set(vals)).sort((a, b) => a - b);
    const map = {}; let i = 0;
    while (i < sorted.length) {
      let j = i; while (j + 1 < sorted.length && sorted[j + 1] - sorted[i] <= tol) j++;
      const mx = sorted[j]; for (let k = i; k <= j; k++) map[sorted[k]] = mx; i = j + 1;
    }
    return map;
  }
  function annotateGroups(items, tol) {
    const wm = clusterMaxMap(items.map(it => it.w), tol);
    const hm = clusterMaxMap(items.map(it => it.h), tol);
    items.forEach(it => { it.gw = wm[it.w]; it.gh = hm[it.h]; it.gKey = (it.grain || '') + '|' + it.gw + '|' + it.gh; });
  }

  // Veio EFETIVO = combina o veio da PEÇA (it.grain) com o veio da CHAPA (it.__sg):
  //  chapa '' (sem veio)  → gira livre (ignora o veio da peça)
  //  chapa 'v' (padrão, ao longo do comprimento) → veio da peça como está
  //  chapa 'h' (ao longo da largura)             → inverte o veio da peça
  // Retorna { swap, allowRotate }: swap troca largura↔comprimento; allowRotate libera giro.
  function grainOrient(it, o) {
    const sg = it.__sg == null ? 'v' : it.__sg;
    if (sg === '' || !o.considerGrain || !it.grain) return { swap: false, allowRotate: o.allowRotate };
    const eff = sg === 'v' ? it.grain : (it.grain === 'v' ? 'h' : 'v');
    return { swap: eff === 'h', allowRotate: false };
  }

  function packOnce(list, W, H, o, splitPref, fitMode, placeMode, blockMode, gr) {
    let sheetIndex = 0;
    const cap = sheetCap(o);
    const sheets = [];
    const unplaced = [];
    const done = new Array(list.length).fill(false);
    // dims: footprint do "slot" (arredondado se gr) + medida real p/ rótulo
    const dimsOf = it => {
      let sw = gr ? (it.gw || it.w) : it.w, sh = gr ? (it.gh || it.h) : it.h, aw = it.w, ah = it.h;
      const g = grainOrient(it, o);
      if (g.swap) { const t = sw; sw = sh; sh = t; const u = aw; aw = ah; ah = u; }
      return { sw, sh, aw, ah, allowRotate: g.allowRotate };
    };
    for (let idx = 0; idx < list.length; idx++) {
      if (done[idx]) continue;
      const it = list[idx];
      done[idx] = true;
      const d = dimsOf(it);
      const pw = d.sw, ph = d.sh, allowRotate = d.allowRotate;
      let target = null, fit = null;
      if (placeMode === 'best') {
        // best-fit global: melhor encaixe entre TODAS as chapas abertas
        for (const sheet of sheets) {
          const f = findFit(sheet, pw, ph, allowRotate, fitMode);
          if (!f) continue;
          if (!fit || f.key1 < fit.key1 - 1e-6 || (Math.abs(f.key1 - fit.key1) <= 1e-6 && f.key2 < fit.key2)) { target = sheet; fit = f; }
        }
      } else {
        // first-fit: primeira chapa que couber
        for (const sheet of sheets) {
          const f = findFit(sheet, pw, ph, allowRotate, fitMode);
          if (f) { target = sheet; fit = f; break; }
        }
      }
      if (!target) {
        const cabe = (pw <= W + 1e-6 && ph <= H + 1e-6) || (allowRotate && ph <= W + 1e-6 && pw <= H + 1e-6);
        if (!cabe) { unplaced.push(it); continue; }
        if (sheets.length >= cap) { unplaced.push(it); continue; } // estoque esgotado
        target = newSheet(it.__mat, W, H, ++sheetIndex);
        fit = findFit(target, pw, ph, allowRotate, fitMode);
        sheets.push(target);
      }
      const fw = fit.rotated ? ph : pw, fh = fit.rotated ? pw : ph; // slot (footprint)
      const realW = fit.rotated ? d.ah : d.aw, realH = fit.rotated ? d.aw : d.ah;
      const r = target.free[fit.rectIdx];
      if (blockMode) {
        // Bloco: preenche o retângulo com a grade de peças do mesmo grupo
        // (idênticas, ou similares quando gr) usando a célula = maior medida.
        const k = o.kerf;
        const cols = Math.max(1, Math.floor((r.w + k) / (fw + k)));
        const rows = Math.max(1, Math.floor((r.h + k) / (fh + k)));
        const cap = cols * rows;
        const myKey = gr ? it.gKey : sig(it);
        const ids = [idx];
        for (let j = idx + 1; j < list.length && ids.length < cap; j++) {
          if (!done[j] && (gr ? list[j].gKey === myKey : sig(list[j]) === myKey)) ids.push(j);
        }
        const total = Math.min(ids.length, cap);
        let placed = 0;
        for (let rr = 0; rr < rows && placed < total; rr++) {
          for (let cc = 0; cc < cols && placed < total; cc++) {
            const jt = list[ids[placed]];
            const dj = dimsOf(jt);
            const rW = fit.rotated ? dj.ah : dj.aw, rH = fit.rotated ? dj.aw : dj.ah;
            target.placements.push({ x: r.x + cc * (fw + k), y: r.y + rr * (fh + k), w: fw, h: fh, realW: rW, realH: rH, name: jt.name, rotated: fit.rotated, bands: jt.bands, it: jt });
            if (placed > 0) done[ids[placed]] = true;
            placed++;
          }
        }
        const usedCols = Math.min(cols, total), usedRows = Math.ceil(total / cols);
        splitRect(target, fit.rectIdx, usedCols * fw + (usedCols - 1) * k, usedRows * fh + (usedRows - 1) * k, k, splitPref);
        // Devolve ao pool o espaço vazio no final da última fileira incompleta.
        // Só ocorre quando há mais de uma fileira e ela não está cheia;
        // com uma fileira só, o splitRect já libera o espaço à direita.
        const lastRowCount = total % cols;
        if (usedRows > 1 && lastRowCount > 0) {
          const uw = (cols - lastRowCount) * (fw + k) - k;
          if (uw > EPS && fh > EPS) target.free.push({ x: r.x + lastRowCount * (fw + k), y: r.y + (usedRows - 1) * (fh + k), w: uw, h: fh });
        }
      } else {
        target.placements.push({ x: r.x, y: r.y, w: fw, h: fh, realW, realH, name: it.name, rotated: fit.rotated, bands: it.bands, it });
        splitRect(target, fit.rectIdx, fw, fh, o.kerf, splitPref);
      }
      mergeFree(target.free); // consolida a lista livre (estilo GuillotineBinPack)
    }
    return { sheets, unplaced };
  }

  // Preenche UMA única chapa o máximo possível: coloca o que couber e devolve
  // o resto para a próxima chapa (não abre chapa nova). Base do "encher antes
  // de abrir outra".
  function fillOneSheet(list, W, H, o, splitPref, fitMode, blockMode, gr) {
    const sheet = newSheet(list.length ? list[0].__mat : '', W, H, 1);
    const done = new Array(list.length).fill(false);
    const dimsOf = it => {
      let sw = gr ? (it.gw || it.w) : it.w, sh = gr ? (it.gh || it.h) : it.h, aw = it.w, ah = it.h;
      const g = grainOrient(it, o);
      if (g.swap) { const t = sw; sw = sh; sh = t; const u = aw; aw = ah; ah = u; }
      return { sw, sh, aw, ah, allowRotate: g.allowRotate };
    };
    for (let idx = 0; idx < list.length; idx++) {
      if (done[idx]) continue;
      const it = list[idx];
      const d = dimsOf(it);
      const fit = findFit(sheet, d.sw, d.sh, d.allowRotate, fitMode);
      if (!fit) continue; // não cabe nesta chapa → fica para a próxima
      done[idx] = true;
      const fw = fit.rotated ? d.sh : d.sw, fh = fit.rotated ? d.sw : d.sh;
      const realW = fit.rotated ? d.ah : d.aw, realH = fit.rotated ? d.aw : d.ah;
      const r = sheet.free[fit.rectIdx];
      if (blockMode) {
        const k = o.kerf;
        const cols = Math.max(1, Math.floor((r.w + k) / (fw + k)));
        const rows = Math.max(1, Math.floor((r.h + k) / (fh + k)));
        const cap = cols * rows, myKey = gr ? it.gKey : sig(it), ids = [idx];
        for (let j = idx + 1; j < list.length && ids.length < cap; j++) if (!done[j] && (gr ? list[j].gKey === myKey : sig(list[j]) === myKey)) ids.push(j);
        const total = Math.min(ids.length, cap);
        let placed = 0;
        for (let rr = 0; rr < rows && placed < total; rr++) for (let cc = 0; cc < cols && placed < total; cc++) {
          const dj = dimsOf(list[ids[placed]]);
          const rW = fit.rotated ? dj.ah : dj.aw, rH = fit.rotated ? dj.aw : dj.ah;
          sheet.placements.push({ x: r.x + cc * (fw + k), y: r.y + rr * (fh + k), w: fw, h: fh, realW: rW, realH: rH, name: list[ids[placed]].name, rotated: fit.rotated, bands: list[ids[placed]].bands, it: list[ids[placed]] });
          if (placed > 0) done[ids[placed]] = true;
          placed++;
        }
        const usedCols = Math.min(cols, total), usedRows = Math.ceil(total / cols);
        splitRect(sheet, fit.rectIdx, usedCols * fw + (usedCols - 1) * k, usedRows * fh + (usedRows - 1) * k, k, splitPref);
        const lastRowCount = total % cols;
        if (usedRows > 1 && lastRowCount > 0) {
          const uw = (cols - lastRowCount) * (fw + k) - k;
          if (uw > EPS && fh > EPS) sheet.free.push({ x: r.x + lastRowCount * (fw + k), y: r.y + (usedRows - 1) * (fh + k), w: uw, h: fh });
        }
      } else {
        sheet.placements.push({ x: r.x, y: r.y, w: fw, h: fh, realW, realH, name: it.name, rotated: fit.rotated, bands: it.bands, it });
        splitRect(sheet, fit.rectIdx, fw, fh, o.kerf, splitPref);
      }
      mergeFree(sheet.free);
    }
    const placed = [], rest = [];
    list.forEach((it, i) => (done[i] ? placed : rest).push(it));
    return { sheet, placed, rest };
  }

  // Estratégia "encher ao máximo": para cada chapa, escolhe (entre várias
  // ordens/cortes/encaixes) o preenchimento que ocupa MAIOR área; só então
  // abre a próxima. Tende a concentrar a sobra numa única chapa (menos chapas).
  function packMaxFill(items, W, H, o) {
    let remaining = items.slice();
    const sheets = [], unplaced = [];
    const cap = sheetCap(o);
    while (remaining.length) { // cada volta encaixa ao menos uma peça ou sai
      if (sheets.length >= cap) { unplaced.push.apply(unplaced, remaining); break; } // estoque esgotado
      let best = null;
      for (const ok of Object.keys(ORDERS)) {
        const sorted = remaining.slice().sort(ORDERS[ok]);
        for (const pref of ['maxrect', 'wide', 'tall']) for (const mode of ['bssf', 'tl', 'baf']) for (const block of [false, true]) for (const gr of [false, true]) {
          const r = fillOneSheet(sorted, W, H, o, pref, mode, block, gr);
          const area = r.placed.reduce((a, p) => a + (p.realW || p.w) * (p.realH || p.h), 0);
          if (!best || area > best.area + 1e-6) best = { area, sheet: r.sheet, rest: r.rest };
        }
      }
      if (!best || !best.sheet.placements.length) { unplaced.push.apply(unplaced, remaining); break; }
      best.sheet.index = sheets.length + 1;
      sheets.push(best.sheet);
      remaining = best.rest;
    }
    return { sheets, unplaced };
  }

  // ---------- Empacotador por TIRAS (knapsack) ----------
  // Raciocina como quem opera a seccionadora: corta uma TIRA de lado a lado e
  // resolve, dentro dela, "quais peças enfileirar para gastar o mínimo de
  // material" — um knapsack 1D exato (DP com limite de quantidade por tipo),
  // testado nos dois eixos. O que sobra (apara no fim da tira, vão abaixo de
  // uma peça mais baixa, resto da chapa) vira nova região, tratada igual.
  // Rende planos de poucos ESTÁGIOS de guilhotina, que é o que a máquina
  // gosta, e costuma encher melhor a primeira chapa.
  // Validado no laboratório (`lab/`) contra o restante do otimizador.
  const STRIP_SCALE = 10; // trabalha em décimos de cm inteiros (kerf sem erro de float)

  // knapsack 1D limitado: cada peça custa (len + kerf), capacidade (cap + kerf)
  // — assim N peças em fila gastam os N-1 cortes reais entre elas. A quantidade
  // de cada tipo é dividida em potências de 2 (1, 2, 4…), o que transforma o
  // problema num 0/1 resolvido num vetor só. Os buffers são reaproveitados:
  // esta função é o laço mais quente de toda a busca.
  let kpBest = new Float64Array(0), kpMark = new Uint8Array(0);
  function stripKnapsack(cap, items, kerf) {
    const C = cap + kerf, take = new Array(items.length).fill(0);
    if (C <= 0 || !items.length) return { value: 0, take };
    const parts = [];
    let total = 0;
    items.forEach((it, t) => {
      const cost = it.len + kerf;
      let q = Math.min(it.qty, Math.floor(C / cost));
      total += q * cost;
      for (let k = 1; q > 0; k *= 2) { const n = Math.min(k, q); parts.push({ t, n, cost: n * cost, val: n * it.area }); q -= n; }
    });
    if (total <= C) { // cabe tudo na fila: nada a escolher
      let value = 0;
      parts.forEach(p => { take[p.t] += p.n; value += p.val; });
      return { value, take };
    }
    const width = C + 1;
    if (kpBest.length < width) kpBest = new Float64Array(width);
    if (kpMark.length < width * parts.length) kpMark = new Uint8Array(width * parts.length * 2);
    const dp = kpBest, mark = kpMark;
    dp.fill(0, 0, width);
    mark.fill(0, 0, width * parts.length);
    parts.forEach((p, i) => {
      const row = i * width;
      for (let j = C; j >= p.cost; j--) {
        const v = dp[j - p.cost] + p.val;
        if (v > dp[j] + 1e-9) { dp[j] = v; mark[row + j] = 1; }
      }
    });
    let j = C;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (mark[i * width + j]) { take[parts[i].t] += parts[i].n; j -= parts[i].cost; }
    }
    return { value: dp[C], take };
  }

  // Melhor tira para uma região, num eixo ('h' corre em X, 'v' corre em Y).
  function stripBest(region, pool, kerf, axis, mode) {
    const along = axis === 'h' ? region.w : region.h;
    const cross = axis === 'h' ? region.h : region.w;
    const cand = [], thick = new Set();
    pool.forEach((e, idx) => {
      if (e.qty <= 0) return;
      e.orients.forEach(or => {
        const len = axis === 'h' ? or.w : or.h;
        const th = axis === 'h' ? or.h : or.w;
        if (len <= along && th <= cross) { cand.push({ idx, len, thick: th, area: or.w * or.h, or }); thick.add(th); }
      });
    });
    if (!cand.length) return null;
    let best = null;
    thick.forEach(t => {
      const byIdx = new Map();
      cand.forEach(c => {
        if (c.thick > t) return;
        const cur = byIdx.get(c.idx);
        if (!cur || c.len < cur.len) byIdx.set(c.idx, c);
      });
      if (!byIdx.size) return;
      const idxs = Array.from(byIdx.keys());
      const res = stripKnapsack(along, idxs.map(i => {
        const c = byIdx.get(i);
        return { len: c.len, area: c.area * pool[i].bias, qty: pool[i].qty };
      }), kerf);
      if (res.value <= 0) return;
      let effT = 0;
      idxs.forEach((i, k) => { if (res.take[k] > 0) effT = Math.max(effT, byIdx.get(i).thick); });
      if (!effT) return;
      const density = res.value / (along * effT);
      const sc = mode === 'area' ? res.value : mode === 'thick' ? effT * 1e6 + density : density;
      if (!best || sc > best.sc + 1e-9) {
        best = { sc, thickness: effT,
          picks: idxs.map((i, k) => ({ idx: i, n: res.take[k], or: byIdx.get(i) })).filter(x => x.n > 0) };
      }
    });
    return best;
  }

  // Empacota UMA chapa por tiras. pool: [{ item, qty, orients }] (escala inteira).
  function stripPackSheet(W, H, pool, kerf, cfg) {
    const placements = [];
    const regions = [{ x: 0, y: 0, w: W, h: H }];
    // "semente": planta a maior peça no canto — evita sobrar peça grande no fim
    if (cfg.seedBig) {
      let pick = null;
      pool.forEach((e, idx) => {
        if (e.qty <= 0) return;
        e.orients.forEach(or => {
          if (or.w > W || or.h > H) return;
          if (!pick || or.w * or.h > pick.or.w * pick.or.h) pick = { idx, or };
        });
      });
      if (pick) {
        pool[pick.idx].qty--;
        placements.push({ idx: pick.idx, or: pick.or, x: 0, y: 0 });
        regions.length = 0;
        if (W - pick.or.w > kerf) regions.push({ x: pick.or.w + kerf, y: 0, w: W - pick.or.w - kerf, h: pick.or.h });
        if (H - pick.or.h > kerf) regions.push({ x: 0, y: pick.or.h + kerf, w: W, h: H - pick.or.h - kerf });
      }
    }
    let guard = 0;
    while (regions.length && guard++ < 3000) {
      regions.sort((a, b) => cfg.order === 'small' ? (a.w * a.h - b.w * b.h) : (b.w * b.h - a.w * a.h));
      const region = regions.shift();
      if (region.w <= 0 || region.h <= 0 || !pool.some(e => e.qty > 0)) continue;
      const hS = cfg.axisPref === 'v' ? null : stripBest(region, pool, kerf, 'h', cfg.mode);
      const vS = cfg.axisPref === 'h' ? null : stripBest(region, pool, kerf, 'v', cfg.mode);
      let axis = 'h', strip = hS;
      if (vS && (!hS || vS.sc > hS.sc + 1e-9)) { axis = 'v'; strip = vS; }
      if (!strip) continue;
      const seq = [];
      strip.picks.sort((a, b) => b.or.thick - a.or.thick).forEach(p => {
        for (let i = 0; i < p.n; i++) seq.push(p);
        pool[p.idx].qty -= p.n;
      });
      let cursor = 0;
      seq.forEach(p => {
        const or = p.or.or;
        const pw = or.w, ph = or.h;
        const x = axis === 'h' ? region.x + cursor : region.x;
        const y = axis === 'h' ? region.y : region.y + cursor;
        placements.push({ idx: p.idx, or, x, y });
        const slack = strip.thickness - (axis === 'h' ? ph : pw);
        if (slack > kerf) {
          regions.push(axis === 'h'
            ? { x, y: y + ph + kerf, w: pw, h: slack - kerf }
            : { x: x + pw + kerf, y, w: slack - kerf, h: ph });
        }
        cursor += (axis === 'h' ? pw : ph) + kerf;
      });
      const rest = (axis === 'h' ? region.w : region.h) - (cursor - kerf);
      if (rest > kerf) {
        regions.push(axis === 'h'
          ? { x: region.x + cursor, y: region.y, w: rest - kerf, h: strip.thickness }
          : { x: region.x, y: region.y + cursor, w: strip.thickness, h: rest - kerf });
      }
      const left = (axis === 'h' ? region.h : region.w) - strip.thickness;
      if (left > kerf) {
        regions.push(axis === 'h'
          ? { x: region.x, y: region.y + strip.thickness + kerf, w: region.w, h: left - kerf }
          : { x: region.x + strip.thickness + kerf, y: region.y, w: left - kerf, h: region.h });
      }
    }
    return placements;
  }

  // Interface no formato dos demais empacotadores: recebe as peças já
  // expandidas e devolve { sheets, unplaced } para um tamanho de chapa.
  function packStrips(list, W, H, o, cfg) {
    const S = STRIP_SCALE;
    // Peça e kerf arredondam para CIMA e a chapa para baixo: com medidas de duas
    // casas (27,35) o décimo só reserva um pouco mais de espaço — a peça sai na
    // medida pedida, nunca menor.
    const up = v => Math.ceil(v * S - 1e-6), down = v => Math.floor(v * S + 1e-6);
    const kerf = up(o.kerf || 0);
    const Wi = down(W), Hi = down(H);
    const cap = sheetCap(o);
    // agrupa por (medida + orientação permitida): o knapsack trabalha por tipo
    const byKey = new Map();
    list.forEach(it => {
      const g = grainOrient(it, o);
      const w = up(it.w), h = up(it.h);
      const orients = g.swap ? [{ w: h, h: w }]
        : (g.allowRotate && w !== h ? [{ w, h }, { w: h, h: w }] : [{ w, h }]);
      const k = it.w + 'x' + it.h + '|' + orients.length + '|' + g.swap + '#' + (it.name || '');
      if (!byKey.has(k)) byKey.set(k, { qty: 0, orients, items: [], used: 0 });
      const e = byKey.get(k);
      e.qty++; e.items.push(it);
    });
    const pool = Array.from(byKey.values());
    const sheets = [];
    while (pool.some(e => e.qty > 0) && sheets.length < cap) {
      // cfg.rand: na busca profunda, distorce o valor de cada peça para variar as tiras
      const trial = pool.map(e => ({ qty: e.qty, orients: e.orients, bias: cfg.rand ? 1 + (cfg.rand() - 0.5) * cfg.spread : 1 }));
      const pl = stripPackSheet(Wi, Hi, trial, kerf, cfg);
      if (!pl.length) break;
      const sheet = newSheet(list[0].__mat, W, H, sheets.length + 1);
      pl.forEach(p => {
        const src = pool[p.idx];
        const it = src.items[src.used++]; // consome as unidades daquele tipo na ordem
        if (!it) return;
        const turned = p.or.w !== up(it.w) || p.or.h !== up(it.h);
        const w = turned ? it.h : it.w, h = turned ? it.w : it.h;
        sheet.placements.push({
          x: p.x / S, y: p.y / S, w, h, realW: w, realH: h,
          name: it.name, rotated: turned, bands: it.bands, it,
        });
      });
      for (let i = 0; i < pool.length; i++) pool[i].qty = trial[i].qty;
      sheets.push(sheet);
    }
    const unplaced = [];
    pool.forEach(e => { for (let i = e.used; i < e.items.length; i++) unplaced.push(e.items[i]); });
    return { sheets, unplaced };
  }
  // Variantes do empacotador por tiras testadas na busca.
  const STRIP_CFGS = [];
  ['density', 'area', 'thick'].forEach(mode =>
    ['big', 'small'].forEach(order =>
      ['auto', 'h', 'v'].forEach(axisPref =>
        [false, true].forEach(seedBig => STRIP_CFGS.push({ mode, order, axisPref, seedBig })))));

  // ---- GUILHOTINA EM 2 ESTÁGIOS (faixas / shelf) ------------------------
  // Padrão de seccionadora clássico: 1º estágio corta a chapa em FAIXAS de
  // lado a lado (todas com a altura da peça mais alta da faixa); 2º estágio
  // corta as peças dentro da faixa. A "ponta" de cada faixa e o fundo da chapa
  // ficam CONSOLIDADOS (uma sobra grande), em vez de pontinhas espalhadas.
  //  axis 'v' = faixas verticais (colunas de altura cheia H, espessura=largura)
  //  axis 'h' = faixas horizontais (tiras de largura cheia W, espessura=altura)
  //  groupTol = agrupa alturas de faixa próximas (<= tol) → menos trim no topo
  function packShelf(items, W, H, o, opts) {
    opts = opts || {};
    const axis = opts.axis || 'v';
    const tol = opts.groupTol || 0;
    const k = o.kerf;
    const dimsOf = it => { let pw = it.w, ph = it.h; const g = grainOrient(it, o); if (g.swap) { const t = pw; pw = ph; ph = t; } return { pw, ph, allow: g.allowRotate }; };
    // cross = espessura da faixa; along = comprimento ao longo da faixa
    const crossRaw = it => { const d = dimsOf(it); return axis === 'h' ? d.ph : d.pw; };
    const alongOf = it => { const d = dimsOf(it); return axis === 'h' ? d.pw : d.ph; };
    const ALONG = axis === 'h' ? W : H, CROSS = axis === 'h' ? H : W;
    const base = (opts.order || items).slice();
    // tol>0: agrupa espessuras de faixa próximas (<=tol) → faixas niveladas na
    // MAIOR medida do cluster, concentrando o trim em poucas sobras grandes.
    const crossMap = tol ? clusterMaxMap(base.map(crossRaw), tol) : null;
    const crossOf = it => crossMap ? crossMap[crossRaw(it)] : crossRaw(it);
    // ordena por espessura desc (peça mais alta primeiro define a faixa), depois comprimento desc
    let remaining = base.sort((a, b) => crossOf(b) - crossOf(a) || alongOf(b) - alongOf(a));
    const sheets = [], unplaced = [];
    const cap = sheetCap(o);
    let sheet = null, crossCursor = 0;
    const openSheet = () => { sheet = newSheet(remaining[0].__mat, W, H, sheets.length + 1); sheets.push(sheet); crossCursor = 0; };
    while (remaining.length) { // cada volta abre chapa, encaixa ou descarta uma peça
      if (!sheet) {
        if (sheets.length >= cap) { unplaced.push.apply(unplaced, remaining); break; } // estoque esgotado
        openSheet();
      }
      const head = remaining[0];
      const bandCross = crossOf(head); // altura da faixa = (cluster da) peça mais alta restante
      if (crossCursor + bandCross > CROSS + 1e-6) {
        if (crossCursor < 1e-6) { unplaced.push(head); remaining.shift(); sheet = null; continue; } // peça maior que a chapa
        sheet = null; continue; // chapa cheia → abre outra
      }
      // preenche a faixa: pega peças (na ordem) com cross<=bandCross que couberem no comprimento
      let alongCursor = 0; const used = [];
      for (let i = 0; i < remaining.length; i++) {
        const it = remaining[i];
        if (crossOf(it) > bandCross + 1e-6) continue;
        const a = alongOf(it);
        if (alongCursor + a > ALONG + 1e-6) continue;
        const d = dimsOf(it);
        const x = axis === 'h' ? alongCursor : crossCursor;
        const y = axis === 'h' ? crossCursor : alongCursor;
        sheet.placements.push({ x, y, w: d.pw, h: d.ph, realW: d.pw, realH: d.ph, name: it.name, rotated: false, bands: it.bands, it });
        alongCursor += a + k;
        used.push(i);
      }
      for (let j = used.length - 1; j >= 0; j--) remaining.splice(used[j], 1);
      crossCursor += bandCross + k;
      if (!used.length) { unplaced.push(head); remaining.shift(); } // trava de segurança
    }
    return { sheets, unplaced };
  }


  // Separa as peças em TIRAS pelas linhas que cruzam a região de ponta a ponta
  // no eixo dado ('x' = cortes verticais, 'y' = horizontais). `gap` = vão mínimo
  // entre tiras (kerf). Uma tira só = não há corte possível nesse eixo.
  function splitStrips(items, axis, gap) {
    const dim = axis === 'x' ? 'w' : 'h';
    const s = items.slice().sort((a, b) => a[axis] - b[axis]);
    const out = [];
    let cur = [s[0]], end = s[0][axis] + s[0][dim];
    for (let i = 1; i < s.length; i++) {
      const p = s[i];
      if (p[axis] >= end + gap - EPS) { out.push(cur); cur = [p]; end = p[axis] + p[dim]; }
      else { cur.push(p); end = Math.max(end, p[axis] + p[dim]); }
    }
    out.push(cur);
    return out;
  }

  // ---------- Custo OPERACIONAL do layout ----------
  // Área não é o único preço do plano: cada corte é uma passada na
  // seccionadora e cada GIRO de 90° é um reposicionamento (esquadro, encosto,
  // conferência). Reconstruímos a árvore de cortes e medimos:
  //   cuts   — passadas de serra (inclui o refilo que solta a peça da sobra);
  //   turns  — passadas que mudam de direção em relação ao corte que gerou
  //            aquele pedaço, ou seja, giros de material na máquina;
  //   stages — alternâncias de direção no caminho mais fundo (2 = "tiras +
  //            peças", padrão da seccionadora; 4+ é layout trabalhoso).
  // O kerf entra na conta: cortar em X deixa o pedaço da direita começando em
  // X+kerf, então o vão da serra não vira "sobra a refilar".
  //
  // Em cada região testa só os dois eixos, sempre com TODAS as tiras do eixo;
  // tiras vizinhas com as mesmas linhas no outro eixo também são testadas
  // juntas (uma grade se corta em bloco). A busca exata sobre toda ordem de
  // cortes era exponencial em grades de peças repetidas e travava o cálculo;
  // esta dá o mesmo nº de giros em ~98% das chapas e nunca subestima.
  function guillotineCost(W, H, placements, kerf) {
    if (!placements.length) return { cuts: 0, turns: 0, stages: 1 };
    const memo = new Map();
    const cheaper = (a, b) => !b || a.turns < b.turns || (a.turns === b.turns &&
      (a.cuts < b.cuts || (a.cuts === b.cuts && a.depth < b.depth)));
    // refilos que liberam UMA peça da sobra da região em que ela está
    function trim(x, y, w, h, r, dir) {
      const vCuts = (r.x - x > EPS ? 1 : 0) + ((x + w) - (r.x + r.w) > EPS ? 1 : 0);
      const hCuts = (r.y - y > EPS ? 1 : 0) + ((y + h) - (r.y + r.h) > EPS ? 1 : 0);
      if (!vCuts && !hCuts) return { cuts: 0, turns: 0, depth: 0 };
      const firstV = vCuts > 0 && (dir === 'V' || dir === '' || !hCuts);
      const turns = ((dir !== '' && dir !== (firstV ? 'V' : 'H')) ? 1 : 0) + (vCuts && hCuts ? 1 : 0);
      return { cuts: vCuts + hCuts, turns, depth: turns };
    }
    // linhas de corte de uma tira no outro eixo; '' quando não há nenhuma
    function lines(items, axis) {
      const dim = axis === 'x' ? 'w' : 'h';
      const st = splitStrips(items, axis, kerf);
      return st.length < 2 ? '' : st.map(b => b.reduce((m, p) => Math.max(m, p[axis] + p[dim]), 0).toFixed(1)).join(',');
    }
    function cutAll(x, y, w, h, items, dir, D) {
      const V = D === 'V', axis = V ? 'x' : 'y', dim = V ? 'w' : 'h';
      const strips = splitStrips(items, axis, kerf);
      if (strips.length < 2) return null;
      const evaluate = parts => {
        const turned = (dir !== '' && dir !== D) ? 1 : 0;
        let cuts = parts.length - 1, turns = turned, depth = 0, pos = V ? x : y;
        const limit = pos + (V ? w : h);
        parts.forEach((part, i) => {
          const end = i === parts.length - 1 ? limit : part.items.reduce((m, p) => Math.max(m, p[axis] + p[dim]), 0);
          const force = part.grouped ? (V ? 'H' : 'V') : '';
          const r = V ? best(pos, y, end - pos, h, part.items, D, force) : best(x, pos, w, end - pos, part.items, D, force);
          cuts += r.cuts; turns += r.turns; depth = Math.max(depth, r.depth);
          pos = end + kerf;
        });
        return { cuts, turns, depth: turned + depth };
      };
      const out = evaluate(strips.map(s => ({ items: s, grouped: false })));
      const sig = strips.map(s => lines(s, V ? 'y' : 'x'));
      const groups = [];
      for (let i = 0; i < strips.length;) {
        let j = i + 1;
        if (sig[i]) while (j < strips.length && sig[j] === sig[i]) j++;
        groups.push({ items: [].concat(...strips.slice(i, j)), grouped: j - i > 1 });
        i = j;
      }
      if (groups.length > 1 && groups.length < strips.length) {
        const g = evaluate(groups);
        if (cheaper(g, out)) return g;
      }
      return out;
    }
    function best(x, y, w, h, items, dir, force) {
      if (items.length === 1) return trim(x, y, w, h, items[0], dir);
      const k = dir + force + w.toFixed(1) + ',' + h.toFixed(1) + '#' + items.map(r =>
        (r.x - x).toFixed(1) + ':' + (r.y - y).toFixed(1) + ':' + r.w.toFixed(1) + ':' + r.h.toFixed(1)).join('|');
      const hit = memo.get(k);
      if (hit) return hit;
      let out = force === 'H' ? null : cutAll(x, y, w, h, items, dir, 'V');
      const b = force === 'V' ? null : cutAll(x, y, w, h, items, dir, 'H');
      if (b && cheaper(b, out)) out = b;
      if (!out) out = { cuts: 999, turns: 999, depth: 9 }; // não guilhotinável
      memo.set(k, out);
      return out;
    }
    const rects = placements.map(p => ({
      x: p.x, y: p.y, w: p.realW != null ? p.realW : p.w, h: p.realH != null ? p.realH : p.h,
    }));
    const r = best(0, 0, W, H, rects, '', '');
    return { cuts: r.cuts, turns: r.turns, stages: r.depth + 1 };
  }
  // Custo operacional somado de todas as chapas de um resultado. `cache`
  // (WeakMap por chapa) só serve a quem não altera as chapas: a busca.
  function operCost(res, kerf, cache) {
    let cuts = 0, turns = 0, stages = 0;
    res.sheets.forEach(s => {
      let c = cache && cache.get(s);
      if (!c) { c = guillotineCost(s.W, s.H, s.placements, kerf || 0); if (cache) cache.set(s, c); }
      cuts += c.cuts; turns += c.turns; stages = Math.max(stages, c.stages);
    });
    return { cuts, turns, stages };
  }

  // Áreas das sobras reaproveitáveis (ignora fiapos), em ordem decrescente.
  function offAreas(sheets, o) {
    const a = [];
    sheets.forEach(s => freeGreedy(s, o).forEach(r => { if (Math.min(r.w, r.h) >= 5) a.push(r.w * r.h); }));
    a.sort((x, y) => y - x);
    return a;
  }
  function defaultWeights() {
    return { unplaced: 10, sheets: 10, fill: 10, offcut: 5, cuts: 5 };
  }
  // Compara a ocupação IGNORANDO a última chapa (a da sobra). Serve aos perfis
  // que aceitam ceder aproveitamento: o que não se pode perder é o enchimento
  // das chapas cheias — a última é justamente onde a sobra deve se acumular, e
  // ela varia demais para servir de critério.
  function cmpFillsHead(a, b, tol) {
    const ha = a.length > 1 ? a.slice(0, -1) : a;
    const hb = b.length > 1 ? b.slice(0, -1) : b;
    return cmpFills(ha, hb, tol);
  }
  // tol opcional: substitui o padrão 1e-4 quando o chamador passa um peso customizado
  function cmpFills(a, b, tol) {
    tol = (tol != null) ? tol : 1e-4;
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const x = a[i] || 0, y = b[i] || 0;
      if (Math.abs(x - y) > tol) return x - y;
    }
    return 0;
  }
  // Sobras (off) e custo de execução (oper) são caros e só decidem quando os
  // critérios anteriores empatam: calculados na primeira leitura.
  function score(res, o) {
    let off = null, oper = null;
    return {
      sheets: res.sheets.length,
      unplaced: res.unplaced.length,
      // fração ocupada por chapa (área REAL das peças, não o slot), da mais cheia para a mais vazia
      fills: fillProfile(res.sheets),
      get off() {
        return off || (off = offAreas(res.sheets, o));
      },
      get oper() { return oper || (oper = operCost(res, o.kerf, o.costCache)); },
    };
  }
  // Compara dois resultados pelas 5 premissas, em ordem de prioridade.
  // w.X = peso 1–10: peso maior → tolerância menor → critério mais exigente.
  // priority: 'area' (só aproveitamento, comportamento histórico),
  //           'balanced' (aproveitamento com tolerância; empate resolve pelo
  //                       custo de execução) — PADRÃO,
  //           'simple' (custo de execução antes do aproveitamento).
  // Peças fora e nº de chapas vêm sempre primeiro: nenhum ganho de operação
  // justifica gastar chapa a mais.
  function better(a, b, w, priority) {
    if (!b) return true;
    if (!w) w = defaultWeights();
    const prio = priority || 'area';
    // 1. Menos peças não-posicionadas (peso≥9→tol 0, ≥5→tol 1, <5→tol 2)
    const unplTol = w.unplaced >= 9 ? 0 : w.unplaced >= 5 ? 1 : 2;
    if (Math.abs(a.unplaced - b.unplaced) > unplTol) return a.unplaced < b.unplaced;
    // 2. Menos chapas usadas
    const shTol = w.sheets >= 9 ? 0 : w.sheets >= 5 ? 1 : 2;
    if (Math.abs(a.sheets - b.sheets) > shTol) return a.sheets < b.sheets;
    // 2b. Custo de execução — antes do aproveitamento em 'simple';
    // em 'balanced' entra depois, como desempate das chapas cheias.
    const operCmp = () => {
      if (a.oper.turns !== b.oper.turns) return a.oper.turns < b.oper.turns ? 1 : -1;
      if (a.oper.stages !== b.oper.stages) return a.oper.stages < b.oper.stages ? 1 : -1;
      if (a.oper.cuts !== b.oper.cuts) return a.oper.cuts < b.oper.cuts ? 1 : -1;
      return 0;
    };
    if (prio === 'simple') {
      // mesmo priorizando a máquina, as chapas cheias não podem esvaziar:
      // diferença grande (>8%) nelas ainda decide antes do custo de corte
      const flRough = cmpFillsHead(a.fills, b.fills, 0.08);
      if (flRough !== 0) return flRough > 0;
      const oc = operCmp();
      if (oc !== 0) return oc > 0;
    }
    // 3. Chapas mais cheias (peso 10→tol 0,1%; peso 1→tol 5%). Em 'balanced' a
    // tolerância é maior: diferenças pequenas de aproveitamento não valem um
    // plano mais trabalhoso de cortar.
    const fillTol = 0.001 + (10 - w.fill) * (0.049 / 9);
    const fl = prio === 'balanced'
      ? cmpFillsHead(a.fills, b.fills, 0.03)  // 3% de folga nas chapas cheias
      : cmpFills(a.fills, b.fills, fillTol);
    if (fl !== 0) return fl > 0;
    if (prio === 'balanced') {
      const oc = operCmp();
      if (oc !== 0) return oc > 0;
      // empate no custo de execução → volta ao aproveitamento fino
      const fl2 = cmpFills(a.fills, b.fills, 0.001);
      if (fl2 !== 0) return fl2 > 0;
    }
    // 4. Maior retalho único aproveitável (peso 10→tol 1%; peso 1→tol 30%)
    const a0 = a.off[0] || 0, b0 = b.off[0] || 0;
    const offFactor = 0.01 + (10 - w.offcut) * (0.29 / 9);
    if (Math.abs(a0 - b0) > Math.max(a0, b0) * offFactor) return a0 > b0;
    // 5. Execução mais simples — só decide quando os demais estão empatados
    return operCmp() > 0;
  }

  // Recalcula as sobras do resultado final com a decomposição ÓTIMA (maior
  // retalho único, menos fragmentos). Filtra retalhos menores que 1 cm em
  // qualquer dimensão (sobras de kerf — inutilizáveis). Roda só nas poucas
  // chapas finais → barato. Também exportada para uso externo (app.js).
  function refineOffcuts(sheets) {
    sheets.forEach(s => {
      s.free = guillotineOffcuts(s).filter(r => Math.min(r.w, r.h) > 1.0);
    });
  }

  // A peça, na orientação em que já está, respeita o veio desta outra chapa?
  function grainAllows(p, sheet, o) {
    const it = p.it;
    if (!it || !it.grain) return true;
    const g = grainOrient({ grain: it.grain, __sg: sheet.grain }, o);
    return g.allowRotate || Math.abs((p.realW || p.w) - (g.swap ? it.h : it.w)) < EPS;
  }

  // Tenta encaixar peças não-posicionadas nas sobras guilhotinadas das chapas
  // existentes, usando guillotineOffcutsGreedy para revelar espaços contíguos
  // que o splitRect runtime tinha fragmentado. Opera sobre cópias das chapas
  // (não corrompe g.best). Devolve as peças que ainda não couberam.
  function backfillUnplaced(sheets, unplaced, o) {
    if (!unplaced.length || !sheets.length) return unplaced;
    const remaining = unplaced.slice();
    let madeProgress = true;
    while (madeProgress && remaining.length) {
      madeProgress = false;
      for (let i = remaining.length - 1; i >= 0 && inTime(o); i--) {
        const it = remaining[i];
        for (const sheet of sheets) {
          if (sheet.material !== it.__mat) continue;
          it.__sg = sheet.grain; // o veio depende da chapa de destino
          const gr = grainOrient(it, o);
          const pw = gr.swap ? it.h : it.w, ph = gr.swap ? it.w : it.h;
          const free = freeGreedy(sheet, o);
          const f = findFit({ free }, pw, ph, gr.allowRotate, 'bssf');
          if (f) {
            const fw = f.rotated ? ph : pw, fh = f.rotated ? pw : ph;
            const realW = fw, realH = fh;
            const r = free[f.rectIdx];
            sheet.placements.push({ x: r.x, y: r.y, w: fw, h: fh, realW, realH, name: it.name, rotated: Math.abs(fw - it.w) > EPS, bands: it.bands, it });
            remaining.splice(i, 1);
            madeProgress = true;
            break;
          }
        }
      }
    }
    return remaining;
  }

  // Pós-processamento: tenta mover peças das chapas MENOS cheias para as
  // MAIS cheias, usando guillotineOffcutsGreedy para revelar espaços
  // contíguos que o splitRect runtime havia fragmentado. Remove chapas que
  // ficarem vazias após a consolidação. Muta o array `sheets` em lugar.
  function consolidateSheets(sheets, o) {
    if (sheets.length < 2) return sheets;
    const fillRate = s => sheetArea(s) / (s.W * s.H);
    let madeProgress = true;
    while (madeProgress && inTime(o)) {
      madeProgress = false;
      // Acha a chapa menos cheia
      let minFill = Infinity, srcIdx = -1;
      for (let i = 0; i < sheets.length; i++) {
        const f = fillRate(sheets[i]);
        if (f < minFill) { minFill = f; srcIdx = i; }
      }
      if (srcIdx < 0 || sheets.length < 2) break;
      const src = sheets[srcIdx];
      if (!src.placements.length) { sheets.splice(srcIdx, 1); madeProgress = true; continue; }
      // Destinos: demais chapas do mesmo material, da mais cheia para a menos
      const targets = sheets.filter((_, i) => i !== srcIdx && sheets[i].material === src.material)
                            .sort((a, b) => fillRate(b) - fillRate(a));
      if (!targets.length) break;
      for (let i = src.placements.length - 1; i >= 0 && inTime(o); i--) {
        const p = src.placements[i];
        for (const tgt of targets) {
          if (!grainAllows(p, tgt, o)) continue;
          // usa a decomposição ÓTIMA (guillotineOffcuts) — a mesma que o SVG
          // exibe como sobras — para encontrar a maior região contígua possível
          const free = freeExact(tgt, o);
          const f = findFit({ free }, p.w, p.h, false, 'bssf');
          if (f) {
            const r = free[f.rectIdx];
            tgt.placements.push({ ...p, x: r.x, y: r.y });
            src.placements.splice(i, 1);
            madeProgress = true;
            break;
          }
        }
      }
    }
    // Remove chapas vazias
    for (let i = sheets.length - 1; i >= 0; i--) {
      if (!sheets[i].placements.length) sheets.splice(i, 1);
    }
    return sheets;
  }

  // O layout COMPLETO admite corte guilhotinado puro? Qualquer corte válido
  // serve: tirar peças de um layout guilhotinável não o torna inviável, então
  // não há o que desfazer — sem retrocesso, sem explosão.
  function isGuillotineFeasible(items, kerf) {
    if (items.length <= 1) return true;
    let st = splitStrips(items, 'x', kerf);
    if (st.length < 2) st = splitStrips(items, 'y', kerf);
    return st.length > 1 && st.every(s => isGuillotineFeasible(s, kerf));
  }

  // Tenta mover peças da chapa menos cheia para chapas mais cheias testando
  // QUALQUER posição na área livre (não apenas slots da decomposição guilhotinada).
  // Para cada posição candidata: (1) verifica não-sobreposição com peças existentes;
  // (2) verifica se o layout completo resultante ainda admite corte guilhotinado puro.
  // Captura o caso em que a sobra é irregular (L, T, dentes, etc.) e nenhum
  // retângulo isolado é grande o suficiente, mas a UNIÃO da sobra tem espaço.
  function consolidateByFreeArea(sheets, o) {
    if (sheets.length < 2) return;
    const fillRate = s => sheetArea(s) / (s.W * s.H);
    let madeProgress = true;
    while (madeProgress && inTime(o)) {
      madeProgress = false;
      let srcIdx = -1, minFill = Infinity;
      for (let i = 0; i < sheets.length; i++) {
        const f = fillRate(sheets[i]);
        if (f < minFill) { minFill = f; srcIdx = i; }
      }
      if (srcIdx < 0 || sheets.length < 2) break;
      const src = sheets[srcIdx];
      if (!src.placements.length) { sheets.splice(srcIdx, 1); madeProgress = true; continue; }
      const targets = sheets
        .filter((_, i) => i !== srcIdx && sheets[i].material === src.material)
        .sort((a, b) => fillRate(b) - fillRate(a));
      if (!targets.length) break;
      for (let pi = src.placements.length - 1; pi >= 0 && inTime(o); pi--) {
        const p = src.placements[pi];
        for (const tgt of targets) {
          if (!grainAllows(p, tgt, o)) continue;
          // Posições candidatas: bordas das peças existentes JÁ AFASTADAS do
          // kerf — encostar na borda de uma peça não é posição válida, a serra
          // ainda vai comer `k` ali.
          const k = o.kerf || 0;
          const xs = new Set([0]), ys = new Set([0]);
          tgt.placements.forEach(q => { xs.add(q.x); xs.add(q.x + q.w + k); ys.add(q.y); ys.add(q.y + q.h + k); });
          const xArr = Array.from(xs).sort((a, b) => a - b);
          const yArr = Array.from(ys).sort((a, b) => a - b);
          let placed = false;
          xloop: for (const x of xArr) {
            if (x + p.w > tgt.W + 1e-6) continue;
            for (const y of yArr) {
              if (y + p.h > tgt.H + 1e-6) continue;
              // 1. Sem sobreposição E com folga de kerf: só há conflito quando
              // as peças se cruzam nos DOIS eixos considerando a margem da
              // serra. Vão de exatamente k é permitido (é o corte entre elas).
              if (tgt.placements.some(q =>
                x < q.x + q.w + k - 1e-6 && x + p.w + k > q.x + 1e-6 &&
                y < q.y + q.h + k - 1e-6 && y + p.h + k > q.y + 1e-6)) continue;
              // 2. Layout completo (peças antigas + nova) ainda é guilhotinável
              if (!isGuillotineFeasible(tgt.placements.concat([{ x, y, w: p.w, h: p.h }]), k)) continue;
              tgt.placements.push({ ...p, x, y });
              src.placements.splice(pi, 1);
              madeProgress = true;
              placed = true;
              break xloop;
            }
          }
          if (placed) break;
        }
      }
    }
    for (let i = sheets.length - 1; i >= 0; i--) {
      if (!sheets[i].placements.length) sheets.splice(i, 1);
    }
  }


  // Redistribui peças entre chapas do mesmo material para MAXIMIZAR o maior
  // retalho contíguo. Ao contrário de consolidateSheets (que reduz o número de
  // chapas), aqui o objetivo é melhorar a QUALIDADE das sobras: concentra o
  // espaço ocupado numa chapa e "expande" a sobra livre da outra — mesmo que o
  // número de chapas não mude. Move uma peça de src→tgt somente quando o maior
  // retalho inteiro do par (max(off_src, off_tgt)) estritamente aumenta.
  function consolidateRemnants(sheets, o) {
    if (sheets.length < 2) return;

    // Área do maior retalho contíguo de uma chapa (via decomposição ótima)
    const maxOff = s => {
      if (!s.placements.length) return s.W * s.H;
      const free = guillotineOffcuts(s);
      return free.reduce((m, r) => Math.max(m, r.w * r.h), 0);
    };

    let madeProgress = true;
    let guard = 0;
    while (madeProgress && guard++ < 100 && inTime(o)) {
      madeProgress = false;

      outer: for (let si = 0; si < sheets.length; si++) {
        const src = sheets[si];
        if (!src.placements.length) continue;

        for (let ti = 0; ti < sheets.length; ti++) {
          if (si === ti) continue;
          const tgt = sheets[ti];
          if (src.material !== tgt.material) continue;

          const srcOff = maxOff(src);
          const tgtOff = maxOff(tgt);
          const currentMax = Math.max(srcOff, tgtOff);

          // Sobras disponíveis no destino (decomposição ótima)
          const tgtFree = freeExact(tgt, o);

          for (let pi = 0; pi < src.placements.length && inTime(o); pi++) {
            const p = src.placements[pi];
            if (!grainAllows(p, tgt, o)) continue;

            // Encaixa a peça nas sobras do destino (sem rotação — orientação já fixada)
            const f = findFit({ free: tgtFree }, p.w, p.h, false, 'bssf');
            if (!f) continue;

            const r = tgtFree[f.rectIdx];
            const newTgtPlacements = tgt.placements.concat([{ ...p, x: r.x, y: r.y }]);

            // Verifica que o novo layout do destino é guilhotinável
            if (!isGuillotineFeasible(newTgtPlacements, o.kerf)) continue;

            // Simula o retalho máximo do par após a troca
            const simTgt = { W: tgt.W, H: tgt.H, placements: newTgtPlacements };
            const newTgtOff = maxOff(simTgt);

            const newSrcPlacements = src.placements.filter((_, i) => i !== pi);
            const simSrc = { W: src.W, H: src.H, placements: newSrcPlacements };
            const newSrcOff = maxOff(simSrc);

            // Só move se o maior retalho do par melhorar estritamente
            if (Math.max(newSrcOff, newTgtOff) > currentMax + EPS) {
              tgt.placements.push({ ...p, x: r.x, y: r.y });
              src.placements.splice(pi, 1);
              madeProgress = true;
              break outer;
            }
          }
        }
      }
    }

    // Remove chapas que ficaram vazias após os movimentos
    for (let i = sheets.length - 1; i >= 0; i--) {
      if (!sheets[i].placements.length) sheets.splice(i, 1);
    }
  }

  // Ocupação de cada chapa (área real das peças / área da chapa), da mais cheia
  // para a mais vazia — a mesma métrica do critério 3 do `better()`.
  function fillProfile(sheets) {
    return sheets
      .map(s => sheetArea(s) / (s.W * s.H))
      .sort((a, b) => b - a);
  }
  // consolidateRemnants com trava de aceitação: ele persegue o MAIOR RETALHO,
  // e ao fazer isso pode espalhar a sobra por todas as chapas (um plano
  // 89,6/87,8/68,7 virava 89,1/78,7/78,3 — três chapas pela metade em vez de
  // duas cheias e a sobra inteira na última). A regra do plano é encher cada
  // chapa ao máximo antes de abrir a próxima, então aqui rodamos a etapa sobre
  // um snapshot e só ficamos com ela quando a distribuição NÃO piora — ou
  // quando ela elimina alguma chapa, o que sempre vale mais.
  function consolidateRemnantsSafe(sheets, o) {
    if (sheets.length < 2) return;
    const before = fillProfile(sheets);
    const snapSheets = sheets.slice();
    const snapPlacements = sheets.map(s => s.placements.slice());
    consolidateRemnants(sheets, o);
    if (sheets.length < snapSheets.length) return; // eliminou chapa → mantém
    const after = fillProfile(sheets);
    let keep = true;
    for (let i = 0; i < Math.max(after.length, before.length); i++) {
      const a = after[i] || 0, b = before[i] || 0;
      if (Math.abs(a - b) > 1e-6) { keep = a > b; break; }
    }
    if (keep) return;
    // Reverte: devolve as chapas e os placements originais.
    sheets.length = 0;
    snapSheets.forEach((s, i) => { s.placements = snapPlacements[i]; sheets.push(s); });
  }

  // ---------- Finalização ----------
  // Teto do acabamento. As etapas mexem em uma peça por vez e deixam o plano
  // válido a cada movimento, então podem parar em qualquer ponto.
  const FINISH_MS = 3000;
  const inTime = o => !o.deadline || Date.now() < o.deadline;
  // As consolidações são o que dá o acabamento do plano — e também o que pode
  // COMPLICAR o corte: consolidateByFreeArea encaixa peças em posições soltas
  // (ganha área, custa estágios de guilhotina) e consolidateRemnants remaneja
  // peças entre chapas. Quando a prioridade não é só aproveitamento, vale
  // finalizar de mais de um jeito e ficar com o melhor pelo critério escolhido.
  const FINISH_VARIANTS = {
    full:   { freeArea: true,  remnants: true },   // acabamento completo (histórico)
    plain:  { freeArea: false, remnants: true },   // sem encaixe em posição solta
    simple: { freeArea: false, remnants: false },  // layout como saiu do empacotador
  };
  // Uma consolidação pode esvaziar uma chapa e devolvê-la ao estoque: tenta nela as
  // peças que tinham ficado de fora. Devolve as que continuam sem lugar.
  function reuseFreed(sheets, unplaced, o) {
    if (!unplaced.length || !o.sizesOf) return unplaced;
    const byMat = {}, left = [];
    unplaced.forEach(it => (byMat[it.__mat] = byMat[it.__mat] || []).push(it));
    Object.keys(byMat).forEach(mat => {
      const sizes = (o.sizesOf[mat] || []).map(sz => Object.assign({}, sz, {
        qty: sz.qty - sheets.filter(s => s.material === mat && s.size === sz.id).length }));
      const res = runCascade(byMat[mat], sizes, o, (it, W, H) => packStrips(it, W, H, o, STRIP_CFGS[0]));
      sheets.push(...res.sheets); left.push(...res.unplaced);
    });
    return left;
  }
  function finishPlan(baseSheets, rawUnplaced, o, variant, report) {
    report = report || function () {};
    const sheets = baseSheets.map(s => ({ ...s, placements: s.placements.map(p => ({ ...p })) }));
    report(0.08);
    const unplaced = backfillUnplaced(sheets, rawUnplaced.slice(), o);
    report(0.22);
    consolidateSheets(sheets, o);
    report(0.34);
    if (variant.freeArea) consolidateByFreeArea(sheets, o);
    report(0.46);
    if (variant.remnants) consolidateRemnantsSafe(sheets, o);
    report(0.78);
    return { sheets, unplaced: reuseFreed(sheets, unplaced, o) };
  }
  // Roda as variantes de finalização que fazem sentido para a prioridade e
  // devolve a melhor. Em 'area' só a completa (comportamento de sempre).
  function finishBest(baseSheets, rawUnplaced, o, report) {
    // a mais leve primeiro: se o tempo acabar, ao menos ela está pronta
    const names = (!o.priority || o.priority === 'area') ? ['full'] : ['simple', 'plain', 'full'];
    let best = null, bestScore = null;
    o = Object.assign({}, o, { costCache: null }); // aqui as chapas mudam
    const t0 = Date.now();
    names.forEach((n, i) => {
      o.deadline = t0 + FINISH_MS * (i + 1) / names.length;
      const res = finishPlan(baseSheets, rawUnplaced, o, FINISH_VARIANTS[n],
        f => report(((i + f) / names.length) * 0.78));
      const sc = score(res, o);
      if (better(sc, bestScore, o.weights, o.priority)) { best = res; bestScore = sc; }
    });
    return best;
  }

  // ---- Busca: testa estratégias em passos curtos, guardando o melhor plano de
  // cada material. Quem chama step() decide quando parar; result() entrega o
  // melhor até então. Duas fases:
  //   rápida   — lista fixa de estratégias (tiras, faixas, encaixe guloso);
  //   profunda — desmonta 1 a 3 chapas do melhor plano e as remonta com tiras
  //              sorteadas, ficando com o resultado quando ele melhora. É ela que
  //              elimina chapas e encaixa peças que a lista fixa deixa de fora.
  function createSearch(panels, stockList, options) {
    const o = Object.assign({ kerf: 0, considerMaterial: true, considerGrain: true, allowRotate: true, weights: defaultWeights(), priority: 'area' }, options);
    o.costCache = new WeakMap();
    const groupsMap = {};
    expand(panels).forEach(it => { const key = o.considerMaterial ? it.material : '__all__'; (groupsMap[key] = groupsMap[key] || []).push(it); });
    const groups = Object.keys(groupsMap).map(material => {
      const items = groupsMap[material];
      // só chapas com ESTE material; material vazio não conta (fora do cálculo)
      const sizes = aggregateSizes(stockList.filter(s => !o.considerMaterial || (s.material && s.material === material)));
      const matName = o.considerMaterial ? material : 'Geral';
      items.forEach(it => { it.__mat = matName; });
      annotateGroups(items, GROUP_TOL); // peças similares (<=5cm) usam a maior medida
      return { items, sizes, best: { sheets: [], unplaced: items }, bestScore: null, ref: null };
    });

    // Fica com o plano `res` se ele for melhor. A tolerância de aproveitamento do
    // better() não é transitiva: aceitando "só 3% pior, mas mais simples" várias
    // vezes seguidas o plano escorregaria sem limite. Por isso g.ref guarda a
    // melhor ocupação já vista e nada fica além da tolerância abaixo DELA.
    const slack = o.priority === 'simple' ? 0.08 : o.priority === 'balanced' ? 0.03 : 0;
    function offer(g, res) {
      const sc = score(res, o), b = g.bestScore;
      const take = () => { g.best = res; g.bestScore = sc; return true; };
      if (!b || sc.unplaced !== b.unplaced || sc.sheets !== b.sheets) {
        if (b && !better(sc, b, o.weights, o.priority)) return false;
        g.ref = sc.fills;
        return take();
      }
      if (slack) {
        if (cmpFillsHead(sc.fills, g.ref, slack) < 0) return false;
        if (cmpFillsHead(sc.fills, g.ref, 1e-6) > 0) {
          g.ref = sc.fills;
          if (cmpFillsHead(b.fills, g.ref, slack) < 0) return take();
        }
      }
      return better(sc, b, o.weights, o.priority) ? take() : false;
    }

    // ---- fase rápida: lista fixa, uma estratégia por passo e por material ----
    const orderKeys = Object.keys(ORDERS);
    const prefs = ['maxrect', 'wide', 'tall'], modes = ['bssf', 'tl', 'baf'];
    const strategies = [(it, W, H) => packMaxFill(it, W, H, o)];
    STRIP_CFGS.forEach(cfg => strategies.push((it, W, H) => packStrips(it, W, H, o, cfg)));
    for (const axis of ['v', 'h']) for (const groupTol of [0, GROUP_TOL]) for (const ok of orderKeys)
      strategies.push((it, W, H) => packShelf(it, W, H, o, { axis, groupTol, order: it.slice().sort(ORDERS[ok]) }));
    for (const ok of orderKeys) for (const pref of prefs) for (const mode of modes) for (const place of ['first', 'best']) for (const block of [false, true]) for (const gr of [false, true])
      strategies.push((it, W, H) => packOnce(it.slice().sort(ORDERS[ok]), W, H, o, pref, mode, place, block, gr));
    const totalDet = strategies.length * groups.length;
    let detIdx = 0;

    // ---- fase profunda ----
    let rng = 2463534242;
    function rand() { rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5; rng >>>= 0; return rng / 4294967296; }
    const pick = a => a[Math.floor(rand() * a.length)];
    function shuffle(arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
    let deepIdx = 0;

    function rebuild(g) {
      const { sheets, unplaced } = g.best;
      if (!sheets.length) return false;
      // escolhe as chapas a desmontar; metade das vezes inclui a mais vazia
      const n = Math.min(sheets.length, 1 + Math.floor(rand() * 3) || 1);
      const chosen = new Set();
      if (rand() < 0.5) {
        const use = sheets.map(s => sheetArea(s) / (s.W * s.H));
        chosen.add(use.indexOf(Math.min(...use)));
      }
      while (chosen.size < n) chosen.add(Math.floor(rand() * sheets.length));
      const keep = sheets.filter((_, i) => !chosen.has(i)), out = sheets.filter((_, i) => chosen.has(i));
      const pool = unplaced.concat(...out.map(s => s.placements.map(p => p.it)));
      // estoque disponível: o que as chapas desmontadas devolvem + o que nunca foi
      // usado (tamanho maior que os desmontados só se há peça de fora)
      const maxId = Math.max(...out.map(s => s.size));
      const sizes = g.sizes.map(sz => Object.assign({}, sz, {
        qty: (sz.id <= maxId || unplaced.length) ? sz.qty - keep.filter(s => s.size === sz.id).length : 0,
      }));
      let run;
      if (rand() < 0.8) {
        const cfg = Object.assign({}, pick(STRIP_CFGS), { rand, spread: pick([0.1, 0.3, 0.6, 1]) });
        if (rand() < 0.7) cfg.mode = 'density';
        run = (it, W, H) => packStrips(it, W, H, o, cfg);
      } else {
        const ok = pick(orderKeys), mix = rand() < 0.75, pref = pick(prefs), mode = pick(modes), block = rand() < 0.5;
        run = (it, W, H) => {
          const list = it.slice().sort(ORDERS[ok]);
          return packOnce(mix ? shuffle(list) : list, W, H, o, pref, mode, 'best', block, false);
        };
      }
      const res = runCascade(pool, sizes, o, run);
      return offer(g, { sheets: keep.concat(res.sheets), unplaced: res.unplaced });
    }

    function step() {
      if (!groups.length) return { improved: false, det: 0, totalDet: 0, fast: false };
      if (detIdx < totalDet) {
        const g = groups[detIdx % groups.length], run = strategies[Math.floor(detIdx / groups.length)];
        detIdx++;
        return { improved: offer(g, runCascade(g.items, g.sizes, o, run)), det: detIdx, totalDet, fast: true };
      }
      return { improved: rebuild(groups[deepIdx++ % groups.length]), det: detIdx, totalDet, fast: false };
    }

    // onStage(frac) — callback opcional de progresso (0..1) da finalização.
    function result(onStage) {
      const report = typeof onStage === 'function' ? onStage : function () {};
      const base = [], rawUnplaced = [];
      groups.forEach(g => { base.push(...g.best.sheets); rawUnplaced.push(...g.best.unplaced); });
      // Finaliza (uma ou várias variantes, conforme a prioridade) sobre cópias
      o.sizesOf = {};
      groups.forEach(g => { o.sizesOf[g.items[0].__mat] = g.sizes; });
      const fin = finishBest(base, rawUnplaced, o, report);
      const sheets = fin.sheets;
      // Numera por (material + nome do estoque) após a consolidação
      const count = {};
      sheets.forEach(s => { const k = s.material + '|' + (s.stockName || ''); s.index = count[k] = (count[k] || 0) + 1; });
      report(0.82);
      refineOffcuts(sheets); // decomposição ótima das sobras (só no resultado mostrado)
      report(0.92);
      const byMaterial = {};
      sheets.forEach(s => {
        const m = byMaterial[s.material] || (byMaterial[s.material] = { sheets: 0, pieces: 0, area: 0, usedArea: 0, cuts: 0 });
        // Cada corte de ponta a ponta divide um grupo em dois: separar N peças
        // exige sempre N-1 cortes, em qualquer ordem (refilos não entram).
        s.cuts = Math.max(0, s.placements.length - 1);
        m.sheets++; m.cuts += s.cuts; m.area += s.W * s.H;
        m.pieces += s.placements.length; m.usedArea += sheetArea(s);
        delete s.size;
        s.placements.forEach(p => { delete p.it; }); // referência interna da busca
      });
      return { sheets, unplaced: fin.unplaced, byMaterial };
    }

    // Melhor plano até agora, sem o acabamento (leitura barata para a tela).
    function summary() {
      return groups.reduce((a, g) => ({ sheets: a.sheets + g.best.sheets.length, unplaced: a.unplaced + g.best.unplaced.length }), { sheets: 0, unplaced: 0 });
    }

    return { step, result, totalDet, summary, groups: groups.length };
  }

  // Cálculo direto, com nº fixo de passos (determinístico): usado pelo lab/.
  function optimize(panels, stockList, options) {
    const search = createSearch(panels, stockList, options);
    for (let i = search.totalDet + 300; i > 0; i--) search.step();
    return search.result();
  }

  global.Optimizer = { optimize, createSearch, defaultWeights, refineOffcuts, operCost, guillotineCost };
})(window);
