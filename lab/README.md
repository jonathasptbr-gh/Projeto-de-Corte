# lab — testes e medições do otimizador

Pasta **fora do app**: não é publicada nem cacheada. Roda em Node, sem instalar nada.

```bash
node lab/test.js               # portão da publicação (~1 min): se falhar, não publica
node lab/bench.js              # casos reais, 5 s de busca cada
node lab/bench.js --rand 8     # projetos aleatórios determinísticos
node lab/bench.js --prio area --ms 20000
```

| Arquivo | O que é |
|---|---|
| `test.js` | Qualidade mínima dos casos reais, tempo com peças repetidas e validade de projetos aleatórios. |
| `validate.js` | Confere se um plano é executável: medida, kerf, guilhotina, veio e estoque de cada chapa, nada perdido. |
| `cases.js` | Casos reais (de registros exportados pelo app) + gerador determinístico. |
| `bench.js` | Mede chapas, ocupação, cortes, giros e quando veio a última melhora. |
| `load.js` | Carrega um `js/*.js` do app no Node. |

## O que já foi medido

- **Tiras por knapsack** (v133): 30 a 55 vezes mais rápidas que a busca antiga e
  melhores ou iguais nos casos reais. Viraram `packStrips`.
- **Área × execução**: em projetos de marcenaria (poucas medidas, muito
  repetidas) dá para ter as duas; em projetos aleatórios, menos giros custam
  cerca de 2% da primeira chapa. Por isso a prioridade é escolha do usuário.
- **Beam** (até a v136): quase todo o tempo da busca, nenhuma melhora em 12
  projetos (metade das passadas em todos; todas as passadas em 5).
- **Reconstrução de chapas** (v137): em 4 s melhorou 18 de 20 planos da fase de
  tiras (chapas, ocupação ou giros) e eliminou uma chapa inteira em 3.

Os protótipos dessas medições (`strip-packer.js`, `cutplan.js`, `pareto.js`)
foram incorporados ao app e estão no histórico do git (até a v136).
