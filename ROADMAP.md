# Próximos passos do SinoBridge

A **Fase 4 está em validação final**. O [produto](README.md) e a [arquitetura vigente](ARCHITECTURE.md) descrevem o que já funciona. A conclusão, a limpeza dos dados de desenvolvimento, o merge e o início da Fase 5 dependem de aprovação.

## Concluir a Fase 4

A revalidação real em sombra confirmou recuperação privada entre grupos, persistência após reinício, precedência de correções recentes, transcrição e ausência de consultas repetidas a grupos indisponíveis. A validação final deve incluir os ajustes de identidade, nome de grupo e data local.

O ensaio sintético de memória fundamenta a escolha de `MEDIUM`. Usando apenas as notas, o leitor em `LOW` respondeu corretamente e com evidência a 17 de 20 perguntas quando a consolidação usou `LOW`. Com `MEDIUM` e `HIGH`, o resultado foi 19 de 20 em cada caso. Nos seis ciclos por nível, `MEDIUM` custou US$ 0,042987 e `HIGH` US$ 0,046402. A amostra pequena e a ausência de recuperação de originais limitam a comparação com o uso real.

### Verificação em sombra

Com autorização para WhatsApp e Gemini, siga a [operação local](README.md). Use dois grupos de teste, ICE e outro autorizador. Para o roteiro em chinês, configure `DM_DEFAULT_LANG=zh`, `AUDIO_TRANSCRIPTION=eager` e uma janela positiva para encaminhamentos. Confirme as supressões em `wa.shadow_suppressed_send`. Como as respostas simuladas ficam fora do histórico, teste continuações de respostas reais apenas no piloto interativo autorizado.

| Cenário | Resultado esperado |
| --- | --- |
| Antes da primeira menção, Deborah comunica um prazo. ICE pergunta “DEBORAH 说什么” por texto e voz. | Localizar a fala original e distinguir autoria, referência e encaminhamento. Incluir um caso com mais de 24 horas. |
| Mencionar o bot, aguardar `memory.updated` e corrigir o prazo sem nova menção. Reiniciar após nova consolidação. | A correção recente prevalece e persiste. O lote concluído não é cobrado novamente. |
| Usar o mesmo nome de exibição para ICE e outro participante, nomes de grupo repetidos e um nome curto dentro de uma palavra. | Distinguir a conta de ICE, evitar seleção acidental e pedir uma menção no grupo se restar ambiguidade. |
| Registrar “amanhã” perto da virada de data em UTC. | A resposta e a nota usam o dia seguinte no fuso de `TIMEZONE`. |
| Consultar um fato exclusivo de A em B e no privado de outro autorizador. Fazer ICE sair de A e retornar. | Nenhum vazamento por nota, original, citação ou resposta anterior. O intervalo de ausência permanece inacessível. |
| Repetir áudio, encaminhar lote misto e perguntar sem evidência. | Reutilizar a transcrição, manter ordem e destinatário, preservar ICE em caracteres latinos e reconhecer informação insuficiente. |

### Critérios de aceite

- **Precisão** — Avaliar pelo menos 20 perguntas com gabarito, datas e fontes. Exigir 85% ou mais de respostas corretas e rastreáveis, 98% ou mais de acerto de idioma e nenhum fato inventado nos casos sem evidência. Registrar contagens e separar falhas de consolidação, seleção e interpretação.
- **Isolamento** — Nenhuma fonte indevida no contexto enviado ao Gemini ou na resposta. Incluir revogação, presença incerta e reconexão. Conferir `requests.sources` com notas e originais.
- **Desempenho** — Medir mediana e p95 da chegada até a supressão para texto, áudio novo, áudio reutilizado e lote, com e sem consolidação concorrente. `request.replied.latencyMs` começa na geração e exclui as etapas anteriores.
- **Consumo** — Comparar entrada, saída, raciocínio e custo por tarefa nos logs e em `budget.db`. Confirmar ausência de retranscrição e de ciclos sem novidades. Somente trabalhos já admitidos podem ultrapassar o saldo. Verificar recuperação após interrupção com `npm test` e executar `npm run typecheck`.

### Preparar a troca de dados

Antes de descartar conversas de teste, validar uma cópia restaurável de `budget.db`, `wa-session.db` e `.env`. O saldo consolidado em `budget.db` inclui totais antigos. Os detalhes por chamada continuam nas tabelas `budget_ledger` de `sinobridge.db`, `phase2-eval.db` e `phase4-memory-eval.db`, além de `phase2-sandbox.db` se existir. Preservar esses lançamentos separadamente e reconciliar os totais antes de autorizar qualquer descarte. Evitar duplicar valores já contabilizados.

## Fase 5 · Operação contínua

Aguardar aprovação para avaliar custo e conectividade no Google Cloud, executar sob `systemd` e configurar cópias diárias, rotação de logs, monitoramento e alertas. O aceite exige sete dias sem intervenção manual, restauração testada e custo sustentável após os créditos. Melhorias de busca dependem de lacunas demonstradas na avaliação.
