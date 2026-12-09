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

## Fase 1 — Núcleo offline ✅ (implementada, aguardando aprovação)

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

## Fase 2 — Adaptador Gemini ✅ (validada em `feat/phase-2-gemini`, aguardando aprovação)

- [x] Instalação de `@google/genai@3.8.0` e implementação de `GeminiLlmAdapter` sobre `LlmPort` (detecção de truncamento `MAX_TOKENS`, contabilização de tokens de áudio/thinking, fallback conservador sem `usageMetadata` e `GEMINI_THINKING_LEVEL` configurável)
- [x] Prompts versionados (`2026-12-09.4`) em `src/ai/prompts.ts` reforçando a identidade de intérprete contextual objetivo para grupos profissionais (aduana/comex, jurídico, contábil, técnico) e de amigos, preservando valores, prazos, condições, exigências e ressalvas sem repetição desnecessária
- [x] Descoberta de modelos ativos e benchmark real de 6 categorias (`gemini-2.5-flash-lite` [404 aposentado], `gemini-3.1-flash-lite`, `gemini-3.5-flash-lite`, `gemini-3.5-flash`, `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-neon`) + avaliação empresarial comparando `LOW` × `MEDIUM` × `HIGH` em `gemini-4-hydrogen` (consumo acumulado total: **US\$ 0,62 / US\$ 2,00**)
- [x] Validação ponta a ponta (`SinoBridgeEngine` + SQLite + `GeminiLlmAdapter`) com 2 áudios reais do WhatsApp (pt-BR e zh-Hans): ingestão silenciosa, transcrição passiva única, reuso 0-token (`/transcrever` e SHA-256 no privado), proteção do perfil em encaminhamentos e recuperação bilíngue fora da janela recente
- [x] Relatório técnico consolidado em [docs/FASE2_AVALIACAO.md](docs/FASE2_AVALIACAO.md) e CLIs locais `npm run eval`, `npm run eval:models` e `npm run try`

**Critérios de aceitação da Fase 2**
- [x] Avaliações semânticas reais (cenários cotidianos + 7 cenários empresariais: despachante, advogado, contador, engenheiro, síntese conflitante e subtexto diplomático) revisadas qualitativamente.
- [x] Transcrição fiel e interpretação contextualizada nos áudios reais pt-BR e zh-Hans; reuso via `/transcrever` e encaminhamento idêntico gasta 0 tokens de transcrição.
- [x] Expansão de consulta recupera mensagens e áudios em chinês a partir de perguntas em português e vice-versa (5/5 + E2E).
- [x] Decisão fundamentada de modelo único (`gemini-4-hydrogen`, `thinkingLevel=LOW`) dentro do orçamento acumulado (US\$ 0,62 / US\$ 2,00); nenhuma chave em logs ou Git.

## Fase 3 — Adaptador WhatsApp em modo silencioso (aguardando aprovação)

- Instalação de `baileys` (versão fixa) e implementação de `BaileysAdapter` sobre `WhatsAppPort`
- Estado de autenticação do Baileys salvo em SQLite (sem `useMultiFileAuthState`) e pareamento por código/QR
- Normalização de mensagens (texto, áudio, citações, menções, encaminhamentos), captura de eventos `group-participants.update`, mapeamento `LID ↔ telefone`, reconexão exponencial e `rejectCall`
- Flag de modo sombra (`SHADOW_MODE=true`): acompanha grupos autorizados, transcreve áudios passivos e valida autorização/chamadas sem enviar respostas em grupos

**Critérios de aceitação**
- 48 h conectado em grupo de teste: 0 mensagens enviadas indevidamente, 0 duplicatas, sessão restaurada após reinício sem novo pareamento.
- Grupo sem autorizador não armazena mensagens e é abandonado após confirmação; grupo com incerteza de LID é suspenso sem saída indevida.
- Ligações 1:1, em grupo e de vídeo recusadas/ignoradas sem travar o processo.
- Decisão explícita de seguir com Baileys v7 ou acionar Plano B (Whatsmeow) com base em estabilidade medida.

## Fase 4 — Experiência completa em grupos e privado (aguardando aprovação)

- Ativação das respostas interativas em grupos autorizados e encaminhamentos no privado
- Ajuste fino de prompts, formato adaptativo de resposta, citações de autor/data e limites de abuso
- Avaliação empírica da recuperação de contexto (decisão baseada em dados sobre necessidade ou não de busca semântica/embeddings)

**Critérios de aceitação**
- Menção isolada explica contextualmente a mensagem citada ou anterior; continuidade por resposta ao bot mantém contexto anterior.
- Encaminhamentos e áudios no privado por autorizados respondidos em pt-BR por padrão.
- Em ≥ 20 perguntas com histórico conhecido (incluindo buscas entre idiomas e termos chineses curtos), ≥ 85% corretas e rastreáveis; 0 alucinações quando o contexto não existe.
- Idioma da resposta corresponde ao solicitante (ou instrução explícita) em ≥ 98% dos casos.

## Fase 5 — Operação contínua no Google Cloud (aguardando aprovação)

- Provisionamento econômico em GCP (`e2-micro` Always Free + 30 GB `pd-standard`, validação de conectividade IPv6-only × IPv4)
- Execução via `systemd`, backup diário do SQLite, rotação de logs, monitoramento de saúde e alerta ao dono
- Comandos administrativos adicionais (ex.: retenção/exclusão de período)

**Critérios de aceitação:** 7 dias contínuos na nuvem sem intervenção manual; backup restaurável testado; custo de infraestrutura validado dentro do planejado para o período pós-créditos.

## Fase 6 — Melhorias opcionais

- Busca semântica/embeddings (somente se métricas da Fase 4 mostrarem necessidade real)
- Compreensão de imagens/documentos sob demanda
- Glossário contextual por grupo (nomes próprios, termos de trabalho/amigos)
