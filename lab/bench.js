/* ============================================================
 * lab/bench.js — mede os planos do otimizador do app.
 *   node lab/bench.js                     casos reais, 5 s cada, equilibrado
 *   node lab/bench.js --rand 8            projetos aleatórios determinísticos
 *   node lab/bench.js --ms 20000 --prio area
 * ============================================================ */
'use strict';
const load = require('./load');
const { REAIS, randomCases } = require('./cases');
const { validate, metrics } = require('./validate');
const Optimizer = load('optimizer.js', 'Optimizer');

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1]; };
const ms = +arg('ms', 5000), priority = arg('prio', 'balanced'), rand = +arg('rand', 0);

(rand ? randomCases(rand, +arg('seed', 1000)) : REAIS).forEach(cs => {
  const search = Optimizer.createSearch(cs.panels, cs.stock, { kerf: cs.kerf, priority });
  const t0 = Date.now();
  let gain = 0;
  while (Date.now() - t0 < ms) if (search.step().improved) gain = Date.now() - t0;
  const res = search.result(), m = metrics(res), c = Optimizer.operCost(res, cs.kerf), v = validate(cs, res);
  console.log(`${cs.name}\n  chapas=${m.sheets} fora=${m.unplaced} · ${m.fillStr}` +
    `\n  cortes=${c.cuts} giros=${c.turns} estágios=${c.stages} · última melhora em ${(gain / 1000).toFixed(1)}s` +
    (v.ok ? '' : `\n  PLANO INVÁLIDO: ${v.errs.slice(0, 4).join(' | ')}`));
});
