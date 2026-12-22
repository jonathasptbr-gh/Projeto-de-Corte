/* ============================================================
 * lab/test.js — portão da publicação: `node lab/test.js`.
 *
 * Roda no GitHub Actions antes de cada deploy; se falhar, o site
 * continua na versão anterior. Leva cerca de 1 minuto. As quantidades
 * de passos são fixas, então o resultado não depende da máquina — só
 * os testes de tempo usam relógio, com folga larga.
 * ============================================================ */
'use strict';
const load = require('./load');
const { REAIS } = require('./cases');
const { validate, metrics } = require('./validate');
const Optimizer = load('optimizer.js', 'Optimizer');

let failed = 0;
const check = (name, ok, info) => { if (!ok) failed++; console.log(`${ok ? '  ok  ' : 'FALHOU'} ${name}${info ? ' — ' + info : ''}`); };

const MAT = '#ffffff|18';
const piece = (width, length, qty, name, grain) => ({ width, length, qty, name, material: MAT, grain: grain || '', bands: {} });
const sheet = (width, length, qty, grain) => ({ width, length, qty, name: 'Chapa', material: MAT, grain: grain || '' });
function plan(cs, deepSteps, priority) {
  const s = Optimizer.createSearch(cs.panels, cs.stock, { kerf: cs.kerf, priority: priority || 'balanced' });
  for (let i = s.totalDet + deepSteps; i > 0; i--) s.step();
  return s.result();
}

// ---------- 1. qualidade: os planos reais não podem piorar ----------
const FLOOR = { // [chapas, ocupação mínima da 1ª chapa]
  0: [1, 0.79], 1: [3, 0.95], 2: [2, 0.93], 3: [1, 0.80],
};
REAIS.forEach((cs, i) => {
  const res = plan(cs, 200), m = metrics(res), v = validate(cs, res);
  check(cs.name, v.ok && m.unplaced === 0 && m.sheets <= FLOOR[i][0] && m.fills[0] >= FLOOR[i][1] - 1e-3,
    `${m.sheets} chapa(s), ${m.fillStr}` + (v.ok ? '' : ' · ' + v.errs[0]));
});

// ---------- 2. tempo: muitas peças pequenas repetidas (já travou o app) ----------
[
  ['100 peças iguais', [piece(10, 30, 100, 'a')]],
  ['999 peças pequenas', [piece(20, 30, 999, 'a')]],
  ['300 peças em 5 medidas', [piece(40, 60, 60, 'a'), piece(30, 50, 60, 'b'), piece(20, 40, 60, 'c'), piece(10, 70, 60, 'd'), piece(15, 35, 60, 'e')]],
].forEach(([name, panels]) => {
  const cs = { panels, stock: [sheet(184, 274, 99)], kerf: 0.8 };
  const t0 = Date.now(), res = plan(cs, 20), ms = Date.now() - t0, v = validate(cs, res);
  check(name, v.ok && res.unplaced.length === 0 && ms < 30000, `${(ms / 1000).toFixed(1)}s, ${res.sheets.length} chapa(s)` + (v.ok ? '' : ' · ' + v.errs[0]));
});

{ // uma peça por chapa: acima de 300 chapas as peças sumiam do resultado
  const res = plan({ panels: [piece(120, 200, 320, 'a')], stock: [sheet(184, 274, 999)], kerf: 0.8 }, 0);
  const n = res.sheets.reduce((a, s) => a + s.placements.length, 0);
  check('320 portas, uma por chapa', n === 320 && !res.unplaced.length, `${n} peças em ${res.sheets.length} chapas`);
}

// ---------- 3. validade: projetos aleatórios com tudo misturado ----------
let seed = 20250;
const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1)), pick = a => a[int(0, a.length - 1)];
let bad = 0, first = '';
const TOTAL = 250;
for (let n = 0; n < TOTAL; n++) {
  const dec = pick([1, 10, 100]), dim = (a, b) => Math.round((a + rnd() * (b - a)) * dec) / dec;
  const grains = pick([[''], ['v'], ['v', 'h', '']]);
  const cs = { kerf: pick([0, 0.3, 0.8, 1.2]), panels: [], stock: [] };
  for (let i = int(1, 6); i > 0; i--) cs.panels.push(piece(dim(5, 90), dim(8, 130), pick([1, 2, 3, 5, 8]), 'p' + i, pick(grains)));
  for (let i = int(1, 3); i > 0; i--) cs.stock.push(sheet(pick([60, 97.5, 100, 184]), pick([90, 120, 274]), pick([1, 1, 2, 99]), pick(grains)));
  const v = validate(cs, plan(cs, 150, pick(['area', 'balanced', 'simple'])));
  if (!v.ok) { bad++; first = first || v.errs[0] + ' em ' + JSON.stringify(cs); }
}
check(`${TOTAL} projetos aleatórios (vários tamanhos, veio, estoque limitado, kerf)`, !bad, bad ? `${bad} inválidos; ${first}` : '');

// ---------- 4. leitura do CSV ----------
const CSV = load('csv.js', 'CSV');
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got) === JSON.stringify(want) ? '' : JSON.stringify(got));
eq('números: milhar, decimal e dinheiro', ['1.250,00', '1,250.00', '12,5', '1.25', '1.250.000', 'R$ 1.250,90'].map(x => CSV.toNumber(x)).concat(CSV.toNumber('1.250', { money: true })),
  [1250, 1250, 12.5, 1.25, 1250000, 1250.9, 1250]);
{
  const p = CSV.parse('C,L,Q,Material,NOME,Enabled,Grain direction,Top band,Left band,Bottom band,Right band,Ordem\n100,50,2,MDF,Porta,true,v,,1,,,1\n90,40,1,MDF,Lado,true,,,,,x,2').panels;
  eq('"Grain direction" não vira fita', p.map(x => [x.grain, x.bands.left, x.bands.right]), [['v', true, false], ['', false, true]]);
}
{
  const r = CSV.parse('sep=;\nNome do material;Peça;Comprimento (mm);Largura (mm);Espessura (mm);Qtd\nOak;Lateral;700;400,5;18;2\nOak;Ruim;;400;18;1\nOak;Zero;700;400;18;0');
  eq('medidas em mm e nome da peça', r.panels.map(x => [x.name, x.material, x.length, x.width, x.thickness, x.qty]), [['Lateral', 'Oak', 70, 40.05, 18, 2]]);
  check('linhas ignoradas geram aviso', r.warnings.length === 2, r.warnings.join(' | '));
}
eq('"Fita dir." é a direita', CSV.parse('C;L;Fita esq.;Fita dir.\n70;40;x;\n70;40;;x').panels.map(x => [x.bands.left, x.bands.right]), [[true, false], [false, true]]);
eq('milhar em coluna de mm', CSV.parse('Comprimento (mm);Largura (mm)\n2.750;700.000\n1.250,5;400').panels.map(x => [x.length, x.width]), [[275, 70], [125.05, 40]]);
eq('separador por tabulação', CSV.parse('Comprimento\tLargura\tQtd\n70\t40\t3').panels.map(x => [x.length, x.width, x.qty]), [[70, 40, 3]]);
eq('fita e "sem material" vão e voltam', CSV.parse('C;L;Material;Top band;Left band;Right band\n70;40;Sem material;45 #8a5a2b;não;x').panels.map(x => [x.material, x.bands]),
  [['', { top: { w: 45, color: '#8a5a2b' }, left: false, bottom: false, right: true }]]);
eq('arquivo do Excel em Windows-1252', CSV.decode(Buffer.from('Peça;Armário', 'latin1')), 'Peça;Armário');
eq('arquivo em UTF-8', CSV.decode(Buffer.from('Peça;Armário')), 'Peça;Armário');

// ---------- 5. fita do orçamento ----------
{
  const Budget = load('budget.js', 'Budget');
  const door = (x, y, w, h) => ({ sheets: [{ material: 'm', cuts: 0, placements: [{ x, y, w, h, realW: w, realH: h, bands: { left: { w: 22, color: '#ffffff', len: 200 }, right: { w: 22, color: '#ffffff', len: 200 } } }] }] });
  eq('fita não muda se a peça sair girada', [door(0, 0, 40, 200), door(0, 0, 200, 40)].map(d => Budget.metricsFromPlan(d).band22WhiteRaw), [4, 4]);
}

console.log(failed ? `\n${failed} teste(s) falharam` : '\nTudo certo');
process.exit(failed ? 1 : 0);
