# Projeto de Corte — notas para Claude

PWA offline-first de plano de corte de chapas (MDF/madeira), com otimizador de aproveitamento, orçamento e exportação CSV. Roda no GitHub Pages; não tem build step — os arquivos são servidos diretamente.

## Versão

A cada deploy deve-se incrementar `N` em **`sw.js`** (`const CACHE = 'projeto-corte-vN'`) **e** em **`app.js`** (`const APP_VERSION = 'vN'`, exibido no cabeçalho). Os dois devem ficar iguais. Versão atual: **v138**.

O selo de versão no topo (`#app-version`) reflete o `app.js` que a tela carregou — serve para conferir, após um deploy, se o cache do Service Worker já atualizou (número novo) ou não (número antigo).

Não há `package.json`, transpiler, nem bundler.

## Estrutura de arquivos

| Arquivo | Responsabilidade |
|---|---|
| `index.html` | Único HTML. Define todas as abas (Peças, Cortes, Orçamento) e modais. |
| `css/styles.css` | Todos os estilos; sem pré-processador. |
| `js/csv.js` | Parser CSV tolerante (BOM, Windows-1252, vírgula decimal, milhar, `;` `,` ou tabulação, `sep=`, medidas em `(mm)`, dois formatos de cabeçalho). Exporta `window.CSV`: `parse`, `stringify`, `decode` (bytes → texto) e `toNumber` — o **leitor de números único do app** (`parseNum` só o embrulha). |
| `js/optimizer.js` | Algoritmo de corte guilhotinado 2D (tiras por knapsack, faixas, BSSF + reconstrução de chapas). Exporta `window.Optimizer`. |
| `js/optimizer-worker.js` | Web Worker que roda a busca: limite de tempo, estagnação, parada manual e progresso. |
| `js/icons.js` | Ícones em **SVG inline** (paths do Material Symbols embutidos). Exporta `window.Icons` (`html`, `el`, `hydrate`). Substituiu a fonte de ícones do CDN do Google, que quebrava offline. |
| `js/render.js` | Geração SVG das chapas com réguas e rótulos. Exporta `window.Render`. |
| `js/budget.js` | Cálculo de orçamento (materiais, mão de obra, markup, Pix). Exporta `window.Budget`. |
| `js/app.js` | Controlador principal: estado, UI, tabs, projetos (localStorage), import/export CSV, plano de corte. |
| `sw.js` | Service Worker: cache offline do app shell + recepção de CSV via Web Share Target. **App shell é cache-first PURO e atômico por versão** (o `install`/`addAll` troca o cache inteiro; **não** se regrava arquivos avulsos em runtime — isso misturava versões, ex.: HTML novo + JS antigo, e quebrava o `init`). Não há mais cache de fontes/CDN: **todos os ícones são SVG local** (`js/icons.js`), então o app não faz nenhuma requisição externa. O `install` pede os arquivos com `cache: 'reload'` (sem isso, dois deploys em poucos minutos gravavam os arquivos da versão ANTERIOR, vindos do cache HTTP, sob o nome da nova) e a navegação casa com `ignoreSearch` (`?shared=1` é o mesmo `index.html`). O CSV compartilhado é guardado em **bytes** e só apagado depois que o usuário escolhe o destino. A recarga por versão nova (`index.html`) espera `window.appBusy()` ficar falso. |
| `lab/` | Testes e medições em Node (`test.js` é o portão da publicação). Não vai ao ar. |
| `manifest.json` | PWA manifest (ícones, share target, display standalone). |
| `.github/workflows/deploy-pages.yml` | Deploy automático no GitHub Pages ao fazer push em `main`. Usa actions nativas (`configure-pages`, `upload-pages-artifact`, `deploy-pages`). Antes de publicar roda **`node lab/test.js`**; se falhar, nada vai ao ar. Só `index.html`, `manifest.json`, `sw.js`, `css/`, `js/` e `icons/` são publicados — arquivo novo na raiz precisa entrar na lista do passo "Montar o site". **Não usar `enablement: true`** no passo `configure-pages` — causa falha imediata do workflow. |

## Arquitetura do app.js

- **Estado** vive em `state` (referência ao `data` do projeto ativo) e em `db` (todos os projetos, persistido em `localStorage` como `projeto-corte-db-v1`).
- **O cálculo só INICIA pelo botão** "Calcular plano" (`startLiveSearch`), roda no Web Worker e termina sozinho: em **60 s** (`TIME_LIMIT_MS`), quando a busca estagna, ou quando o usuário toca **"Parar e usar o melhor até agora"** no popup (`finishLiveSearch` → mensagem `stop`). O popup mostra ao vivo o melhor plano (`paintLiveBest`: chapas e peças de fora). Edições **não** recalculam: `markPlanStale()` para uma busca em andamento (se houver), avisando com um toast, e atualiza o **aviso** da aba Cortes — banner `#plan-stale` + ponto `#plan-tab-dot` (`updateStaleNotice()`).
- **Plano desatualizado é DERIVADO, não uma flag** (v138): ao terminar, o plano recebe `plan.inputSig = planSignature()` (hash de peças, estoque, rótulos, kerf e prioridade); `isPlanStale()` compara com a atual. Por isso o aviso sobrevive a recarregar/trocar de projeto e some sozinho ao desfazer. Tudo que passar a influenciar o plano tem de entrar em `planSignature()`. O **nome** da chapa não entra: é rótulo, relido do estoque a cada exibição (`syncSheetNames`).
- **Entrega do resultado (v137):** o worker manda `done` **direto**. Não reintroduzir espera por `requestAnimationFrame` antes de receber o plano: com a tela apagada o rAF não roda e o plano se perdia.
- **`showResult(result)`** monta a aba Cortes: `#plan-breakdown` recebe **uma tabela única** (`.plan-tbl`, layout fixo) com cabeçalho `Chapas/mín | Material | Peças | Aprov.` — primeiro as linhas de **resumo por material** (classe `tbl-geral`, fundo destacado) e depois o **detalhe por chapa** (1 linha por chapa). Os cartões SVG de cada chapa vêm em `#plan-sheets` (`Render.renderSheets`).
- **Importação NÃO calcula automaticamente** (`importAsProject`): após importar vai para a aba **Peças** (revisar); o plano só roda no botão.
- **Projetos** ficam em `localStorage`; o plano de corte (`state.plan`) **é persistido** junto com o projeto (v86). Se o localStorage estiver cheio, `saveDb` abre mão dos planos (do projeto mexido há mais tempo ao mais recente; o do ativo por último) e **avisa** — peças e estoque nunca são descartados. JSON ilegível é copiado para `projeto-corte-db-v1-corrompido-*` antes de qualquer gravação. Ao recarregar, o plano salvo é exibido sem recalcular.
- **Duas janelas abertas** (v138): o app instalado e o site usam o mesmo localStorage. `mergeStored()` (evento `storage` e ao voltar para a janela) traz os projetos mais novos (`updatedAt`) e os excluídos (`db.deleted`) da outra; o projeto aberto só é trocado se `!appBusy()` — senão tenta de novo a cada segundo. Os itens do orçamento têm data própria (`budgetGlobal.updatedAt`, via `touchItems()`).
- **Gravação ao digitar**: campos com evento `input` usam `saveSoon(tag)` (400 ms), não `save()`; edições seguidas do mesmo campo (`tag`) viram **um** passo do desfazer. Quem troca `state` de projeto chama `flushSave()` antes.
- **Foto de referência do orçamento** (v117): guardada no **IndexedDB** (`projeto-corte-media` / store `photos`, chave = id do projeto), **não** no `localStorage` — armazena o **Blob original sem recompressão** (qualidade máxima). `state.budgetPhoto` é só um **marcador** (`'1'` = tem foto). `renderBudgetPhoto` carrega o blob (`idbGetPhoto`) e exibe via `URL.createObjectURL` (revogado ao trocar, `setActivePhotoUrl`). A foto **não** entra no histórico (excluída de `snapData`; `applySnapshot` preserva o marcador atual) e é removida do IDB ao excluir o projeto. `migratePhotosToIdb()` (no `init`) converte fotos antigas em dataURL (localStorage) → IDB. CSS: `width:100%;height:auto` (preenche a largura, altura proporcional, **sem corte**).
- **Desfazer/Refazer:** `save()` registra um snapshot do projeto ativo (sem `plan` e sem as linhas em branco do fim) em `undoStack`; `doUndo`/`doRedo` navegam por `histIndex`. `applySnapshot()` restaura via `normalizeData` e re-renderiza (com a guarda `restoringHistory` para não gravar histórico durante a restauração). `resetHistory()` é chamado ao trocar/criar projeto, excluir o ativo ou importar para outro projeto (importar por cima do ativo pode ser desfeito). Botões `#undo-btn`/`#redo-btn` no cabeçalho + atalhos Ctrl+Z / Ctrl+Shift+Z (ignorados quando o foco está num campo, para preservar o desfazer nativo do texto). Histórico é em memória (por sessão).
- **"Sem material" (vazio)**: peça sem material fica **fora do plano** (`buildPlanInputs` filtra `p.material` vazio). Serve para desligar peças sem excluí-las. O chip mostra o símbolo "—" (`paintMatChip` pinta vazio como "none"). Não há mais a opção "Nenhum" separada (v48); `normalizeData` migra material `'Nenhum'` salvo → vazio.
- **Chave do material = nome real + espessura** (v129): `normalizeMaterial()` monta a chave com `materialBaseName()` (nome sem "Maple" e sem a espessura embutida) + espessura — ex.: `"Dark grey 18mm"`, `"Oak 03 18mm"`, `"White 2 7mm"`. Até a v128 **todo** nome virava `"Branco"`/`"Cor"` + espessura, então materiais diferentes de **mesma espessura** caíam na MESMA chave e viravam **um só material**, com a cor/rótulo do primeiro (um CSV com "Dark grey - Maple" e "Oak 03 - Maple" 18mm mostrava só "Dark grey · 18mm", e o otimizador cortava tudo da mesma chapa). `canonMaterialKey()` reaproveita uma chave existente que difira só por **caixa** ("DARK GREY 18mm" → "Dark grey 18mm"). Projetos **salvos** antes da v129 continuam com as chaves antigas (peças já fundidas não têm como ser separadas retroativamente) — **reimportar o CSV** resolve.
- **"Maple" é formato, não material** (v128): quando o nome do material vem acompanhado de outro nome (ex.: "Maple Branco", "MAPLE AZUL 18MM"), a palavra **Maple** é ignorada — ela indica que a chapa é em **tábua**, não a cor/material. `stripMaple()` remove a palavra; `colorFromName()` (= `matchColorWord(stripMaple(n))`) passa a derivar a cor do nome real (antes "Maple Azul" virava marrom, pois `maple` está em `COLOR_WORDS`). Também é aplicado no nome nativo guardado na importação (`applyParsedPanels`), no material criado à mão e em `matLabel`. **Sozinho** ("Maple", "Maple 18mm" — o que sobra é só espessura/número) o nome é **mantido** e continua marrom. `normalizeData` migra projetos salvos: limpa `materialNames` e recalcula a cor **apenas** quando a guardada era a auto-atribuída pelo nome antigo (escolha manual do usuário é preservada).
- **Exportação de registro** (v130): botão **"Exportar registro"** dentro de **Opções** (`#export-report` → `openExportDialog`) abre um popup com 3 formatos: **`.md`** (`buildReportMd` — relatório legível: configurações, materiais com chave/rótulo/nomes do CSV/cor/grupo do otimizador, estoque, peças com fita por lado, e o plano **chapa a chapa** com X/Y/medidas/rotação de cada peça, sobras, o que não coube e um resumo do orçamento), **`.json`** (`buildReportJson` — estado bruto do projeto + `state.plan`) e **`.csv`** (o `exportCSV` de sempre, só as peças). `shareOrDownload()` centraliza a entrega do arquivo (Web Share no celular, download no resto) e é usada também pelo `exportCSV`. O CSV de peças volta igual: fita sai como `45 #8a5a2b` (largura e cor) e peça desligada como `Sem material` (`CSV.NO_MATERIAL`). Serve para mandar dados reais de um plano calculado em vez de descrever o resultado.
- **Visual do plano por projeto** (v135): trocar (`setActive`), criar (`newProject`), importar (`importAsNewProject`/`importIntoProject`) ou excluir o projeto ativo chama `clearPlanView()` — para a busca e limpa tabela, chapas, "não couberam", aviso de desatualizado e modo de rótulo — antes de exibir o plano salvo DO PRÓPRIO projeto (`showSavedPlan`) ou a tela vazia. Importar também chama `renderPlanEmpty()` (antes o plano do projeto anterior continuava na aba Cortes). O `done` do worker descarta o resultado se o projeto ativo mudou durante o cálculo (`runData`).
- **Módulos do orçamento** (v135/v136): card "Módulos" na aba Orçamento — por enquanto só **cataloga** os orçamentos detalhados (no futuro servirão para estimar orçamento sem plano). `state.budgetModules` = `[{id,category,material,width,height,depth,qty}]` em **cm** (`normalizeModule`, que migra o `name` da v135 → `category`; volume em `moduleVolume` = L×A×P×qtd/1e6 m³). **`category`** = tipo de móvel, escolhido no popup `openCategoryPicker` a partir de uma lista **GLOBAL** (`db.moduleCategories`, semeada com `DEFAULT_MODULE_CATEGORIES`, + as já usadas em qualquer projeto; "Nova categoria" entra na lista e reaproveita um nome igual por caixa) — o nome tem de se repetir EXATAMENTE entre projetos para agrupar na análise. **`material`** = **chave** de material do projeto, escolhida pelo mesmo `openMaterialPicker` das peças, com `{allowAdd:true}` ("Novo material" → `addMaterialManual`, que devolve a chave). Novo módulo herda categoria/material do anterior; o primeiro abre o seletor de categoria. Não há categoria do projeto nem "valor fechado" (removidos na v136 — o valor considerado é sempre o do orçamento detalhado). Entram no histórico (undo/redo).
- **Relatório de todos os projetos** (v135): botão no modal Projetos (`#proj-export-all` → `openExportAllDialog`). `projectRecord(p)` calcula o orçamento de cada projeto com as MESMAS contas da tela (`budgetBreakdown()`, rodando os helpers com `state` trocado via `withProject`). Formatos: `.md`, `.json` (`buildAllReport`, com resumos `byModuleCategory`/`byModuleMaterial`) e dois `.csv` (`;` + vírgula decimal + BOM): 1 linha por projeto (todas as linhas do orçamento em colunas) e 1 por módulo. **R$/m³** = Total do orçamento ÷ volume dos módulos; por categoria/material de módulo o Total é **rateado pela fração de volume**. Material do módulo sai como rótulo (`matLabel`) + cor + espessura. `choiceDialog()` é o popup de escolha compartilhado com `openExportDialog`.
- **Editor de material** (`openMaterialEditor`): tocar no chip/nome na legenda abre um popup temático para renomear (`materialNames[m]=[novo]`) e escolher a cor (**somente paleta padrão** — cor personalizada foi removida). O rótulo (`matLabel`) usa só o **primeiro** nome nativo + espessura.
- **Seleção de material na tabela** (`materialControl` → `openMaterialPicker`): o chip na linha de peça/estoque abre um **popup temático** (lista de materiais como chips + "Sem material"), em vez do `<select>` nativo. `paintMatChip()` é o helper de pintura do chip compartilhado.
- **Peças que não couberam** (`renderUnplaced`): no **topo** do plano (`#plan-unplaced`), com título "N peça(s) não couberam" e duas tabelas editáveis — **"Estoque"** (reusa `makeStockRow`) **antes** de **"Peças"** (reusa `makePanelRow`), pois mexer no estoque também resolve. Editar ali reflete direto nas listas originais: `renderUnplaced` liga cada unidade à sua peça (por valor) uma vez, em `unplacedRows`, e `refreshUnplaced()` redesenha a partir daí; `gotoTab()` refaz as tabelas da aba que aparece, então as duas telas nunca divergem. A última coluna das peças (`Faltou`) mostra quantas unidades faltaram. O `render.js` **não** desenha mais o aviso no fim.
- **Nome da chapa no plano** (`render.js`): cada chapa é rotulada `Material — {stockName}` e recebe número (` 1`, ` 2`…) **só quando há mais de uma do mesmo tipo** (material+nome). `stockName` vem do otimizador, por chapa (nome do tamanho de estoque de origem; ver "Múltiplos tamanhos"). Estoque tem coluna **"Nome"** (texto livre, `s.name`, padrão "Chapa") para diferenciar chapas parecidas.
- **SVG do plano** (`render.js`): o **nome** da peça (`nameLabel`) fica no centro e encolhe, vira de pé ou é abreviado até caber nela — nunca invade a vizinha; em peça estreita vai para a metade livre do lado maior. As **medidas** da peça e das sobras vão nas bordas (largura no topo, comprimento à esquerda).
- **Réguas da guilhotina** (`render.js`, v125/v126): as marcas vêm de `axisTicks()` — projeta as peças no eixo, junta só as que se **sobrepõem** (encostar não impede o corte) e marca o **fim de cada bloco** (mais o início do primeiro, para a sobra da ponta). Garante que nenhuma peça é atravessada por uma marca, ou seja, toda linha da régua é um corte de ponta a ponta realmente executável. A **medida** de cada tira (`stripSize()`) é a **EXTENSÃO REAL das peças dentro dela** — da borda inicial da primeira até o fim real (`realW`/`realH`) da que vai mais longe. Não é a distância entre os cortes (embute o kerf do corte de ENTRADA e a folga do "slot", e levava a descontar o kerf de novo: uma tira de 40 aparecia como 40,8) **nem a maior peça da tira** — quando a tira leva peças em sequência (ex.: 36 + kerf + 5), o kerf ENTRE elas é material que tem de existir, então a tira é 41,8 e não 41; medir pela maior peça produzia um corte **fisicamente impossível** (bug v125, corrigido na v126). Tira sem peça nenhuma é sobra pura → distância bruta, o mesmo número impresso dentro do retângulo de sobra. **Lasca de até um kerf é podada** (v134, `prune()` dentro de `axisTicks`): tira com largura ≤ kerf não existe — o próprio corte come esse material —, então a marca some e a lasca fica dentro da tira vizinha. Sem isso, uma peça de 6 cm terminando a 0,1 cm da borda da chapa gerava uma tira de 0,1 cujo rótulo ("0,1") saía colado no da tira ao lado ("6") e se lia como **"60,1"** — era só o desenho, a peça cabia. O limite vem do `kerf` (`renderSheets(container, result, {showLabels, kerf})`; padrão 0,8 e piso 0,2 quando não informado). Consequência esperada: os rótulos **não somam** a medida da chapa — a diferença é o material consumido pelos cortes de separação entre tiras. `reconstructCuts()` (DP memoizada) foi **removida**: só servia às réguas.

## Prioridade do plano (v133)

Área não é o único preço de um plano: cada **giro de 90°** é um reposicionamento
na máquina e cada **estágio** de guilhotina é uma nova rodada de cortes. Medindo
os planos (ver `lab/`), o de MAIOR aproveitamento era às vezes o mais caro de
executar — 7 estágios contra 5 no projeto "escola".

**`state.options.priority`** (seletor em Opções, `#opt-priority`, padrão
`balanced`) decide o desempate entre planos com o mesmo número de chapas:

| Valor | Rótulo | Critério |
|---|---|---|
| `area` | Máximo aproveitamento | comportamento histórico: chapas mais cheias, sobras, cortes |
| `balanced` | Equilibrado (padrão) | chapas cheias com **3% de folga** → giros → estágios → cortes → aproveitamento fino |
| `simple` | Menos cortes e ajustes | giros → estágios → cortes, com trava de **8%** para as chapas cheias não esvaziarem |

Nos dois perfis novos a comparação de ocupação **ignora a última chapa**
(`cmpFillsHead`): é onde a sobra deve se acumular e ela varia demais para servir
de critério.

Peças fora e nº de chapas continuam **antes de tudo** em qualquer prioridade —
nenhum ganho de operação justifica gastar chapa a mais.

### Peças do `optimizer.js`

- **`guillotineCost` / `operCost`** — reconstroem a árvore de cortes e devolvem
  `{cuts, turns, stages}`. O kerf entra na conta. Em cada região testam os dois
  eixos com TODAS as tiras (`splitStrips`) e tiras vizinhas iguais em bloco.
- **`packStrips(list,W,H,o,cfg)`** — empacotador por TIRAS: corta uma tira de
  lado a lado e resolve, dentro dela, um **knapsack 1D exato** (`stripKnapsack`).
  Trabalha em **décimos de cm inteiros**, arredondando peça e kerf para CIMA e
  chapa para baixo; a peça sai na medida pedida (até a v136 27,35 virava 27,4 ou
  27,3 no plano).
- **`score()`** calcula sobras e custo de execução só quando o desempate lê.
- **`finishBest()`** — acabamento em três variantes (`FINISH_VARIANTS`), com teto
  de `FINISH_MS` (3 s); fica com a melhor pelo critério.

## Busca (`createSearch`, v137)

`step()` faz **um passo curto** e devolve `{improved, fast, det, totalDet}`; quem
chama decide quando parar e pede `result()`.

1. **Fase rápida** — lista fixa de 417 estratégias por material (tiras, faixas,
   encaixe guloso).
2. **Fase profunda** (`rebuild`) — sorteia 1 a 3 chapas do melhor plano, desmonta
   e remonta (junto das peças de fora) com tiras de valor sorteado ou encaixe
   embaralhado; fica com o resultado se melhorar. É ela que elimina chapas e
   encaixa peças que a lista fixa deixa de fora.

Substituiu a **busca por feixe** (beam) e a "fase extra". Medido: em 12 projetos
o beam consumia quase todo o tempo e **não melhorou nenhum** (metade das passadas
em todos; todas as passadas em 5). A reconstrução, em 4 s, melhorou 18 de 20
planos da fase de tiras e tirou uma chapa inteira em 3.

`offer()` decide se um plano novo entra. A tolerância de aproveitamento não é
transitiva ("3% pior, mas mais simples" aceito várias vezes escorrega sem
limite), então `g.ref` guarda a melhor ocupação vista e nada fica além da
tolerância abaixo dela.

### Invariante de desempenho: nada exponencial no nº de peças

Até a v136 o cálculo **travava** com peças pequenas repetidas (30 iguais: 105 s
num servidor; 100 iguais: não terminava). A causa não era montar planos, era
MEDI-LOS: `countGuillotineCuts`, `guillotineCost` e `isGuillotineFeasible`
testavam toda ordem de cortes com memo por subconjunto, o que explode em grades.

- Separar N peças exige **sempre N−1 cortes** (cada corte divide um grupo em
  dois) — não há o que buscar. É esse o `s.cuts`.
- Viabilidade não precisa de retrocesso: subconjunto de layout guilhotinável é
  guilhotinável, então **qualquer** corte válido serve.
- Só `guillotineOffcuts` (sobras exibidas) ainda é exata, e só até 20 peças.

`lab/test.js` cobra o tempo com 100, 300 e 999 peças.

## Bugs conhecidos no Android Chrome (S24 Ultra)

### 1. Double-tap no botão "Calcular plano"
Um toque dispara `touchend` e depois `click` (~100 ms). O segundo evento não pode
iniciar nem parar nada: o botão é ignorado enquanto há busca (`liveWorker`).

### 2. Elemento `#plan-breakdown` nulo após mutação de innerHTML
**Causa:** O Android Chrome pode desvincular elementos irmãos do DOM quando `innerHTML` é setado num nó próximo na mesma subárvore. `showResult` chamava `$('#plan-breakdown')` após setar o `innerHTML` de um vizinho, recebendo `null` e lançando `Cannot set properties of null`.

**Fix (v43):** Cachear todas as referências de elemento ANTES de qualquer mutação `innerHTML`; retornar cedo se algum estiver nulo.

```javascript
const breakdownEl = $('#plan-breakdown');
const sheetsEl    = $('#plan-sheets');
if (!breakdownEl || !sheetsEl) return;
// ... calcular rows ...
breakdownEl.innerHTML = ...;
Render.renderSheets(sheetsEl, ...);
```

O mesmo padrão foi aplicado em `renderPlanEmpty()`.

## Eixos / convenções

- **Largura (W)** = dimensão no eixo X da chapa.
- **Comprimento (H)** = dimensão no eixo Y da chapa.
- Unidade: centímetros em todo o app. CSV com `(mm)` no cabeçalho é convertido; sem unidade e com a maioria das peças acima de 300, o app pergunta (`maybeMm`).
- **Veio (`grain`):** `'v'` = vertical (ao longo do comprimento), `'h'` = horizontal, `''` = sem restrição.
- **Fita de borda (`bands`):** **por lado** — `p.bands[side]` = `{ w:22|45, color:'#hex' }` ou `false` (`side` ∈ top/left/bottom/right). `top`/`bottom` acompanham a largura; `left`/`right` o comprimento. `bandSpecOf(p,side)` também aceita `true` (CSV que só marca o lado = fita padrão); `normalizeData` migra os formatos antigos. `bandFallbackColor(p)` cai na cor do material, ou **branco** quando não há. **Botão na linha** (`refreshFitaButton`): mini-retângulo com fundo **cinza** (p/ enxergar fita branca); cada lado com fita vira uma linha na sua cor — fina p/ 22, grossa p/ 45. **Modal** (`openBandModal`): ilustração com **proporção limitada** (`maxRatio` 2.4, p/ não estourar a tela), lados sem fita em linha **sólida cinza**; um "pincel" (chip cor+largura) é aplicado por lado ao tocar (toque de novo retira) — **cada lado é independente**. `openBandMatPicker` lista **Branco sempre** + cores dos materiais × {22,45}. `buildPlanInputs` grava fitas concretas no plano.
- **A fita é medida pelo lado da PEÇA** (v138): `buildPlanInputs` grava `len` em cada fita e `metricsFromPlan` usa esse valor, não `realW`/`realH` — na chapa a peça pode estar girada, e o custo da fita mudava com o desenho.
- **Estimativa bruta** (botão na linha do estoque): 25 m de fita 22 por chapa **marcada**, no lugar da fita das peças dela; as demais chapas seguem com a fita das peças. Casa por material + medidas + veio (`sheetKey`/`stockKey`), não pelo nome.
- **Contas do orçamento só em `budgetBreakdown()`**: tabela, gráfico, totais e relatórios usam as mesmas linhas.
- **Orçamento de fita** (`budget.js`): métricas separadas por largura×cor — `band22White/band45White/band22Color/band45Color` (auto nos itens). **Fita 45 é dividida por 2** (a fita larga é compartilhada por 2 peças coladas). Branco é detectado pela COR (`#ffffff`). **Metragem FINAL (v118)**: cada `band*` agora é a metragem **com margem de desperdício/retrabalho** = `arredondaCima5( metragemTotalFria × 1,05 + ladosFitados × 0,05m )` (arredondada de 5 em 5 m p/ cima) — é essa que **multiplica o preço unitário** (subtotal). A metragem total "fria" fica em `band*Raw` e é exibida **entre parênteses** ao lado, na coluna Qtd (`.bgt-raw`). `fitasTotal`/`totalN` continuam usando a metragem fria (não inflam a complexidade). Na fita **45**, tanto a metragem **quanto a contagem de lados** são divididas por 2 (tira compartilhada por 2 peças).

## Kerf entre peças (invariante do otimizador)

**Duas peças vizinhas na chapa NUNCA podem ficar a menos de `kerf` uma da
outra** — a serra come esse material, então um vão menor que o kerf é um corte
fisicamente impossível (ex.: uma peça de 36 e uma de 5 numa tira de exatos 41).
Três pontos garantem isso; ao mexer em qualquer um deles, revalidar:

1. **`splitRect`** — ao consumir `pw+kerf`/`ph+kerf`, os retalhos que ficam **ao
   lado** da peça herdam a medida da PEÇA (`pw`/`ph`), não a medida com kerf
   (`usedW`/`usedH`). Usar `usedW` ali deixava a peça seguinte alcançar a coluna
   vizinha com vão zero (bug até a v126).
2. **`usableFree()` / `freeGreedy()` / `freeExact()`** — `guillotineOffcuts*`
   decompõem a sobra pela GEOMETRIA pura (retângulos encostados nas peças), o
   que serve para **exibir** a sobra mas não para posicionar. Todo ponto que usa
   esses retalhos como espaço de posicionamento passa por `usableFree`, que
   desconta o kerf de cada borda **interna** (borda da chapa não desconta).
   Só `refineOffcuts` (exibição) e `maxOff` (métrica de área) usam os retalhos crus.
3. **`consolidateByFreeArea`** — as posições candidatas são `q.x+q.w+kerf` (não a
   borda crua) e o teste de colisão usa margem de kerf nos dois eixos.

Custo medido: ~0,8% de chapas a mais (118 → 119 em 60 planos aleatórios), sem
nenhuma peça deixando de caber.

## Sobras concentradas na última chapa (invariante)

A regra do plano é **encher cada chapa ao máximo antes de abrir a próxima**: a
sobra tem de se acumular na **última** chapa, não se espalhar por todas.

`consolidateRemnants` persegue outro objetivo — maximizar o MAIOR retalho
contíguo de um PAR de chapas — e, ao fazer isso, espalhava a sobra: num projeto
real de 50 peças o plano chegava nessa etapa como **89,6 / 87,8 / 68,7** e saía
dela como **89,1 / 78,7 / 78,3** (três chapas pela metade em vez de duas cheias
e a sobra inteira na última). As etapas anteriores (`consolidateSheets`,
`consolidateByFreeArea`) já entregavam a distribuição certa.

`consolidateRemnantsSafe()` (v132) roda a etapa sobre um **snapshot** e só fica
com o resultado quando o **perfil de ocupação** (`fillProfile()` — fração de área
usada por chapa, da mais cheia para a mais vazia; o mesmo critério 3 do
`better()`) **não piora** lexicograficamente, ou quando a etapa **elimina uma
chapa** (isso sempre vale mais). É esta função que `result()`
(via `finishPlan`) chama.

**Não** basta proibir o movimento "da chapa cheia para a mais vazia" dentro do
`consolidateRemnants`: um movimento desses pode ser o passo intermediário que
libera vários outros — medido, essa versão piorava 3 em 40 projetos aleatórios.
A trava tem de ser na **aceitação do resultado**, não no movimento.

Verificado em 120 projetos aleatórios (`optimize`, mesmas sementes nos dois
lados): 0 pioras, 2 melhoras, 118 iguais — e nenhuma chapa a mais.

## Identidade de material no otimizador

Materiais são agrupados por **cor + espessura** (não pelo nome):
```javascript
function materialGroupKey(name) {
  return String(matColor(name)).toLowerCase() + '|' + (matThickness(name) || '');
}
```
Dois materiais com a mesma cor e espessura são tratados como intercambiáveis pelo otimizador.

## Limite de estoque (qty das chapas)

O campo **Qtd** de cada linha de estoque é um **teto real** de chapas para aquele
material. O otimizador recebe esse teto como `o.maxSheets` por grupo de material
(`stock.qty`); quando o limite é atingido, as peças excedentes vão para
**"não couberam"** (`result.unplaced`) em vez de abrir mais chapas. O teto é
respeitado por TODOS os empacotadores (`packOnce`, `packMaxFill`, `packShelf`,
`packStrips`) via o helper `sheetCap(o)`; na reconstrução, `rebuild` desconta as
chapas que ficaram. `qty` ausente/0 → sem
limite (`Infinity`).

## Múltiplos tamanhos de chapa por material

Um material (cor+espessura) pode ter **várias linhas de estoque com larguras/
comprimentos diferentes**. `aggregateSizes()` agrupa as linhas por dimensão
(soma a `qty` de tamanhos iguais) e ordena do **MENOR para o maior** — chapas
menores são sobras de outros cortes e devem ser usadas antes de gastar uma chapa
nova. `runCascade()` roda os empacotadores em **cascata**: empacota no menor
tamanho (até a `qty` dele), o que **não couber cai no próximo tamanho** (maior), e
assim por diante. Empacotadores recebem um único `W,H` por passada. O **veio faz
parte do tamanho**: chapas iguais com veios diferentes são tamanhos distintos, cada
chapa do resultado leva o seu (`s.grain`), e mover peça entre chapas no acabamento
passa por `grainAllows()`.
Cada tamanho carrega o **nome** do estoque (`aggregateSizes`); `runCascade` grava
`s.stockName` em cada chapa gerada, e a numeração no resultado é por
(material + `stockName`) — por isso o plano mostra "Chapa 1/2", "Pedaço 1/2" etc.

**Chapa com material vazio NÃO conta** (igual às peças vazias): só se
considera chapas com o material do grupo, sem fallback para material vazio. Um
material de peça sem nenhuma chapa correspondente → peças vão para "não couberam".

## Opções da UI

As opções ajustáveis são o **kerf** (`#opt-kerf` → `state.options.kerf`) e a
**prioridade do plano** (`#opt-priority` → `state.options.priority`, ver seção
"Prioridade do plano"). As
demais (nome nos painéis, considerar material, considerar grão e os 5 pesos do
otimizador) foram **removidas da UI** e são **fixas no padrão**: `considerMaterial`
e `considerGrain` sempre `true`, `showLabels` sempre `true`, `weights =
Optimizer.defaultWeights()` — fixados em `buildPlanInputs()` e `showResult()`.
O otimizador ainda **aceita** esses parâmetros (não remover do `optimize`/
`createSearch`); apenas não há mais controle de tela. `normalizeData` descarta
qualquer config antiga persistida, mantendo só o `kerf`.

## Ordenação de peças na importação (INTENCIONAL)

`nameSortKey(name)` ordena as peças importadas pelo **ÚLTIMO caractere** do nome
(depois pelo restante): `return n.slice(-1) + ' ' + n.slice(0, -1)`. Isso é
**proposital** — agrupa peças por sufixo (ex.: "Lateral D"/"Lateral E",
variações numeradas) para facilitar a conferência. **NÃO "corrigir" para ordem
alfabética normal** achando que é bug; é o comportamento desejado.

## Teto de quantidade (`MAX_QTY`)

A `qty` por linha (peças e estoque) é limitada a **999** (`MAX_QTY` em `app.js`,
via `clampQty`; o parser `csv.js` aplica o mesmo teto na importação). Evita que
um valor enorme exploda `expand()` e trave a busca. Ao alterar o teto, mude nos
dois lugares.

## Deploy

Push em `main` dispara o workflow automaticamente. O deploy leva ~15 s. Após o deploy, o Service Worker só atualiza o cache quando a versão em `sw.js` muda — sempre incrementar `N` antes de commitar.

## Fluxo de trabalho com o Claude (regra obrigatória)

Todo trabalho de código feito pelo Claude **deve seguir este fluxo**:

1. Desenvolver na branch designada (nunca diretamente no `main`).
2. **Incrementar a versão** em `sw.js` (`const CACHE = 'projeto-corte-vN'`) **e** em `app.js` (`const APP_VERSION = 'vN'`) — sempre juntos, sempre iguais, a cada deploy.
3. Commitar as alterações com mensagem descritiva.
4. Fazer `push` para o remote.
5. **Abrir um Pull Request** apontando para `main`.
6. **Mergear o Pull Request imediatamente** (squash merge) — não deixar o PR aberto aguardando aprovação.

O Claude não deve perguntar se deve criar o PR nem se deve mergear: **cria e mergeia sempre**.
