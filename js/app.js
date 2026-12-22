/* ============================================================
 * app.js — Controlador principal do PWA Projeto de Corte.
 * ============================================================ */
(function () {
  'use strict';

  const $ = sel => document.querySelector(sel);
  const $$ = sel => Array.from(document.querySelectorAll(sel));

  // ---------- Estado / Projetos ----------
  function emptyData() {
    return {
      panels: [],
      stock: [{ width: 184, length: 274, qty: 5, material: '', name: 'Chapa' }],
      // kerf + prioridade do plano (material/grão/labels/pesos seguem fixos no padrão)
      options: { kerf: 0.8, priority: 'balanced' },
      materialColors: {},
      materialNames: {},
      materials: [],
      budgetQtys: {},
      budgetCfg: Budget.defaultCfg(),
      budgetDescription: '',
      budgetPhoto: '',
      // Catálogo dos módulos do orçamento (relatório geral, análise por m³):
      budgetModules: [],       // [{id,category,material,width,height,depth,qty}] em cm
      plan: null,
    };
  }
  let state = emptyData();                 // dados do projeto ativo (referência viva)
  // Categorias de módulo (tipo de móvel) — lista GLOBAL, compartilhada entre os
  // projetos, p/ o mesmo módulo ter sempre o mesmo nome e agrupar na análise.
  const DEFAULT_MODULE_CATEGORIES = ['Armário aéreo', 'Armário inferior', 'Balcão', 'Bancada', 'Cabeceira',
    'Gaveteiro', 'Guarda-roupa', 'Mesa', 'Nicho', 'Painel', 'Prateleira', 'Torre'];
  let db = { projects: [], activeId: null, budgetGlobal: { items: Budget.defaultItems() }, moduleCategories: DEFAULT_MODULE_CATEGORIES.slice() };
  const DB_KEY = 'projeto-corte-db-v1';
  const OLD_KEY = 'projeto-corte-v1';
  const MAX_QTY = 999; // teto de quantidade por linha (peças/estoque) — evita travar a busca
  // Prioridade do plano: decide o desempate entre planos com o mesmo número de
  // chapas — aproveitamento de área ou custo de execução (cada giro de 90° é um
  // reposicionamento na máquina; cada estágio, uma nova rodada de cortes).
  const PRIORITIES = {
    balanced: 'Enche as chapas e, entre planos equivalentes, escolhe o mais simples de cortar.',
    area:     'Só aproveitamento: chapas mais cheias, mesmo que o corte fique mais trabalhoso.',
    simple:   'Menos giros de 90° e menos estágios de guilhotina, cedendo um pouco de aproveitamento.',
  };
  // "Sem material" (material vazio) = peça FORA do plano de corte (símbolo —).
  // Serve para desligar peças sem excluí-las.
  // Versão exibida no cabeçalho. Reflete o app.js carregado na tela (útil para
  // saber se o cache do Service Worker já atualizou). Manter igual ao N de sw.js.
  const APP_VERSION = 'v138';

  const clampQty = v => Math.min(MAX_QTY, Math.max(1, Math.round(parseNum(v) || 1)));

  // seleção rápida
  let selectMode = false;
  const selected = new Set();

  function genId() { return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function activeProject() { return db.projects.find(p => p.id === db.activeId) || null; }

  // Aceita formato antigo (string) e novo (array) de nomes nativos.
  function coerceNames(obj) {
    const out = {};
    if (obj && typeof obj === 'object') Object.keys(obj).forEach(k => {
      const v = obj[k]; out[k] = Array.isArray(v) ? v.slice() : (v ? [v] : []);
    });
    return out;
  }
  // Garante todos os campos de um "data" de projeto.
  function normalizeData(d) {
    const e = emptyData(); d = d || {};
    // Migração: material "Nenhum" (v48) virou "Sem material" (vazio).
    if (Array.isArray(d.panels)) d.panels.forEach(p => {
      if (!p) return;
      if (p.material === 'Nenhum') p.material = '';
      // Fita: booleano (antigo) ou cor/largura global (v52) → objeto por lado {w,color}.
      const b = p.bands;
      if (b && typeof b === 'object') ['top', 'left', 'bottom', 'right'].forEach(s => {
        const v = b[s];
        if (!v) { b[s] = false; return; }
        if (typeof v === 'object') { b[s] = { w: v.w === 45 ? 45 : 22, color: v.color || p.bandColor || '' }; }
        else b[s] = { w: p.bandWidth === 45 ? 45 : 22, color: p.bandColor || '' };
      });
      delete p.bandColor; delete p.bandWidth;
    });
    if (Array.isArray(d.stock)) d.stock.forEach(s => { if (s && s.material === 'Nenhum') s.material = ''; });
    // Migração (v128): "Maple" acompanhado de outro nome é formato (tábua) e
    // não material — sai dos nomes nativos e da cor derivada deles.
    const names = coerceNames(d.materialNames);
    const colors = (d.materialColors && typeof d.materialColors === 'object') ? Object.assign({}, d.materialColors) : {};
    Object.keys(names).forEach(k => {
      const arr = names[k];
      if (!arr.some(n => /\bmaple\b/i.test(n))) return;
      const legacy = matchColorWord(arr[0]); // cor que o nome antigo gerava
      const clean = [];
      arr.forEach(n => { const c = stripMaple(n); if (c && clean.indexOf(c) < 0) clean.push(c); });
      names[k] = clean;
      // Só recalcula a cor se ela era a auto-atribuída (não uma escolha do usuário).
      if (legacy && colors[k] && String(colors[k]).toLowerCase() === String(legacy).toLowerCase()) {
        colors[k] = colorFromName(clean[0]) || legacy;
      }
    });
    // Migrar quantidades do formato antigo (budgetItems.qty → budgetQtys).
    const budgetQtys = d.budgetQtys ? Object.assign({}, d.budgetQtys) : {};
    if (Array.isArray(d.budgetItems) && !d.budgetQtys) {
      d.budgetItems.forEach(it => { if (it.key && it.type !== 'auto' && it.qty) budgetQtys[it.key] = it.qty; });
    }
    // Migrar budgetCfg: campos antigos (markupPct/pixPct) são descartados.
    const dc = d.budgetCfg || {};
    const out = {
      panels: Array.isArray(d.panels) ? d.panels : e.panels,
      stock: Array.isArray(d.stock) ? d.stock : e.stock, // vazio é vazio: o usuário pode ter excluído tudo
      // kerf + prioridade persistem; demais configs foram removidas (ignora valores antigos)
      options: {
        kerf: (d.options && isFinite(parseFloat(d.options.kerf))) ? clampKerf(d.options.kerf) : e.options.kerf,
        priority: PRIORITIES[d.options && d.options.priority] ? d.options.priority : e.options.priority,
      },
      materialColors: colors,
      materialNames: names,
      materials: Array.isArray(d.materials) ? d.materials.slice() : [],
      budgetQtys,
      budgetCfg: {
        laborPct:     dc.laborPct     != null ? dc.laborPct     : e.budgetCfg.laborPct,
        complexidade: dc.complexidade != null ? dc.complexidade : e.budgetCfg.complexidade,
        // daysPerPiece (v83) migra para daysPerUnit
        daysPerUnit:  dc.daysPerUnit  != null ? dc.daysPerUnit  : (dc.daysPerPiece != null ? dc.daysPerPiece : e.budgetCfg.daysPerUnit),
        entradaPct:   dc.entradaPct   != null ? dc.entradaPct   : e.budgetCfg.entradaPct,
        credit6xFee:    dc.credit6xFee    != null ? dc.credit6xFee    : e.budgetCfg.credit6xFee,
        credit12xFee:   dc.credit12xFee   != null ? dc.credit12xFee   : e.budgetCfg.credit12xFee,
        pixDiscountPct: dc.pixDiscountPct != null ? dc.pixDiscountPct : e.budgetCfg.pixDiscountPct,
      },
      budgetDescription: d.budgetDescription || '',
      budgetPhoto: d.budgetPhoto || '',
      budgetModules: Array.isArray(d.budgetModules) ? d.budgetModules.filter(m => m && typeof m === 'object').map(normalizeModule) : [],
      plan: (d.plan && typeof d.plan === 'object' && Array.isArray(d.plan.sheets)) ? d.plan : null,
    };
    return out;
  }
  function normalizeModule(m) {
    const n = v => { const x = parseFloat(v); return isFinite(x) && x > 0 ? x : 0; };
    return {
      id: m.id || genId(),
      // categoria = "tipo de móvel" (nome repetido entre projetos p/ agrupar na análise);
      // v135 chamava de name. material = CHAVE do material do projeto (como nas peças).
      category: String(m.category != null ? m.category : (m.name || '')).trim(), material: String(m.material || ''),
      width: n(m.width), height: n(m.height), depth: n(m.depth),
      qty: Math.max(1, Math.min(MAX_QTY, Math.round(n(m.qty) || 1))),
    };
  }
  // Volume (m³) de um módulo: L × A × P (cm) × quantidade.
  function moduleVolume(m) { return (m.width * m.height * m.depth * (m.qty || 1)) / 1e6; }
  function makeProject(name, data) {
    return { id: genId(), name: name || 'Projeto', createdAt: Date.now(), updatedAt: Date.now(), data: normalizeData(data) };
  }

  // Migração (v115): "Fixação" deixou de ser auto-value (subtotal = qty em R$ via
  // cfg.fixacaoRate) e virou item 'auto' normal — o VALOR UNITÁRIO do item é a
  // constante que multiplica a quantidade automática (totalN). Herda o R$/N antigo
  // (cfg.fixacaoRate do projeto ativo, ou o 1º com valor) como valor unitário.
  function migrateFixacaoItem() {
    const items = db.budgetGlobal && db.budgetGlobal.items;
    if (!Array.isArray(items)) return;
    const fx = items.find(i => i && i.key === 'fixacao');
    if (!fx || fx.type !== 'auto-value') return;
    fx.type = 'auto'; fx.src = 'totalN';
    const order = [];
    const act = db.projects.find(p => p.id === db.activeId);
    if (act) order.push(act);
    db.projects.forEach(p => { if (p !== act) order.push(p); });
    let rate = null;
    for (const p of order) {
      const r = p && p.data && p.data.budgetCfg && p.data.budgetCfg.fixacaoRate;
      if (r != null) { rate = r; if (r) break; }
    }
    // fiel ao subtotal anterior (totalN × fixacaoRate); sem valor → 0 (estava "off")
    fx.price = rate != null ? rate : 0;
  }

  // Dados salvos ilegíveis: guarda uma cópia antes que a próxima gravação passe
  // por cima, e avisa (um projeto estragado não impede de abrir os outros).
  async function backupBroken(raw) {
    const prefix = DB_KEY + '-corrompido-';
    let saved = false;
    try {
      saved = Object.keys(localStorage).some(k => k.indexOf(prefix) === 0 && localStorage.getItem(k) === raw);
      if (!saved) { localStorage.setItem(prefix + Date.now(), raw); saved = true; }
    } catch (e) {}
    const msg = 'Parte dos dados salvos neste aparelho está ilegível e não pôde ser aberta.';
    if (saved) { ui.alert(msg + ' Guardei uma cópia do conteúdo original.', { title: 'Dados danificados' }); return; }
    if (await ui.confirm(msg + ' Não há espaço para guardar uma cópia aqui: baixe o conteúdo original antes de continuar, porque a próxima alteração grava por cima.',
      { title: 'Dados danificados', okText: 'Baixar cópia', cancelText: 'Descartar' })) {
      downloadBlob(new File([raw], 'projeto-corte-dados-danificados.txt', { type: 'text/plain' }), 'projeto-corte-dados-danificados.txt', 'Cópia baixada.');
    }
  }

  function load() {
    let parsed = null;
    let raw = null;
    try { raw = localStorage.getItem(DB_KEY); } catch (e) {} // armazenamento bloqueado → abre vazio
    try { parsed = JSON.parse(raw || 'null'); } catch (e) { backupBroken(raw); }
    if (parsed && Array.isArray(parsed.projects) && parsed.projects.length) {
      db = parsed;
      if (!db.budgetGlobal) {
        // Migração: herdar preços do primeiro projeto com budgetItems salvo.
        const items = Budget.defaultItems();
        for (const p of db.projects) {
          if (Array.isArray(p.data && p.data.budgetItems)) {
            items.forEach(def => { const f = p.data.budgetItems.find(i => i.key === def.key); if (f && f.price != null) def.price = f.price; });
            break;
          }
        }
        db.budgetGlobal = { items };
      } else {
        db.budgetGlobal.items = db.budgetGlobal.items || Budget.defaultItems();
      }
      db.moduleCategories = Array.isArray(db.moduleCategories) ? db.moduleCategories.filter(x => typeof x === 'string' && x.trim()) : DEFAULT_MODULE_CATEGORIES.slice();
      migrateFixacaoItem(); // antes do normalizeData (lê o fixacaoRate antigo cru)
      let broken = false;
      db.projects.forEach(p => {
        try { p.data = normalizeData(p.data); } catch (e) { broken = true; p.data = emptyData(); }
      });
      if (broken) backupBroken(raw);
    } else {
      let old = null;
      try { old = JSON.parse(localStorage.getItem(OLD_KEY) || 'null'); } catch (e) {}
      const proj = makeProject('Projeto 1', old);
      db = { projects: [proj], activeId: proj.id, budgetGlobal: { items: Budget.defaultItems() }, moduleCategories: DEFAULT_MODULE_CATEGORIES.slice() };
    }
    if (!db.projects.find(p => p.id === db.activeId)) db.activeId = db.projects[0].id;
    state = activeProject().data;
  }

  // Projetos excluídos nesta e nas outras janelas (ver mergeStored).
  const DELETED_MAX = 100;
  function saveDb() {
    const write = () => localStorage.setItem(DB_KEY, JSON.stringify(Object.assign({}, db, {
      projects: db.projects.map(p => (p === lean ? Object.assign({}, p, { data: Object.assign({}, p.data, { plan: null }) }) : p)),
    })));
    let lean = null; // projeto ativo gravado sem o plano (último recurso)
    // Memória cheia: abre mão dos planos calculados, do projeto mexido há mais
    // tempo para o mais recente, e só por último do ativo. Peças e estoque nunca
    // são descartados.
    const old = db.projects.filter(p => p.id !== db.activeId && p.data.plan).sort((a, b) => a.updatedAt - b.updatedAt);
    let dropped = 0;
    for (;;) {
      try { write(); break; }
      catch (e) {
        if (old.length) { old.shift().data.plan = null; dropped++; continue; }
        if (!lean) { lean = activeProject(); continue; }
        warnStorage('fail', 'A memória do navegador está cheia e as últimas alterações NÃO foram salvas. Exporte o registro e exclua projetos antigos.');
        return;
      }
    }
    if (lean) warnStorage('lean', 'A memória do navegador está cheia: as peças foram salvas, mas o plano deste projeto não. Ele some ao fechar o app. Exclua projetos antigos para liberar espaço.');
    else if (dropped) toast(`Memória cheia: ${dropped} plano(s) de projetos antigos descartado(s). As peças continuam salvas.`);
    else warned = '';
  }
  // Um aviso por situação, para não repetir a cada tecla.
  let warned = '';
  function warnStorage(kind, msg) {
    if (warned === kind) return;
    warned = kind; ui.alert(msg, { title: 'Memória cheia' });
  }
  // tag: identifica um campo de texto livre; edições seguidas do mesmo campo
  // viram UM passo do desfazer, em vez de um por letra.
  function save(tag) {
    clearTimeout(saveTimer); saveTimer = 0;
    const p = activeProject(); if (p) p.updatedAt = Date.now();
    saveDb(); recordHistory(tag);
  }
  // Gravação adiada, para campos que mudam a cada tecla: serializar todos os
  // projetos a cada letra travava a digitação.
  let saveTimer = 0, saveTag = '';
  function saveSoon(tag) {
    if (saveTimer && saveTag !== tag) flushSave();
    clearTimeout(saveTimer); saveTag = tag;
    saveTimer = setTimeout(flushSave, 400);
  }
  function flushSave() { if (saveTimer) save(saveTag); }
  // Itens do orçamento valem para todos os projetos e têm data própria.
  const touchItems = () => { db.budgetGlobal.updatedAt = Date.now(); };

  // ---------- Mais de uma janela aberta ----------
  // O app instalado e o site no navegador usam a mesma memória. Sem isto, a
  // última janela a gravar apagava os projetos criados na outra. O projeto aberto
  // aqui só é trocado se ninguém estiver mexendo nele.
  let mergeTimer = 0; // há novidade da outra janela esperando esta ficar livre
  function mergeStored() {
    clearTimeout(mergeTimer); mergeTimer = 0;
    const busy = appBusy();
    let skipped = false, other = null;
    try { other = JSON.parse(localStorage.getItem(DB_KEY) || 'null'); } catch (e) {}
    if (!other || !Array.isArray(other.projects) || !other.projects.length) return;
    const gone = new Set((db.deleted || []).concat(other.deleted || []));
    let activeChanged = false;
    other.projects.forEach(o => {
      const mine = db.projects.find(p => p.id === o.id);
      if (gone.has(o.id) || (mine && o.updatedAt <= mine.updatedAt)) return;
      if (mine && mine.id === db.activeId && busy) { skipped = true; return; }
      const np = Object.assign({}, o, { data: normalizeData(o.data) });
      if (mine) db.projects[db.projects.indexOf(mine)] = np; else db.projects.push(np);
      if (o.id === db.activeId) activeChanged = true;
    });
    const keep = db.projects.filter(p => !gone.has(p.id) || (p.id === db.activeId && busy));
    if (!keep.length) return;
    db.projects = keep;
    db.deleted = Array.from(gone).filter(id => !keep.some(p => p.id === id)).slice(-DELETED_MAX);
    const og = other.budgetGlobal;
    if (og && Array.isArray(og.items) && (og.updatedAt || 0) > (db.budgetGlobal.updatedAt || 0)) {
      // só espera se os próprios itens estiverem sendo editados aqui
      if (!$('#budget-cfg-modal').hidden) skipped = true;
      else {
        db.budgetGlobal = og;
        if ($('#view-budget').classList.contains('active')) (busy ? updateBudgetTotals : renderBudget)();
      }
    }
    if (skipped) mergeTimer = setTimeout(mergeStored, 1000);
    if (Array.isArray(other.moduleCategories)) db.moduleCategories = other.moduleCategories;
    if (!activeProject()) { db.activeId = db.projects[0].id; activeChanged = true; }
    if (activeChanged) { state = activeProject().data; selected.clear(); renderActive(); resetHistory(); }
    if (!$('#proj-modal').hidden) renderProjectsList();
  }
  // Há algo em andamento que uma recarga ou troca de dados interromperia? (o cursor
  // esquecido num campo só conta se esta for a janela em uso)
  function appBusy() {
    const ae = document.activeElement;
    return !!(liveWorker || saveTimer || $('.modal-overlay:not([hidden])')
      || (document.hasFocus() && ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA') && ae.type !== 'checkbox'));
  }
  window.appBusy = appBusy; // o index.html consulta antes de recarregar numa versão nova

  // ---------- Histórico (desfazer / refazer) ----------
  // Snapshots do projeto ativo (sem o plano). Cada save() registra um ponto;
  // desfazer/refazer navegam por eles. O plano fica; o aviso de desatualizado
  // aparece se as peças não forem mais as que ele usou.
  let undoStack = [], histIndex = -1, histTag = '', restoringHistory = false;
  const HISTORY_MAX = 120;
  // Foto (budgetPhoto) fica FORA do histórico: é só um marcador e os bytes vivem
  // no IndexedDB por projeto — não deve ser afetada por desfazer/refazer.
  // As linhas em branco do fim são da tela, não do usuário: sem tirá-las, um
  // passo de desfazer poderia não mudar nada.
  function snapData() {
    const trim = (arr, isBlank) => { let n = arr.length; while (n > 0 && isBlank(arr[n - 1])) n--; return arr.slice(0, n); };
    return JSON.stringify(Object.assign({}, state, { plan: null, budgetPhoto: '',
      panels: trim(state.panels, isBlankPanel), stock: trim(state.stock, isBlankStock) }));
  }
  function resetHistory() { undoStack = [snapData()]; histIndex = 0; histTag = ''; updateUndoButtons(); }
  function recordHistory(tag) {
    if (restoringHistory) return;
    const snap = snapData();
    if (undoStack[histIndex] === snap) return;       // sem mudança real → ignora
    undoStack = undoStack.slice(0, histIndex + 1);   // descarta o "refazer" pendente
    if (tag && tag === histTag && histIndex > 0) undoStack[histIndex] = snap; // mesmo campo → mesmo passo
    else undoStack.push(snap);
    histTag = tag || '';
    if (undoStack.length > HISTORY_MAX) undoStack.shift();
    histIndex = undoStack.length - 1;
    updateUndoButtons();
  }
  function applySnapshot(snap) {
    restoringHistory = true;
    try {
      const proj = activeProject();
      if (proj) {
        const prevPlan = state.plan;   // preserva o plano calculado durante undo/redo
        const prevPhoto = state.budgetPhoto; // foto não entra no histórico
        proj.data = normalizeData(JSON.parse(snap));
        proj.data.plan = prevPlan;
        proj.data.budgetPhoto = prevPhoto;
        state = proj.data;
        saveDb();
      }
      selected.clear();
      renderActive();
    } catch (e) {}
    restoringHistory = false;
    updateUndoButtons();
  }
  function stepHistory(d, msg) {
    flushSave();
    if (!undoStack[histIndex + d]) return;
    histIndex += d; histTag = '';
    applySnapshot(undoStack[histIndex]); toast(msg);
  }
  const doUndo = () => stepHistory(-1, 'Desfeito');
  const doRedo = () => stepHistory(1, 'Refeito');
  function updateUndoButtons() {
    const u = $('#undo-btn'), r = $('#redo-btn');
    if (u) u.disabled = histIndex <= 0;
    if (r) r.disabled = histIndex >= undoStack.length - 1;
  }

  // ---------- Utilidades ----------
  const brlNum = n => (n || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const brl = n => 'R$ ' + brlNum(n);
  // Célula monetária com prefixo "R$" à esquerda e valor à direita (flex .rs).
  const brlSplit = n => '<span class="rs"><span class="cur">R$</span><span class="val">' + brlNum(n) + '</span></span>';
  const numFmt = n => (Math.round((n || 0) * 100) / 100).toLocaleString('pt-BR');
  const fmtNum = v => (v || v === 0) ? String(v).replace('.', ',') : '';
  const parseNum = (s, opts) => { const n = CSV.toNumber(s, opts); return isFinite(n) ? n : 0; };
  const clampKerf = v => Math.min(5, Math.max(0, parseNum(v))); // negativo sobreporia peças
  const capFirst = s => { s = String(s == null ? '' : s); return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; };
  function attr(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
  function el(tag, cls) { const e = document.createElement(tag); if (cls) e.className = cls; return e; }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  // ---------- Diálogos temáticos reutilizáveis (alert/confirm/prompt) ----------
  function dialogList(lines) {
    const ul = el('ul', 'dialog-list');
    lines.forEach(t => { const li = el('li'); li.textContent = t; ul.appendChild(li); });
    return ul;
  }
  // Enter com um botão focado aciona o PRÓPRIO botão (nunca confirma por "Cancelar").
  const onButton = e => !!(e.target && e.target.closest && e.target.closest('button'));
  function dialog(opts) {
    opts = opts || {};
    return new Promise(resolve => {
      const ov = el('div', 'modal-overlay dialog-overlay');
      const card = el('div', 'modal dialog' + (opts.danger ? ' danger' : ''));
      const head = el('div', 'dialog-head'); head.textContent = opts.title || 'Confirmar';
      const body = el('div', 'dialog-body');
      if (opts.message) { const m = el('p', 'dialog-msg'); m.textContent = opts.message; body.appendChild(m); }
      if (opts.list && opts.list.length) body.appendChild(dialogList(opts.list));
      let inputEl = null;
      if (opts.input) {
        inputEl = document.createElement('input'); inputEl.className = 'dialog-input';
        inputEl.value = opts.value || ''; body.appendChild(inputEl);
      }
      const actions = el('div', 'modal-actions');
      let cancelBtn = null;
      if (!opts.alert) { cancelBtn = el('button', 'btn'); cancelBtn.textContent = opts.cancelText || 'Cancelar'; actions.appendChild(cancelBtn); }
      const okBtn = el('button', 'btn ' + (opts.danger ? 'danger' : 'primary')); okBtn.textContent = opts.okText || 'OK';
      actions.appendChild(okBtn);
      card.appendChild(head); card.appendChild(body); card.appendChild(actions); ov.appendChild(card);
      document.body.appendChild(ov);

      const close = val => { ov.remove(); document.removeEventListener('keydown', onKey); resolve(val); };
      const onOk = () => close(opts.input ? (inputEl ? inputEl.value : '') : true);
      const onCancel = () => close(opts.input ? null : false);
      okBtn.addEventListener('click', onOk);
      if (cancelBtn) cancelBtn.addEventListener('click', onCancel);
      ov.addEventListener('click', e => { if (e.target === ov) onCancel(); });
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
        else if (e.key === 'Enter' && !onButton(e)) { e.preventDefault(); onOk(); }
      }
      document.addEventListener('keydown', onKey);
      setTimeout(() => { (inputEl || okBtn).focus(); if (inputEl) inputEl.select(); }, 30);
    });
  }
  const ui = {
    confirm: (message, o) => dialog(Object.assign({ title: 'Confirmar', message }, o)),
    prompt: (title, message, value, o) => dialog(Object.assign({ title, message, input: true, value }, o)),
    alert: (message, o) => dialog(Object.assign({ title: 'Aviso', message, alert: true }, o)),
  };

  // ---------- "Maple" = formato (tábua), não material ----------
  // Alguns CSVs trazem "Maple" junto do material de verdade (ex.: "Maple Branco"),
  // mas a palavra descreve o FORMATO da chapa (tábua), não a cor/material — e,
  // sem ignorá-la, o material herdava o tom de madeira ("maple" está em
  // COLOR_WORDS). Quando sobra OUTRO nome, "Maple" é descartado; sozinho
  // ("Maple", "Maple 18mm") o nome é mantido como está.
  function stripMaple(raw) {
    const s = String(raw == null ? '' : raw);
    if (!/\bmaple\b/i.test(s)) return s;
    const rest = s.replace(/\bmaple\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-\u2013\u2014_/,.]+|[\s\-\u2013\u2014_/,.]+$/g, '')
      .trim();
    // Espessura/números não contam como nome: "Maple 18mm" continua "Maple 18mm".
    const hasName = /[a-z\u00e0-\u00ff]{2,}/i.test(rest.replace(/\d+(?:[.,]\d+)?\s*mm/gi, ' '));
    return hasName ? rest : s;
  }

  // Nome-base do material: sem "Maple" (formato) e sem a espessura embutida.
  function materialBaseName(raw) {
    return stripMaple(raw)
      .replace(/\b\d+(?:[.,]\d+)?\s*mm\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-\u2013\u2014_/,.]+|[\s\-\u2013\u2014_/,.]+$/g, '')
      .trim();
  }
  // Chave do material = NOME real + espessura (ex.: "Dark grey 18mm").
  // Até a v128 tudo virava "Branco"/"Cor" + espessura, o que FUNDIA materiais
  // diferentes de mesma espessura num só (ex.: "Dark grey - Maple" e
  // "Oak 03 - Maple", ambos 18mm → "Cor 18mm", com a cor do primeiro).
  function normalizeMaterial(raw, thMm) {
    const s = String(raw || '');
    let th = thMm > 0 ? Math.round(thMm) : 0;
    if (!th) { const m = s.match(/(\d+(?:[.,]\d+)?)\s*mm/i); if (m) th = Math.round(parseFloat(m[1].replace(',', '.'))); }
    const base = materialBaseName(s) || (/white|branc/i.test(s) ? 'Branco' : 'Cor');
    return th ? `${base} ${th}mm` : base;
  }
  // Reaproveita uma chave já existente que difira só por caixa (ex.: "DARK GREY
  // 18mm" e "Dark grey 18mm" no mesmo CSV) para não duplicar o material.
  function canonMaterialKey(key) {
    const k = String(key || '').toLowerCase();
    const known = Object.keys(state.materialColors || {}).concat(state.materials || []);
    return known.find(m => String(m).toLowerCase() === k) || key;
  }
  function nameSortKey(name) {
    const n = String(name || '').trim().toUpperCase();
    if (!n) return '￿';
    return n.slice(-1) + ' ' + n.slice(0, -1);
  }

  // ---------- Linhas em branco ----------
  function blankPanel() { return { length: 0, width: 0, qty: 1, material: '', name: '', grain: '', bands: {} }; }
  function blankStock() { return { width: 0, length: 0, qty: 1, material: '', name: '', grain: '', fitaEstimate: false }; }
  const isBlankPanel = p => !(p.length > 0) && !(p.width > 0) && !String(p.material || '').trim() && !String(p.name || '').trim();
  const isBlankStock = s => !(s.width > 0) && !(s.length > 0) && !String(s.material || '').trim() && !String(s.name || '').trim();
  function ensureTrailingBlank(arr, isBlank, mk) { if (!arr.length || !isBlank(arr[arr.length - 1])) arr.push(mk()); }
  const validPanels = () => state.panels.filter(p => p.length > 0 && p.width > 0);
  const validStock = () => state.stock.filter(s => s.width > 0 && s.length > 0);

  // Lista de materiais em ordem de aparição (peças primeiro, depois estoques).
  // O índice define o NÚMERO do material exibido no chip.
  function materialsOrdered() {
    const seen = [];
    const add = m => { if (m && !seen.includes(m)) seen.push(m); }; // vazio = "sem material"
    state.panels.forEach(p => add(p.material));
    state.stock.forEach(s => add(s.material));
    (state.materials || []).forEach(add); // materiais criados manualmente
    return seen;
  }
  // Número exibido no chip = espessura do material (ex.: 18, 15, 6), sem "mm".
  function matThickness(m) { const x = String(m || '').match(/(\d+(?:[.,]\d+)?)\s*mm/i); return x ? x[1].replace(',', '.') : ''; }
  // Rótulo da legenda: nome NATIVO importado + espessura.
  function matNatives(m) { const v = state.materialNames && state.materialNames[m]; return Array.isArray(v) ? v : (v ? [v] : []); }
  function matLabel(m) {
    const arr = matNatives(m);
    const th = matThickness(m);
    // Apenas o PRIMEIRO nome nativo importado (+ espessura).
    if (arr.length) return arr[0] + (th ? ` · ${th}mm` : '');
    return stripMaple(m);
  }

  // --- Cores por material (tons amplos a partir do nome) ---
  const COLOR_WORDS = [
    [/branc|white/, '#ffffff'],
    [/pret|black|negr/, '#1f1f1f'],
    [/cinz|gray|grey|grafite|chumbo|concret|ciment/, '#9e9e9e'],
    [/marrom|brown|nogueir|walnut|madeir|wood|maple|carvalh|oak|imbuia|freij|tabaco|amend/, '#8a5a2b'],
    [/beg|cream|creme|areia|sand|fendi|aveia/, '#d8c39a'],
    [/dourad|gold|ouro/, '#d4af37'],
    [/amarel|yellow/, '#f2c200'],
    [/prat|silver|alum|inox/, '#c2c7cc'],
    [/azul|blue/, '#3b6fb0'],
    [/verde|green/, '#3f8f4f'],
    [/vermelh|red|rubi/, '#c0392b'],
    [/ros[ae]|pink/, '#e58aa6'],
    [/rox|lil[aá]|purpl|violet|uva/, '#7e57c2'],
    [/laranj|orange/, '#e07b2a'],
    [/vinh|bord[oô]|wine/, '#7a2230'],
  ];
  const FALLBACK_COLORS = ['#5b8def', '#e8743b', '#19a979', '#945ecf', '#13a4b4', '#e0566f', '#6c8893', '#ef7e32', '#7b9f35', '#c879b0'];
  function matchColorWord(s) {
    const t = String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    for (const [re, hex] of COLOR_WORDS) if (re.test(t)) return hex;
    return null;
  }
  // Cor derivada do nome, ignorando "Maple" (ver stripMaple).
  function colorFromName(s) { return matchColorWord(stripMaple(s)); }
  function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; }
  function fallbackColor(name) { return FALLBACK_COLORS[hashStr(String(name)) % FALLBACK_COLORS.length]; }
  function assignColor(name) { return colorFromName(name) || fallbackColor(name); }
  // Cor atual do material (cria/memoriza se faltar).
  function matColor(m) {
    if (!m) return 'transparent';
    if (!state.materialColors[m]) state.materialColors[m] = assignColor(m);
    return state.materialColors[m];
  }
  function isLight(hex) {
    const c = String(hex || '').replace('#', '');
    if (c.length < 6) return true;
    const r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 175;
  }
  // Cria/garante um estoque para cada material das peças.
  function syncStockToMaterials() {
    const mats = [...new Set(state.panels.filter(p => p.material).map(p => p.material))];
    if (!mats.length) return;
    // mantém TODAS as linhas do material: retalhos e chapas inteiras convivem
    state.stock = mats.sort((a, b) => a.localeCompare(b, 'pt')).flatMap(m => {
      const rows = state.stock.filter(s => s.material === m);
      return rows.length ? rows : [{ width: 184, length: 274, qty: 99, material: m }];
    });
  }

  // ---------- Construtores de células ----------
  function iconBtn(cls, icon, title, onClick) {
    const b = el('button', 'icon-btn ' + cls); b.type = 'button'; if (title) b.title = title;
    b.innerHTML = Icons.html(icon);
    b.addEventListener('click', onClick); return b;
  }
  // f = campo da linha; onCh devolve o valor ACEITO, que volta para a tela
  // (senão ela mostraria 0 ou 1500 enquanto o cálculo usa 1 ou 999).
  function numInput(f, val, ph, mode, onCh) {
    const i = document.createElement('input'); i.inputMode = mode || 'decimal'; i.placeholder = ph || '';
    const show = v => { i.value = v > 0 ? fmtNum(v) : ''; };
    i.dataset.f = f; show(val);
    i.addEventListener('change', () => show(onCh(i.value)));
    return i;
  }
  function parseQtyField(v) {
    const n = parseNum(v);
    if (String(v).trim() !== '' && n < 1) toast('A quantidade mínima é 1. Para deixar de fora, use “Sem material”.');
    else if (n > MAX_QTY) toast(`A quantidade máxima por linha é ${MAX_QTY}.`);
    return clampQty(v);
  }
  // Pinta um chip de material conforme o valor atual (compartilhado pela tabela
  // e pelo popup de seleção).
  function paintMatChip(chip, cur) {
    chip.classList.remove('light', 'none');
    if (cur) {
      const col = matColor(cur);
      chip.style.background = col;
      chip.textContent = matThickness(cur) || '';
      chip.classList.toggle('light', isLight(col));
    } else {
      // "Sem material" = fora do plano (símbolo —)
      chip.textContent = '—'; chip.style.background = '#e6e6e6'; chip.classList.add('none');
    }
  }
  // Controle de material na tabela: chip colorido que abre o popup temático de
  // seleção (mesmo padrão de popup da seção de materiais).
  function materialControl(obj, onCh) {
    const list = materialsOrdered();
    if (!list.length) { // ainda sem materiais → input livre p/ digitar o primeiro
      const c = document.createElement('input'); c.placeholder = 'material'; c.value = obj.material || '';
      c.addEventListener('change', () => onCh(c.value));
      return c;
    }
    const cur = obj.material || '';
    const btn = el('button', 'mat-cell-btn'); btn.type = 'button'; btn.title = 'Escolher material';
    const chip = el('span', 'mat-chip');
    paintMatChip(chip, cur);
    btn.appendChild(chip);
    btn.addEventListener('click', () => openMaterialPicker(cur, onCh));
    return btn;
  }

  // Popup temático para escolher o material de uma peça/chapa.
  // opts.allowAdd: inclui "Novo material" (cria pelo mesmo fluxo da legenda e já escolhe).
  function openMaterialPicker(cur, onPick, opts) {
    const list = materialsOrdered();
    const ov = el('div', 'modal-overlay dialog-overlay');
    const card = el('div', 'modal dialog');
    const head = el('div', 'dialog-head'); head.textContent = 'Escolher material';
    const body = el('div', 'dialog-body');
    const pick = el('div', 'mat-pick');
    const addOpt = (value, labelText) => {
      const it = el('button', 'mat-pick-item' + (value === cur ? ' sel' : '')); it.type = 'button';
      const chip = el('span', 'mat-chip');
      paintMatChip(chip, value);
      const name = el('span', 'mat-pick-name'); name.textContent = labelText;
      it.appendChild(chip); it.appendChild(name);
      it.addEventListener('click', () => { ov.remove(); document.removeEventListener('keydown', onKey); onPick(value); });
      pick.appendChild(it);
    };
    list.forEach(m => addOpt(m, matLabel(m)));
    addOpt('', 'Sem material');
    if (opts && opts.allowAdd) {
      const it = el('button', 'mat-pick-item mat-pick-add'); it.type = 'button';
      it.innerHTML = Icons.html('add') + '<span class="mat-pick-name">Novo material</span>';
      it.addEventListener('click', async () => {
        ov.remove(); document.removeEventListener('keydown', onKey);
        const key = await addMaterialManual();
        if (key) onPick(key);
      });
      pick.appendChild(it);
    }
    body.appendChild(pick);
    const actions = el('div', 'modal-actions');
    const cancelBtn = el('button', 'btn'); cancelBtn.textContent = 'Cancelar';
    actions.appendChild(cancelBtn);
    card.appendChild(head); card.appendChild(body); card.appendChild(actions); ov.appendChild(card);
    document.body.appendChild(ov);
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    cancelBtn.addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
    document.addEventListener('keydown', onKey);
  }

  // Legenda de materiais (acima do Stock): chip + nome. Tocar no chip ou no nome
  // abre o editor (nome + cor) usando o popup temático do app.
  function renderMatLegend() {
    const box = $('#mat-legend'); if (!box) return;
    const list = materialsOrdered();
    box.innerHTML = '';
    list.forEach(m => {
      const col = matColor(m);
      const item = el('div', 'mat-legend-item');
      const sw = el('button', 'swatch'); sw.type = 'button';
      sw.style.background = col; sw.classList.toggle('light', isLight(col));
      sw.title = 'Editar material';
      const num = el('span', 'sw-num'); num.textContent = matThickness(m) || '';
      sw.appendChild(num);
      sw.addEventListener('click', () => openMaterialEditor(m));
      const name = el('span', 'mat-name'); name.textContent = matLabel(m);
      name.title = 'Editar material'; name.addEventListener('click', () => openMaterialEditor(m));
      const del = iconBtn('del', 'delete', 'Excluir material e suas peças', () => deleteMaterial(m));
      item.appendChild(sw); item.appendChild(name); item.appendChild(del);
      box.appendChild(item);
    });
  }

  // Editor de material (popup temático): renomeia e escolhe a cor.
  function openMaterialEditor(m) {
    const curName = matNatives(m)[0] || m;
    const th = matThickness(m);
    let chosen = matColor(m);
    const presets = [];
    COLOR_WORDS.forEach(([, hex]) => { if (!presets.includes(hex)) presets.push(hex); });
    FALLBACK_COLORS.forEach(hex => { if (!presets.includes(hex)) presets.push(hex); });

    const ov = el('div', 'modal-overlay dialog-overlay');
    const card = el('div', 'modal dialog');
    const head = el('div', 'dialog-head'); head.textContent = 'Editar material';
    const body = el('div', 'dialog-body');
    const lblName = el('div', 'mat-edit-label'); lblName.textContent = 'Nome' + (th ? ` (espessura ${th}mm)` : '');
    const nameInp = document.createElement('input'); nameInp.className = 'dialog-input'; nameInp.value = curName;
    body.appendChild(lblName); body.appendChild(nameInp);
    const lblColor = el('div', 'mat-edit-label'); lblColor.textContent = 'Cor';
    body.appendChild(lblColor);
    const swatches = [];
    const mark = () => swatches.forEach(s => s.classList.toggle('sel', s.dataset.col.toLowerCase() === String(chosen).toLowerCase()));
    const grid = el('div', 'color-grid');
    presets.forEach(hex => {
      const b = el('button', 'color-sw'); b.type = 'button'; b.style.background = hex; b.dataset.col = hex;
      if (isLight(hex)) b.classList.add('light');
      b.addEventListener('click', () => { chosen = hex; mark(); });
      grid.appendChild(b); swatches.push(b);
    });
    body.appendChild(grid);

    const actions = el('div', 'modal-actions');
    const cancelBtn = el('button', 'btn'); cancelBtn.textContent = 'Cancelar';
    const okBtn = el('button', 'btn primary'); okBtn.textContent = 'Salvar';
    actions.appendChild(cancelBtn); actions.appendChild(okBtn);
    card.appendChild(head); card.appendChild(body); card.appendChild(actions); ov.appendChild(card);
    document.body.appendChild(ov);
    mark();

    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    const onOk = () => {
      const newName = nameInp.value.trim();
      if (newName) state.materialNames[m] = [newName];
      state.materialColors[m] = String(chosen).toLowerCase();
      save();
      renderMatLegend(); renderPanels(); renderStock();
      if (validPanels().length) markPlanStale(); // cores iguais → mesmo material no cálculo
      close(); toast('Material atualizado');
    };
    cancelBtn.addEventListener('click', close);
    okBtn.addEventListener('click', onOk);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter' && !onButton(e)) { e.preventDefault(); onOk(); } }
    document.addEventListener('keydown', onKey);
    setTimeout(() => { nameInp.focus(); nameInp.select(); }, 30);
  }

  // Cria um material manualmente (aparece na legenda e nos seletores das
  // peças/estoque, mesmo sem nenhuma peça ainda usá-lo).
  async function addMaterialManual() {
    const name = await ui.prompt('Novo material', 'Nome (inclua a espessura, ex.: "Carvalho 18mm"):', '', { okText: 'Criar' });
    if (name == null) return null;
    const key = String(name).trim();
    if (!key) return null;
    if (materialsOrdered().includes(key)) { toast('Esse material já existe.'); return key; }
    if (!Array.isArray(state.materials)) state.materials = [];
    state.materials.push(key);
    state.materialColors[key] = colorFromName(key) || fallbackColor(key);
    const native = stripMaple(key.replace(/\s*\d+(?:[.,]\d+)?\s*mm$/i, '')).trim();
    if (native && native !== key) state.materialNames[key] = [native];
    save();
    renderMatLegend(); renderPanels(); renderStock();
    toast('Material criado');
    return key;
  }

  // Exclui um material e TODAS as peças (e estoques) que o utilizam.
  async function deleteMaterial(m) {
    const affected = state.panels.filter(p => p.material === m && (p.length > 0 || p.width > 0));
    const units = affected.reduce((a, p) => a + (p.qty || 1), 0);
    const groups = {};
    affected.forEach(p => {
      const k = (p.name || 'Peça') + '|' + p.width + 'x' + p.length;
      if (!groups[k]) groups[k] = { name: p.name || 'Peça', w: p.width, l: p.length, qty: 0 };
      groups[k].qty += (p.qty || 1);
    });
    const list = Object.values(groups).map(g => `${g.name} · ${fmtNum(g.w)}×${fmtNum(g.l)} · ${g.qty}×`);
    const ok = await ui.confirm(
      `Excluir este material e as ${units} peça(s) abaixo?`,
      { title: 'Excluir material', danger: true, okText: 'Excluir', list });
    if (!ok) return;
    state.panels = state.panels.filter(p => p.material !== m);
    state.stock = state.stock.filter(s => s.material !== m);
    state.materials = (state.materials || []).filter(x => x !== m);
    delete state.materialColors[m]; delete state.materialNames[m];
    selected.clear();
    renderPanels(); renderStock();
    if (validPanels().length) { markPlanStale(); refreshUnplaced(); } else renderPlanEmpty();
    save();
    toast('Material excluído');
  }

  // ---------- Fita (botão visual + popup) ----------
  const BAND_WIDTHS = [22, 45]; // larguras de fita padrão (mm)
  const BAND_SIDES = ['top', 'left', 'bottom', 'right'];
  // Cor padrão da fita: cor do material da peça, ou branco quando não há.
  function bandFallbackColor(p) {
    const c = p && p.material ? matColor(p.material) : '';
    return (c && c !== 'transparent') ? c : '#ffffff';
  }
  // Fita de um lado: { w:22|45, color:'#hex' } ou null. `true` = fita padrão (CSV
  // que só marca o lado).
  function bandSpecOf(p, side) {
    const v = (p.bands || {})[side];
    if (!v) return null;
    if (typeof v === 'object') return { w: v.w === 45 ? 45 : 22, color: v.color || bandFallbackColor(p) };
    return { w: 22, color: bandFallbackColor(p) };
  }
  function makeFitaButton(p) {
    const b = el('button', 'fita-btn'); b.type = 'button';
    refreshFitaButton(b, p);
    b.addEventListener('click', () => openBandModal(p, b));
    return b;
  }
  // Botão = retângulo da peça; cada lado com fita ganha uma linha EXTERNA, na
  // cor da fita, com contorno preto fino (fina p/ 22, grossa p/ 45).
  function refreshFitaButton(b, p) {
    let any = false;
    const W = 22, H = 34, m = 6, gap = 2.6;
    const seg = (sp, x1, y1, x2, y2) => {
      if (!sp) return '';
      any = true;
      const sw = sp.w === 45 ? 4.2 : 2.4;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#000" stroke-width="${sw + 1.3}" stroke-linecap="round"/>` +
        `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${sp.color}" stroke-width="${sw}" stroke-linecap="round"/>`;
    };
    const body =
      `<rect x="${m}" y="${m}" width="${W - 2 * m}" height="${H - 2 * m}" fill="#eef0ed" stroke="#aeb5b0" stroke-width="0.8"/>` +
      seg(bandSpecOf(p, 'top'), m, m - gap, W - m, m - gap) +
      seg(bandSpecOf(p, 'bottom'), m, H - m + gap, W - m, H - m + gap) +
      seg(bandSpecOf(p, 'left'), m - gap, m, m - gap, H - m) +
      seg(bandSpecOf(p, 'right'), W - m + gap, m, W - m + gap, H - m);
    b.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${body}</svg>`;
    b.classList.toggle('has', any);
    b.title = any ? 'Fita aplicada — toque para editar' : 'Sem fita — toque para aplicar';
  }
  function paintBandChip(chip, color, width) {
    chip.style.background = color;
    chip.textContent = String(width);
    chip.classList.toggle('light', isLight(color));
  }

  // Botão de direção do grão (veio): retângulo listrado 2:1 que cicla
  // sem direção → vertical (↕) → horizontal (↔).
  function veioButton(p, opts) {
    opts = opts || {};
    const titles = opts.stock
      ? { v: 'Veio ao longo do comprimento', h: 'Veio ao longo da largura', '': 'Chapa sem veio (gira livre)' }
      : { v: 'Veio vertical', h: 'Veio horizontal', '': 'Sem direção do veio' };
    const b = el('button', 'veio-btn'); b.type = 'button';
    const paint = () => {
      const g = p.grain || '';
      b.className = 'veio-btn ' + (g === 'v' ? 'v' : g === 'h' ? 'h' : 'none');
      b.title = titles[g];
    };
    paint();
    b.addEventListener('click', () => {
      const cur = p.grain || '';
      const next = cur === '' ? 'v' : cur === 'v' ? 'h' : '';
      p.grain = next;
      if (opts.onCycle) { opts.onCycle(next); paint(); }
      else if (selectMode && selected.has(p) && selected.size > 1) {
        selected.forEach(q => { if (q !== p) q.grain = next; }); save(); renderPanels();
      } else { paint(); save(); }
      if (validPanels().length) markPlanStale();
    });
    return b;
  }

  // ---------- Painéis ----------
  // inUnplaced: linha do bloco "não couberam" — sem "+" nem seleção.
  function makePanelRow(p, inUnplaced) {
    const tr = el('tr');
    // 1ª coluna: "+" para inserir acima OU checkbox de seleção (mesmo espaço)
    const tdAct = el('td', 'cell-act');
    if (inUnplaced) { /* célula vazia */ } else if (selectMode) {
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = selected.has(p);
      cb.addEventListener('change', () => { cb.checked ? selected.add(p) : selected.delete(p); updateSelAll(); });
      tdAct.appendChild(cb);
    } else {
      tdAct.appendChild(iconBtn('add', 'add', 'Inserir acima', () => insertAbove('panels', p)));
    }
    tr.appendChild(tdAct);
    // largura, comprimento (largura primeiro!)
    const tdW = el('td', 'cell-num'); tdW.appendChild(numInput('width', p.width, 'L', 'decimal', v => onPanelField(p, 'width', v))); tr.appendChild(tdW);
    const tdL = el('td', 'cell-num'); tdL.appendChild(numInput('length', p.length, 'C', 'decimal', v => onPanelField(p, 'length', v))); tr.appendChild(tdL);
    // qtd
    const tdQ = el('td', 'cell-qty'); tdQ.appendChild(numInput('qty', p.qty, '1', 'numeric', v => onPanelField(p, 'qty', v))); tr.appendChild(tdQ);
    // material (chip)
    const tdM = el('td', 'cell-mat'); tdM.appendChild(materialControl(p, v => onPanelField(p, 'material', v))); tr.appendChild(tdM);
    // nome da peça
    const tdN = el('td', 'cell-name');
    const nameInp = document.createElement('input'); nameInp.dataset.f = 'name'; nameInp.placeholder = 'nome'; nameInp.value = p.name || '';
    nameInp.addEventListener('change', () => { const cap = capFirst(nameInp.value.trim()); nameInp.value = cap; onPanelField(p, 'name', cap); });
    tdN.appendChild(nameInp); tr.appendChild(tdN);
    // veio (direção do grão) — toque cicla — / ↕ / ↔
    const tdV = el('td', 'cell-veio'); tdV.appendChild(veioButton(p)); tr.appendChild(tdV);
    // fita
    const tdF = el('td', 'cell-fita'); tdF.appendChild(makeFitaButton(p)); tr.appendChild(tdF);
    // del
    const tdD = el('td', 'cell-act'); tdD.appendChild(iconBtn('del', 'delete', 'Excluir', () => deleteRow('panels', p))); tr.appendChild(tdD);
    return tr;
  }
  function applyPanelField(p, f, value) {
    if (f === 'length' || f === 'width') p[f] = Math.max(0, parseNum(value));
    else if (f === 'qty') p[f] = clampQty(value);
    else p[f] = String(value).trim();
  }
  // Edita um campo; com seleção rápida ativa, replica para todas selecionadas.
  function onPanelField(p, f, value) {
    if (f === 'qty') value = parseQtyField(value);
    const bulk = selectMode && selected.has(p) && selected.size > 1;
    (bulk ? Array.from(selected) : [p]).forEach(q => applyPanelField(q, f, value));
    save();
    if (f === 'material') { renderPanels(); renderStock(); refreshUnplaced(); } // repinta chips, legenda e seletores
    else {
      if (bulk) showBulkValue(f);
      afterRowEdit('panels');
    }
    if (validPanels().length) markPlanStale();
    return p[f];
  }
  // Escreve o novo valor nas outras linhas selecionadas SEM refazer a tabela: ao
  // recriá-la, o toque que tirou o foco do campo caía num botão que não existia mais.
  function showBulkValue(f) {
    const rows = $('#panels-body').children;
    state.panels.forEach((q, i) => {
      const inp = selected.has(q) && rows[i] && rows[i].querySelector(`[data-f="${f}"]`);
      if (inp) inp.value = typeof q[f] === 'number' ? (q[f] > 0 ? fmtNum(q[f]) : '') : q[f];
    });
  }
  function renderPanels() {
    ensureTrailingBlank(state.panels, isBlankPanel, blankPanel);
    const body = $('#panels-body'); body.innerHTML = '';
    $('#panels-table').classList.toggle('select-mode', selectMode);
    state.panels.forEach((p, i) => {
      const tr = makePanelRow(p);
      if (i === state.panels.length - 1) tr.classList.add('row-new');
      body.appendChild(tr);
    });
    updateSelAll();
    renderMatLegend();
  }

  // ---------- Stock ----------
  function makeStockRow(s, inUnplaced) {
    const tr = el('tr');
    const tdAdd = el('td', 'cell-act'); tr.appendChild(tdAdd);
    if (!inUnplaced) tdAdd.appendChild(iconBtn('add', 'add', 'Inserir acima', () => insertAbove('stock', s)));
    const tdW = el('td', 'cell-num'); tdW.appendChild(numInput('width', s.width, 'Larg.', 'decimal', v => onStockField(s, 'width', v))); tr.appendChild(tdW);
    const tdL = el('td', 'cell-num'); tdL.appendChild(numInput('length', s.length, 'Compr.', 'decimal', v => onStockField(s, 'length', v))); tr.appendChild(tdL);
    const tdQ = el('td', 'cell-qty'); tdQ.appendChild(numInput('qty', s.qty, '1', 'numeric', v => onStockField(s, 'qty', v))); tr.appendChild(tdQ);
    const tdM = el('td', 'cell-mat'); tdM.appendChild(materialControl(s, v => onStockField(s, 'material', v))); tr.appendChild(tdM);
    // nome da chapa (texto livre) — diferencia chapas parecidas
    const tdNm = el('td', 'cell-name');
    const nameInp = document.createElement('input'); nameInp.dataset.f = 'name'; nameInp.placeholder = 'Chapa'; nameInp.value = s.name || '';
    nameInp.addEventListener('change', () => { const cap = capFirst(nameInp.value.trim()); nameInp.value = cap; onStockField(s, 'name', cap); });
    tdNm.appendChild(nameInp); tr.appendChild(tdNm);
    if (s.grain == null) s.grain = ''; // padrão: sem orientação específica
    const tdV = el('td', 'cell-veio'); tdV.appendChild(veioButton(s, { stock: true, onCycle: () => { save(); markPlanStale(); } })); tr.appendChild(tdV);
    // fita: toggle de estimativa bruta por chapa (25m de fita 22 por chapa usada no plano)
    if (s.fitaEstimate == null) s.fitaEstimate = false;
    const tdFita = el('td', 'cell-fita');
    const fitaEstBtn = el('button', 'fita-est-btn' + (s.fitaEstimate ? ' active' : ''));
    fitaEstBtn.type = 'button';
    fitaEstBtn.title = s.fitaEstimate ? 'Estimativa bruta ativa: 25m de fita 22 por chapa usada' : 'Estimativa bruta desativada (usa fitas alocadas nas peças)';
    fitaEstBtn.appendChild(Icons.el('refresh'));
    fitaEstBtn.addEventListener('click', () => {
      s.fitaEstimate = !s.fitaEstimate;
      fitaEstBtn.classList.toggle('active', s.fitaEstimate);
      fitaEstBtn.title = s.fitaEstimate ? 'Estimativa bruta ativa: 25m de fita 22 por chapa usada' : 'Estimativa bruta desativada (usa fitas alocadas nas peças)';
      save();
      if ($('#view-budget').classList.contains('active')) renderBudget();
    });
    tdFita.appendChild(fitaEstBtn);
    tr.appendChild(tdFita);
    const tdD = el('td', 'cell-act'); tdD.appendChild(iconBtn('del', 'delete', 'Excluir', () => deleteRow('stock', s))); tr.appendChild(tdD);
    return tr;
  }
  function onStockField(s, f, value) {
    if (f === 'qty') s[f] = parseQtyField(value);
    else if (f === 'width' || f === 'length') s[f] = Math.max(0, parseNum(value));
    else s[f] = String(value).trim(); // material, nome
    if (f === 'name' && hasPlan()) { syncSheetNames(state.plan); planDirty = true; }
    save();
    if (f === 'material') { renderStock(); renderPanels(); refreshUnplaced(); }
    else afterRowEdit('stock');
    if (f !== 'name' && validPanels().length) markPlanStale();
    return s[f];
  }
  // Identidade de um tamanho de chapa: material (grupo) + medidas + veio. É como o
  // otimizador junta linhas de estoque iguais; o nome é só rótulo.
  const sizeKey = (group, w, h, grain) => [group, w, h, grain || ''].join(':');
  const stockKey = s => sizeKey(materialGroupKey(s.material), s.width, s.length, s.grain);
  const sheetKey = sh => sizeKey(sh.materialKey || '', sh.W, sh.H, sh.stockGrain);
  // O nome da chapa é só rótulo: vem sempre do estoque ATUAL, e trocá-lo (ou
  // desfazer a troca) não desatualiza o plano. Linhas iguais: vale o 1º nome.
  function syncSheetNames(plan) {
    const names = {}, n = {};
    validStock().forEach(s => { const k = stockKey(s); names[k] = names[k] || (s.name || '').trim(); });
    plan.sheets.forEach(sh => {
      const k = sheetKey(sh);
      if (k in names) sh.stockName = names[k] || 'Chapa';
      const t = sh.material + '|' + (sh.stockName || '');
      sh.index = n[t] = (n[t] || 0) + 1;
    });
  }
  function renderStock() {
    ensureTrailingBlank(state.stock, isBlankStock, blankStock);
    const body = $('#stock-body'); body.innerHTML = '';
    state.stock.forEach((s, i) => {
      const tr = makeStockRow(s);
      if (i === state.stock.length - 1) tr.classList.add('row-new');
      body.appendChild(tr);
    });
    renderMatLegend();
  }

  // ---------- Comportamento comum das listas ----------
  function afterRowEdit(which) {
    const arr = which === 'panels' ? state.panels : state.stock;
    const isBlank = which === 'panels' ? isBlankPanel : isBlankStock;
    const mk = which === 'panels' ? blankPanel : blankStock;
    const body = which === 'panels' ? $('#panels-body') : $('#stock-body');
    if (!isBlank(arr[arr.length - 1])) {
      const blank = mk(); arr.push(blank);
      const ntr = (which === 'panels' ? makePanelRow : makeStockRow)(blank);
      const prev = body.querySelector('tr.row-new'); if (prev) prev.classList.remove('row-new');
      ntr.classList.add('row-new'); body.appendChild(ntr);
    }
  }
  function insertAbove(which, obj) {
    const arr = which === 'panels' ? state.panels : state.stock;
    const mk = which === 'panels' ? blankPanel : blankStock;
    const idx = Math.max(0, arr.indexOf(obj));
    arr.splice(idx, 0, mk());
    (which === 'panels' ? renderPanels : renderStock)(); save();
    const body = which === 'panels' ? $('#panels-body') : $('#stock-body');
    const row = body.children[idx];
    if (row) { const inp = row.querySelector('input:not([type=checkbox])'); if (inp) inp.focus(); }
  }
  async function deleteRow(which, obj) {
    const isBlank = which === 'panels' ? isBlankPanel(obj) : isBlankStock(obj);
    if (!isBlank) {
      const label = obj.name
        ? `"${obj.name}"`
        : (which === 'panels' ? `${obj.width}×${obj.length}` : `${obj.width}×${obj.length} cm`);
      const ok = await ui.confirm(`Excluir ${label}?`,
        { title: which === 'panels' ? 'Excluir peça' : 'Excluir chapa', danger: true, okText: 'Excluir' });
      if (!ok) return;
    }
    const arr = which === 'panels' ? state.panels : state.stock;
    const idx = arr.indexOf(obj); if (idx < 0) return;
    selected.delete(obj);
    arr.splice(idx, 1);
    (which === 'panels' ? renderPanels : renderStock)(); save();
    refreshUnplaced();
    if (!isBlank) markPlanStale();
  }

  // ---------- Seleção rápida ----------
  function updateSelAll() {
    const all = state.panels.filter(p => !isBlankPanel(p));
    const selAll = $('#sel-all'); if (!selAll) return;
    const n = all.filter(p => selected.has(p)).length;
    selAll.checked = all.length > 0 && n === all.length;
    selAll.indeterminate = n > 0 && n < all.length;
  }
  function initSelect() {
    $('#toggle-select').addEventListener('click', () => {
      selectMode = !selectMode; selected.clear();
      $('#toggle-select').classList.toggle('active', selectMode);
      renderPanels();
      toast(selectMode ? 'Seleção rápida ligada' : 'Seleção rápida desligada');
    });
    $('#sel-all').addEventListener('change', () => {
      selected.clear();
      if ($('#sel-all').checked) state.panels.filter(p => !isBlankPanel(p)).forEach(p => selected.add(p));
      renderPanels();
    });
  }

  // ---------- Opções ----------
  // Ajustáveis: kerf e PRIORIDADE do plano. (Material/grão/labels/pesos são
  // fixos no padrão.) A prioridade decide o desempate entre planos com o mesmo
  // número de chapas: aproveitamento de área ou custo de execução (cada giro de
  // 90° é um reposicionamento na máquina; cada estágio, uma nova rodada de cortes).
  function refreshOptionsUI() {
    const k = $('#opt-kerf'); if (k) k.value = state.options.kerf;
    const p = $('#opt-priority'); if (p) p.value = state.options.priority || 'balanced';
    const h = $('#opt-priority-hint'); if (h) h.textContent = PRIORITIES[state.options.priority] || '';
  }
  function initOptions() {
    refreshOptionsUI();
    const k = $('#opt-kerf');
    if (k) k.addEventListener('change', e => {
      state.options.kerf = clampKerf(e.target.value);
      refreshOptionsUI();
      save();
      if (validPanels().length) markPlanStale();
    });
    const p = $('#opt-priority');
    if (p) p.addEventListener('change', e => {
      state.options.priority = PRIORITIES[e.target.value] ? e.target.value : 'balanced';
      refreshOptionsUI();
      save();
      if (validPanels().length) markPlanStale();
    });
  }

  // ---------- Importação ----------
  function projectNameFromFile(fileName) {
    let base = String(fileName || 'Projeto').replace(/\.[^.]+$/, '').replace(/^.*[\\/]/, '').trim() || 'Projeto';
    let name = base, i = 2;
    while (db.projects.some(p => p.name === name)) name = `${base} (${i++})`;
    return name;
  }

  // Normaliza os painéis parseados do CSV (nomes, materiais, cores) no state atual.
  function applyParsedPanels(panels) {
    panels.forEach(p => {
      p.name = capFirst((p.name || '').trim());
      if (!p.material) return; // "Sem material": peça desligada do plano
      const raw = stripMaple(p.material); // "Maple" = formato (tábua), não material
      p.material = canonMaterialKey(normalizeMaterial(raw, p.thickness));
      if (!state.materialColors[p.material]) state.materialColors[p.material] = colorFromName(raw) || fallbackColor(p.material);
      const arr = state.materialNames[p.material] || (state.materialNames[p.material] = []);
      if (raw && arr.indexOf(raw) < 0) arr.push(raw);
    });
    panels.sort((a, b) => nameSortKey(a.name).localeCompare(nameSortKey(b.name), 'pt'));
    state.panels = panels;
    state.plan = null;
    syncStockToMaterials();
  }

  // Importa painéis como NOVO projeto (herdando opções do projeto atual).
  function importAsNewProject(panels, fileName) {
    flushSave();
    const base = activeProject() ? activeProject().data : emptyData();
    const proj = makeProject(projectNameFromFile(fileName),
      { options: base.options, budgetCfg: base.budgetCfg });
    clearPlanView();
    db.projects.unshift(proj); db.activeId = proj.id; state = proj.data;
    selected.clear();
    applyParsedPanels(panels);
    save();
    refreshOptionsUI(); updateProjectName(); renderStock(); renderPanels(); renderPlanEmpty();
    $('#import-status').textContent = `${panels.length} peças · ${panels.reduce((a, p) => a + p.qty, 0)} un.`;
    gotoTab('panels');
    toast('Projeto: ' + proj.name);
    resetHistory();
  }

  // Importa painéis SUBSTITUINDO dados de peças/materiais/estoque de um projeto existente.
  // Preserva budgetCfg, options, budgetQtys, budgetDescription, budgetPhoto e nome do projeto.
  async function importIntoProject(panels, targetId) {
    const target = db.projects.find(p => p.id === targetId);
    if (!target) return false;
    const n = target.data.panels.filter(p => p.length > 0 && p.width > 0).length;
    if (n && !await ui.confirm(`As ${n} linha(s) de peças de “${target.name}” serão trocadas pelas do arquivo. O estoque dos materiais que continuarem é mantido.`,
      { title: 'Substituir peças', danger: true, okText: 'Substituir' })) return false;
    flushSave();
    const wasActive = targetId === db.activeId; // aí dá para desfazer a importação
    clearPlanView();
    db.activeId = targetId; state = activeProject().data;
    selected.clear();
    // Limpa materiais/cores/nomes antes de reaplicar (mantém budgetCfg, options, etc.)
    state.materialColors = {};
    state.materialNames = {};
    state.materials = [];
    applyParsedPanels(panels);
    save();
    refreshOptionsUI(); updateProjectName(); renderStock(); renderPanels(); renderPlanEmpty();
    $('#import-status').textContent = `${panels.length} peças · ${panels.reduce((a, p) => a + p.qty, 0)} un.`;
    gotoTab('panels');
    toast('Importado em: ' + activeProject().name);
    if (!wasActive) resetHistory();
    return true;
  }

  // Pergunta onde importar (projeto novo ou existente). onDone roda quando o
  // usuário escolhe ou desiste.
  function showImportDialog(panels, fileName, warnings, onDone) {
    const done = onDone || function () {};
    // desistiu de substituir → volta para a lista, sem perder o arquivo
    const into = async p => { if (await importIntoProject(panels, p.id)) done(); else showImportDialog(panels, fileName, warnings, onDone); };
    const entries = [['add', 'Novo projeto', '', () => { importAsNewProject(panels, fileName); done(); }]];
    db.projects.slice().sort((a, b) => b.updatedAt - a.updatedAt).forEach(p => entries.push(
      ['folder_open', p.name, projectSummary(p), () => into(p)]));
    choiceDialog('Importar CSV', 'Escolha onde importar as peças:', entries, { list: warnings, onCancel: done });
  }

  async function importAsProject(buffer, fileName, onDone) {
    const { panels, warnings, maybeMm } = CSV.parse(CSV.decode(buffer));
    if (!panels.length) { if (onDone) onDone(); toast(warnings[0] || 'CSV sem peças válidas.'); return; }
    if (maybeMm && await ui.confirm('As medidas parecem estar em milímetros (a maioria passa de 300) e o arquivo não diz a unidade. Converter para centímetros?',
      { title: 'Unidade das medidas', okText: 'Converter', cancelText: 'Manter' })) {
      panels.forEach(p => { p.width /= 10; p.length /= 10; });
    }
    showImportDialog(panels, fileName, warnings, onDone);
  }
  // Exporta as peças atuais (com edições de medida/veio/material/fita) num CSV
  // re-importável. No celular abre o compartilhamento; no resto, baixa o arquivo.
  function numOut(n) { return (Math.round((+n || 0) * 1000) / 1000).toString().replace('.', ','); }
  function exportCSV() {
    const ps = validPanels();
    if (!ps.length) { toast('Nenhuma peça para exportar.'); return; }
    const headers = [
      { key: 'width', label: 'Largura' },
      { key: 'length', label: 'Comprimento' },
      { key: 'qty', label: 'Quantidade' },
      { key: 'thickness', label: 'Espessura (mm)' },
      { key: 'material', label: 'Material' },
      { key: 'name', label: 'Nome' },
      { key: 'grain', label: 'Veio' },
      { key: 'top', label: 'Top band' },
      { key: 'left', label: 'Left band' },
      { key: 'bottom', label: 'Bottom band' },
      { key: 'right', label: 'Right band' },
    ];
    const band = (p, side) => { const b = bandSpecOf(p, side); return b ? `${b.w} ${b.color}` : ''; }; // ex.: "45 #8a5a2b"
    const rows = ps.map(p => {
      return {
        width: numOut(p.width), length: numOut(p.length), qty: p.qty || 1,
        thickness: matThickness(p.material) || (p.thickness || ''),
        material: matNatives(p.material)[0] || p.material || CSV.NO_MATERIAL,
        name: p.name || '', grain: p.grain || '',
        top: band(p, 'top'), left: band(p, 'left'), bottom: band(p, 'bottom'), right: band(p, 'right'),
      };
    });
    const text = '﻿' + CSV.stringify(rows, headers); // BOM p/ acentos no Excel
    const pname = (($('#project-name') && $('#project-name').textContent) || 'pecas').trim().replace(/[^\w.-]+/g, '_') || 'pecas';
    shareOrDownload(text, `${pname}_${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv',
      'CSV exportado (verifique seus Downloads).');
  }
  // Entrega um arquivo de texto gerado pelo app: no celular abre o
  // compartilhamento; no resto (ou se o share falhar) baixa o arquivo.
  function shareOrDownload(text, fname, mime, okMsg) {
    try {
      const file = new File([text], fname, { type: mime });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: fname }).catch(err => {
          if (err && err.name === 'AbortError') return; // usuário cancelou
          downloadBlob(file, fname, okMsg); // compartilhamento falhou → baixa
        });
        return;
      }
      downloadBlob(file, fname, okMsg);
    } catch (e) {
      toast('Não consegui exportar: ' + ((e && e.message) || e));
    }
  }
  function downloadBlob(file, fname, okMsg) {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url; a.download = fname; a.rel = 'noopener';
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
    toast(okMsg || 'Arquivo exportado (verifique seus Downloads).');
  }


  // ---------- Registro completo (exportação para diagnóstico) ----------
  // Junta num arquivo só TUDO que descreve o projeto: opções, materiais e suas
  // configurações, estoque, peças (com fitas) e o resultado do plano de corte —
  // chapa a chapa, com a posição de cada peça, as sobras e o que não coube.
  // Dois formatos: .md (legível, p/ colar num chat) e .json (fiel, p/ reprocessar).
  const cm2m2 = a => Math.round((a / 10000) * 1000) / 1000; // cm² → m²
  const pct = (part, all) => (all ? (part / all * 100) : 0).toFixed(1).replace('.', ',') + '%';
  // Tabela markdown (escapa '|' e quebras de linha no conteúdo).
  function mdTable(headers, rows) {
    const cell = v => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
    return '| ' + headers.map(cell).join(' | ') + ' |\n'
      + '|' + headers.map(() => '---').join('|') + '|\n'
      + rows.map(r => '| ' + r.map(cell).join(' | ') + ' |\n').join('');
  }
  // Fita de um lado da peça: "22 #ffffff" ou "—".
  function bandTxt(p, side) {
    const sp = bandSpecOf(p, side);
    return sp ? sp.w + ' ' + String(sp.color || '').toLowerCase() : '—';
  }
  // Fitas gravadas numa peça POSICIONADA (o plano guarda {w,color} por lado).
  function placementBands(pl) {
    const b = pl.bands || {};
    const one = s => (b[s] && b[s].w) ? String(b[s].w) : '—';
    return BAND_SIDES.map(one).join('/');
  }
  // Rótulo legível de uma chave de grupo do otimizador ("#hex|espessura").
  function groupLabelOf(groupKey) {
    const p = state.panels.find(q => q.material && materialGroupKey(q.material) === groupKey);
    return p ? matLabel(p.material) : String(groupKey || '');
  }
  const planSheetName = (s, typeCount) =>
    (s.stockName || 'Chapa') + (typeCount[s.material + '|' + (s.stockName || '')] > 1 ? ' ' + s.index : '');

  function buildReportMd() {
    const proj = activeProject();
    const ps = validPanels();
    const st = validStock();
    const mats = materialsOrdered();
    const plan = (state.plan && state.plan.sheets && state.plan.sheets.length) ? state.plan : null;
    const out = [];
    const add = s => out.push(s);

    add('# Registro — ' + ((proj && proj.name) || 'Projeto'));
    add('');
    add(`Gerado em ${new Date().toLocaleString('pt-BR')} · app ${APP_VERSION} · medidas em **cm**`);
    add('');

    // --- Configurações ---
    add('## Configurações');
    add('');
    add(`- Kerf (espessura de corte): **${numFmt(state.options.kerf)} cm**`);
    add(`- Prioridade do plano: **${state.options.priority || 'balanced'}** — ${PRIORITIES[state.options.priority] || ''}`);
    add(`- Materiais: **${mats.length}** · Estoque: **${st.length} linha(s)**`);
    add(`- Peças: **${ps.length} linha(s)** / **${ps.reduce((a, p) => a + (p.qty || 1), 0)} unidade(s)**`);
    const semMat = ps.filter(p => !p.material);
    if (semMat.length) add(`- Peças sem material (fora do plano): **${semMat.length} linha(s)**`);
    add(`- Plano: **${plan ? (isPlanStale() ? 'calculado, DESATUALIZADO (as peças mudaram depois)' : 'calculado') : 'não calculado'}**`);
    add('- Regras fixas do otimizador: considerar material e veio, rotação permitida, pesos padrão');
    add('');

    // --- Materiais ---
    add('## Materiais');
    add('');
    add(!mats.length ? '_Sem materiais._\n' : mdTable(
      ['#', 'Chave', 'Rótulo', 'Nomes do CSV', 'Cor', 'Espessura', 'Grupo no corte (cor|esp)', 'Linhas', 'Un.', 'Área m²', 'Chapas'],
      mats.map((m, i) => {
        const pl = ps.filter(p => p.material === m);
        const area = pl.reduce((a, p) => a + p.width * p.length * (p.qty || 1), 0);
        return [i + 1, m, matLabel(m), matNatives(m).join(' / ') || '—', matColor(m),
          matThickness(m) ? matThickness(m) + 'mm' : '—', materialGroupKey(m),
          pl.length, pl.reduce((a, p) => a + (p.qty || 1), 0), numFmt(cm2m2(area)),
          st.filter(s => s.material === m).length];
      })));
    if (mats.length) {
      add('> Materiais com a MESMA cor e espessura são intercambiáveis para o otimizador (mesmo "grupo no corte").');
      add('');
    }

    // --- Estoque ---
    add('## Estoque (chapas)');
    add('');
    add(st.length ? mdTable(
      ['#', 'Material', 'Nome', 'Largura', 'Comprimento', 'Qtd (teto)', 'Veio', 'Fita estimada', 'Área un. m²'],
      st.map((s, i) => [i + 1, s.material ? matLabel(s.material) : '— (sem material)', s.name || 'Chapa',
        numFmt(s.width), numFmt(s.length), (s.qty > 0 ? s.qty : 'sem limite'),
        s.grain || '—', s.fitaEstimate ? 'sim' : 'não', numFmt(cm2m2(s.width * s.length))])
    ) : '_Sem chapas cadastradas._\n');

    // --- Peças ---
    add('## Peças');
    add('');
    add(ps.length ? mdTable(
      ['#', 'Nome', 'Largura', 'Comprimento', 'Qtd', 'Material', 'Veio', 'Fita topo', 'Fita esq.', 'Fita base', 'Fita dir.', 'Área total m²'],
      ps.map((p, i) => [i + 1, p.name || '', numFmt(p.width), numFmt(p.length), p.qty || 1,
        p.material ? matLabel(p.material) : '— (fora do plano)', p.grain || '—',
        bandTxt(p, 'top'), bandTxt(p, 'left'), bandTxt(p, 'bottom'), bandTxt(p, 'right'),
        numFmt(cm2m2(p.width * p.length * (p.qty || 1)))])
    ) : '_Sem peças._\n');

    // --- Plano de corte ---
    add('## Plano de corte');
    add('');
    if (!plan) { add('_Plano não calculado._'); add(''); }
    else {
      const sheets = plan.sheets;
      const placed = sheets.reduce((a, s) => a + s.placements.length, 0);
      const areaAll = sheets.reduce((a, s) => a + s.W * s.H, 0);
      const usedAll = sheets.reduce((a, s) =>
        a + s.placements.reduce((b, p) => b + (p.realW || p.w) * (p.realH || p.h), 0), 0);
      add(`- Chapas: **${sheets.length}** · Peças posicionadas: **${placed}** · Não couberam: **${(plan.unplaced || []).length}**`);
      add(`- Área das chapas: **${numFmt(cm2m2(areaAll))} m²** · usada: **${numFmt(cm2m2(usedAll))} m²** · aproveitamento: **${pct(usedAll, areaAll)}**`);
      add(`- Cortes: **${sheets.reduce((a, s) => a + (s.cuts || 0), 0)}**`);
      add('');

      add('### Resumo por material');
      add('');
      add(mdTable(['Material', 'Chapas', 'Mínimo teórico', 'Peças', 'Área usada m²', 'Área chapas m²', 'Aprov.', 'Cortes'],
        Object.keys(plan.byMaterial).map(mat => {
          const d = plan.byMaterial[mat];
          const min = Math.max(1, Math.ceil(d.usedArea / (d.area / d.sheets)));
          return [mat, d.sheets, min, d.pieces, numFmt(cm2m2(d.usedArea)), numFmt(cm2m2(d.area)), pct(d.usedArea, d.area), d.cuts];
        })));

      add('### Chapa a chapa');
      add('');
      const typeCount = {};
      sheets.forEach(s => { const k = s.material + '|' + (s.stockName || ''); typeCount[k] = (typeCount[k] || 0) + 1; });
      sheets.forEach((s, idx) => {
        const used = s.placements.reduce((a, p) => a + (p.realW || p.w) * (p.realH || p.h), 0);
        add(`#### ${idx + 1}. ${s.material} — ${planSheetName(s, typeCount)} — ${numFmt(s.W)}×${numFmt(s.H)} cm`);
        add('');
        add(`Aproveitamento **${pct(used, s.W * s.H)}** · ${s.placements.length} peça(s) · cortes: ${s.cuts || 0}` +
            (s.stockGrain ? ` · veio da chapa: ${s.stockGrain}` : ''));
        add('');
        add(mdTable(['Peça', 'X', 'Y', 'Largura', 'Comprimento', 'Girada', 'Fitas (T/E/B/D)'],
          s.placements.slice()
            .sort((a, b) => (a.y - b.y) || (a.x - b.x))
            .map(p => [p.name || '', numFmt(p.x), numFmt(p.y),
              numFmt(p.realW || p.w), numFmt(p.realH || p.h),
              p.rotated ? 'sim' : 'não', placementBands(p)])));
        const free = (s.free || []).filter(f => f.w >= 1 && f.h >= 1).sort((a, b) => b.w * b.h - a.w * a.h);
        if (free.length) {
          add('Sobras: ' + free.map(f => `${numFmt(f.w)}×${numFmt(f.h)} @ (${numFmt(f.x)}, ${numFmt(f.y)})`).join(' · '));
          add('');
        }
      });

      const un = plan.unplaced || [];
      if (un.length) {
        add('### Peças que não couberam');
        add('');
        const g = {};
        un.forEach(it => {
          const k = (it.name || '') + '|' + it.w + '|' + it.h + '|' + it.material;
          if (!g[k]) g[k] = { name: it.name || '', w: it.w, h: it.h, mat: it.material, n: 0 };
          g[k].n++;
        });
        add(mdTable(['Nome', 'Largura', 'Comprimento', 'Material', 'Faltou'],
          Object.keys(g).map(k => {
            const x = g[k];
            return [x.name, numFmt(x.w), numFmt(x.h), groupLabelOf(x.mat), x.n + '×'];
          })));
      }

      // --- Orçamento (a partir do plano) ---
      add('## Orçamento (resumo)');
      add('');
      const { metrics, t } = budgetBreakdown();
      // metragem "fria" entre parênteses só quando difere da final (com margem)
      const raw = (v, fin) => (v == null || !v || v === fin) ? '' : ` (${numFmt(v)} sem margem)`;
      add(mdTable(['Métrica do plano', 'Valor'], [
        ['Chapas brancas', metrics.sheetsWhite], ['Chapas coloridas', metrics.sheetsColor],
        ['Peças', metrics.pieces], ['Cortes', metrics.cuts],
        ['Fita 22 branca (m)', numFmt(metrics.band22White) + raw(metrics.band22WhiteRaw, metrics.band22White)],
        ['Fita 22 cor (m)', numFmt(metrics.band22Color) + raw(metrics.band22ColorRaw, metrics.band22Color)],
        ['Fita 45 branca (m)', numFmt(metrics.band45White) + raw(metrics.band45WhiteRaw, metrics.band45White)],
        ['Fita 45 cor (m)', numFmt(metrics.band45Color) + raw(metrics.band45ColorRaw, metrics.band45Color)],
        ['Índice de complexidade (totalN)', numFmt(metrics.totalN)],
      ]));
      add(mdTable(['Total', 'R$'], [
        ['Materiais', numFmt(t.entrada)], ['Mão de obra', numFmt(t.labor)],
        ['Complexidade', numFmt(t.complexTotal)], ['Total', numFmt(t.pix)],
        ['Crédito 6x', numFmt(t.credit6x)], ['Crédito 12x', numFmt(t.credit12x)],
        ['Pix (cliente)', numFmt(t.pixClient)], ['Tempo de produção (dias)', numFmt(t.days)],
      ]));
    }
    return out.join('\n');
  }

  // Mesmo conteúdo, sem formatação: o estado bruto do projeto + o plano salvo.
  function buildReportJson() {
    const proj = activeProject();
    return JSON.stringify({
      app: 'projeto-corte', version: APP_VERSION, exportedAt: new Date().toISOString(),
      project: proj ? { id: proj.id, name: proj.name, createdAt: proj.createdAt, updatedAt: proj.updatedAt } : null,
      options: state.options,
      materials: materialsOrdered().map(m => ({
        key: m, label: matLabel(m), natives: matNatives(m), color: matColor(m),
        thickness: matThickness(m), group: materialGroupKey(m),
      })),
      stock: validStock(),
      panels: validPanels(),
      budgetCfg: state.budgetCfg, budgetQtys: state.budgetQtys, budgetItems: db.budgetGlobal.items,
      budgetModules: state.budgetModules, budgetDescription: state.budgetDescription,
      planStale: isPlanStale(),
      plan: state.plan || null,
    }, null, 2);
  }

  // Popup temático de escolha (mesmo padrão do "Importar CSV").
  // entries: [[ícone, título, subtítulo, ação], …]
  // opts.list: avisos abaixo da mensagem; opts.onCancel: fechou sem escolher.
  function choiceDialog(title, msg, entries, opts) {
    opts = opts || {};
    const ov = el('div', 'modal-overlay dialog-overlay');
    const card = el('div', 'modal dialog');
    const head = el('div', 'dialog-head'); head.textContent = title;
    const body = el('div', 'dialog-body');
    const hint = el('p', 'dialog-msg'); hint.textContent = msg;
    body.appendChild(hint);
    if (opts.list && opts.list.length) body.appendChild(dialogList(opts.list));
    const list = el('div', 'import-proj-list');
    entries.forEach(([icon, t, sub, onClick]) => {
      const btn = el('button', 'import-proj-item'); btn.type = 'button';
      btn.innerHTML = Icons.html(icon, 'import-proj-icon') +
        `<span class="import-proj-info"><span class="import-proj-name">${esc(t)}</span>` +
        (sub ? `<span class="import-proj-sub">${esc(sub)}</span>` : '') + '</span>';
      btn.addEventListener('click', () => { close(); onClick(); });
      list.appendChild(btn);
    });
    body.appendChild(list);
    const actions = el('div', 'modal-actions');
    const cancelBtn = el('button', 'btn'); cancelBtn.textContent = 'Cancelar';
    actions.appendChild(cancelBtn);
    card.appendChild(head); card.appendChild(body); card.appendChild(actions); ov.appendChild(card);
    document.body.appendChild(ov);
    function close() { ov.remove(); document.removeEventListener('keydown', onKey); }
    function cancel() { close(); if (opts.onCancel) opts.onCancel(); }
    cancelBtn.addEventListener('click', cancel);
    setTimeout(() => cancelBtn.focus(), 30);
    ov.addEventListener('click', e => { if (e.target === ov) cancel(); });
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); cancel(); } }
    document.addEventListener('keydown', onKey);
  }
  // Formatos de exportação do projeto ATIVO.
  function openExportDialog() {
    const stamp = new Date().toISOString().slice(0, 10);
    const base = (($('#project-name') && $('#project-name').textContent) || 'projeto')
      .trim().replace(/[^\w.-]+/g, '_') || 'projeto';
    choiceDialog('Exportar registro', 'Escolha o que exportar:', [
      ['list', 'Registro completo (.md)', 'Materiais, estoque, peças e o plano calculado — em texto legível',
        () => shareOrDownload(buildReportMd(), `${base}_registro_${stamp}.md`, 'text/markdown', 'Registro exportado.')],
      ['table_chart', 'Dados brutos (.json)', 'O estado completo do projeto e o plano, sem formatação',
        () => shareOrDownload(buildReportJson(), `${base}_dados_${stamp}.json`, 'application/json', 'Dados exportados.')],
      ['download', 'Peças (.csv)', 'Só a lista de peças, re-importável pelo app', () => exportCSV()],
    ]);
  }

  // ---------- Relatório de TODOS os projetos (orçamentos p/ análise) ----------
  // Base para uma calculadora de orçamento rápido por m³ e por categoria: para
  // cada projeto, a categoria, os módulos (L × A × P), a descrição/observações,
  // as métricas do plano e o orçamento linha a linha com todos os totais.
  // Formatos: .md (legível), .json (completo, p/ análise) e dois .csv
  // (1 linha por projeto e 1 linha por módulo — prontos p/ planilha).

  // Roda fn() com `state` apontando para outro projeto (os helpers de material,
  // peças e orçamento leem `state`) e restaura o ativo no fim.
  function withProject(p, fn) {
    const prev = state;
    state = p.data;
    try { return fn(); } finally { state = prev; }
  }
  // Orçamento do projeto em `state`: as mesmas contas da aba Orçamento.
  function budgetBreakdown() {
    const metrics = getBudgetMetrics();
    const items = db.budgetGlobal.items, qtys = state.budgetQtys || {};
    // sem fita nas peças → vale a quantidade de fita digitada à mão
    const editable = it => it.type !== 'auto' || (metrics.bandManualMode && isBandItem(it));
    items.forEach(it => { if (it.type === 'auto' && editable(it)) metrics[it.src] = qtys[it.key] || 0; });
    const lines = items.map(it => {
      const qty = it.type === 'auto' ? (metrics[it.src] || 0) : (qtys[it.key] || 0);
      return { key: it.key, label: it.label, type: it.type, src: it.src, editable: editable(it),
        unitPrice: it.type === 'value' ? null : it.price, qty, subtotal: Budget.subtotalItem(it, qty) };
    });
    return { metrics, lines, t: Budget.totals(items, qtys, metrics, state.budgetCfg) };
  }
  const r2 = n => Math.round((+n || 0) * 100) / 100;
  const r3 = n => Math.round((+n || 0) * 1000) / 1000;
  function projectRecord(p) {
    return withProject(p, () => {
      const ps = validPanels().filter(x => x.material);
      const hasPlan = !!(state.plan && state.plan.sheets && state.plan.sheets.length);
      const { metrics, lines, t } = budgetBreakdown();
      const vol = modulesVolume(state.budgetModules);
      const sheetsByMat = {};
      if (hasPlan) state.plan.sheets.forEach(s => { sheetsByMat[s.material] = (sheetsByMat[s.material] || 0) + 1; });
      return {
        id: p.id, name: p.name,
        createdAt: new Date(p.createdAt).toISOString(), updatedAt: new Date(p.updatedAt).toISOString(),
        description: state.budgetDescription || '',
        hasPhoto: !!state.budgetPhoto,
        modules: state.budgetModules.map((m, i) => ({
          n: i + 1, category: m.category,
          material: m.material ? matLabel(m.material) : '', materialColor: m.material ? matColor(m.material) : '',
          thickness: matThickness(m.material) ? +matThickness(m.material) : null,
          width: m.width, height: m.height, depth: m.depth, qty: m.qty || 1,
          volumeM3: r3(moduleVolume(m)),
        })),
        modulesUnits: state.budgetModules.reduce((a, m) => a + (m.qty || 1), 0),
        volumeM3: r3(vol),
        pieces: {
          lines: ps.length, units: ps.reduce((a, x) => a + (x.qty || 1), 0),
          areaM2: r3(ps.reduce((a, x) => a + x.width * x.length * (x.qty || 1), 0) / 10000),
        },
        materials: materialsOrdered().map(m => {
          const pl = ps.filter(x => x.material === m);
          return { label: matLabel(m), thickness: matThickness(m) ? +matThickness(m) : null, color: matColor(m),
            pieces: pl.reduce((a, x) => a + (x.qty || 1), 0),
            areaM2: r3(pl.reduce((a, x) => a + x.width * x.length * (x.qty || 1), 0) / 10000),
            sheets: sheetsByMat[matLabel(m)] || 0 };
        }).filter(m => m.pieces || m.sheets),
        plan: {
          calculated: hasPlan,
          stale: isPlanStale(),
          sheets: hasPlan ? state.plan.sheets.length : 0,
          sheetsWhite: metrics.sheetsWhite || 0, sheetsColor: metrics.sheetsColor || 0,
          cuts: metrics.cuts || 0, unplaced: hasPlan ? (state.plan.unplaced || []).length : 0,
          band22WhiteM: metrics.band22White || 0, band22ColorM: metrics.band22Color || 0,
          band45WhiteM: metrics.band45White || 0, band45ColorM: metrics.band45Color || 0,
          bandManual: !!metrics.bandManualMode,
          complexityIndex: metrics.totalN || 0,
        },
        budget: {
          cfg: Object.assign({}, state.budgetCfg),
          lines: lines.map(l => ({ key: l.key, label: l.label, type: l.type, unitPrice: l.unitPrice, qty: r2(l.qty), subtotal: r2(l.subtotal) })),
          materials: r2(t.entrada), labor: r2(t.labor), complexity: r2(t.complexTotal),
          total: r2(t.pix), credit6x: r2(t.credit6x), credit12x: r2(t.credit12x),
          pixClient: r2(t.pixClient), productionDays: r2(t.days),
          pricePerM3: vol > 0 ? r2(t.pix / vol) : null,
          materialsPerM3: vol > 0 ? r2(t.entrada / vol) : null,
        },
      };
    });
  }
  // Agregado por chave: soma volume e preço de referência e tira R$/m³ médio
  // (Σ preço / Σ volume) e a faixa (mín–máx) entre os itens com volume.
  function aggregateBy(rows, keyOf, volOf, priceOf, emptyLabel) {
    const g = {};
    rows.forEach(r => {
      const k = keyOf(r) || emptyLabel;
      const x = g[k] || (g[k] = { key: k, count: 0, volumeM3: 0, price: 0, rates: [] });
      const v = volOf(r), pr = priceOf(r);
      x.count++; x.volumeM3 += v; x.price += pr;
      if (v > 0 && pr > 0) x.rates.push(pr / v);
    });
    return Object.keys(g).sort((a, b) => a.localeCompare(b, 'pt')).map(k => {
      const x = g[k];
      return { key: k, count: x.count, volumeM3: r3(x.volumeM3), price: r2(x.price),
        pricePerM3: x.volumeM3 > 0 ? r2(x.price / x.volumeM3) : null,
        minPerM3: x.rates.length ? r2(Math.min.apply(null, x.rates)) : null,
        maxPerM3: x.rates.length ? r2(Math.max.apply(null, x.rates)) : null };
    });
  }
  // Rateio do preço do projeto entre os módulos pela fração de VOLUME (estimativa
  // simples p/ a análise por tipo de módulo).
  function moduleRows(records) {
    const out = [];
    records.forEach(r => r.modules.forEach(m => {
      const frac = r.volumeM3 > 0 ? m.volumeM3 / r.volumeM3 : 0;
      out.push({ project: r, m, frac, estValue: r2(r.budget.total * frac) });
    }));
    return out;
  }
  function buildAllReport() {
    const records = db.projects.slice().sort((a, b) => a.createdAt - b.createdAt).map(projectRecord);
    const mods = moduleRows(records);
    const withVol = records.filter(r => r.volumeM3 > 0 && r.budget.total > 0);
    return {
      app: 'projeto-corte', version: APP_VERSION, exportedAt: new Date().toISOString(),
      units: { dimensions: 'cm', volume: 'm3', area: 'm2', money: 'BRL', band: 'm' },
      notes: [
        'budget.total = Materiais + Mão de obra + Complexidade (o Total da aba Orçamento).',
        'pricePerM3 = budget.total / volumeM3 (soma L×A×P×qtd dos módulos).',
        'byModuleCategory / byModuleMaterial: total de cada projeto rateado entre seus módulos pela fração de volume.',
      ],
      budgetItems: db.budgetGlobal.items,
      summary: {
        projects: records.length,
        projectsWithVolumeAndPrice: withVol.length,
        pricePerM3: (() => {
          const v = withVol.reduce((a, r) => a + r.volumeM3, 0);
          return v > 0 ? r2(withVol.reduce((a, r) => a + r.budget.total, 0) / v) : null;
        })(),
        byModuleCategory: aggregateBy(mods, x => (x.m.category || '').trim(), x => x.m.volumeM3, x => x.estValue, '(sem categoria)'),
        byModuleMaterial: aggregateBy(mods, x => (x.m.material || '').trim(), x => x.m.volumeM3, x => x.estValue, '(sem material)'),
      },
      projects: records,
    };
  }

  // CSV no padrão do Excel brasileiro: ";" e vírgula decimal, com BOM.
  function csvOf(headers, rows) {
    const c = v => {
      if (v == null) return '';
      if (typeof v === 'number') return String(v).replace('.', ',');
      if (typeof v === 'boolean') return v ? 'sim' : 'não';
      const t = String(v).replace(/\r/g, '');
      return /[;"\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    };
    return '﻿' + [headers].concat(rows).map(r => r.map(c).join(';')).join('\r\n');
  }
  function buildAllProjectsCsv(rep) {
    const items = rep.budgetItems;
    const head = ['id', 'projeto', 'criado', 'atualizado', 'modulos_un', 'volume_m3',
      'pecas_un', 'area_pecas_m2', 'plano_calculado', 'chapas', 'chapas_brancas', 'chapas_cor', 'cortes',
      'fita22_branca_m', 'fita22_cor_m', 'fita45_branca_m', 'fita45_cor_m', 'indice_complexidade']
      .concat(...items.map(it => [it.label + ' (qtd)', it.label + ' (R$)']))
      .concat(['materiais_rs', 'mao_obra_pct', 'mao_obra_rs', 'complexidade_rs', 'total_rs',
        'credito6x_rs', 'credito12x_rs', 'pix_cliente_rs', 'dias_producao', 'rs_por_m3', 'materiais_rs_por_m3', 'materiais_do_projeto', 'modulos', 'descricao']);
    const rows = rep.projects.map(r => {
      const b = r.budget, pl = r.plan;
      return [r.id, r.name, r.createdAt.slice(0, 10), r.updatedAt.slice(0, 10), r.modulesUnits, r.volumeM3,
        r.pieces.units, r.pieces.areaM2, pl.calculated, pl.sheets, pl.sheetsWhite, pl.sheetsColor, pl.cuts,
        pl.band22WhiteM, pl.band22ColorM, pl.band45WhiteM, pl.band45ColorM, pl.complexityIndex]
        .concat(...items.map(it => { const l = b.lines.find(x => x.key === it.key); return l ? [l.qty, l.subtotal] : ['', '']; }))
        .concat([b.materials, b.cfg.laborPct, b.labor, b.complexity, b.total, b.credit6x, b.credit12x, b.pixClient,
          b.productionDays, b.pricePerM3, b.materialsPerM3,
          r.materials.map(m => `${m.label} (${m.sheets} ch)`).join(' | '),
          r.modules.map(m => `${m.qty}× ${m.category || '?'} ${numIn(m.width)}×${numIn(m.height)}×${numIn(m.depth)} ${m.material}`).join(' | '),
          r.description]);
    });
    return csvOf(head, rows);
  }
  function buildAllModulesCsv(rep) {
    const head = ['projeto_id', 'projeto', 'modulo_n', 'categoria', 'material', 'espessura_mm', 'largura_cm', 'altura_cm',
      'profundidade_cm', 'qtd', 'volume_m3', 'volume_projeto_m3', 'fracao_volume', 'total_projeto_rs',
      'valor_rateado_modulo_rs', 'rs_por_m3_projeto'];
    const rows = moduleRows(rep.projects).map(({ project: r, m, frac, estValue }) =>
      [r.id, r.name, m.n, m.category, m.material, m.thickness, m.width, m.height, m.depth, m.qty, m.volumeM3,
        r.volumeM3, r3(frac), r.budget.total, estValue, r.budget.pricePerM3]);
    return csvOf(head, rows);
  }
  function buildAllReportMd(rep) {
    const out = [], add = s => out.push(s);
    const money = v => v == null ? '—' : brl(v);
    const vol = v => volFmt(v || 0);
    const aggTable = list => mdTable(['Grupo', 'Registros', 'Volume m³', 'R$ (rateado)', 'R$/m³', 'Faixa R$/m³'],
      list.map(x => [x.key, x.count, vol(x.volumeM3), money(x.price), money(x.pricePerM3),
        x.minPerM3 != null ? `${brl(x.minPerM3)} – ${brl(x.maxPerM3)}` : '—']));
    add('# Relatório de orçamentos — todos os projetos');
    add('');
    add(`Gerado em ${new Date().toLocaleString('pt-BR')} · app ${APP_VERSION} · ${rep.projects.length} projeto(s) · medidas em cm, volume em m³`);
    add('');
    add('> **Total** = materiais + mão de obra + complexidade (o Total da aba Orçamento). ' +
      '**R$/m³** = Total ÷ volume dos módulos (L × A × P × qtd). ' +
      'Por categoria/material de módulo, o Total do projeto é rateado entre os módulos pela fração de volume.');
    add('');
    add('## Resumo');
    add('');
    add(`- Projetos com volume e preço: **${rep.summary.projectsWithVolumeAndPrice}** de ${rep.summary.projects}`);
    add(`- R$/m³ geral: **${money(rep.summary.pricePerM3)}**`);
    add('');
    if (rep.summary.byModuleCategory.length) { add('### Por categoria de módulo'); add(''); add(aggTable(rep.summary.byModuleCategory)); }
    if (rep.summary.byModuleMaterial.length) { add('### Por material de módulo'); add(''); add(aggTable(rep.summary.byModuleMaterial)); }
    add('## Projetos');
    add('');
    add(mdTable(['Projeto', 'Módulos', 'Volume m³', 'Total', 'R$/m³'],
      rep.projects.map(r => [r.name, r.modulesUnits, vol(r.volumeM3),
        money(r.budget.total), money(r.budget.pricePerM3)])));
    rep.projects.forEach(r => {
      const b = r.budget;
      add(`### ${r.name}`);
      add('');
      add(`- Criado ${r.createdAt.slice(0, 10)} · atualizado ${r.updatedAt.slice(0, 10)}`);
      add(`- Volume: **${vol(r.volumeM3)} m³** em ${r.modulesUnits} módulo(s) · peças: ${r.pieces.units} un. / ${numFmt(r.pieces.areaM2)} m²`);
      add(`- Plano: ${r.plan.calculated ? `${r.plan.sheets} chapa(s) (${r.plan.sheetsWhite} branca(s), ${r.plan.sheetsColor} de cor), ${r.plan.cuts} cortes` +
        (r.plan.unplaced ? `, ${r.plan.unplaced} peça(s) fora` : '') + (r.plan.stale ? ' — desatualizado' : '') : 'não calculado'}`);
      if (r.materials.length) add(`- Materiais: ${r.materials.map(m => `${m.label} (${numFmt(m.areaM2)} m², ${m.sheets} ch)`).join(' · ')}`);
      add('');
      if (r.description.trim()) {
        add('**Observações:**');
        add('');
        r.description.trim().split(/\r?\n/).forEach(l => add('> ' + l));
        add('');
      }
      if (r.modules.length) {
        add(mdTable(['#', 'Categoria', 'Material', 'L', 'A', 'P', 'Qtd', 'm³'],
          r.modules.map(m => [m.n, m.category || '—', m.material || '—', numFmt(m.width), numFmt(m.height), numFmt(m.depth), m.qty, vol(m.volumeM3)])));
      } else { add('_Sem módulos cadastrados._'); add(''); }
      const used = b.lines.filter(l => l.qty || l.subtotal);
      if (used.length) add(mdTable(['Item', 'Qtd', 'Unit.', 'Subtotal'],
        used.map(l => [l.label, numFmt(l.qty), l.unitPrice == null ? '—' : brl(l.unitPrice), brl(l.subtotal)])));
      add(mdTable(['Totais', 'R$'], [
        ['Materiais', brl(b.materials)], [`Mão de obra (${numFmt(b.cfg.laborPct)}%)`, brl(b.labor)],
        ['Complexidade', brl(b.complexity)], ['**Total**', '**' + brl(b.total) + '**'],
        ['Crédito 6x', brl(b.credit6x)], ['Crédito 12x', brl(b.credit12x)], ['Pix (cliente)', brl(b.pixClient)],
        ['R$/m³', money(b.pricePerM3)],
        ['Tempo de produção', numFmt(b.productionDays) + ' dias'],
      ]));
    });
    return out.join('\n');
  }
  function openExportAllDialog() {
    const stamp = new Date().toISOString().slice(0, 10);
    const rep = () => buildAllReport();
    choiceDialog('Relatório de todos os projetos', `${db.projects.length} projeto(s) — orçamentos, módulos e observações:`, [
      ['list', 'Relatório (.md)', 'Resumo por categoria e material de módulo + cada projeto com orçamento e observações',
        () => shareOrDownload(buildAllReportMd(rep()), `orcamentos_${stamp}.md`, 'text/markdown', 'Relatório exportado.')],
      ['table_chart', 'Dados completos (.json)', 'Tudo estruturado, com resumos — ideal p/ análise e calculadora',
        () => shareOrDownload(JSON.stringify(rep(), null, 2), `orcamentos_${stamp}.json`, 'application/json', 'Dados exportados.')],
      ['download', 'Projetos (.csv)', '1 linha por projeto: m³, itens e totais do orçamento',
        () => shareOrDownload(buildAllProjectsCsv(rep()), `orcamentos_projetos_${stamp}.csv`, 'text/csv', 'Planilha exportada.')],
      ['download', 'Módulos (.csv)', '1 linha por módulo: categoria, material, L×A×P, m³ e valor rateado',
        () => shareOrDownload(buildAllModulesCsv(rep()), `orcamentos_modulos_${stamp}.csv`, 'text/csv', 'Planilha exportada.')],
    ]);
  }

  function initImport() {
    $('#csv-input').addEventListener('change', e => {
      const file = e.target.files[0]; if (!file) return;
      file.arrayBuffer().then(buf => importAsProject(buf, file.name), () => toast('Não consegui ler o arquivo.'));
      e.target.value = '';
    });
    $('#export-csv').addEventListener('click', exportCSV);
    const repBtn = $('#export-report'); if (repBtn) repBtn.addEventListener('click', openExportDialog);
    const addMatBtn = $('#add-material'); if (addMatBtn) addMatBtn.addEventListener('click', addMaterialManual);
    $('#clear-panels').addEventListener('click', async () => {
      if (validPanels().length) {
        const ok = await ui.confirm('Limpar todas as peças deste projeto?', { title: 'Limpar peças', danger: true, okText: 'Limpar' });
        if (!ok) return;
      }
      state.panels = []; selected.clear(); renderPanels(); renderPlanEmpty(); save(); $('#import-status').textContent = '';
    });
  }

  // ---------- Projetos (menu / histórico) ----------
  function gotoTab(tab) {
    $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + tab));
    // As linhas do bloco "não couberam" editam as mesmas peças e chapas da aba
    // Peças: ao trocar de aba, a que aparece é refeita com os valores atuais.
    if (tab === 'panels') { renderPanels(); renderStock(); }
    if (tab === 'plan') { if (planDirty && state.plan) showResult(state.plan); else refreshUnplaced(); }
    if (tab === 'budget') renderBudget();
  }
  function updateProjectName() { const p = activeProject(); $('#project-name').textContent = p ? p.name : 'Projeto'; }
  // Limpa TODO o visual da aba Cortes (tabelas, chapas, "não couberam", aviso de
  // desatualizado, modo de rótulo) e para a busca em andamento. Chamado ao trocar,
  // criar, importar ou excluir projeto: nada do plano anterior pode sobrar na tela.
  function clearPlanView() {
    stopLiveSearch();
    const breakdownEl = $('#plan-breakdown'), sheetsEl = $('#plan-sheets'), unplacedEl = $('#plan-unplaced');
    if (breakdownEl) breakdownEl.innerHTML = '';
    if (sheetsEl) { sheetsEl.innerHTML = ''; sheetsEl.dataset.lbl = ''; }
    if (unplacedEl) { unplacedEl.innerHTML = ''; unplacedEl.hidden = true; }
    unplacedRows = null; planDirty = false;
    updateStaleNotice();
  }
  // Descarta o plano do projeto e mostra a tela vazia.
  function renderPlanEmpty() {
    const emptyEl = $('#plan-empty'); // antes de mexer no HTML vizinho (Android)
    state.plan = null;
    clearPlanView();
    if (emptyEl) emptyEl.style.display = 'block';
  }
  function renderActive() {
    refreshOptionsUI(); updateProjectName();
    renderStock(); renderPanels();
    const total = state.panels.reduce((a, p) => a + (p.length > 0 && p.width > 0 ? (p.qty || 1) : 0), 0);
    $('#import-status').textContent = total ? `${total} un. em peças` : '';
    showSavedPlan(); // mostra o plano salvo sem recalcular (cálculo é manual)
    if ($('#view-budget').classList.contains('active')) renderBudget();
  }
  function setActive(id) {
    if (id === db.activeId || !db.projects.find(p => p.id === id)) return;
    flushSave();
    clearPlanView();
    db.activeId = id; state = activeProject().data; saveDb(); selected.clear();
    renderActive();
    resetHistory();
  }
  function fmtDate(ts) {
    try { return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return ''; }
  }
  function projectSummary(p) {
    const pieces = p.data.panels.reduce((a, x) => a + (x.length > 0 && x.width > 0 ? (x.qty || 1) : 0), 0);
    return `${pieces} peças · ${fmtDate(p.updatedAt)}`;
  }
  function renderProjectsList() {
    const box = $('#proj-list'); box.innerHTML = '';
    db.projects.slice().sort((a, b) => b.updatedAt - a.updatedAt).forEach(p => {
      const item = el('div', 'proj-item' + (p.id === db.activeId ? ' active' : ''));
      const info = el('div', 'proj-info');
      info.innerHTML = `<div class="proj-title">${esc(p.name)}</div><div class="proj-sub">${esc(projectSummary(p))}</div>`;
      info.addEventListener('click', () => { setActive(p.id); closeProjects(); gotoTab('panels'); });
      const ren = iconBtn('', 'edit', 'Renomear', () => renameProject(p));
      const del = iconBtn('del', 'delete', 'Excluir', () => deleteProject(p));
      item.appendChild(info); item.appendChild(ren); item.appendChild(del);
      box.appendChild(item);
    });
  }
  async function renameProject(p) {
    const name = await ui.prompt('Renomear projeto', 'Novo nome:', p.name, { okText: 'Salvar' });
    if (name && name.trim()) { p.name = name.trim(); p.updatedAt = Date.now(); saveDb(); updateProjectName(); renderProjectsList(); }
  }
  async function deleteProject(p) {
    const ok = await ui.confirm(`Excluir o projeto “${p.name}”? Esta ação não pode ser desfeita.`,
      { title: 'Excluir projeto', danger: true, okText: 'Excluir' });
    if (!ok) return;
    flushSave();
    const wasActive = p.id === db.activeId;
    db.projects = db.projects.filter(x => x.id !== p.id);
    db.deleted = (db.deleted || []).concat(p.id).slice(-DELETED_MAX);
    idbDelPhoto(p.id); // remove a foto de referência do IndexedDB
    if (wasActive) { // excluir OUTRO projeto não mexe no plano nem no desfazer do atual
      clearPlanView();
      if (!db.projects.length) db.projects.push(makeProject('Projeto 1', null));
      db.activeId = db.projects[0].id; state = activeProject().data;
    }
    saveDb();
    if (wasActive) { selected.clear(); renderActive(); resetHistory(); }
    renderProjectsList();
  }
  function newProject() {
    flushSave();
    const base = activeProject() ? activeProject().data : emptyData();
    const proj = makeProject(projectNameFromFile('Projeto'),
      { options: base.options, budgetCfg: base.budgetCfg });
    clearPlanView();
    db.projects.unshift(proj); db.activeId = proj.id; state = proj.data; saveDb();
    selected.clear(); closeProjects(); renderActive(); gotoTab('panels'); resetHistory();
  }
  function openProjects() { renderProjectsList(); $('#proj-modal').hidden = false; }
  function closeProjects() { $('#proj-modal').hidden = true; }
  function initProjects() {
    $('#open-projects').addEventListener('click', openProjects);
    $('#project-name').addEventListener('click', openProjects);
    $('#proj-close').addEventListener('click', closeProjects);
    $('#proj-modal').addEventListener('click', e => { if (e.target.id === 'proj-modal') closeProjects(); });
    $('#proj-new').addEventListener('click', newProject);
    $('#proj-export-all').addEventListener('click', () => { closeProjects(); openExportAllDialog(); });
  }

  // ---------- Modal: editor de fita de borda ----------
  // Estado: bands por lado ({w,color}|false) + "pincel" (cor+largura a aplicar).
  let editing = null;
  function openBandModal(p, btn) {
    const bands = {};
    BAND_SIDES.forEach(s => { const sp = bandSpecOf(p, s); bands[s] = sp ? { w: sp.w, color: sp.color } : false; });
    editing = { p, btn, bands, brush: { w: 22, color: bandFallbackColor(p) } };
    drawBandEditor(); renderBandPalette();
    $('#band-modal').hidden = false;
  }
  function closeBandModal() { $('#band-modal').hidden = true; editing = null; }
  function drawBandEditor() {
    const p = editing.p;
    const L = p.width > 0 ? p.width : 60, C = p.length > 0 ? p.length : 40;
    // PROPORÇÃO da peça, mas LIMITADA (senão peças compridas estouram a tela)
    const maxRatio = 2.4;
    let rw = L, rh = C;
    if (rw / rh > maxRatio) rh = rw / maxRatio; else if (rh / rw > maxRatio) rw = rh / maxRatio;
    const maxPx = 168, scale = maxPx / Math.max(rw, rh);
    const w = Math.round(rw * scale), h = Math.round(rh * scale);
    const pad = 34, x0 = pad, y0 = pad, x1 = pad + w, y1 = pad + h, gap = 5;
    const b = editing.bands;
    // fitas: linha EXTERNA ao retângulo, com contorno preto fino (igual ao ícone)
    const seg = (s, ax, ay, bx, by) => {
      const sp = b[s]; if (!sp) return '';
      const sw = sp.w === 45 ? 9 : 5;
      return `<line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="#000" stroke-width="${sw + 2}" stroke-linecap="round"/>` +
        `<line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="${sp.color}" stroke-width="${sw}" stroke-linecap="round"/>`;
    };
    const hit = (s, x, y, ww, hh) => `<rect class="edge-hit" data-side="${s}" x="${x}" y="${y}" width="${ww}" height="${hh}"/>`;
    const cx = x0 + w / 2, cy = y0 + h / 2;
    const fsName = Math.max(7, Math.min(Math.min(w, h) * 0.2, 16));
    const svg =
      `<svg viewBox="0 0 ${w + pad * 2} ${h + pad * 2}">` +
      `<rect x="${x0}" y="${y0}" width="${w}" height="${h}" fill="#f3f1e7" stroke="#9aa39d" stroke-width="1.4"/>` +
      seg('top', x0, y0 - gap, x1, y0 - gap) + seg('bottom', x0, y1 + gap, x1, y1 + gap) +
      seg('left', x0 - gap, y0, x0 - gap, y1) + seg('right', x1 + gap, y0, x1 + gap, y1) +
      hit('top', x0, y0 - 16, w, 22) + hit('bottom', x0, y1 - 6, w, 22) +
      hit('left', x0 - 16, y0, 22, h) + hit('right', x1 - 6, y0, 22, h) +
      `<text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central" font-size="${fsName}" fill="#2a2a2a" font-weight="700">${esc(p.name || 'Peça')}</text>` +
      `<text x="${cx}" y="${y0 - 22}" text-anchor="middle" font-size="12" fill="#555">${fmtNum(L)}</text>` +
      `<text x="${x0 - 22}" y="${cy}" text-anchor="middle" font-size="12" fill="#555" transform="rotate(-90 ${x0 - 22} ${cy})">${fmtNum(C)}</text>` +
      `</svg>`;
    const c = $('#bm-canvas'); c.innerHTML = svg;
    c.querySelectorAll('[data-side]').forEach(el2 => el2.addEventListener('click', () => {
      const s = el2.dataset.side;
      editing.bands[s] = editing.bands[s] ? false : { w: editing.brush.w, color: editing.brush.color };
      drawBandEditor();
    }));
  }
  // Paleta SEMPRE visível na base: cores × {22,45}. Branco está sempre presente.
  // A opção selecionada (pincel) recebe um destaque de moldura.
  function renderBandPalette() {
    const box = $('#bm-palette'); if (!box || !editing) return;
    const mats = [{ label: 'Branco', color: '#ffffff' }];
    materialsOrdered().forEach(m => { const c = matColor(m); if (String(c).toLowerCase() !== '#ffffff') mats.push({ label: matLabel(m), color: c }); });
    box.innerHTML = '';
    mats.forEach(mt => BAND_WIDTHS.forEach(wd => {
      const sel = (String(mt.color).toLowerCase() === String(editing.brush.color).toLowerCase() && wd === editing.brush.w);
      const c = el('button', 'mat-chip band-w' + (sel ? ' sel' : '')); c.type = 'button';
      paintBandChip(c, mt.color, wd); c.title = `${mt.label} · ${wd}mm`;
      c.addEventListener('click', () => { editing.brush = { w: wd, color: mt.color }; renderBandPalette(); });
      box.appendChild(c);
    }));
  }
  function initBandModal() {
    $('#bm-close').addEventListener('click', closeBandModal);
    $('#bm-cancel').addEventListener('click', closeBandModal);
    $('#band-modal').addEventListener('click', e => { if (e.target.id === 'band-modal') closeBandModal(); });
    $('#bm-ok').addEventListener('click', () => {
      if (!editing) return;
      const snap = editing.bands;
      const apply = q => { const nb = {}; BAND_SIDES.forEach(s => { nb[s] = snap[s] ? { w: snap[s].w, color: snap[s].color } : false; }); q.bands = nb; };
      apply(editing.p);
      if (selectMode && selected.has(editing.p) && selected.size > 1) {
        selected.forEach(q => { if (q !== editing.p) apply(q); });
        save(); closeBandModal(); renderPanels();
        if (validPanels().length) markPlanStale();
        return;
      }
      refreshFitaButton(editing.btn, editing.p);
      save(); closeBandModal();
      if (validPanels().length) markPlanStale();
    });
  }

  // ---------- Plano de corte ----------
  // Identidade do material no corte = COR + espessura (o nome é ignorado):
  // materiais de cor e espessura iguais são tratados como o mesmo material.
  function materialGroupKey(name) {
    if (!name) return '';
    return String(matColor(name)).toLowerCase() + '|' + (matThickness(name) || '');
  }

  // Monta os parâmetros do otimizador a partir das peças/estoque atuais.
  // Retorna null se não houver peças válidas.
  function buildPlanInputs() {
    const raw = validPanels().filter(p => p.material); // "sem material" (vazio) fica fora do plano
    if (!raw.length) return null;
    const groupLabel = {};
    raw.forEach(p => {
      const k = materialGroupKey(p.material); if (k in groupLabel) return;
      // dois materiais com o mesmo nome e cores diferentes são grupos diferentes:
      // com o mesmo rótulo, um apagaria o outro no resumo
      const base = matLabel(p.material), taken = Object.values(groupLabel);
      let label = base, i = 2;
      while (taken.includes(label)) label = `${base} (${i++})`;
      groupLabel[k] = label;
    });
    const gpanels = raw.map(p => {
      const bands = {}; // fitas concretas por lado ({w,color}) p/ o orçamento
      BAND_SIDES.forEach(s => { const sp = bandSpecOf(p, s); if (!sp) return;
        // len = lado da PEÇA que leva a fita; na chapa ela pode sair girada
        bands[s] = { w: sp.w, color: sp.color, len: s === 'top' || s === 'bottom' ? p.width : p.length };
      });
      return Object.assign({}, p, { material: materialGroupKey(p.material), bands });
    });
    // Passa TODAS as linhas de estoque (o otimizador agrupa por material e usa
    // múltiplos tamanhos de chapa do mesmo material, em cascata — menor primeiro).
    const gstock = validStock().map(s => Object.assign({}, s, { material: materialGroupKey(s.material) }));
    const opts = {
      kerf: state.options.kerf,
      priority: state.options.priority || 'balanced',
      considerMaterial: true, // fixos (opções removidas da UI)
      considerGrain: true,
      allowRotate: true,
      weights: Optimizer.defaultWeights(),
    };
    return { gpanels, gstock, groupLabel, opts };
  }

  // Re-rotula (chave de grupo → nome legível) para exibição. O nome da chapa
  // (s.stockName) já vem do otimizador por chapa (tamanho de estoque de origem).
  function relabelResult(result, groupLabel) {
    result.sheets.forEach(s => {
      if (!s.stockName) s.stockName = 'Chapa'; // fallback p/ chapa sem nome
      // Grava se é material branco ANTES de trocar a chave de grupo pelo rótulo.
      // A chave tem formato "#rrggbb|espessura"; verificar a cor hex garante
      // que renomear o material no editor não quebre a classificação no orçamento.
      s.materialWhite = String(s.material).split('|')[0] === '#ffffff';
      s.materialKey = s.material; // preserva a materialGroupKey antes de relabelar
      s.stockGrain = s.grain || ''; // veio da própria chapa (o otimizador grava)
      s.material = groupLabel[s.material] || s.material;
    });
    const bm2 = {};
    Object.keys(result.byMaterial).forEach(k => { bm2[groupLabel[k] || k] = result.byMaterial[k]; });
    result.byMaterial = bm2;
    return result;
  }

  // Assinatura de tudo que entra no plano. Fica gravada nele (plan.inputSig): o
  // plano está desatualizado quando ela difere da atual — vale depois de recarregar,
  // trocar de projeto ou desfazer, sem depender de alguém ter marcado a mudança.
  function planSignature() {
    const inp = buildPlanInputs();
    if (!inp) return '';
    const txt = JSON.stringify([
      inp.gpanels.map(p => [p.width, p.length, p.qty, p.grain || '', p.material, p.name || '', p.bands]),
      inp.gstock.map(s => [s.width, s.length, s.qty, s.grain || '', s.material]),
      inp.groupLabel, inp.opts.kerf, inp.opts.priority,
    ]);
    return txt.length + '.' + hashStr(txt);
  }
  const hasPlan = () => !!(state.plan && state.plan.sheets && state.plan.sheets.length);
  const isPlanStale = () => hasPlan() && state.plan.inputSig != null && state.plan.inputSig !== planSignature();

  // O cálculo NÃO é automático: só o botão "Calcular plano" inicia. Uma edição
  // interrompe a busca em andamento (os dados dela ficaram velhos) e mostra o aviso
  // de plano desatualizado na aba Cortes, para recalcular quando quiser.
  function markPlanStale() {
    if (liveWorker) { stopLiveSearch(); toast('Cálculo interrompido: as peças ou opções mudaram.'); }
    updateStaleNotice();
  }
  function updateStaleNotice() {
    const show = !liveWorker && isPlanStale();
    const banner = $('#plan-stale'); if (banner) banner.hidden = !show;
    const dot = $('#plan-tab-dot'); if (dot) dot.hidden = !show;
  }
  // Mostra o plano já salvo (sem recalcular) ou o aviso vazio.
  function showSavedPlan() {
    if (!hasPlan()) { renderPlanEmpty(); return; }
    clearPlanView();
    // plano salvo antes da v138: sem assinatura, vale como atual (como era)
    if (state.plan.inputSig == null) state.plan.inputSig = planSignature();
    try { showResult(state.plan); }
    catch (e) { renderPlanEmpty(); } // plano salvo incompatível → tela limpa
    updateStaleNotice();
  }

  // Atualiza métricas, tabela e desenho a partir de um resultado já rotulado.
  function showResult(result) {
    // Sobras em retângulos inteiros: o worker já entrega assim (__refined); planos
    // salvos por versões antigas ainda precisam.
    if (result.sheets && !result.__refined) Optimizer.refineOffcuts(result.sheets);

    syncSheetNames(result);

    // Cache refs before any innerHTML mutation — Android Chrome can orphan
    // sibling elements when innerHTML is set on a node in the same subtree.
    const emptyEl     = $('#plan-empty');
    const breakdownEl = $('#plan-breakdown');
    const sheetsEl    = $('#plan-sheets');
    if (!breakdownEl || !sheetsEl) return;
    planDirty = false;

    if (emptyEl) emptyEl.style.display = 'none';

    // Tabela ÚNICA: resumo por material (geral, destacado) no topo + detalhe por chapa.
    const typeCount = {};
    result.sheets.forEach(s => { const k = s.material + '|' + (s.stockName || ''); typeCount[k] = (typeCount[k] || 0) + 1; });
    // índice da primeira chapa de cada material (para navegar nos cliques das linhas de resumo)
    const matFirstIdx = {};
    result.sheets.forEach((s, i) => { if (!(s.material in matFirstIdx)) matFirstIdx[s.material] = i; });
    const bm = result.byMaterial;
    let rows = '';
    Object.keys(bm).forEach(mat => {
      const d = bm[mat];
      const minSheets = Math.max(1, Math.ceil(d.usedArea / (d.area / d.sheets)));
      const effMat = d.area ? (d.usedArea / d.area * 100) : 0;
      const si = matFirstIdx[mat] != null ? ` data-sheet="${matFirstIdx[mat]}"` : '';
      rows += `<tr class="tbl-geral"${si}><td>${d.sheets} / ${minSheets}</td><td>${esc(mat)}</td><td>${d.pieces}</td><td>${effMat.toFixed(1)}%</td></tr>`;
    });
    result.sheets.forEach((s, idx) => {
      const u = s.placements.reduce((a, p) => a + (p.realW || p.w) * (p.realH || p.h), 0);
      const ef = s.W * s.H ? (u / (s.W * s.H) * 100) : 0;
      const nm = planSheetName(s, typeCount);
      rows += `<tr data-sheet="${idx}"><td>${esc(nm)}</td><td>${esc(s.material)}</td><td>${s.placements.length}</td><td>${ef.toFixed(1)}%</td></tr>`;
    });
    breakdownEl.innerHTML =
      `<table class="grid compact plan-tbl"><thead><tr><th>Chapas/mín</th><th>Material</th>` +
      `<th>Peças</th><th>Aprov.</th></tr></thead><tbody>${rows}</tbody></table>`;
    breakdownEl.querySelector('tbody').addEventListener('click', e => {
      const tr = e.target.closest('tr[data-sheet]');
      if (!tr) return;
      const card = document.getElementById('sheet-card-' + tr.dataset.sheet);
      if (!card) return;
      const header = document.querySelector('.app-header');
      const gap = (header ? header.getBoundingClientRect().height : 0) + 10;
      window.scrollTo({ top: card.getBoundingClientRect().top + window.scrollY - gap, behavior: 'smooth' });
    });

    renderUnplaced(result);
    Render.renderSheets(sheetsEl, result, { showLabels: true, kerf: state.options.kerf });
  }

  // Lista, no TOPO do plano, as peças que não couberam — em tabela EDITÁVEL
  // (reusa makePanelRow, então editar reflete direto na lista de peças original).
  // unplacedRows liga cada unidade que faltou à sua peça na hora em que o plano é
  // exibido: depois de editada, ela não seria mais achada pelas medidas.
  let unplacedRows = null;
  let planDirty = false; // rótulos do plano mudaram → redesenhar ao abrir a aba
  function renderUnplaced(result) {
    const items = (result && result.unplaced) || [];
    const count = new Map();
    items.forEach(it => {
      const p = state.panels.find(q => q.width === it.w && q.length === it.h
        && (q.name || '') === (it.name || '') && materialGroupKey(q.material) === it.material);
      if (p) count.set(p, (count.get(p) || 0) + 1);
    });
    unplacedRows = { total: items.length, count };
    refreshUnplaced();
  }
  function refreshUnplaced() {
    const box = $('#plan-unplaced'); if (!box) return;
    box.innerHTML = '';
    if (!unplacedRows || !unplacedRows.total) { box.hidden = true; return; }
    const { total, count } = unplacedRows;
    const order = Array.from(count.keys()).filter(p => state.panels.includes(p)); // excluída → some
    box.hidden = false;
    const head = el('div', 'unplaced-head');
    head.innerHTML = Icons.html('warning') + `<b>${total} peça(s) não couberam</b>`;
    box.appendChild(head);
    // Estoque PRIMEIRO (mudar o estoque também pode resolver)
    const stock = validStock();
    if (stock.length) {
      const lbl = el('div', 'unplaced-sub'); lbl.textContent = 'Estoque';
      box.appendChild(lbl);
      const st = el('table', 'grid compact');
      st.innerHTML =
        `<thead><tr><th class="cell-act"></th><th class="cell-num">Larg.</th><th class="cell-num">Compr.</th>` +
        `<th class="cell-qty">Qtd</th><th class="cell-mat">Mat</th><th class="cell-name">Nome</th>` +
        `<th class="cell-veio">Veio</th><th class="cell-fita">Fita</th><th class="cell-act"></th></tr></thead>`;
      const sb = el('tbody');
      stock.forEach(s => sb.appendChild(makeStockRow(s, true)));
      st.appendChild(sb);
      const sw = el('div', 'table-wrap'); sw.appendChild(st);
      box.appendChild(sw);
    }
    // Peças (não couberam) — editáveis
    if (order.length) {
      const lbl2 = el('div', 'unplaced-sub'); lbl2.textContent = 'Peças';
      box.appendChild(lbl2);
      const table = el('table', 'grid compact');
      table.innerHTML =
        `<thead><tr><th class="cell-act"></th><th class="cell-num">Larg.</th><th class="cell-num">Compr.</th>` +
        `<th class="cell-qty">Qtd</th><th class="cell-mat">Mat</th><th class="cell-name">Nome</th>` +
        `<th class="cell-veio">Veio</th><th class="cell-fita">Fita</th><th class="cell-act">Faltou</th></tr></thead>`;
      const tbody = el('tbody');
      order.forEach(p => {
        const tr = makePanelRow(p, true);
        const last = tr.lastChild; if (last) { last.textContent = count.get(p) + '×'; last.className = 'cell-act unplaced-count'; }
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      const wrap = el('div', 'table-wrap'); wrap.appendChild(table);
      box.appendChild(wrap);
    }
  }

  // ---------- Busca em Web Worker (não bloqueia a thread principal) ----------
  let liveWorker = null, _progressRaf = 0;

  function setRunButton(running) {
    const b = $('#run-plan');
    if (!b) return;
    b.disabled = !!running;
    b.innerHTML = running
      ? Icons.html('hourglass_empty') + 'Calculando…'
      : Icons.html('play_arrow') + 'Calcular plano';
    b.classList.toggle('searching', !!running);
  }
  let _displayPct = 0, _targetPct = 0;

  // ---------- Popup de progresso por etapas ----------
  // Cada etapa tem uma faixa no progresso global (0..100). A etapa local vai de
  // 0→100% dentro da sua faixa: começa cinza (pendente), acende em verde enquanto
  // avança (ativa) e fica verde cheia com ✓ ao concluir. O popup some quando todas
  // as etapas chegam a 100%.
  const PROG_STEPS = [
    { id: 'prep',   label: 'Preparando peças',      lo: 0,  hi: 5 },
    { id: 'fast',   label: 'Busca rápida',          lo: 5,  hi: 20 },
    { id: 'deep',   label: 'Otimização profunda',   lo: 20, hi: 85 },
    { id: 'final',  label: 'Consolidando o plano',  lo: 85, hi: 94 },
    { id: 'render', label: 'Montando visualização', lo: 94, hi: 100 }
  ];
  let _progModalEl = null;
  const _progRows = {};

  function ensureProgressModal() {
    if (_progModalEl) return _progModalEl;
    const ov = document.createElement('div');
    ov.id = 'plan-progress-modal';
    ov.className = 'ppm-overlay';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-label', 'Progresso do cálculo do plano');
    const card = document.createElement('div');
    card.className = 'ppm-card';
    card.innerHTML = '<h3 class="ppm-title">Calculando plano de corte</h3>';
    const ul = document.createElement('ul');
    ul.className = 'ppm-steps';
    PROG_STEPS.forEach(function (st) {
      const li = document.createElement('li');
      li.className = 'ppm-step';
      li.innerHTML =
        '<div class="ppm-step-top">'
        + '<span class="ppm-step-dot">' + Icons.html('check') + '</span>'
        + '<span class="ppm-step-label">' + st.label + '</span>'
        + '<span class="ppm-step-pct">0%</span>'
        + '</div>'
        + '<div class="ppm-step-bar"><div class="ppm-step-fill"></div></div>';
      _progRows[st.id] = {
        li: li,
        pct: li.querySelector('.ppm-step-pct'),
        fill: li.querySelector('.ppm-step-fill')
      };
      ul.appendChild(li);
    });
    card.appendChild(ul);
    const live = el('p', 'ppm-live');
    const stop = el('button', 'btn ppm-stop');
    stop.type = 'button';
    stop.addEventListener('click', finishLiveSearch);
    card.appendChild(live); card.appendChild(stop);
    ov.appendChild(card);
    document.body.appendChild(ov);
    _progModalEl = ov;
    return ov;
  }

  function showProgressModal() {
    ensureProgressModal();
    updateProgressModal(0);
    _progModalEl.querySelector('.ppm-live').textContent = '';
    const stop = _progModalEl.querySelector('.ppm-stop');
    stop.disabled = true; // só faz sentido quando já existe um plano
    stop.textContent = 'Parar e usar o melhor até agora';
    // força reflow antes de abrir, para a transição de entrada rodar
    void _progModalEl.offsetWidth;
    _progModalEl.classList.add('open');
  }

  function hideProgressModal() {
    if (!_progModalEl) return;
    _progModalEl.classList.remove('open');
  }

  function updateProgressModal(g) {
    if (!_progModalEl) return;
    PROG_STEPS.forEach(function (st) {
      const row = _progRows[st.id];
      if (!row) return;
      let local = (g - st.lo) / (st.hi - st.lo) * 100;
      if (local < 0) local = 0; else if (local > 100) local = 100;
      row.fill.style.width = local + '%';
      row.pct.textContent = Math.round(local) + '%';
      row.li.classList.toggle('done', local >= 100);
      row.li.classList.toggle('active', local > 0 && local < 100);
    });
  }

  // O melhor plano até o momento, atualizado durante a busca — é o que o botão
  // "Parar e usar o melhor até agora" entrega.
  function paintLiveBest(best) {
    if (!_progModalEl || !best || !best.sheets) return;
    const fora = best.unplaced === 0 ? 'tudo encaixado'
      : best.unplaced === 1 ? '1 peça de fora' : best.unplaced + ' peças de fora';
    _progModalEl.querySelector('.ppm-live').textContent =
      'Melhor até agora: ' + best.sheets + (best.sheets === 1 ? ' chapa' : ' chapas') + ' · ' + fora;
    const stop = _progModalEl.querySelector('.ppm-stop');
    if (!stop.dataset.stopping) stop.disabled = false;
  }

  function startLiveSearch() {
    const inp = buildPlanInputs();
    if (!inp) { toast('Importe um CSV ou adicione peças.'); return; }
    _displayPct = 0; _targetPct = 0;
    const runData = state; // projeto que pediu o cálculo
    const sig = planSignature();
    liveWorker = new Worker('./js/optimizer-worker.js');
    liveWorker.onmessage = function (e) {
      const msg = e.data;
      if (msg.type === 'progress') {
        // rápida: pelo nº de estratégias testadas; profunda: pelo tempo usado
        const tp = msg.fast ? 5 + (msg.totalDet ? msg.det / msg.totalDet : 0) * 15
          : 20 + Math.min(1, msg.ms / msg.limit) * 65;
        _targetPct = Math.max(_targetPct, tp);
        paintLiveBest(msg.best);
      } else if (msg.type === 'finalize') {
        _targetPct = Math.max(_targetPct, 85 + (msg.frac || 0) * 9);
      } else if (msg.type === 'done') {
        // Entregue direto pelo worker, sem esperar animação: com a tela apagada o
        // requestAnimationFrame não roda e o plano ficaria preso lá.
        stopLiveSearch(true);
        if (mergeTimer) mergeStored(); // a outra janela mexeu no projeto durante o cálculo
        // Trocou de projeto no meio do cálculo → não pinta o plano de outro projeto.
        if (state !== runData) { hideProgressModal(); return; }
        state.plan = relabelResult(msg.result, inp.groupLabel);
        state.plan.inputSig = sig;
        const proj = activeProject(); if (proj) proj.updatedAt = Date.now();
        saveDb(); // o plano não faz parte do histórico de desfazer
        showResult(state.plan);
        updateStaleNotice();
        updateProgressModal(100);
        setTimeout(function () { if (!liveWorker) hideProgressModal(); }, 650);
      }
    };
    liveWorker.onerror = function () { stopLiveSearch(); toast('Erro no cálculo.'); };
    liveWorker.postMessage({ panels: inp.gpanels, stockList: inp.gstock, options: inp.opts });

    setRunButton(true);
    const emptyEl = $('#plan-empty'); if (emptyEl) emptyEl.style.display = 'none';
    showProgressModal();
    delete _progModalEl.querySelector('.ppm-stop').dataset.stopping;
    updateStaleNotice();
    (function progressTick() {
      if (!liveWorker) return;
      if (_displayPct < _targetPct) _displayPct += (_targetPct - _displayPct) * 0.12;
      updateProgressModal(_displayPct);
      _progressRaf = requestAnimationFrame(progressTick);
    })();
  }

  // Pede ao worker para encerrar e entregar o melhor plano até o momento.
  function finishLiveSearch() {
    if (!liveWorker) return;
    const stop = _progModalEl.querySelector('.ppm-stop');
    stop.dataset.stopping = '1'; stop.disabled = true;
    stop.textContent = 'Finalizando…';
    liveWorker.postMessage({ type: 'stop' });
  }

  // Encerra o worker. keepModal: o popup some depois, já com o plano na tela.
  function stopLiveSearch(keepModal) {
    if (_progressRaf) { cancelAnimationFrame(_progressRaf); _progressRaf = 0; }
    if (liveWorker) { liveWorker.terminate(); liveWorker = null; }
    setRunButton(false);
    if (!keepModal) hideProgressModal();
    updateStaleNotice();
  }

  // Exporta o plano completo em PDF usando a impressão nativa do navegador
  // (sem dependência externa — funciona offline). O CSS @media print mostra só
  // o conteúdo do plano (resumo + chapas) e o usuário escolhe "Salvar como PDF".
  function exportPlanPdf() {
    if (liveWorker) { toast('Aguarde o cálculo terminar.'); return; }
    if (!state.plan || !state.plan.sheets || !state.plan.sheets.length) {
      toast('Calcule o plano antes de exportar.');
      return;
    }
    if (isPlanStale()) toast('Atenção: o plano está desatualizado.');
    const projName = (($('#project-name') && $('#project-name').textContent) || 'Projeto').trim() || 'Projeto';
    const titleEl = $('#print-title'); if (titleEl) titleEl.textContent = projName;
    const metaEl = $('#print-meta');
    if (metaEl) {
      const n = state.plan.sheets.length;
      metaEl.textContent = 'Plano de corte · ' + n + (n === 1 ? ' chapa' : ' chapas')
        + ' · ' + new Date().toLocaleDateString('pt-BR');
    }
    // Garante que os rótulos das peças apareçam no PDF (estado padrão da legenda).
    const planSheetsEl = $('#plan-sheets'); if (planSheetsEl) planSheetsEl.dataset.lbl = '';
    window.print();
  }

  // ---------- Orçamento ----------
  const isBandItem = it => it.type === 'auto' && typeof it.src === 'string' && it.src.startsWith('band');
  const TAPE_PER_SHEET = 25; // m de fita 22 por chapa, na estimativa bruta
  function getBudgetMetrics() {
    if (!hasPlan()) return { bandManualMode: !hasTapedPiece() };
    const m = Budget.metricsFromPlan(state.plan);
    // Chapas do estoque marcadas com "estimativa": 25 m de fita 22 cada, no lugar
    // da fita das peças delas. As outras chapas continuam com a fita das peças.
    const marked = new Set(validStock().filter(s => s.fitaEstimate).map(stockKey));
    const est = state.plan.sheets.filter(sh => marked.has(sheetKey(sh)));
    if (est.length) {
      const rest = Budget.metricsFromPlan({ sheets: state.plan.sheets.filter(sh => !est.includes(sh)) });
      Object.keys(rest).forEach(k => { if (k.indexOf('band') === 0) m[k] = rest[k]; });
      est.forEach(sh => {
        const k = sh.materialKey.split('|')[0] === '#ffffff' ? 'band22White' : 'band22Color';
        m[k] += TAPE_PER_SHEET; m[k + 'Raw'] += TAPE_PER_SHEET;
      });
    }
    // Sem fita nenhuma → as quantidades são digitadas à mão na tabela.
    m.bandManualMode = !est.length && !hasTapedPiece();
    return m;
  }
  const hasTapedPiece = () => validPanels().some(p => BAND_SIDES.some(side => !!(p.bands || {})[side]));

  function renderBudget() {
    const { metrics, lines } = budgetBreakdown();

    // Foto e descrição
    renderBudgetPhoto();
    const descEl = $('#budget-description');
    if (descEl) descEl.value = state.budgetDescription || '';
    renderModules();

    // Tabela de itens
    const body = $('#budget-body'); if (!body) return;
    body.innerHTML = '';
    lines.forEach(it => {
      // Fitas: metragem FINAL e, entre parênteses, a metragem total "fria".
      const rawV = metrics[it.src + 'Raw'];
      const raw = !it.editable && rawV != null ? ` <span class="bgt-raw">(${numFmt(rawV)})</span>` : '';
      const qtyTd = it.editable
        ? `<td class="bgt-qty"><input class="qty-inp" inputmode="decimal" value="${numIn(it.qty)}" data-k="${it.key}"></td>`
        : `<td class="bgt-qty auto">${numFmt(it.qty)}${raw}</td>`;
      const unitTd = it.unitPrice == null
        ? `<td class="bgt-unit">—</td>`
        : `<td class="bgt-unit">${brlSplit(it.unitPrice)}</td>`;
      const tr = el('tr');
      tr.innerHTML = `<td class="bgt-name">${esc(it.label)}</td>${qtyTd}${unitTd}<td class="bgt-sub">${brlSplit(it.subtotal)}</td>`;
      const inp = tr.querySelector('[data-k]');
      if (inp) {
        const money = it.type === 'value'; // o campo é um valor em R$
        inp.addEventListener('input', () => {
          state.budgetQtys[it.key] = parseNum(inp.value, { money }); // negativo = desconto
          updateBudgetTotals(); saveSoon('qty:' + it.key);
        });
        inp.addEventListener('change', () => { inp.value = numIn(state.budgetQtys[it.key]); });
      }
      body.appendChild(tr);
    });

    updateBudgetTotals();
  }

  function updateBudgetTotals() {
    const { lines, t } = budgetBreakdown();
    $$('#budget-body tr').forEach((tr, i) => {
      if (lines[i]) tr.querySelector('.bgt-sub').innerHTML = brlSplit(lines[i].subtotal);
    });

    // Custos do serviço: materiais + mão de obra + complexidade + total
    const costsEl = $('#costs-table');
    if (costsEl) {
      costsEl.innerHTML =
        row('Tempo de produção', (Math.round(t.days * 10) / 10).toLocaleString('pt-BR') + ' Dias') +
        row('Materiais', brl(t.entrada)) +
        row('Mão de obra', brl(t.labor)) +
        (t.totalN > 0 ? row('Complexidade (' + numFmt(t.totalN) + ')', brl(t.complexTotal)) : '') +
        `<tr class="costs-total"><td>Total</td><td>${brl(t.pix)}</td></tr>`;
    }

    // Condições para o cliente: entrada+entrega, 6x, 12x, pix (desconto)
    const condEl = $('#conditions-table');
    if (condEl) {
      const disc = state.budgetCfg.pixDiscountPct || 0;
      condEl.innerHTML =
        `<tr class="cond-credit">${cell('Entrada + Entrega')}${cell(brl(t.entradaVal) + ' + ' + brl(t.entregaVal))}</tr>` +
        `<tr class="cond-credit">${cell('Crédito até 6x<span class="cond-sub">sem juros</span>')}${cell(brl(t.credit6x) + '<span class="cond-sub">até 6× de ' + brl(t.credit6x / 6) + '</span>')}</tr>` +
        `<tr class="cond-credit">${cell('Crédito até 12x<span class="cond-sub">sem juros</span>')}${cell(brl(t.credit12x) + '<span class="cond-sub">até 12× de ' + brl(t.credit12x / 12) + '</span>')}</tr>` +
        `<tr class="cond-pix">${cell('Pix<span class="cond-sub">' + disc + '% de desconto</span>')}${cell(brl(t.pixClient))}</tr>`;
    }

    renderChart(lines);
  }

  // ---------- Módulos (catálogo do orçamento p/ análise por m³) ----------
  // Cada módulo tem CATEGORIA (tipo de móvel, escolhida de uma lista global p/
  // repetir exatamente o mesmo nome entre projetos), MATERIAL (os mesmos
  // materiais das peças — chave, cor e nome) e L × A × P (cm) × qtd. Por ora só
  // cataloga os orçamentos detalhados; o relatório geral cruza R$ × m³ × categoria.
  // valor p/ <input>: sem separador de milhar (numFmt daria "1.234" → lido como 1,234)
  const numIn = v => String(Math.round((+v || 0) * 100) / 100).replace('.', ',');
  const volFmt = v => (Math.round(v * 1000) / 1000).toLocaleString('pt-BR', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  function modulesVolume(mods) { return (mods || []).reduce((a, m) => a + moduleVolume(m), 0); }
  // Lista global + as já usadas em qualquer projeto (sem duplicar por caixa), em ordem alfabética.
  function moduleCategories() {
    const seen = new Map();
    const add = x => { const t = String(x || '').trim(); if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t); };
    (db.moduleCategories || []).forEach(add);
    db.projects.forEach(p => ((p.data && p.data.budgetModules) || []).forEach(m => add(m.category)));
    return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'pt'));
  }
  // Popup de categoria: lista de opções + "Nova categoria" (entra na lista global).
  function openCategoryPicker(cur, onPick) {
    const ov = el('div', 'modal-overlay dialog-overlay');
    const card = el('div', 'modal dialog');
    const head = el('div', 'dialog-head'); head.textContent = 'Categoria do módulo';
    const body = el('div', 'dialog-body');
    const pick = el('div', 'mat-pick');
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    moduleCategories().forEach(c => {
      const it = el('button', 'mat-pick-item' + (c.toLowerCase() === String(cur || '').toLowerCase() ? ' sel' : '')); it.type = 'button';
      const name = el('span', 'mat-pick-name'); name.textContent = c;
      it.appendChild(name);
      it.addEventListener('click', () => { close(); onPick(c); });
      pick.appendChild(it);
    });
    const add = el('button', 'mat-pick-item mat-pick-add'); add.type = 'button';
    add.innerHTML = Icons.html('add') + '<span class="mat-pick-name">Nova categoria</span>';
    add.addEventListener('click', async () => {
      close();
      const name = await ui.prompt('Nova categoria', 'Nome do tipo de módulo (ex.: "Armário aéreo"):', '', { okText: 'Criar' });
      const t = String(name || '').trim(); if (!t) return;
      const ex = moduleCategories().find(c => c.toLowerCase() === t.toLowerCase());
      if (!ex) { db.moduleCategories = (db.moduleCategories || []).concat([t]); saveDb(); }
      onPick(ex || t); // nome já existente (outra caixa) → reaproveita o original
    });
    pick.appendChild(add);
    body.appendChild(pick);
    const actions = el('div', 'modal-actions');
    const cancelBtn = el('button', 'btn'); cancelBtn.textContent = 'Cancelar';
    actions.appendChild(cancelBtn);
    card.appendChild(head); card.appendChild(body); card.appendChild(actions); ov.appendChild(card);
    document.body.appendChild(ov);
    cancelBtn.addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
    document.addEventListener('keydown', onKey);
  }
  function updateModulesTotal() {
    const t = $('#mod-total'); if (!t) return;
    const mods = state.budgetModules;
    const n = mods.reduce((a, m) => a + (m.qty || 1), 0);
    t.textContent = mods.length ? `${n} un. · ${volFmt(modulesVolume(mods))} m³` : '';
  }
  function renderModules() {
    const box = $('#mod-list'); if (!box) return;
    box.innerHTML = '';
    if (!state.budgetModules.length) {
      box.innerHTML = '<p class="empty-hint mod-empty">Nenhum módulo. Cadastre cada módulo com categoria, material e L × A × P (cm).</p>';
    }
    state.budgetModules.forEach((m, i) => {
      const card = el('div', 'mod-item');
      const row1 = el('div', 'mod-row1');
      const idx = el('span', 'mod-idx'); idx.textContent = i + 1;
      // categoria: botão que abre a lista
      const catBtn = el('button', 'mod-pick mod-cat' + (m.category ? '' : ' empty')); catBtn.type = 'button';
      catBtn.textContent = m.category || 'Categoria';
      catBtn.addEventListener('click', () => openCategoryPicker(m.category, c => { m.category = c; save(); renderModules(); }));
      // material: chip + nome, mesmo seletor das peças (com "Novo material")
      const matBtn = el('button', 'mod-pick mod-mat' + (m.material ? '' : ' empty')); matBtn.type = 'button';
      const chip = el('span', 'mat-chip'); paintMatChip(chip, m.material);
      const mname = el('span', 'mod-mat-name'); // a espessura já aparece no chip → mostra só o nome
      mname.textContent = m.material ? (matNatives(m.material)[0] || matLabel(m.material)) : 'Material';
      matBtn.title = m.material ? matLabel(m.material) : 'Escolher material';
      matBtn.appendChild(chip); matBtn.appendChild(mname);
      matBtn.addEventListener('click', () => openMaterialPicker(m.material, v => { m.material = v; save(); renderModules(); }, { allowAdd: true }));
      const del = iconBtn('del', 'delete', 'Remover módulo', async () => {
        const ok = await ui.confirm(`Remover o módulo ${i + 1}${m.category ? ' (' + m.category + ')' : ''}?`, { danger: true, okText: 'Remover' });
        if (!ok) return;
        state.budgetModules.splice(i, 1); save(); renderModules();
      });
      row1.appendChild(idx); row1.appendChild(catBtn); row1.appendChild(matBtn); row1.appendChild(del);
      const row2 = el('div', 'mod-row2');
      const num = v => v ? numIn(v) : '';
      row2.innerHTML =
        `<label>L<input data-f="width" inputmode="decimal" value="${num(m.width)}" placeholder="cm"></label>` +
        `<label>A<input data-f="height" inputmode="decimal" value="${num(m.height)}" placeholder="cm"></label>` +
        `<label>P<input data-f="depth" inputmode="decimal" value="${num(m.depth)}" placeholder="cm"></label>` +
        `<label>Qtd<input data-f="qty" inputmode="numeric" value="${m.qty || 1}"></label>` +
        `<span class="mod-vol">${volFmt(moduleVolume(m))} m³</span>`;
      row2.querySelectorAll('[data-f]').forEach(inp => {
        inp.addEventListener('input', () => {
          const f = inp.dataset.f;
          if (f === 'qty') m.qty = clampQty(inp.value);
          else m[f] = Math.max(0, parseNum(inp.value));
          row2.querySelector('.mod-vol').textContent = volFmt(moduleVolume(m)) + ' m³';
          updateModulesTotal(); saveSoon('mod:' + m.id + f);
        });
      });
      card.appendChild(row1); card.appendChild(row2);
      box.appendChild(card);
    });
    updateModulesTotal();
  }
  function addModule() {
    // herda categoria/material do último módulo (acelera cadastrar vários parecidos)
    const last = state.budgetModules[state.budgetModules.length - 1];
    const mod = normalizeModule({
      category: last ? last.category : '',
      material: last ? last.material : (materialsOrdered()[0] || ''),
    });
    state.budgetModules.push(mod);
    save(); renderModules();
    if (!mod.category) openCategoryPicker('', c => { mod.category = c; save(); renderModules(); });
  }

  function row(k, v) { return `<tr>${cell(k)}${cell(v)}</tr>`; }
  function cell(v)    { return `<td>${v}</td>`; }

  // ---------- Fotos de referência (IndexedDB) ----------
  // Guardadas no IndexedDB (não no localStorage) p/ suportar ALTA RESOLUÇÃO sem
  // estourar a cota. Chave = id do projeto; valor = Blob ORIGINAL (sem recompressão
  // → qualidade máxima). state.budgetPhoto vira só um marcador ('1' = tem foto).
  const PHOTO_DB = 'projeto-corte-media', PHOTO_STORE = 'photos';
  let _photoDbPromise = null;
  function photoDb() {
    if (_photoDbPromise) return _photoDbPromise;
    _photoDbPromise = new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(PHOTO_DB, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => { const d = req.result; if (!d.objectStoreNames.contains(PHOTO_STORE)) d.createObjectStore(PHOTO_STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _photoDbPromise;
  }
  function idbGetPhoto(id) {
    return photoDb().then(d => new Promise((resolve, reject) => {
      const req = d.transaction(PHOTO_STORE, 'readonly').objectStore(PHOTO_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    })).catch(() => null);
  }
  function idbSetPhoto(id, blob) {
    return photoDb().then(d => new Promise((resolve, reject) => {
      const tx = d.transaction(PHOTO_STORE, 'readwrite');
      tx.objectStore(PHOTO_STORE).put(blob, id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    }));
  }
  function idbDelPhoto(id) {
    return photoDb().then(d => new Promise((resolve) => {
      const tx = d.transaction(PHOTO_STORE, 'readwrite');
      tx.objectStore(PHOTO_STORE).delete(id);
      tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(false);
    })).catch(() => false);
  }

  // Object URL da foto exibida no momento (revogado ao trocar).
  let activePhotoUrl = null;
  function setActivePhotoUrl(url) {
    if (activePhotoUrl && activePhotoUrl !== url) { try { URL.revokeObjectURL(activePhotoUrl); } catch (e) {} }
    activePhotoUrl = url;
  }

  function renderBudgetPhoto() {
    const img  = $('#budget-photo-img');
    const plh  = $('#budget-photo-placeholder');
    const edit = $('#budget-photo-edit');
    const del  = $('#budget-photo-del');
    if (!img) return;
    const v = state.budgetPhoto;
    const has = !!v;
    plh.hidden = has; edit.hidden = !has; del.hidden = !has;
    if (!has) { img.hidden = true; img.removeAttribute('src'); setActivePhotoUrl(null); return; }
    // Legado: foto ainda como dataURL no state (antes da migração p/ IndexedDB).
    if (typeof v === 'string' && v.slice(0, 5) === 'data:') {
      setActivePhotoUrl(null); img.src = v; img.hidden = false; return;
    }
    const proj = activeProject(); const pid = proj && proj.id;
    idbGetPhoto(pid).then(blob => {
      // ainda é o mesmo projeto/foto?
      if (!state.budgetPhoto || (activeProject() && activeProject().id !== pid)) return;
      if (!blob) { img.hidden = true; img.removeAttribute('src'); setActivePhotoUrl(null); plh.hidden = false; edit.hidden = true; del.hidden = true; return; }
      const url = URL.createObjectURL(blob);
      setActivePhotoUrl(url);
      img.src = url; img.hidden = false;
    });
  }

  function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]*?)(;base64)?,(.*)$/.exec(dataUrl); if (!m) return null;
    const mime = m[1] || 'image/jpeg', isB64 = !!m[2], data = m[3];
    try {
      let bytes;
      if (isB64) { const bin = atob(data); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); }
      else { const txt = decodeURIComponent(data); bytes = new Uint8Array(txt.length); for (let i = 0; i < txt.length; i++) bytes[i] = txt.charCodeAt(i); }
      return new Blob([bytes], { type: mime });
    } catch (e) { return null; }
  }

  // Migra fotos antigas (dataURL no localStorage) → IndexedDB, liberando a cota.
  async function migratePhotosToIdb() {
    let changed = false;
    for (const p of db.projects) {
      const val = p.data && p.data.budgetPhoto;
      if (typeof val === 'string' && val.slice(0, 5) === 'data:') {
        const blob = dataUrlToBlob(val);
        if (blob) { try { await idbSetPhoto(p.id, blob); p.data.budgetPhoto = '1'; changed = true; } catch (e) {} }
      }
    }
    if (changed) { saveDb(); if ($('#view-budget').classList.contains('active')) renderBudgetPhoto(); }
  }

  function openBudgetGearModal() {
    renderBudgetGearList();
    $('#budget-cfg-modal').hidden = false;
  }

  function renderBudgetGearList() {
    const list = $('#budget-cfg-list'); if (!list) return;
    list.innerHTML = '';
    const items = db.budgetGlobal.items;
    items.forEach((it, i) => {
      const div = el('div');
      div.className = 'budget-cfg-item type-' + it.type;
      const badge = `<span class="cfg-type-badge ${it.type}">${it.type === 'auto' ? 'auto' : it.type === 'value' ? 'valor' : 'manual'}</span>`;
      div.innerHTML =
        `<div class="cfg-reorder">` +
          `<button data-mv="up" data-i="${i}" title="Subir">▲</button>` +
          `<button data-mv="dn" data-i="${i}" title="Descer">▼</button>` +
        `</div>` +
        `<div class="cfg-item-body">` +
          `<input class="cfg-item-label" type="text" value="${attr(it.label)}" data-lbl="${i}" placeholder="Nome do item" />` +
          `<div class="cfg-item-meta">${badge}<span class="cfg-price-wrap">R$ <input class="cfg-item-price" type="number" step="0.01" min="0" value="${it.price}" data-prc="${i}" /></span></div>` +
        `</div>` +
        `<button class="icon-btn del" data-del="${i}" title="Remover">${Icons.html('delete')}</button>`;
      list.appendChild(div);
    });

    list.querySelectorAll('[data-mv]').forEach(btn => btn.addEventListener('click', () => {
      const i = +btn.dataset.i, up = btn.dataset.mv === 'up';
      const j = up ? i - 1 : i + 1;
      if (j < 0 || j >= items.length) return;
      [items[i], items[j]] = [items[j], items[i]];
      touchItems(); saveDb(); renderBudgetGearList();
      if ($('#view-budget').classList.contains('active')) renderBudget();
    }));
    list.querySelectorAll('[data-lbl]').forEach(inp => inp.addEventListener('input', () => {
      items[+inp.dataset.lbl].label = inp.value;
      touchItems(); saveSoon('items');
      if ($('#view-budget').classList.contains('active')) renderBudget();
    }));
    list.querySelectorAll('[data-prc]').forEach(inp => inp.addEventListener('input', () => {
      items[+inp.dataset.prc].price = parseFloat(inp.value) || 0;
      touchItems(); saveSoon('items');
      // renderBudget (não só updateBudgetTotals) p/ refletir o preço unitário na
      // coluna "Und." da tabela, não apenas o subtotal.
      if ($('#view-budget').classList.contains('active')) renderBudget();
    }));
    list.querySelectorAll('[data-del]').forEach(btn => btn.addEventListener('click', async () => {
      const i = +btn.dataset.del;
      const ok = await ui.confirm(`Remover "${items[i].label}"? Esta ação afeta todos os projetos.`, { danger: true, okText: 'Remover' });
      if (!ok) return;
      items.splice(i, 1);
      touchItems(); saveDb(); renderBudgetGearList();
      if ($('#view-budget').classList.contains('active')) renderBudget();
    }));
  }

  function openConditionsGearModal() {
    const c = state.budgetCfg;
    const sv = (id, v) => { const e = $(id); if (e) e.value = v; };
    sv('#cfg-labor', c.laborPct);
    sv('#cfg-complexidade', c.complexidade);
    sv('#cfg-days', c.daysPerUnit);
    sv('#cfg-entrada-pct', c.entradaPct);
    sv('#cfg-credit-6x', c.credit6xFee);
    sv('#cfg-credit-12x', c.credit12xFee);
    sv('#cfg-pix-discount', c.pixDiscountPct);
    $('#conditions-cfg-modal').hidden = false;
  }

  function initBudget() {
    // Foto do projeto
    const photoInput = $('#budget-photo-input');
    function openPhotoPicker() { photoInput.click(); }

    photoInput.addEventListener('change', e => {
      const f = e.target.files[0]; if (!f) return;
      const proj = activeProject();
      if (!proj) { e.target.value = ''; return; }
      const pid = proj.id;
      // Guarda o ARQUIVO ORIGINAL (sem recompressão) → qualidade máxima.
      idbSetPhoto(pid, f).then(() => {
        if (activeProject() && activeProject().id !== pid) return;
        state.budgetPhoto = '1'; save(); renderBudgetPhoto();
        const v = $('#photo-viewer'); if (v) v.hidden = true;
      }).catch(() => toast('Não foi possível salvar a imagem (muito grande?).'));
      e.target.value = '';
    });

    // Sem foto: a ÁREA INTEIRA abre o seletor (não só o textinho central — alvo de
    // toque grande no celular). Com foto, a área é coberta pela imagem (que abre o
    // visualizador) e o clique aqui é ignorado pela guarda.
    $('#budget-photo-area').addEventListener('click', e => {
      if (state.budgetPhoto) return;            // tem foto → quem trata é a imagem/edição
      if (e.target.closest('#budget-photo-del')) return;
      openPhotoPicker();
    });
    // Botão de edição (com foto) — substitui a foto.
    $('#budget-photo-edit').addEventListener('click', e => { e.stopPropagation(); openPhotoPicker(); });

    $('#budget-photo-del').addEventListener('click', () => {
      const proj = activeProject();
      if (proj) idbDelPhoto(proj.id);
      state.budgetPhoto = ''; save(); renderBudgetPhoto();
    });

    // Visualizador de foto em tela cheia (usa a imagem original em alta resolução)
    $('#budget-photo-img').addEventListener('click', () => {
      if (!state.budgetPhoto) return;
      const v = $('#photo-viewer'), vi = $('#photo-viewer-img');
      if (!v || !vi) return;
      const src = activePhotoUrl || (typeof state.budgetPhoto === 'string' && state.budgetPhoto.slice(0, 5) === 'data:' ? state.budgetPhoto : '');
      if (!src) return;
      vi.src = src;
      v.hidden = false;
    });
    $('#photo-viewer-replace').addEventListener('click', () => { $('#photo-viewer').hidden = true; openPhotoPicker(); });
    $('#photo-viewer-close').addEventListener('click', () => { $('#photo-viewer').hidden = true; });
    $('#photo-viewer').addEventListener('click', e => { if (e.target.id === 'photo-viewer') $('#photo-viewer').hidden = true; });

    // Descrição
    $('#mod-add').addEventListener('click', addModule);
    $('#budget-description').addEventListener('input', e => {
      state.budgetDescription = e.target.value; saveSoon('desc');
    });

    // Gear: itens do orçamento (global)
    const closeBudgetCfg = () => {
      $('#budget-cfg-modal').hidden = true;
      if ($('#view-budget').classList.contains('active')) renderBudget();
    };
    $('#budget-cfg-btn').addEventListener('click', openBudgetGearModal);
    $('#budget-cfg-close').addEventListener('click', closeBudgetCfg);
    $('#budget-cfg-modal').addEventListener('click', e => { if (e.target === $('#budget-cfg-modal')) closeBudgetCfg(); });
    $('#budget-cfg-add').addEventListener('click', () => {
      db.budgetGlobal.items.push({ key: 'item_' + Date.now(), label: 'Novo item', type: 'manual', price: 0 });
      touchItems(); saveDb(); renderBudgetGearList();
      if ($('#view-budget').classList.contains('active')) renderBudget();
    });

    // Gear: condições (por projeto)
    $('#conditions-cfg-btn').addEventListener('click', openConditionsGearModal);
    $('#conditions-cfg-close').addEventListener('click', () => { $('#conditions-cfg-modal').hidden = true; });
    $('#conditions-cfg-modal').addEventListener('click', e => { if (e.target === $('#conditions-cfg-modal')) $('#conditions-cfg-modal').hidden = true; });

    const bindCfg = (id, key) => {
      const inp = $(id); if (!inp) return;
      inp.addEventListener('input', () => {
        state.budgetCfg[key] = parseFloat(inp.value) || 0;
        updateBudgetTotals(); saveSoon('cfg:' + key);
      });
    };
    bindCfg('#cfg-labor', 'laborPct');
    bindCfg('#cfg-complexidade', 'complexidade');
    bindCfg('#cfg-days', 'daysPerUnit');
    bindCfg('#cfg-entrada-pct', 'entradaPct');
    bindCfg('#cfg-credit-6x', 'credit6xFee');
    bindCfg('#cfg-credit-12x', 'credit12xFee');
    bindCfg('#cfg-pix-discount', 'pixDiscountPct');
  }

  // ---------- Gráfico ----------
  function renderChart(lines) {
    const legend = $('#chart-legend'); if (!legend) return;
    const data = lines.map(l => ({ label: l.label, val: l.subtotal }))
      .filter(d => d.val > 0).sort((a, b) => b.val - a.val);
    const total = data.reduce((a, d) => a + d.val, 0);
    legend.innerHTML = '';
    if (!total) { legend.innerHTML = '<span class="budget-summary-empty">Sem dados de custo ainda.</span>'; return; }
    const colors = ['#4a90d9', '#e74c3c', '#f1c40f', '#2ecc71', '#9b59b6', '#e67e22', '#1abc9c', '#34495e', '#95a5a6', '#d35400', '#16a085', '#c0392b'];
    data.forEach((d, i) => {
      const pct = d.val / total * 100;
      const row = el('div', 'chart-bar-row');
      row.innerHTML =
        `<div class="chart-bar-label">${esc(d.label)}</div>` +
        `<div class="chart-bar-track"><div class="chart-bar-fill" style="width:${pct.toFixed(2)}%;background:${colors[i % colors.length]}"></div></div>` +
        `<div class="chart-bar-val">${brl(d.val)}</div>`;
      legend.appendChild(row);
    });
  }

  // ---------- Navegação ----------
  function initTabs() {
    $('#tabs').addEventListener('click', e => {
      const btn = e.target.closest('.tab'); if (btn) gotoTab(btn.dataset.tab);
    });
  }

  // ---------- Recepção de CSV compartilhado / "abrir com" ----------
  // Lê o CSV guardado pelo service worker (Web Share Target) e processa.
  async function readSharedCSV() {
    try {
      const cache = await caches.open('projeto-corte-share');
      const res = await cache.match('shared-csv');
      if (!res) return;
      let name = 'Compartilhado';
      try { name = decodeURIComponent(res.headers.get('X-File-Name') || '') || name; } catch (e) {}
      // só apaga depois da escolha: uma recarga no meio do caminho perderia o arquivo
      importAsProject(await res.arrayBuffer(), name, () => cache.delete('shared-csv'));
    } catch (e) {}
  }
  function initShareHandlers() {
    // 1) Compartilhamento (Android/Chrome): SW redireciona com ?shared=1
    readSharedCSV().then(() => { if (location.search) window.history.replaceState(null, '', location.pathname); });
    // 2) "Abrir com" (File Handling API, desktop): recebe o arquivo direto
    if ('launchQueue' in window && window.launchQueue && 'setConsumer' in window.launchQueue) {
      window.launchQueue.setConsumer(async params => {
        if (params && params.files && params.files.length) {
          try {
            const file = await params.files[0].getFile();
            importAsProject(await file.arrayBuffer(), file.name);
          } catch (e) {}
        }
      });
    }
  }

  // ---------- Init ----------
  function init() {
    load();
    migratePhotosToIdb(); // move fotos antigas (dataURL no localStorage) p/ IndexedDB
    const verEl = $('#app-version'); if (verEl) verEl.textContent = APP_VERSION;
    // seleciona todo o conteúdo de campos numéricos ao focar
    document.addEventListener('focusin', e => {
      const t = e.target;
      if (t && t.tagName === 'INPUT' && (t.inputMode === 'decimal' || t.inputMode === 'numeric' || t.type === 'number')) {
        setTimeout(() => { try { t.select(); } catch (err) {} }, 0);
      }
    });
    initTabs(); initOptions(); initImport(); initSelect(); initBudget(); initBandModal(); initProjects();
    updateProjectName(); renderStock(); renderPanels();
    showSavedPlan(); // cálculo é manual
    // Só 'click': o touchend também dispara quando o dedo apenas rolou a tela a
    // partir do botão. Toque repetido não faz nada enquanto há busca em andamento.
    $('#run-plan').addEventListener('click', () => { if (!liveWorker) startLiveSearch(); });
    $('#export-pdf').addEventListener('click', exportPlanPdf); // window.print → "Salvar como PDF"
    // Toque no plano alterna entre: nome + medidas → só nome → só medidas → (repete)
    const planSheetsEl = $('#plan-sheets');
    if (planSheetsEl) {
      planSheetsEl.addEventListener('click', () => {
        const cur = planSheetsEl.dataset.lbl || '';
        planSheetsEl.dataset.lbl = cur === '' ? 'name' : cur === 'name' ? 'dim' : '';
      });
    }
    // Desfazer / Refazer (botões + atalhos de teclado)
    const undoBtn = $('#undo-btn'), redoBtn = $('#redo-btn');
    if (undoBtn) undoBtn.addEventListener('click', doUndo);
    if (redoBtn) redoBtn.addEventListener('click', doRedo);
    document.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return; // deixa o desfazer nativo do campo
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); doRedo(); }
    });
    resetHistory();
    // Nada digitado se perde ao sair, e a outra janela aberta é acompanhada.
    window.addEventListener('pagehide', flushSave);
    document.addEventListener('focusout', flushSave); // cada campo, um passo do desfazer
    window.addEventListener('storage', e => { if (e.key === DB_KEY) mergeStored(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(); else mergeStored(); });
    initShareHandlers();
  }
  document.addEventListener('DOMContentLoaded', init);
})();
