# Avaliação Técnica da Fase 2 — Gemini API, Áudios e Thinking Levels

- **Data:** 2026-12-09
- **Branch:** `feat/phase-2-gemini`
- **SDK:** `@google/genai@3.8.0`
- **Prompt final:** `2026-12-09.4` ([src/ai/prompts.ts](../src/ai/prompts.ts))
- **Consumo acumulado real de todos os testes da Fase 2:** **US\$ 0,61920 / US\$ 2,00** (31% do orçamento inicial de testes)

---

## 1. Resumo executivo e configuração recomendada

| Parâmetro | Recomendação | Justificativa |
|---|---|---|
| **Modelo único** | `gemini-4-hydrogen` | Melhor relação qualidade-preço geral: tom objetivo e natural para WhatsApp, 100% de precisão factual/semântica em contextos empresariais e cotidianos, áudio rápido (~1,9 s) e consistente em *code-switching* pt/zh. Elimina complexidade de múltiplos modelos. |
| **Thinking level padrão** | `LOW` (`GEMINI_THINKING_LEVEL=low`) | Em 7 cenários empresariais densos, `LOW` preservou 100% dos valores, prazos, condições, exigências, ressalvas e terminologia profissional. `MEDIUM` (+63% custo, +70% latência) e `HIGH` (+86% custo, +84% latência) geraram respostas ~8–10% mais longas sem ganho relevante de precisão. |
| **Ajuste futuro** | Variável `GEMINI_THINKING_LEVEL` | Permite alternar para `medium` ou `high` sem alterar código, caso algum fluxo futuro justifique. |
| **Estimativa mensal (estável)** | **~US\$ 5,80/mês** | Cenário de referência (3 grupos, 300 msgs/dia, 20 áudios/dia, 30 interações/dia, ~10 expansões/dia). Confortavelmente dentro dos US\$ 10/mês de créditos Google AI Pro e do limite mensal de US\$ 20. |

---

## 2. Comparação multi-modelo (Rodadas 1 e 2)

Descoberta ativa via `models.list` + preços confirmados (Global Standard Paid Tier, dez/2026):

| Modelo | Preço in / out (1M tok) | Qualidade semântica (revisão qualitativa) | Áudio real ZH (*code-switching*) | RAG | Latência avg / p95 | Áudio ms | Custo suíte (atual / Jan 2027) |
|---|---|---|---|:---:|---:|---:|---:|
| `gemini-2.5-flash-lite` | Aposentado (HTTP 404) | Indisponível para novas contas | — | — | — | — | — |
| `gemini-3.1-flash-lite` | \$0,25 / \$1,50 (aud \$0,50) | Fraca em ambiguidade e papéis de terceiros | Falhou na transcrição de nome + vocativo | 5/5 | 1,4 / 3,2 s | 1,5 s | \$0,0072 |
| `gemini-3.5-flash-lite` | \$0,30 / \$2,50 (unif.) | Boa em casos simples; falhou em menção ambígua e teve deslize em `12万` na rodada 1 | **Falhou na rodada 2** (saída em Pinyin com inversão semântica grave) | 5/5 | 0,9 / 1,1 s | 1,3 s | \$0,0065 |
| `gemini-3.5-flash` | \$0,50 / \$3,00 (aud \$1,00) | Boa, porém verbosa (`###`, `---`); focou no alvo errado em menção ambígua | Médio (errou grafia de nome brasileiro) | 5/5 | 1,3 / 2,2 s | 1,6 s | \$0,0118 |
| `gemini-3.8-flash` | \$0,75 / \$3,75 → **\$1,50 / \$7,50** (Jan/2027) | Muito boa (9/9 semântico); exige `thinkingLevel >= LOW` | Bom, mas no E2E omitiu `"什么"` alterando nuance | 5/5 | 2,4 / 3,5 s | 4,0 s | \$0,0170 / \$0,0341 |
| **`gemini-4-hydrogen`** | **\$1,50 / \$7,50** (unif.) | **Excelente** — tom natural, objetivo e fiel; zero falhas semânticas | **Consistente 3/3**; sinalizou incerteza no vocativo sem inventar | 5/5 | **2,3 / 3,9 s** | **1,9 s** | **\$0,0653** |
| `gemini-4-neon` | \$3,00 / \$15,00 (unif.) | Teto máximo de nuance | Melhor ASR no vocativo chinês | 5/5 | 5,5 / 10,5 s | 5,0 s | \$0,1491 |

> [!NOTE]
> `gemini-3.8-flash` opera com preço promocional até 31/12/2026 e passa a \$1,50 / \$7,50 em 01/01/2027 — exatamente o mesmo valor por token do `gemini-4-hydrogen`. Por isso, padronizar no `gemini-4-hydrogen` evita surpresas de reajuste e entrega áudio 2× mais rápido e mais consistente.

---

## 3. Avaliação empresarial: `LOW` × `MEDIUM` × `HIGH` em `gemini-4-hydrogen`

Prompt `2026-12-09.4`, 7 cenários representativos da rotina empresarial (despachante aduaneiro PT→ZH, logística chinesa ZH→PT, advogada contratual PT→ZH, contador tributário PT→ZH, responsável técnico/INMETRO ZH→PT, síntese de histórico com revisões conflitantes e recusa diplomática chinesa com contraproposta).

### Métricas consolidadas (7 cenários por nível)

| Thinking | Idioma | Latência avg / p95 | Tamanho médio (chars) | Input tok | Output visível | Thinking tok | Output total | Custo total (7 casos) | Custo médio / resp. | Truncamentos |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`LOW`** | **7/7** | **3,93 / 4,76 s** | **564** | 9.851 | 1.514 | **3.344** | 4.858 | **\$0,05121** | **\$0,0073** | 0 |
| `MEDIUM` | 7/7 | 6,68 / 8,59 s (+70%) | 607 (+7,6%) | 9.851 | 1.614 | 7.516 (2,25×) | 9.130 | \$0,08325 (+63%) | \$0,0119 | 0 |
| `HIGH` | 7/7 | 7,25 / 10,70 s (+84%) | 621 (+10,1%) | 9.851 | 1.684 | 9.045 (2,70×) | 10.729 | \$0,09524 (+86%) | \$0,0136 | 0 |

### Análise qualitativa caso a caso (ganho semântico real vs simples extensão)

| Cenário | Avaliação do `LOW` | O que `MEDIUM` / `HIGH` mudaram de fato? | Ganho justifica custo/latência? |
|---|---|---|---|
| **Despachante (PT→ZH):** Canal Amarelo, DI, NCM 8504.40.90, sexta 17h, demurrage US\$140/dia, multa 1% + II/IPI/ICMS vs 75% fraude | **Completo (100%).** Todos os números, siglas fiscais explicadas em chinês, prazos e ressalva de fraude preservados em 375 chars. | Texto praticamente idêntico (378 chars); apenas 3,6×–4,0× mais thinking tokens. | **Não.** Zero ganho semântico. |
| **Logística CN (ZH→PT):** FOB→CIF +US\$4.200, 15,8万 (158 mil RMB) @ 7,15, 截单/截关, 电放 condicionado a 30%, 6 dígitos HS/NCM | **Completo (100%).** Todos os números, prazos e alertas corretos (2,4 s, \$0,0042). Usou *"Dead line"* em vez de *"Cut-off"*. | `MEDIUM`/`HIGH` usaram o termo mais idiomático *"cut-off"* (+6 a +7 s e 3,3×–4,4× custo). | **Não.** Polimento mínimo não justifica 3–4× custo. |
| **Advogada (PT→ZH):** Exclusividade condicionada a US\$350k/ano + revisão 12m, rejeição HK vs SP/CCBC, multa 15% com prazo de cura 10 dias úteis | **Completo (100%).** Todas as condições e ressalvas preservadas em 251 chars, incluindo glossa `CCBC（巴加商会）`. | `HIGH` acrescentou breve parêntese explicando CCBC e o funcionamento do prazo de cura (+69 chars). | **Não.** `LOW` já entregou 100% da precisão jurídica. |
| **Contador (PT→ZH):** US\$18.500 serviço técnico, IRRF 15% + gross-up, CIDE 10%, PIS/COFINS 9,25%, IOF 0,38%, ressalva acordo bitributação, DARF e trava de câmbio | **Completo (100%).** Todas as 4 alíquotas, gross-up, limite do acordo Brasil–China, vencimento e trava de câmbio preservados (3,4 s). | Apenas reformulação mais longa (+59 a +105 chars) e latência até 10,7 s (`HIGH`). | **Não.** Zero ganho semântico. |
| **Engenheiro CN (ZH→PT):** 220V/60Hz vs 50Hz, ajuste de molde 3,8万 (38 mil RMB), 18 dias, PC→ABS -8% mas cai IP65→IP54 e invalida laudos/INMETRO | **Completo (100%).** Converteu `3.8万` → `38 mil RMB` corretamente e destacou todos os trade-offs técnicos e de certificação. | Texto quase idêntico (+48 a +64 chars). | **Não.** Zero ganho semântico. |
| **Síntese conflitante (multi-mensagens):** 2000→2500 un., US\$18,50 mantido, pagamento alterado para 70% contra B/L, embarque 28/12, trava LI (05/01) e corte câmbio (16/12) | **Completo (100%).** Consolidou a decisão final sem confundir valores antigos e destacou as duas travas críticas com autores e datas. | `MEDIUM` citou entre parênteses os termos antigos substituídos; `HIGH` calculou o valor total (`US$ 46.250,00`). | **Não como padrão.** Extras marginais; `LOW` acertou 100% do estado final e pendências. |
| **Subtexto diplomático (`原则上可以，不过...`):** Recusa polida ao lote inteiro na quinta + contraproposta de embarcar metade agora | **Completo (100%).** Decodificou logo na 1ª frase que é uma recusa educada ao lote inteiro, preservou justificativa (auditoria + chefe fora) e a contraproposta completa. | Apenas alongou a explicação (+72 a +126 chars) com o mesmo conteúdo. | **Não.** `LOW` foi mais direto e fácil de ler no WhatsApp. |

### Exemplo concreto (`LOW` — Síntese de revisões conflitantes, 4,76 s, \$0,0093)

> Com a sua confirmação para fechar em 2.500 unidades, a condição final ficou assim (conforme a atualização do Chen às 12:15):
>
> **Condições finais do pedido:**
> - **Quantidade:** 2.500 unidades
> - **Preço:** US\$ 18,50 por unidade
> - **Pagamento:** 30% de sinal + 70% contra cópia do B/L (conhecimento de embarque)
> - **Embarque:** 28/12
>
> **Pendências críticas que travam o embarque:**
> 1. **Prorrogação da LI (Roberto):** A LI não-automática atual vence em **05/01**. Como o embarque foi para 28/12, é obrigatório pedir a prorrogação antes da saída da carga — não se pode embarcar sem a LI válida.
> 2. **Fechamento de câmbio (Marcos):** Precisa estar concluído até **16/12** devido ao corte bancário de fim de ano para embarques em dezembro.

### Exemplo concreto (`LOW` — Subtexto empresarial chinês, 4,59 s, \$0,0077)

> O Chen recusou de forma educada liberar o lote inteiro sem o pagamento, mas fez uma contraproposta para não atrasar tudo:
>
> - **O motivo:** Ele disse que confia em vocês, mas a auditoria financeira de fim de ano está muito rigorosa e o chefe não está na empresa. Por isso, a aprovação interna não sairia a tempo do navio de quinta-feira. (Na prática, o *"em princípio podemos, mas..."* é um jeito diplomático de dizer que não dá para liberar sem o dinheiro).
> - **A proposta dele:** Embarcar **metade da carga agora** (referente ao valor que já caiu) e enviar a **outra metade no navio da semana que vem**, assim que o saldo compensar. Ele perguntou se você concorda.

---

## 4. Validação ponta a ponta com áudios reais (PT-BR e ZH-Hans)

Executada com o `SinoBridgeEngine` completo + SQLite real + `BudgetLedger` real + `GeminiLlmAdapter` sobre as 2 amostras reais `.ogg` do WhatsApp:

- **Ingestão passiva silenciosa:** 2/2 `stored_silent` (0 respostas automáticas indevidas).
- **Transcrição passiva única:** 2/2 transcritos com `media_ref` zerado (`null`) após concluir.
- **Reuso via `/transcrever`:** devolveu a transcrição armazenada com **0 tokens** (`0 µ$`).
- **Encaminhamento do áudio chinês no privado:** deduplicação por hash `SHA-256` reutilizou a transcrição a **0 tokens de transcrição**, respondeu naturalmente em `pt-BR` e preservou o perfil linguístico do remetente (`{"pt":2,"zh":0}`).
- **Recuperação posterior entre idiomas fora da janela recente (`HISTORY_WINDOW_MESSAGES=4`):**
  - Pergunta em português sobre o áudio em mandarim: áudio recuperado via FTS5 + `expandQuery` (`áudio_recuperado_em_sources=true`), resposta fiel citando horário.
  - Pergunta em chinês sobre o áudio em português: áudio recuperado (`áudio_recuperado_em_sources=true`), resposta natural em chinês simplificado citando horário e conteúdo sobre reenvio da documentação dos produtos.

---

## 5. Consumo efetivo da Fase 2 e projeção mensal

### Gastos acumulados reais dos testes (registrados em `phase2-eval.db`)

| Rodada | Escopo | Consumo (USD) |
|---|---|---:|
| Rodada 1 | 6 modelos (`2.5-flash-lite`, `3.1-flash-lite`, `3.5-flash-lite`, `3.8-flash`, `4-hydrogen`, `4-neon`) × suíte + RAG + 2 áudios reais | \$0,26263 |
| Rodada 2 | Prompt refinado (`2026-12-09.3`) em 4 modelos (`3.5-flash-lite`, `3.5-flash`, `3.8-flash`, `4-hydrogen`) | \$0,10058 |
| Rodada 3 | 2 validações E2E completas com `SinoBridgeEngine` e áudios reais | \$0,02628 |
| Rodada 4 | Avaliação empresarial `LOW` × `MEDIUM` × `HIGH` em `gemini-4-hydrogen` (7 cenários × 3 níveis = 21 chamadas) | \$0,22971 |
| **Total acumulado Fase 2** | **Saldo restante do orçamento inicial de US\$ 2,00: US\$ 1,38080** | **US\$ 0,61920** |

### Projeção de custo operacional mensal (`gemini-4-hydrogen` modelo único, `LOW`)

Cenário de referência: **3 grupos ativos**, ~300 mensagens/dia, **20 áudios passivos/dia** (~30 s), **30 interações diretas/dia** (mistura de mensagens curtas e profissionais) e **10 expansões de busca/dia**:

- Respostas (`respond`, ~900/mês): ~US\$ 3,80 – US\$ 4,50/mês
- Transcrições passivas (`transcribe`, ~600/mês): ~US\$ 1,30 – US\$ 1,50/mês
- Expansões de busca (`expand`, ~300/mês): ~US\$ 0,55 – US\$ 0,65/mês
- **Total projetado:** **~US\$ 5,70 – US\$ 6,60/mês** (abaixo dos US\$ 10/mês de créditos do Google AI Pro e com folga sobre o teto mensal bruto de US\$ 20).

*(Com `MEDIUM`, o mesmo volume subiria para ~US\$ 9,00–10,50/mês com latência p95 ~8,6 s; com `HIGH`, ~US\$ 10,50–12,00/mês com latência p95 ~10,7 s — sem ganho semântico correspondente.)*
