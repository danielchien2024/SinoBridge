# Roadmap do SinoBridge

Cada fase só começa após **aprovação explícita** do responsável pelo projeto. Toda publicação no GitHub (`git push`) também exige autorização.

| Fase | Entrega | Recursos externos |
|---|---|---|
| 0 | Auditoria do WispBot e fundação | Nenhum |
| 1 | Núcleo offline (domínio, autorização, memória, busca, orçamento, engine) | Nenhum (apenas `typescript` e `@types/node`) |
| 2 | Adaptador Gemini (prompts bilíngues, transcrição, expansão de busca, CLI de teste) | Gemini API (somente após aprovação) |
| 3 | Adaptador WhatsApp (Baileys v7) em modo silencioso + gestão de presença/chamadas | Número dedicado (somente após aprovação) |
| 4 | Operação interativa em grupos e privado (compreensão contextual, tradução, histórico) | Fases 2 e 3 |
| 5 | Implantação 24/7 no Google Cloud (`e2-micro` Always Free) e operação contínua | GCP (somente após aprovação) |
| 6 | Melhorias opcionais (avaliação semântica, imagens, glossário, comando esquecer) | A definir |

---

## Fase 0 — Auditoria e fundação ✅ (aprovada)

- [x] Auditoria integral do WispBot ([docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md)) sem alterar a cópia original
- [x] Comparação de estratégias e recomendação (ADR-001)
- [x] Inventário de ferramentas instaladas
- [x] Documentação base, atribuições MIT ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)) e vínculo ao remoto `origin` (sem push)

## Fase 1 — Núcleo offline ✅ (aprovada e integrada em `main`)

- [x] Reavaliação de Baileys v7 × Whatsmeow × WAHA × whatsapp-web.js e hospedagem GCP ([ARCHITECTURE.md](ARCHITECTURE.md))
- [x] Instalação das dependências de desenvolvimento (`typescript@7.0.2`, `@types/node@26.6.11`)
- [x] `config.ts` com validação fail-fast, orçamento (US\$ 2/dia, alerta US\$ 15/mês, limite US\$ 20/mês) e `DATA_DIR` portátil (`%LOCALAPPDATA%\SinoBridge` no Windows, XDG no Linux)
- [x] Domínio puro: detecção de idioma pt/zh (incluindo frases mistas), normalização JID/LID/telefone, autorização por presença (fail-closed em incerteza), classificação determinística de interações (grupos + privado + encaminhamentos + continuidade + comandos admin) e controle determinístico de taxa
- [x] Persistência SQLite (`node:sqlite`): migrações versionadas, deduplicação `(chat_id, wa_id)`, isolamento entre chats, persistência de `LID ↔ telefone`, fila de transcrição única e rastreabilidade de fontes (`requests.sources`)
- [x] Busca lexical bilíngue FTS5 com Han espaçado (suporte a termos chineses de 1+ caracteres e português sem acentos/plural) + recuperação seletiva com orçamento de tokens e vizinhança
- [x] `BudgetLedger`: reservas preventivas atômicas, precedência mensal > diário, subteto passivo, alerta mensal único, tratamento de concorrência/falhas/retries e reconciliação após crash
- [x] `AuthService`, `Transcriber` (deduplicação em voo + reuso 0-token), `SinoBridgeEngine` (incluindo recusa/ignorar chamadas e crash recovery) e suíte automatizada 100% offline com fakes

**Critérios de aceitação da Fase 1**
- `npm run typecheck` e `npm test` passam sem acesso à rede e sem credenciais.
- Detecção de idioma ≥ 98% de acerto em ≥ 100 frases reais de pt-BR, zh-Hans e code-switching.
- 100% de silêncio em mensagens sem gatilho em grupos; 100% dos privados não autorizados ignorados sem armazenamento.
- Autorização por presença: grupos sem autorizador são suspensos/agendados para saída e só abandonados após reconfirmação; saída da última autorizadora interrompe o serviço; incerteza suspende sem abandonar.
- Deduplicação, isolamento entre conversas, busca de termos chineses curtos (1–2 caracteres) e recuperação entre idiomas validados em testes.
- Controle de orçamento impede ultrapassar US\$ 2/dia ou US\$ 20/mês (mensal prevalece), inclusive sob concorrência, transcrição passiva e retries; alerta mensal dispara uma única vez aos US\$ 15.

## Fase 2 — Adaptador Gemini ✅ (aprovada e integrada em `main`)

- [x] Instalação de `@google/genai@3.8.0` e implementação de `GeminiLlmAdapter` sobre `LlmPort` (detecção de truncamento `MAX_TOKENS`, contabilização de tokens de áudio/thinking, fallback conservador sem `usageMetadata` e `GEMINI_THINKING_LEVEL` configurável)
- [x] Prompts versionados (`2026-12-09.4`) em `src/ai/prompts.ts` reforçando a identidade de intérprete contextual objetivo para grupos profissionais (aduana/comex, jurídico, contábil, técnico) e de amigos, preservando valores, prazos, condições, exigências e ressalvas sem repetição desnecessária
- [x] Descoberta de modelos ativos e benchmark real de 6 categorias + avaliação empresarial `LOW` × `MEDIUM` × `HIGH` em `gemini-4-hydrogen` (consumo acumulado total: **US\$ 0,62 / US\$ 2,00**)
- [x] Validação ponta a ponta (`SinoBridgeEngine` + SQLite + `GeminiLlmAdapter`) com 2 áudios reais do WhatsApp (pt-BR e zh-Hans)
- [x] Relatório consolidado em [docs/FASE2_AVALIACAO.md](docs/FASE2_AVALIACAO.md) integrado em `main` (`64547b4`)

## Fase 3 — Adaptador WhatsApp em modo silencioso ✅ (aprovada e integrada em `main`)

- [x] Refinamentos pós-revisão da Fase 2: tratamento de respostas truncadas (`MAX_TOKENS` com retry + aviso localizado), coerência única `effectiveMaxOutputTokens()` entre reserva e geração, e documentação de `GEMINI_THINKING_LEVEL` por operação
- [x] Estratégia de memória contextual de longo prazo documentada (ADR-009, para validação na Fase 4)
- [x] Instalação de `baileys@7.2.0` (versão fixa) e `qrcode-terminal@0.12.0` (0 dependências transitivas)
- [x] `createSqliteAuthState` sobre `node:sqlite` (`<DATA_DIR>/wa-session.db`, isolado de `sinobridge.db`, sem `useMultiFileAuthState` nem addons nativos)
- [x] `normalize.ts` (mensagens, wrappers ephemeral/viewOnce, áudios, citações, menções, encaminhamentos, LID + `participantAlt`/`remoteJidAlt`, participantes e chamadas; zero mídias em disco e citações em mapa limitado em memória no `BaileysAdapter`)
- [x] `BaileysAdapter` + `src/main.ts` (`npm run start:shadow`): modo silencioso (`WA_SHADOW_MODE=true`), QR no terminal ou código de 8 dígitos (`WA_PAIRING_NUMBER`), reconexão exponencial com guarda contra sockets concorrentes, coleta de `LID ↔ telefone`, recusa de chamadas e testes offline completos
- [x] Ajustes pós-teste real e revisão: revogação imediata de autorização por presença (inclusive em reconexões e pedidos/transcrições em andamento, sem reativação por metadados obsoletos), remoção de cooldown/tetos horários com fila estável por chat e concorrência global limitada, agrupamento estrito de encaminhamentos no privado sem duplicação no prompt, modo sombra sem contaminar `messages`, recuperação de áudios após 503/orçamento/reinício via metadados temporários em `media_ref` + backoff (migração v3), fonte única de thinking/geração/reserva e remoção da equivalência de 9º dígito (preservando LID/PN nativo)
- [x] Ajustes finais da Fase 3 pós-revisão: eliminação de loops na fila de transcrição (`evaluated_at IS NOT NULL`, cursor monotônico por dreno e parada imediata em erro de orçamento/configuração), autorização e conectividade centralizadas nos pontos comuns (`isChatAuthorized`, `callAuthorizedLlm`, `sendAndStoreReply`, `onDisconnect`), recuperação imediata no startup de instância única (reservas, transcrições e requests interrompidos), encerramento gracioso sem novas entradas com dreno limitado por timeout e tratamento de rejeições (`Promise.allSettled`), e limpeza pontual de respostas simuladas antigas do modo sombra (migração v4)
- [x] Ajustes pós-revalidação real da Fase 3 e identidade: reativação imediata da autorização ao retorno do autorizador (mesmo com `groupMetadata` obsoleto ou evento `add` com LID puro, retomando atendimento a todos sem depender de mensagem dele), ciclo de vida `left` preservado na remoção do próprio bot sem consultar `groupMetadata` (`forbidden`), priorização do idioma oposto (`pt-BR ⇄ zh-Hans`) em traduções/compreensões de grupo sem indicação explícita, identidade visível `ICEstente` (`BOT_NAME`), preservação do nome `ICE` em caracteres latinos e configuração local dos usuários autorizados/admin
- [x] Revisão estrutural e simplificação do código pré-conclusão da Fase 3: remoção de módulos mortos/redundantes (`src/index.ts`, `src/whatsapp/media-cache.ts`), corte de 13 variáveis de ambiente de ajuste fino substituídas por constantes locais, remoção de regexes/heurísticas determinísticas que duplicavam o Gemini (`explicitResponseLang`, `isBilingual`, `ambiguousTarget`, `KEYWORD_INTENTS`), unificação do rastreador transitório em `AuthService`, dreno passivo sequencial em `Transcriber` e simplificação de `SinoBridgeEngine`, `Store` e `BaileysAdapter`
- [x] Ajustes pontuais pré-revalidação: instruções no privado em qualquer idioma preservadas para o Gemini (sem heurística por `DM_DEFAULT_LANG`), texto encaminhado isolado como tradução direta (`translate`), janela cronológica recente priorizada sobre busca lexical FTS5 (desempate BM25 por recência), supressão de menções isoladas no privado durante processamento em andamento (com ampliação contextual pós-resposta) e restrição de `expandQuery` apenas a perguntas abertas de histórico em grupos além da janela recente
- [x] O responsável confirmou a revalidação no WhatsApp real da autorização por presença, saída automática de grupos, tradução, transcrição, agrupamento de encaminhamentos e compreensão contextual. O projeto mantém o Baileys v7.
- [x] Refinamento final de identidade coberto por testes offline. Ao explicar a ICE uma mensagem dirigida a ele, o Gemini recebe o nome conhecido do solicitante e a orientação de falar diretamente com ele. Referências naturais a ICE em textos, áudios e encaminhamentos preservam a grafia do nome e só identificam o interlocutor quando há evidência na conversa.

**Critérios de aceitação da Fase 3**
- `npm run typecheck` e `npm test` passam 100% offline cobrindo `auth-store`, `normalize`, `BaileysAdapter`, autorização, transcrição, orçamento e motor de interação.
- Em teste real com a conta dedicada (`WA_SHADOW_MODE=true`): 0 mensagens enviadas indevidamente, 0 duplicatas, sessão restaurada após reinício sem novo pareamento, áudios transcritos uma vez com `media_ref=null`.
- Grupo sem autorizador não armazena mensagens, entra em fluxo de saída confirmada, reativa imediatamente se o autorizador retornar e permanece em `left` após a saída do bot; incerteza de LID suspende sem sair.
- Ligações 1:1, em grupo e de vídeo recusadas/ignoradas sem travar o processo.
- Decisão explícita de manter Baileys v7 ou acionar Plano B (Whatsmeow) com base na estabilidade observada no teste real.

## Fase 4 — Experiência interativa e memória contextual (proposta para aprovação)

**Objetivo.** Responder com naturalidade em grupos e no privado de ICE, recuperar decisões antigas com suas revisões e manter o tempo de resposta e o gasto proporcionais ao pedido. A Fase 3 já entrega a maior parte da experiência em modo sombra. O desenvolvimento proposto começa pela medição desse comportamento.

1. **Estabelecer a referência.** Preparar pelo menos 20 perguntas com gabarito e IDs das mensagens que sustentam cada resposta. Incluir decisões substituídas fora da janela recente, prazos concorrentes de dois lotes, busca pt-BR ⇄ zh-Hans, termos chineses curtos, encaminhamentos e perguntas sem resposta. Reproduzir cada pedido apenas com o histórico disponível naquele instante. Usar conversas sintéticas para os testes offline. Verificar separadamente se a fonte certa entrou no contexto e se a resposta do Gemini foi fiel a ela.
2. **Corrigir a recuperação onde ela falha.** Começar pelo caso da revisão que cita uma proposta antiga. Comparar a busca atual com a inclusão limitada de citações descrita na ADR-009. Reaproveitar o Gemini em `LOW` para interpretar o material selecionado e conservar a expansão bilíngue nos pedidos que já a utilizam. Se as metas forem atingidas, a entrega de memória termina aqui. [ADR-009](ARCHITECTURE.md#adr-009--memória-de-longo-prazo-na-fase-4-proposta-para-aprovação)
3. **Validar a experiência interativa.** Após aprovação, usar o modo sombra como referência e combinar uma janela de piloto para respostas reais. `WA_SHADOW_MODE` vale para toda a instância. No privado, verificar tradução direta de texto, explicação breve de áudio, lote misto em ordem, pedido independente durante o lote e reformulação após uma dúvida. Testar também a menção isolada durante o processamento e após a resposta, além da prioridade de instruções explícitas. Nos grupos, verificar silêncio sem gatilho, prioridade da citação, continuidade, idioma solicitado e distinção entre ICE como interlocutor, pessoa citada e remetente de um encaminhamento. A transcrição salva deve continuar reutilizável. O modo sombra permite encerrar o piloto preservando a sessão.

**Critérios para encerrar a fase**

- Pelo menos 85% de respostas corretas e rastreáveis no conjunto de histórico (17 de 20 se houver 20 perguntas). Conferir valores, condições, prazo vigente e autoria nas mensagens do gabarito. `requests.sources` registra as fontes enviadas e permite verificar a seleção. A revisão da resposta verifica se elas realmente sustentam a conclusão.
- Nenhum fato inventado nos casos sem evidência, nenhuma fonte de outro chat e nenhuma atribuição indevida de autoria nos encaminhamentos avaliados. Pelo menos 98% de acerto no idioma entre as respostas avaliadas, com a contagem absoluta registrada.
- Comparar antes e depois nos mesmos pedidos e modelo. Registrar chamadas, tokens de entrada e saída, custo por pedido e latência de ponta a ponta (mediana e p95). Distinguir texto, áudio novo, áudio já transcrito e lote, incluindo a espera do agrupamento. Usar os fakes para validar seleção e contagens. Medir tempo e consumo do Gemini no piloto autorizado, sob o `BudgetLedger`.
- Manter uma geração no caminho habitual de resposta, zero retranscrições de áudio já concluído e zero resposta duplicada em lotes. Adotar o ajuste se recuperar as fontes ausentes e preservar os casos já corretos. Uma piora repetível de custo ou latência deve ser explicitada com o ganho de precisão antes de adotar a variante.

## Fase 5 — Operação contínua no Google Cloud (aguardando aprovação)

- Provisionamento econômico em GCP (`e2-micro` Always Free + 30 GB `pd-standard`, validação de conectividade IPv6-only × IPv4)
- Execução via `systemd`, backup diário do SQLite, rotação de logs, monitoramento de saúde e alerta ao dono
- Comandos administrativos adicionais (ex.: retenção/exclusão de período)

**Critérios de aceitação:** 7 dias contínuos na nuvem sem intervenção manual; backup restaurável testado; custo de infraestrutura validado dentro do planejado para o período pós-créditos.

## Fase 6 — Melhorias opcionais

- Busca semântica/embeddings (somente se métricas da Fase 4 mostrarem necessidade real)
- Compreensão de imagens/documentos sob demanda
- Glossário contextual por grupo (nomes próprios, termos de trabalho/amigos)
