// Executa o otimizador em background, liberando a thread principal.
//
// Mensagens recebidas: { panels, stockList, options } inicia; { type:'stop' }
// encerra a busca e entrega o melhor plano até o momento.
// Mensagens enviadas:  progress → finalize (0..1) → done.
self.window = self; // optimizer.js usa (function(global){...})(window)
importScripts('./optimizer.js');

const TIME_LIMIT_MS = 60000; // teto do cálculo; a parada manual vale a qualquer momento
const SLICE_MS = 40;         // a cada fatia devolve o controle para o 'stop' ser lido
// Encerra antes do teto quando a busca estagna: muitas tentativas seguidas sem
// melhora, ou um bom tempo parado (projetos grandes têm tentativas mais lentas).
const IDLE_TRIES = 3000, IDLE_MS = 12000;

let stopped = false;

self.onmessage = function (e) {
  if (e.data && e.data.type === 'stop') { stopped = true; return; }
  run(e.data);
};

function run({ panels, stockList, options }) {
  const search = self.Optimizer.createSearch(panels, stockList, options);
  const t0 = Date.now();
  let tries = 0, lastGain = t0, info;

  function slice() {
    const until = Date.now() + SLICE_MS;
    let now;
    do {
      info = search.step();
      now = Date.now();
      if (info.improved || info.fast) { tries = 0; lastGain = now; } else tries++;
    } while (now < until);
    const elapsed = now - t0;
    self.postMessage({ type: 'progress', det: info.det, totalDet: info.totalDet, fast: info.fast,
      ms: elapsed, limit: TIME_LIMIT_MS, best: search.summary() });
    const idle = now - lastGain;
    if (stopped || elapsed >= TIME_LIMIT_MS ||
        tries >= IDLE_TRIES * search.groups || (idle >= IDLE_MS && idle >= elapsed * 0.4)) finish();
    else setTimeout(slice, 0);
  }

  function finish() {
    const result = search.result(frac => self.postMessage({ type: 'finalize', frac }));
    result.__refined = true; // sobras já decompostas: a tela não precisa refazer
    self.postMessage({ type: 'done', result });
  }

  slice();
}
