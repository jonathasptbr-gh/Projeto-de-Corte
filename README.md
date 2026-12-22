# Projeto de Corte (PWA)

App web instalável (PWA, funciona offline) para marcenaria/MDF que:

1. **Importa um CSV** no formato CutList (`C, L, Q, Material, NOME, …`) e abastece a lista de peças automaticamente.
2. **Gera o plano de corte por aproveitamento** das chapas (otimização 2D guilhotinada com kerf, rotação e direção do grão), desenhando cada chapa em SVG.
3. **Calcula o orçamento** a partir dos dados do plano (nº de peças, metros de fita, cortes e chapas usadas) somados a itens manuais (pés, dobradiças, puxadores, etc.).

## Abas

| Aba | Função |
|-----|--------|
| **Peças** | Importar CSV / editar peças, materiais e estoque de chapas; opções (kerf e prioridade do plano) e exportação do registro. |
| **Cortes** | Botão *Calcular plano* (até 60 s, com opção de parar e usar o melhor até o momento) → resumo por material e por chapa, peças que não couberam e desenho das chapas; exporta em PDF. |
| **Orçamento** | Foto, descrição e módulos do projeto; tabela de materiais (quantidades cinzas vêm do plano), custos, condições e gráfico de custo por item. |

## Fórmulas do orçamento

```
Materiais    = Σ subtotais dos itens
Mão de obra  = Materiais × (% mão de obra)          (padrão 80%)
Complexidade = R$ por unidade × (peças + fitas + cortes)
Total        = Materiais + Mão de obra + Complexidade
Crédito 6x   = Total × (1 + taxa 6x%)               (padrão 10%)
Crédito 12x  = Total × (1 + taxa 12x%)              (padrão 15%)
Pix          = Crédito 6x × (1 − desconto Pix%)     (padrão 10%)
Tempo        = (peças + fitas + cortes) × dias por unidade
```

Todos os percentuais e preços unitários são editáveis e salvos no navegador (localStorage).

## Formato do CSV

O leitor identifica as colunas pelos **nomes do cabeçalho** (não pela ordem),
suportando dois modelos:

- **Padrão atual:** `Grupo, Peça, Quantidade, Comprimento(cm), Largura(cm), Espessura(cm), Material`
- **Legado (CutList):** `C, L, Q, Material, NOME, Enabled, Grain direction, Top/Left/Bottom/Right band, Ordem`

Trata BOM, encoding duplo (`PeÃ§a` → `Peça`), arquivos do Excel em Windows-1252, aspas, decimal com `,` ou `.`,
milhar e separador `,`, `;` ou tabulação. Comprimento e largura são lidos em cm, ou em mm
quando o cabeçalho diz `(mm)`. Linhas com medida inválida são listadas na importação.
O material é o **nome real + espessura** (ex.: `Dark grey 18mm`); "Maple" é ignorado quando vem junto de outro nome.
As peças são ordenadas pela **última letra** do nome (conjunto) e depois pelo restante.

## Compartilhar CSV direto para o app

Com o PWA **instalado**, ele aparece na folha de compartilhamento do sistema
(e como "abrir com" para `.csv`). Ao compartilhar/abrir um CSV, o app já abre
processando o arquivo automaticamente — sem precisar clicar em "Importar".

- **Android/Chrome:** Web Share Target (compartilhar → "Projeto de Corte").
- **Desktop/Chrome:** File Handlers (abrir `.csv` com o app).

Requer estar instalado e servido por HTTPS (ex.: GitHub Pages).

## Rodar localmente

É estático — qualquer servidor HTTP serve (o Service Worker exige `http`, não `file://`):

```bash
python3 -m http.server 8080
# abra http://localhost:8080
```

Em produção (ex.: GitHub Pages) o app fica instalável como PWA.

## Estrutura

```
index.html          # shell + 3 abas
css/styles.css
js/csv.js           # leitor de CSV
js/optimizer.js     # plano de corte guilhotinado
js/optimizer-worker.js  # roda a busca fora da tela
js/render.js        # desenho SVG das chapas
js/budget.js        # cálculo do orçamento
js/icons.js         # ícones em SVG
js/app.js           # estado, UI, persistência
manifest.json, sw.js, icons/
lab/                # testes e medições (node lab/test.js)
```
