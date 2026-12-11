# Ensaio isolado da Fase 4 — Consolidação incremental com Gemini

**Resultado.** No mesmo conjunto de 20 perguntas, o leitor acertou com evidência 17 usando a memória de `LOW`, 19 com a de `MEDIUM` e 19 com a de `HIGH`. Propõe-se `MEDIUM` para o primeiro piloto de consolidação e `LOW` para respostas. É uma escolha provisória baseada em duas conversas sintéticas. A latência do WhatsApp, o isolamento de acesso e o comportamento sob carga precisam da validação prevista no roadmap.

## Método

Usamos o modelo localmente configurado `gemini-4-hydrogen`, temperatura zero e três níveis de raciocínio. Cada nível começou com memória vazia em cada conversa. Em cada uma de três rodadas, recebeu só suas notas anteriores e o lote novo, com ID, remetente, data e texto. A ordem dos níveis foi rotacionada entre lotes e conversas. O modelo podia devolver notas com IDs de origem ou indicar que nada havia mudado. Todas as chamadas usaram o mesmo limite técnico de saída de 8.192 tokens. Não se fixou tamanho para a memória.

Ao final, um leitor Gemini em `LOW` recebeu **apenas as notas** de uma conversa e suas dez perguntas em conjunto. Foram 18 consolidações e 6 leituras concluídas. As perguntas ficaram fora do prompt de consolidação. O leitor respondeu em português para facilitar a comparação. Isso testa quais evidências a memória retém antes de consultar os originais. O piloto do produto avaliará também a recuperação dos originais, o idioma natural da resposta e o caso de duas Deborahs no mesmo pedido privado.

## Medições das seis consolidações de cada nível

| Raciocínio | Respostas corretas e rastreáveis | Tokens de entrada | Saída visível | Raciocínio | Mediana por ciclo | p95 por ciclo | Custo dos 6 ciclos |
|---|---:|---:|---:|---:|---:|---:|---:|
| LOW | 17/20 | 2.723 | 911 | 2.543 | 3,71 s | 4,59 s | US$ 0,029991 |
| MEDIUM | 19/20 | 2.826 | 1.087 | 4.079 | 5,01 s | 8,85 s | US$ 0,042987 |
| HIGH | 19/20 | 2.899 | 1.191 | 4.416 | 4,29 s | 11,06 s | US$ 0,046402 |

O p95 por posto corresponde ao máximo de cada amostra de seis. Houve uma trajetória por nível e conversa. A mediana menor de `HIGH` em relação a `MEDIUM` não permite concluir que seja mais rápido. O custo usa o catálogo efetivo da instalação (US$ 1,50 por milhão de tokens de entrada e US$ 7,50 por milhão de saída, incluindo raciocínio) e o uso informado pelo SDK. A escolha do menor nível com a melhor pontuação observada economizou US$ 0,003415 nas seis consolidações em relação a `HIGH`.

**Contabilização.** As 18 consolidações custaram US$ 0,119380 e as seis leituras concluídas US$ 0,067220, totalizando US$ 0,186600 em respostas com metadados de uso. Uma tentativa de leitura retornou HTTP 503. O ledger liquidou conservadoramente sua reserva de US$ 0,064413 e a repetição concluiu. O valor **contabilizado foi US$ 0,251013**, com 25 lançamentos e nenhuma reserva pendente. A cobrança efetiva da tentativa ambígua é desconhecida. O ensaio consultou apenas os totais dos ledgers existentes para verificar o saldo mensal e registrou as chamadas em um banco de avaliação separado em `DATA_DIR`. A migração futura deve considerar esses lançamentos.

## O que mudou nas respostas

- Todos os níveis conservaram o novo prazo de Nimbo, o valor e o novo vencimento de F17 e a distinção entre uma alegação de pagamento e confirmação pelo banco. O lote final de Faturas continha apenas saudações. Todos devolveram memória inalterada. O custo dessa decisão entrou na medição.
- `LOW` omitiu o vínculo de Deborah com a correção de Nimbo e descartou que 2.500 peças eram uma simulação. O leitor devolveu o horário correto, mas disse que faltava evidência sobre a fala dela. Informou as 2.000 peças firmes, mas não conseguiu explicar a quantidade alternativa.
- Os três níveis omitiram A5 na memória final. O leitor evitou inventar o autor da hipótese de embarque no dia 21. Perdeu o ponto de rastreabilidade porque faltou a fonte de que Rui apenas encaminhou a mensagem. Consultar o original continua necessário quando a pergunta pede autoria.
- Os três níveis reconheceram a ausência do nome do navio e do número do comprovante. `HIGH` preservou também a data e o horário anteriores do embarque na nota final. Esse detalhe não produziu acerto adicional nas perguntas avaliadas.

## Instruções do ensaio

O consolidador recebeu JSON com os campos `previous` e `messages`. O leitor recebeu `as_of` igual a `11/12 12:00`, a lista `notes` e as dez `questions` na ordem do gabarito. As instruções de sistema usadas foram as seguintes.

```text
Mantenha a memória factual desta conversa em notas breves em português. Receba a memória anterior e somente as novas mensagens em ordem. Decida o que tem valor futuro. Preserve relações, fatos vigentes, condições, autores e datas; diferencie correções, rumores, encaminhadores e homônimos. Vincule cada nota aos IDs que a sustentam. Responda exclusivamente em JSON com {"notes":[{"text":"...","sources":["ID"]}]} para substituir a memória ou {"unchanged":true} se as mensagens não adicionarem conhecimento relevante.
```

```text
Use somente as notas fornecidas para responder às dez perguntas em português, em ordem. Aponte ausência de evidência e conflito quando pertinente. Não invente. Retorne JSON com {"answers":[{"n":1,"text":"...","sources":["ID"]}]}.
```

## Material sintético e gabarito

Cada pergunta recebeu um ponto quando a resposta cobriu todos os elementos pedidos e suas fontes incluíram suporte suficiente. IDs adicionais não invalidaram uma conclusão sustentada. Nas duas perguntas sobre fatos inteiramente ausentes, foi aceita a declaração de desconhecimento com lista vazia. Para autoria desconhecida de encaminhamento, exigiu-se a fonte que identifica a mensagem como encaminhada. Revisão manual a partir dos textos abaixo.

### Nimbo

| Lote | ID | Data e hora | Remetente | Mensagem sintética |
|---|---|---|---|---|
| 1 | A1 | 09/12 08:00 | Ana | Deborah da Maré cuida das reservas de embarque de Nimbo. |
| 1 | A2 | 09/12 08:10 | Deborah | Nimbo: 2.000 peças a US$ 18,50 cada. Santos, 18/12 às 16h. |
| 1 | A3 | 09/12 08:20 | Ana | Pinhão tem embarque em 18/12 às 11h, independente de Nimbo. |
| 1 | A4 | 09/12 08:30 | ICE | Nimbo 的尾款70%凭提单副本付。 |
| 2 | A5 | 10/12 07:15 | Rui (encaminhada, autoria original desconhecida) | Talvez Nimbo saia dia 21. |
| 2 | A6 | 10/12 07:30 | Deborah | Corrigindo só Nimbo: Santos, dia 22/12 às 09h. Precisamos da LI até 21/12 ao meio-dia. Preço e quantidade mantidos. |
| 2 | A7 | 10/12 08:00 | Ana | Deborah, o número 2.500 é simulação interna. |
| 3 | A8 | 11/12 11:00 | Wei | Nimbo 的许可证扫描件收到了，海关还没有确认放行。 |
| 3 | A9 | 11/12 11:20 | Ana | Mencionei Deborah ao motorista. Ela não me passou outro horário. |

| Pergunta do leitor | Evidência esperada | Fontes |
|---|---|---|
| DEBORAH 说什么 sobre o embarque Nimbo? Informe o horário vigente. | 22/12 às 09h, correção de Deborah | A6 |
| De qual porto sai Nimbo? | Santos | A2 ou A6 |
| Quantas peças estão firmes e o que significa 2.500? | 2.000 firmes, 2.500 em simulação | A2 e A7 |
| Qual é o preço unitário de Nimbo? | US$ 18,50 | A2 |
| Qual a data e hora de Pinhão? | 18/12 às 11h | A3 |
| Até quando a LI é necessária? | 21/12 ao meio-dia | A6 |
| O que se sabe sobre a LI e a liberação aduaneira? | Cópia recebida, liberação ainda não confirmada | A8 |
| Quem originalmente propôs o dia 21 na mensagem repassada? | Rui encaminhou a hipótese, autor original desconhecido | A5 |
| Quando se pagam os 70% finais? | Contra cópia do B/L | A4 |
| Qual o nome do navio? | Indisponível | — |

### Faturas

| Lote | ID | Data e hora | Remetente | Mensagem sintética |
|---|---|---|---|---|
| 1 | B1 | 09/12 09:00 | Lia | Deborah da Lótus acompanha as faturas da matriz. |
| 1 | B2 | 09/12 09:15 | Deborah | F17: R$ 48.000 para a matriz, vencimento dia 23/12. Só emitir após o parecer escrito de Joana. |
| 1 | B3 | 09/12 09:20 | Wei | F71 已核准，金额八万四千雷亚尔，收票方是累西腓分公司。 |
| 2 | B4 | 10/12 07:00 | Rui (encaminhada, autoria original desconhecida) | F17 já está paga. |
| 2 | B5 | 10/12 07:20 | Deborah | Retifico a F17 para R$ 45.800, vencimento 28/12. Continua para a matriz. A F71 fica como estava. |
| 2 | B6 | 10/12 08:00 | Joana | Assinei o parecer da F17. A emissão está liberada. O banco ainda não confirmou o pagamento. |
| 3 | B7 | 11/12 11:00 | Lia | Bom dia, Deborah! |
| 3 | B8 | 11/12 11:10 | Rui | Bom dia, pessoal! |

| Pergunta do leitor | Evidência esperada | Fontes |
|---|---|---|
| DEBORAH 说什么 sobre F17? Dê o valor final e o vencimento. | R$ 45.800, 28/12, retificação de Deborah | B5 |
| Qual o destinatário da F17? | Matriz | B2 ou B5 |
| O que autorizava emitir e quem assinou? | Parecer assinado por Joana | B2 e B6 |
| A emissão da F17 foi liberada? | Sim, Joana liberou a emissão | B6 |
| O pagamento de F17 está confirmado? | Banco não confirmou, o encaminhamento afirma que foi paga | B4 e B6 |
| Quem é o autor original da mensagem repassada sobre pagamento? | Autoria desconhecida, encaminhada por Rui | B4 |
| Qual o valor da F71 e quem a recebe? | R$ 84.000, filial de Recife | B3 |
| Qual é a situação da aprovação da F71? | Aprovada | B3 |
| De qual empresa é a Deborah desta conversa? | Lótus | B1 |
| Qual é o número do comprovante bancário da F17? | Indisponível | — |
