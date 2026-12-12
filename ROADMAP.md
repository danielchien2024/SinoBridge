# Validação conjunta das Fases 4 e 5

A revisão estrutural da Fase 4 está aprovada. A Fase 5 prepara hospedagem contínua no Google Cloud. O aceite das duas fases depende de validação real conjunta. Provisionamento com risco de cobrança, descarte de dados, envio a clientes e merge exigem aprovação.

## Experiência e memória

A revalidação real em sombra confirmou recuperação privada entre grupos, persistência após reinício, precedência de correções recentes, transcrição e ausência de consultas repetidas a grupos indisponíveis. A validação final deve incluir os ajustes de identidade, nome de grupo e data local.

O ensaio sintético de memória fundamenta a escolha de `MEDIUM`. Usando apenas as notas, o leitor em `LOW` respondeu corretamente e com evidência a 17 de 20 perguntas quando a consolidação usou `LOW`. Com `MEDIUM` e `HIGH`, o resultado foi 19 de 20 em cada caso. Nos seis ciclos por nível, `MEDIUM` custou US$ 0,042987 e `HIGH` US$ 0,046402. A amostra pequena e a ausência de recuperação de originais limitam a comparação com o uso real.

### Verificação em sombra

Com autorização para WhatsApp e Gemini, use a [operação local](README.md) em sombra para conferir o conteúdo das respostas em ambiente controlado. Depois de interromper o processo local, repita os fluxos na VM em sombra com logs sem conteúdo. Use dois grupos de teste, ICE e outro autorizador. Para o roteiro em chinês, configure `DM_DEFAULT_LANG=zh`, `AUDIO_TRANSCRIPTION=eager` e uma janela positiva para encaminhamentos. Confirme as supressões em `wa.shadow_suppressed_send`. Como as respostas simuladas ficam fora do histórico, teste continuações de respostas reais apenas no piloto interativo autorizado.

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

## Hospedagem e operação contínua

Use o [procedimento de implantação, monitoramento e recuperação](deploy/README.md). Registre o commit, região e período, com dados agregados e sem segredos.

1. **Antes da conexão**, confirmar o saldo das franquias na conta, a ausência de IPv4 público e de NAT, o acesso por IAP e a conectividade IPv6 da VM. Validar a versão com `npm test` e `npm run typecheck`. Conferir os totais financeiros, a sessão e a separação dos históricos antigos. Nenhuma limpeza faz parte deste ensaio.
2. **Transferência em sombra** — Encerrar a instância local. Confirmar reconexão sem novo pareamento, recebimento de texto e áudio real, download pelo host de mídia atribuído, Gemini, supressão de envios, isolamento e continuidade das notas. Verificar a ausência de conteúdo, códigos de pareamento e chaves no journal.
3. **Recuperação controlada** — Sem pedidos em curso, testar interrupção do processo principal, reinício automático e reinicialização da VM. Verificar a reavaliação de grupos e o saldo. Com um sinal de saúde já registrado após a criação do alerta, interromper o serviço pelo período do alerta e conferir abertura e resolução do incidente. Ensaiar troca e reversão de uma versão compatível.
4. **Backup** — Confirmar um objeto remoto, baixar e verificar em diretório isolado. Comparar sessão, dados esperados e totais financeiros com o momento da cópia. Não ligar uma segunda instância do WhatsApp. Verificar o ciclo de vida de sete dias e a rotação dos logs.
5. **Estabilidade** — Após os ensaios, observar sete dias consecutivos sem intervenção. Conferir disponibilidade, reinícios, falhas, latência, uso de RAM e disco, backups diários e tráfego. Examinar os custos por SKU, separando franquias e créditos promocionais. Projetar o mês completo, incluindo tráfego externo e retenção de objetos.

A aprovação final requer os critérios de memória e isolamento, sete dias de operação, restauração demonstrada e custo sustentável após os créditos. A liberação de atendimento real é uma decisão posterior.
