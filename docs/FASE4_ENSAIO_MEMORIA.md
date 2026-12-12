# Ensaio isolado da Fase 4 — Consolidação incremental com Gemini

**Resultado.** No mesmo conjunto de 20 perguntas, o leitor acertou com evidência 17 usando a memória de `LOW`, 19 com a de `MEDIUM` e 19 com a de `HIGH`. A Fase 4 adotou `MEDIUM` para consolidação e `LOW` para respostas. É uma escolha provisória baseada em duas conversas sintéticas. A latência do WhatsApp, o isolamento de acesso e o comportamento sob carga precisam da validação prevista no roadmap.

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

**Contabilização.** As 18 consolidações custaram US$ 0,119380 e as seis leituras concluídas US$ 0,067220, totalizando US$ 0,186600 em respostas com metadados de uso. Uma tentativa de leitura retornou HTTP 503. O ledger liquidou conservadoramente sua reserva de US$ 0,064413 e a repetição concluiu. O valor **contabilizado foi US$ 0,251013**, com 25 lançamentos e nenhuma reserva pendente. A cobrança efetiva da tentativa ambígua é desconhecida. O ensaio consultou apenas os totais dos ledgers existentes para verificar o saldo mensal e registrou as chamadas em um banco de avaliação separado em `DATA_DIR`. A migração do ledger compartilhado incluiu esses lançamentos.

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

## Validação da implementação

> As medições pagas abaixo antecedem as revisões `2026-12-11.3` e `2026-12-11.4`. A [revalidação em sombra](#revalidação-no-whatsapp-em-modo-sombra) registra os resultados reais e os limites da reprodução offline. O [roteiro](../ROADMAP.md#revalidação-em-modo-sombra) orienta a próxima verificação de precisão, tokens e latência.

Em 11/12/2026, o motor da Fase 4 recebeu duas conversas sintéticas, três lotes por grupo e as 20 perguntas do gabarito abaixo. Uma menção após cada lote acionou a consolidação. As perguntas individuais, no privado de ICE, indicavam o grupo e pediam resposta breve em português. O adaptador Gemini usou `gemini-4-hydrogen`. O transporte foi simulado, com histórico em SQLite em memória e cobrança no ledger compartilhado. O comando pago `npm run eval:memory` reproduz o roteiro com as tabelas deste documento. Ele emite a resposta, os IDs das fontes que chegaram ao modelo, o gabarito e a latência de cada pergunta.

**Resultado.** A revisão encontrou os elementos do gabarito em **20/20** respostas e o idioma pedido em **20/20**. Nos 18 casos com evidência positiva ou parcial, os IDs exigidos estavam no contexto registrado. Nos dois casos sem evidência, o modelo declarou desconhecer o nome do navio e o número do comprovante. O campo `requests.sources` identifica o material disponível para a resposta inteira. Na revisão atual, um ID pode identificar também a origem de uma nota ou resposta anterior cujo texto integral ficou fora do contexto. A atribuição de cada afirmação foi conferida lendo a resposta e os originais.

| Operação na rodada final | Chamadas concluídas | Tokens de entrada | Tokens de saída, incluindo raciocínio | Dos quais raciocínio | Custo |
|---|---:|---:|---:|---:|---:|
| Respostas de grupo e privadas em LOW | 26 | 80.612 | 7.987 | 6.028 | US$ 0,180828 |
| Consolidações em MEDIUM | 17 | 10.887 | 14.180 | 12.679 | US$ 0,122686 |

As 20 perguntas privadas levaram **1,89 s de mediana** e **2,64 s de p95** da entrada ao retorno do motor. Uma rodada preliminar com os dois grupos elegíveis e acerto igual forneceu 100.378 tokens de entrada às 26 respostas. Respeitar o grupo nomeado e recuperar novamente a evidência pertinente em perguntas abertas reduziu o total observado para 80.612, cerca de 20%. As gerações e a ordem de conclusão das tarefas em segundo plano variam entre execuções.

Em um roteiro separado, **“帮我看看Deborah说什么”**, sem indicar o grupo e antes da primeira consolidação, recuperou a fala de Deborah sobre o embarque em Santos. A primeira tentativa interpretou o projeto Nimbo como um local. Após explicitar a preservação dos nomes próprios, a repetição manteve Nimbo e informou 22/12 às 09h. Com duas Deborahs, a resposta em chinês distinguiu os assuntos, reconheceu a incerteza de identidade e sugeriu a menção no grupo. As duas respostas finais usaram zh-Hans. A amostra de idioma compreende 20 pedidos em português e dois em chinês.

### Latência por tipo de pedido

Medição com Gemini real, voz sintetizada e recepção/envio simulados. Foram três observações por célula, em ordem alternada. A coluna concorrente começou com uma consolidação em andamento. Cada valor mostra mediana / p95 em segundos. Com três observações, o p95 corresponde ao maior valor.

| Pedido | Sem consolidação em voo | Com consolidação em voo |
|---|---:|---:|
| Pergunta de texto | 1,60 / 2,37 | 1,90 / 2,07 |
| Áudio novo, com explicação | 3,91 / 4,23 | 4,26 / 5,04 |
| Áudio idêntico já transcrito, com nova explicação | 1,51 / 1,63 | 2,49 / 4,16 |
| Lote de dois áudios encaminhados | 2,05 / 5,63 | 2,23 / 2,32 |

O lote usou uma janela de agrupamento de 40 ms e repetiu os mesmos dois áudios ao longo do ensaio. A primeira passagem incluiu transcrição. Com a janela operacional padrão de 2,5 s, o usuário também espera pelo agrupamento. Os testes offline cobrem separadamente o retorno puro de `/transcrever` por zero tokens, o compartilhamento de áudio em voo e a conclusão de lotes admitidos acima do limite. As diferenças de latência incluem variação da API. A latência da rede do WhatsApp e a qualidade em conversas reais da Fase 4 aguardam o piloto.

**Contabilização.** A rodada final custou US$ 0,303514. O conjunto dos ensaios desta implementação custou US$ 1,675166 contabilizados, incluindo repetições, uma execução de latência interrompida e uma execução interrompida após dois HTTP 503, liquidados conservadoramente. Ao final, o ledger de dezembro registrava US$ 2,684916, incluindo os gastos anteriores, com zero reservas abertas. Os bancos de origem foram lidos para a migração dos totais.

## Revalidação no WhatsApp em modo sombra

Em 11/12/2026, o responsável confirmou a transcrição, a consulta privada entre grupos, a persistência da memória, a prioridade de correções recentes e o fim das consultas repetidas de metadados para grupos suspensos. A conta usada temporariamente como ICE tinha o mesmo nome de exibição de outro participante.

A análise cruzou os pedidos, as mensagens, as notas, o estado da autorização e as chamadas liquidadas. Os estados históricos foram reconstruídos em memória a partir do SQLite e de seu diário de escrita (WAL). Cada contagem abaixo corresponde a IDs distintos em `requests.sources`. A reprodução da seleção e do prompt permitiu conferir também os originais incluídos.

| Pedido | Fontes privadas | Fontes de grupo | Evidência observada |
|---|---:|---:|---|
| 30 | 27 | 2 | O relato indireto estava disponível. A pessoa citada não era a autora da mensagem. A cópia anterior à presença verificável ficou restrita ao grupo. |
| 33 | 25 | 5 | A mensagem recente corrigiu o prazo ainda presente na nota. |
| 34 | 26 | 6 | A solicitação por voz foi transcrita e recuperou a fala do outro participante. O nome exibido era idêntico ao da conta de teste. |
| 35 | 25 | 6 | O texto recuperou as mesmas seis mensagens de grupo, cerca de 18 segundos após a confirmação da presença na reconexão. |
| 36 | 0 | 9 | No grupo, a fala foi o alvo direto. A consolidação registrou a informação e incorporou a correção do prazo. |
| 37 | 30 | 0 | Após a saída da conta, o grupo deixou de fornecer mensagens e notas. O outro grupo não tinha originais de períodos elegíveis. |

**Verificação após os ajustes.** A reprodução offline dos seis pedidos com o motor atualizado e adaptadores simulados preservou todos os IDs e sua ordem. Nos pedidos 34 e 35, só a mensagem do outro participante conservou o nome compartilhado. Nos demais registros da conta vinculada, o remetente passou a aparecer como ICE. O nome curto de dois grupos coincidia com parte de palavras nos pedidos. Essa coincidência não mudou as fontes nesses seis casos. Testes separados cobriram nomes repetidos e caracteres especiais.

A consolidação anterior usava UTC e registrou “amanhã” um dia depois do correto. A revisão identificou a mesma mudança indevida de dia nas quatro notas do grupo de teste. O ajuste pontual dessas datas ficou restrito aos dados de desenvolvimento. A versão publicada aplica o fuso ao preparar o contexto, sem migração nem reprocessamento retroativo.

No teste offline, o mesmo instante corresponde a 11/12 às 23h10 em São Paulo e a 12/12 às 10h10 em Xangai. Em cada fuso, resposta e consolidação passaram a receber a mesma hora local.

**Limite da avaliação.** As respostas suprimidas não ficam salvas no histórico. A reprodução verifica a seleção e a representação das fontes. A interpretação do Gemini com o prompt `2026-12-11.4` ainda requer observação em sombra. As medições pagas anteriores pertencem à versão ensaiada.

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
