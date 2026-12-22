/* ============================================================
 * csv.js — Leitor de CSV tolerante a formatos.
 * Identifica as colunas pelos NOMES do cabeçalho (não pela
 * ordem), suportando os dois modelos conhecidos:
 *
 *  A) Grupo, Peça, Quantidade, Comprimento(cm), Largura(cm),
 *     Espessura(cm), Material
 *  B) C, L, Q, Material, NOME, Enabled, Grain direction,
 *     Top band, Left band, Bottom band, Right band, Ordem
 *
 * Trata BOM, aspas, vírgula decimal, milhar, separador , ; ou
 * tabulação, medidas em (mm) e arquivos em Windows-1252.
 * Devolve { panels:[{length,width,qty,material,name,grain,
 *           bands,thickness}], warnings:[], maybeMm }
 * (medidas em cm; thickness em mm)
 * ============================================================ */
(function (global) {
  'use strict';

  const MAX_QTY = 999; // teto por linha — manter igual ao do app.js

  function splitLine(line, sep) {
    const out = [];
    let cur = '', inq = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (inq && line[i + 1] === '"') { cur += '"'; i++; }
        else inq = !inq;
      } else if (c === sep && !inq) { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out.map(s => s.trim());
  }

  // Separador = o que mais aparece no cabeçalho (";" , "," ou tabulação).
  function detectSep(head) {
    let best = ',', n = 0;
    [';', ',', '\t'].forEach(c => { const k = head.split(c).length - 1; if (k > n) { n = k; best = c; } });
    return best;
  }

  // Número digitado ou importado → Number (NaN se vazio/inválido). É o leitor
  // único do app. Com ponto E vírgula, o último é o decimal ("1.250,00" = 1250);
  // um separador repetido é de milhar ("1.250.000"). Um ponto sozinho é decimal,
  // menos em dinheiro (opts.money), onde "1.250" é mil duzentos e cinquenta.
  function toNumber(v, opts) {
    if (v == null) return NaN;
    let s = String(v).replace(/[\s\u00a0]|R\$/g, '');
    const dot = s.lastIndexOf('.'), com = s.lastIndexOf(',');
    if (dot >= 0 && com >= 0) {
      const dec = dot > com ? '.' : ',';
      s = s.split(dec === '.' ? ',' : '.').join('').replace(dec, '.');
    } else if (/^-?\d{1,3}([.,]\d{3}){2,}$/.test(s) || (opts && opts.money && /^-?\d{1,3}\.\d{3}$/.test(s))) {
      s = s.replace(/[.,]/g, '');
    } else s = s.replace(',', '.');
    return s === '' ? NaN : parseFloat(s);
  }

  // Bytes → texto. O "CSV" comum do Excel em português vem em Windows-1252; lido
  // como UTF-8, "Peça" perderia o acento e a coluna do nome não seria achada.
  function decode(buffer) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
    catch (e) { return new TextDecoder('windows-1252').decode(buffer); }
  }

  function truthy(v) {
    const s = String(v || '').trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'sim' || s === 'yes' || s === 'verdadeiro';
  }

  // Conserta texto com encoding duplo (UTF-8 lido como Latin-1), comum em
  // exports do Windows: "PeÃ§a" → "Peça", "ï»¿" → BOM. Só age se detectar sinais.
  function repairEncoding(s) {
    if (!/Ã.|Â.|ï»¿|Ã§|Ã©|Ã£/.test(s)) return s;
    try {
      const fixed = decodeURIComponent(escape(s));
      return fixed;
    } catch (e) { return s; }
  }

  // Normaliza um cabeçalho: minúsculas, sem acentos, só letras/números.
  function normHead(h) {
    return String(h || '')
      .replace(/^﻿/, '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  // Acha as colunas pelo nome. A ordem importa: cada coluna só serve a um campo e
  // a palavra mais específica vem antes — "Grain direction" não pode virar a fita
  // da direita por conter "dir", nem "Nome do material" virar o nome da peça.
  function buildMap(H) {
    const used = new Set();
    const find = (exact, contains) => {
      const ok = i => i >= 0 && !used.has(i);
      let at = -1;
      for (const k of exact) if (at < 0) at = H.findIndex((h, i) => ok(i) && h === k);
      for (const k of contains) if (at < 0) at = H.findIndex((h, i) => ok(i) && h.includes(k));
      if (at >= 0) used.add(at);
      return at;
    };
    const m = {};
    m.top = find(['topband'], []); m.left = find(['leftband'], []);
    m.bottom = find(['bottomband'], []); m.right = find(['rightband'], []);
    m.length = find(['c'], ['comprimento', 'length']);
    m.width = find(['l'], ['largura', 'width']);
    m.qty = find(['q'], ['quantidade', 'qtd', 'quant']);
    m.thickness = find([], ['espessura', 'thickness', 'espesura']);
    m.material = find(['material'], ['material']);
    m.grain = find([], ['grain', 'grao', 'veio']);
    m.enabled = find([], ['enabled', 'ativo']);
    m.name = find(['nome', 'peca'], ['nome', 'peca', 'label']);
    if (m.top < 0) m.top = find([], ['top']);
    if (m.left < 0) m.left = find([], ['left', 'esq']);
    if (m.bottom < 0) m.bottom = find([], ['bottom', 'base', 'inferior']);
    if (m.right < 0) m.right = find(['dir', 'fitadir', 'bordadir'], ['right', 'direit']);
    // outras abreviações: o nome TERMINA em "dir" ("direction" não)
    if (m.right < 0) m.right = H.findIndex((h, i) => !used.has(i) && /dir$/.test(h));
    return m;
  }

  // Célula de fita: vazia/0/não → sem fita; "45 #8a5a2b" (exportação do app) →
  // largura e cor; qualquer outra marca → fita padrão.
  function bandCell(v) {
    const s = String(v || '').trim().toLowerCase();
    if (/^(|0|-|n|nao|não|false|falso|no)$/.test(s)) return false;
    const m = s.match(/^(22|45)(?:\s*mm)?(?:\s*(#[0-9a-f]{6}))?$/);
    return m ? { w: +m[1], color: m[2] || '' } : true;
  }

  // Medida → cm. Em coluna de mm, "2.750" é 2750 (milhar), desde que dê um
  // tamanho possível: "700.000" é 700 com três casas decimais.
  function measure(v, div) {
    if (div === 10) { const t = toNumber(v, { money: true }); if (t <= 6000) return t / 10; }
    return toNumber(v) / div;
  }

  // Peça desligada do plano, na exportação do app.
  const NO_MATERIAL = 'Sem material';

  function parse(text) {
    text = repairEncoding(String(text || '')).replace(/﻿/g, '');
    const lines = text.split(/\r?\n/);
    const warnings = [];

    // 1ª linha não-vazia = cabeçalho
    let hi = lines.findIndex(l => l.trim() !== '');
    // "sep=;" é uma instrução do Excel, não o cabeçalho
    const decl = hi >= 0 && lines[hi].match(/^"?sep=(.)"?\s*$/i);
    if (decl) hi = lines.findIndex((l, i) => i > hi && l.trim() !== '');
    if (hi < 0) return { panels: [], warnings: ['CSV vazio.'] };
    const sep = decl ? decl[1] : detectSep(lines[hi]);

    const rawHead = splitLine(lines[hi], sep);
    // a unidade entre parênteses não faz parte do nome da coluna
    const H = rawHead.map(h => normHead(h.replace(/\(\s*(mm|cm)\s*\)/i, '')));
    const map = buildMap(H);

    if (map.length < 0 || map.width < 0) {
      return { panels: [], warnings: ['Não encontrei as colunas de comprimento/largura no cabeçalho.'] };
    }

    // Unidade no cabeçalho: (mm) → mm; sem nada escrito, cm.
    const inMm = i => i >= 0 && /mm\b/i.test(rawHead[i] || '');
    const inCm = i => i >= 0 && /cm\b/i.test(rawHead[i] || '');
    const lenDiv = inMm(map.length) ? 10 : 1, widDiv = inMm(map.width) ? 10 : 1;
    const thMul = inMm(map.thickness) ? 1 : 10; // espessura sai em mm
    const get = (cols, i) => (i >= 0 && i < cols.length) ? cols[i] : '';

    const panels = [];
    for (let r = hi + 1; r < lines.length; r++) {
      if (lines[r].trim() === '') continue;
      const cols = splitLine(lines[r], sep);

      if (cols.every(x => x === '')) continue; // linha só de separadores (Excel)
      if (map.enabled >= 0) {
        const e = get(cols, map.enabled);
        if (e !== '' && !truthy(e)) continue;
      }

      const name = (get(cols, map.name) || '').trim() || 'Peça';
      const skip = why => warnings.push(`Linha ${r + 1} (${name}): ${why}`);
      const c = measure(get(cols, map.length), lenDiv); // comprimento
      const l = measure(get(cols, map.width), widDiv);  // largura
      if (!(c > 0) || !(l > 0)) { skip('medida inválida, não importada.'); continue; }

      const q = toNumber(get(cols, map.qty));
      if (q <= 0) { skip('quantidade zero, não importada.'); continue; }
      if (q > MAX_QTY) skip(`quantidade reduzida de ${q} para ${MAX_QTY}.`);
      const qty = Math.min(MAX_QTY, Math.max(1, Math.round(q || 1)));
      let material = (get(cols, map.material) || '').trim() || 'Padrão';
      if (material.toLowerCase() === NO_MATERIAL.toLowerCase()) material = '';

      let thickness = 0;
      if (map.thickness >= 0) {
        const tv = toNumber(get(cols, map.thickness));
        if (tv > 0) thickness = Math.round(tv * thMul);
      }

      const grain = (get(cols, map.grain) || '').trim().toLowerCase();
      const bands = {
        top: bandCell(get(cols, map.top)), left: bandCell(get(cols, map.left)),
        bottom: bandCell(get(cols, map.bottom)), right: bandCell(get(cols, map.right)),
      };

      panels.push({
        length: c, width: l, qty, material, name, thickness,
        grain: grain === 'h' || grain === 'v' ? grain : '',
        bands,
      });
    }

    if (!panels.length) warnings.unshift('Nenhuma peça válida encontrada no CSV.');
    // Sem unidade no cabeçalho e a maioria das peças maior que qualquer chapa em
    // cm → devem ser milímetros. Quem decide é o usuário, no app.
    const big = panels.filter(p => Math.max(p.length, p.width) > 300).length;
    const maybeMm = !inMm(map.length) && !inCm(map.length) && big * 2 > panels.length;
    return { panels, warnings, maybeMm };
  }

  // ---- Geração de CSV (round-trip: re-importável pelo parser acima) ----
  // Usa ';' como separador e vírgula decimal (padrão pt-BR/Excel).
  function csvCell(v, sep) {
    const s = String(v == null ? '' : v);
    return new RegExp('["\\n\\r' + sep + ']').test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function stringify(rows, headers, sep) {
    sep = sep || ';';
    const head = headers.map(h => csvCell(h.label, sep)).join(sep);
    const body = rows.map(r => headers.map(h => csvCell(r[h.key], sep)).join(sep)).join('\r\n');
    return head + '\r\n' + body + '\r\n';
  }

  global.CSV = { parse, stringify, toNumber, decode, NO_MATERIAL };
})(window);
