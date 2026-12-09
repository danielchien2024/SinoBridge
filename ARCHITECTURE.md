# Arquitetura do SinoBridge

> Status: **Fase 1 (núcleo offline) aprovada em `main`; Fase 2 (adaptador Gemini, prompts e validação real com áudios) concluída em `feat/phase-2-gemini` aguardando aprovação.** WhatsApp e Google Cloud seguem bloqueados até aprovação das fases seguintes.

## 1. Visão do produto e requisitos consolidados

O SinoBridge é um **intérprete conversacional bilíngue com memória contextual** (pt-BR ⇄ zh-Hans), de uso privado e pequena escala, que participa de grupos comuns do WhatsApp — incluindo grupos profissionais (com empresário, despachantes aduaneiros, advogados, contadores e responsáveis técnicos) e grupos de amigos. A intenção implícita padrão é **compreensão contextualizada** (com liberdade para combinar tradução natural, explicação e contextualização, preservando integralmente valores, prazos, condições, exigências, ressalvas e terminologia profissional, sem repetições desnecessárias).

| ID | Requisito | Categoria |
|---|---|---|
| R1 | **Autorização por presença:** qualquer grupo com ≥ 1 pessoa autorizadora ativa o serviço para todos os participantes; grupos sem autorizador não são processados e são abandonados após confirmação; saída da última autorizadora interrompe o serviço; incerteza suspende o processamento; privado de não autorizados é ignorado | Segurança / Funcional |
| R2 | Compreender **mensagens textuais e áudios**, incluindo áudios passivos não direcionados ao bot, com transcrição única reutilizável e sem retenção desnecessária de mídias | Funcional |
| R3 | **Memória persistente** com mensagens originais e transcrições como fontes primárias, deduplicação, isolamento entre conversas, recuperação após falhas e rastreabilidade (`sources`) | Funcional |
| R4 | **Experiência contextual:** menção isolada → compreensão da mensagem citada ou relevante anterior; resposta ao bot → continuidade; encaminhamentos/áudios no privado por autorizados → compreensão em `DM_DEFAULT_LANG` (`pt` padrão); tradução/transcrição integral quando pedida; instruções explícitas prevalecem | Funcional |
| R5 | Responder perguntas fundamentadas no histórico no **idioma do solicitante**, sem inventar informações nem presumir contexto indisponível | Funcional |
| R6 | **Silêncio absoluto** quando não solicitado (sem chamadas de IA para decidir gatilhos ou autorização) | Funcional / Custo |
| R7 | Recusar ligações 1:1, chamadas em grupo e videochamadas quando possível, ignorando nos demais casos | Operacional |
| R8 | **Controle preventivo e persistente de gastos** (incluindo transcrições passivas, concorrência, falhas e retries): diário US\$ 2, alerta mensal US\$ 15, limite mensal bruto US\$ 20 (mensal prevalece sobre diário) | Custo |
| R9 | Operação contínua 24/7 na nuvem (Google Cloud econômico, inclusive após os créditos promocionais); PC pessoal só para desenvolvimento/testes | Operacional |
| R10 | Simplicidade e segurança proporcional ao uso privado: sem painel web, sem cadastro/SaaS, logs sem conteúdo das mensagens por padrão, dados fora do OneDrive | Segurança / Simplicidade |

## 2. Visão geral da arquitetura

Arquitetura **hexagonal (portas e adaptadores)**. O núcleo (`domain/`, `memory/`, `budget/`, `app/`) não importa Baileys nem `@google/genai`: toda interação externa passa por `WhatsAppPort` e `LlmPort`, permitindo testes 100% offline e substituição de adaptadores sem reescrever regras de negócio.

```mermaid
flowchart LR
  WA["WhatsApp\n(grupos, privado, chamadas)"] <--> PORT["WhatsAppPort\n(Fase 3: Baileys v7)"]
  PORT -- "chamadas" --> CALL["Recusar / ignorar"]
  PORT -- "eventos de participantes / reconexão" --> AUTH["AuthService\n(presença + confirmação de saída)"]
  PORT -- "mensagens" --> ENG["SinoBridgeEngine"]
  AUTH <--> DB[("SQLite (node:sqlite)\nchats · identities · messages\nFTS5 · requests · budget_ledger")]
  ENG --> DB
  ENG -- "áudio passivo / sob demanda" --> TR["Transcriber\n(dedup em voo + uso único)"]
  ENG -- "sem gatilho" --> SIL["Silêncio (0 tokens)"]
  ENG -- "gatilho determinístico" --> ABU["Rate limit\n(sem IA)"]
  ABU --> RET["Retrieval seletivo\n(alvo + vizinhos + FTS + janela)"]
  RET --> DB
  TR --> BUD["BudgetLedger\n(reserva preventiva em SQLite)"]
  ENG --> BUD
  BUD --> LLM["LlmPort\n(Fase 2: Gemini API)"]
  ENG --> PORT
```

### Estrutura de diretórios

```
src/
  index.ts                   # exportações públicas do núcleo
  config.ts                  # leitura/validação fail-fast de env + DATA_DIR portátil
  domain/                    # código puro, sem I/O
    types.ts                 # tipos agnósticos de transporte e IA
    text.ts                  # detecção de idioma pt/zh (0 tokens), estimativa de tokens
    identity.ts              # normalização JID/LID/telefone
    authorization.ts         # regra pura de acesso por presença (autorizado/não/incerto)
    interaction.ts           # classificação determinística de gatilhos e idioma de resposta
    abuse.ts                 # controle determinístico de taxa (cooldown e teto/hora)
  memory/                    # persistência e busca (node:sqlite)
    database.ts              # WAL, PRAGMAs, transações BEGIN IMMEDIATE, migrações
    migrations.ts            # esquema versionado (PRAGMA user_version)
    search.ts                # tokenização bilíngue (Han espaçado + stem leve pt) e FTS5
    store.ts                 # repositórios isolados por chat, fila de transcrição, requests
    retrieval.ts             # montagem de contexto sob orçamento de tokens + rastreabilidade
  budget/                    # controle preventivo e persistente de consumo
    pricing.ts               # tabela de preços por modelo em micro-dólares (fail-closed)
    ledger.ts                # reserva atômica, liquidação, alerta mensal, crash recovery
  app/                       # casos de uso e portas
    ports.ts                 # interfaces WhatsAppPort, LlmPort, Clock, Logger, LlmError
    auth-service.ts          # ciclo de vida da autorização, LID↔telefone, saída confirmada
    transcriber.ts           # fila passiva + sob demanda, deduplicação em voo
    engine.ts                # orquestração de mensagens, chamadas, comandos admin, recovery
  ops/                       # observabilidade e respostas de sistema
    logger.ts                # JSON estruturado com redação de conteúdo por padrão
    replies.ts               # mensagens operacionais em pt-BR e zh-Hans
test/                        # suíte node:test 100% offline com fakes
```

## 3. Decisões arquiteturais (ADRs)

### ADR-001 — Implementação própria com reaproveitamento seletivo
- **Decisão:** núcleo próprio em TypeScript, reaproveitando apenas padrões úteis do WispBot com atribuição MIT ([docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
- **Motivo:** 58% do WispBot é painel web, sua memória descarta mensagens acima de 1000, áudios não são transcritos, o SDK Gemini está descontinuado e há autoatualização insegura.

### ADR-002 — Runtime: Node.js 26 LTS + TypeScript nativo
- **Decisão:** ESM, TypeScript executado diretamente pelo Node 26.14 (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `strict: true`), sem etapa de build; `tsc --noEmit` apenas para checagem de tipos.
- **Dependências da Fase 1:** zero dependências de runtime; apenas `typescript@7.0.2` e `@types/node@26.6.11` em `devDependencies`.

### ADR-003 — Reavaliação da integração com WhatsApp (Baileys 7 × alternativas)

Reavaliação frente aos requisitos consolidados (grupos comuns, áudios, metadados de participantes, LIDs, recusa de chamadas, baixa RAM em VM econômica):

| Alternativa | Prós | Contras | Adequação |
|---|---|---|---|
| **Baileys v7** (`baileys@7.2.x`, Node/TS) | WebSocket direto sem navegador (~80–150 MB RAM); mesmo processo do núcleo; suporte nativo a LID, `rejectCall`, `groupMetadata`, `groupLeave` e eventos de participantes; sem Docker | Não oficial (risco ToS); exige sessão em banco (não usar `useMultiFileAuthState`) e tratamento cuidadoso de LIDs e reconexões | **Preferencial (Fase 3)** |
| **Whatsmeow** (Go) | Altíssima estabilidade em produção; consumo mínimo (~30–60 MB RAM); tratamento maduro de LID e protobuf | Outra linguagem (Go não instalado); exige reescrever o núcleo ou manter ponte IPC/HTTP de dois processos | **Melhor Plano B** (viabilizado pelo `WhatsAppPort`) |
| **WAHA** (Docker; engines `GOWS`/`NOWEB`/`WEBJS`) | Hoje 100% open-source (Core inclui antigos recursos Plus); expõe `GOWS` (Whatsmeow) via HTTP/webhook | Adiciona Docker + 2º processo + camada HTTP; documentação recomenda 2 vCPU / 4 GB RAM (~200+ MB só o container), apertado para `e2-micro` de 1 GB RAM | Descartada para o MVP; alternativa secundária ao Plano B |
| **whatsapp-web.js** (Puppeteer/Chromium) | Emula navegador real | 400+ MB RAM, OOM frequente em `e2-micro` (1 GB), frágil a mudanças de DOM | **Descartada** |
| **WhatsApp Cloud API** (oficial) | Oficial | Não entra em grupos existentes (só grupos criados pela API com ≤ 8 pessoas e conta verificada) | **Incompatível** |

- **Decisão:** manter **Baileys v7** (versão fixa no `package.json`, nunca autoatualizar) isolado atrás de `WhatsAppPort`, com sessão em SQLite e `markOnlineOnConnect: false`. Se durante os testes silenciosos da Fase 3 o Baileys v7 apresentar instabilidade de sessão ou de LID, trocar apenas o adaptador para uma ponte **Whatsmeow** sem alterar o núcleo.

### ADR-004 — Autorização por presença (fail-closed)
- **Decisão:** substituir lista fixa de grupos por verificação de presença de `AUTHORIZED_NUMBERS` (telefones E.164 e/ou LIDs).
  - **Grupo com ≥ 1 autorizador confirmado** → `active` (todos os membros podem interagir).
  - **Incerteza** (metadados indisponíveis, lista vazia ou participantes com LID não resolvido sem nenhum autorizador confirmado) → `suspended` (interrompe processamento; **nunca** abandona o grupo por incerteza).
  - **Sem autorizador** (todos os participantes não-bot resolvidos e nenhum autorizador) → `pending_leave` com prazo `LEAVE_CONFIRM_DELAY_MS` (padrão 10 min); após o prazo, realiza nova consulta fresca de participantes e só chama `leaveGroup` se continuar confirmado não autorizado.
  - **Saída da última autorizadora** (`group-participants.update`) e **reconexão** reavaliam imediatamente e interrompem o serviço naquele grupo.
  - **Privado (DM):** mensagens de não autorizados são ignoradas antes de qualquer armazenamento; apenas `ADMIN_NUMBERS` (subconjunto de `AUTHORIZED_NUMBERS`) executam comandos administrativos (`/status`, `/pausar`, `/retomar`).
  - Mapeamentos `LID ↔ telefone` são persistidos na tabela `identity_links` para sobreviver a reinícios e reconexões.

### ADR-005 — Persistência e busca bilíngue (`node:sqlite` + FTS5 com Han espaçado)
- **Decisão:** SQLite embutido (`node:sqlite`, SQLite 3.54.1, modo WAL, zero binários nativos) com migrações versionadas (`PRAGMA user_version`) e deduplicação por `UNIQUE(chat_id, wa_id)`.
- **Revisão importante em relação à Fase 0:** o tokenizador `trigram` do FTS5 **não encontra termos chineses de 1 ou 2 caracteres** (como `钱`, `合同`, `发票`, `开会`). Por isso, adotamos `unicode61 remove_diacritics 2` pré-processando caracteres Han com espaços ao redor (`"合同明天签"` → `"合 同 明 天 签"`) e consultando termos chineses como frases exatas (`"合 同"`), combinados com prefixos e stemming leve em português (`fornecedor*`, `reuni*`).
- **Resultados:** busca precisa para termos chineses de **1+ caracteres** e português sem sensibilidade a acentos/plural, mantendo o texto original intacto na tabela `messages`.
- **Recuperação entre idiomas:** o `LlmPort.expandQuery` opcional gera termos equivalentes em pt e zh antes da busca FTS, retornando `sourceIds` rastreáveis. Embeddings vetoriais permanecem adiados até que testes reais na Fase 4 demonstrem lacuna efetiva de recall.
- **Armazenamento portátil:** por padrão `%LOCALAPPDATA%\SinoBridge` no Windows (fora do OneDrive) e `$XDG_DATA_HOME/sinobridge` (`~/.local/share/sinobridge`) no Linux, sobrescrevível via `DATA_DIR`.

### ADR-006 — Interação determinística e intenção padrão contextual
- **Decisão:** nenhuma chamada de IA decide gatilhos ou autorização.
  - **Grupos:** responde apenas a `@menção`, resposta a mensagem do bot (`continue`) ou comando `/` (`/t`, `/翻译`, `/transcrever`, `/e`, `/p`, `/问`…). Qualquer outra mensagem é apenas armazenada em silêncio (0 tokens interativos).
  - **Menção isolada:** intenção `explain` sobre a mensagem citada ou a mensagem relevante anterior de outro participante.
  - **Privado autorizado:** encaminhamentos, áudios e textos em idioma estrangeiro disparam `explain` no idioma `DM_DEFAULT_LANG` (padrão `pt`). Encaminhamentos nunca acionam comandos administrativos por acidente.
  - **Transcrição única e reutilizável:** áudios são transcritos uma vez (passivamente em `eager` ou sob demanda em `lazy`), com deduplicação de execuções simultâneas (`inFlight`), deduplicação por hash de conteúdo (`SHA-256` em `audio_sha256` para áudios encaminhados/repetidos) e remoção de `media_ref` após concluir. Pedidos puros de `/transcrever` reutilizam a transcrição salva com **0 tokens adicionais**.
  - **Idioma de resposta e ambiguidade:** instruções explícitas de idioma (`"responda em chinês"`, `"用葡语解释"`) prevalecem sobre a detecção automática; mensagens encaminhadas não alteram o perfil linguístico do solicitante (`participant_profiles`); menções isoladas após múltiplos remetentes recentes sinalizam `ambiguousTarget` ao modelo para resposta cuidadosa sem inventar contexto.
  - **Eficiência da expansão bilíngue:** `expandQuery` só é chamado quando o histórico do chat ultrapassa a janela recente (`HISTORY_WINDOW_MESSAGES`), evitando chamadas extras redundantes quando todas as mensagens já estão no contexto.

### ADR-007 — IA (Gemini API) e controle preventivo de gastos
- **Decisão:** preferencialmente Gemini API via `@google/genai` (Fase 2), mantendo modelo, `GEMINI_THINKING_LEVEL` e preços configuráveis (`src/ai/models.ts` + overrides em `GEMINI_PRICING_JSON`).
  - **Seleção validada na Fase 2 (modelo único):** **`gemini-4-hydrogen`** para todas as tarefas (`respond`, `transcribe`, `expand`) com **`GEMINI_THINKING_LEVEL=low`** (ver relatório detalhado em [docs/FASE2_AVALIACAO.md](docs/FASE2_AVALIACAO.md)). A avaliação empresarial `LOW` × `MEDIUM` × `HIGH` confirmou que `LOW` preserva 100% dos valores, prazos, condições, ressalvas e terminologia profissional com metade do custo/latência de `MEDIUM`/`HIGH`. O nível de raciocínio permanece ajustável via `.env` sem complexidade adicional.
  - **Robustez do adaptador:** contabiliza tokens de áudio (`promptTokensDetails`) e `thoughtsTokenCount` no custo; rejeita transcrições truncadas (`finishReason=MAX_TOKENS`) escalando `maxOutputTokens` pela duração do áudio; aplica estimativa conservadora quando `usageMetadata` vier ausente.
  - **Indexação FTS5 enriquecida:** `message_fts` indexa também `sender_name` e marcador bilíngue de áudio (`audio voz 语音`), permitindo recuperar áudios por remetente/tipo mesmo sem repetir palavras do conteúdo.
- **Controle de orçamento (`BudgetLedger`):**
  - **Fail-closed:** modelos sem preço configurado são recusados antes de chamar a API.
  - **Conclusão de tarefas iniciadas e prioridade interativa:** limites impedem o início de **novas** tarefas quando atingidos, sem interromper solicitações diretas já em andamento (`continuation: true`), aceitando pequenas ultrapassagens de conclusão. Reservas atômicas em `BEGIN IMMEDIATE` impedem rajadas concorrentes após o teto.
  - **Precedência:** limite mensal bruto (padrão **US\$ 20**) sempre prevalece sobre o limite diário (**US\$ 2**). Subteto diário para trabalho passivo (`BUDGET_PASSIVE_DAILY_SHARE`, padrão 50%) prioriza solicitações diretas sobre transcrições passivas.
  - **Alerta mensal:** disparado uma única vez por mês (`kv`) quando o gasto acumulado atinge **US\$ 15**, notificando os administradores no privado.
  - **Falhas, retries e crash recovery:** erros pré-chamada (`possiblyBilled: false`, ex.: download falhou ou HTTP 429/400) liberam a reserva (`released`); erros ambíguos (timeout) e reservas órfãs após crash (`reconcileStale`) são liquidados conservadoramente no valor reservado para nunca subcontar o consumo.

### ADR-008 — Hospedagem econômica no Google Cloud (Fase 5)
- **Decisão preliminar:** VM única **Compute Engine `e2-micro`** (2 vCPU compartilhadas, 1 GB RAM) + **30 GB `pd-standard`** em região elegível ao *Always Free* (`us-central1`, `us-east1` ou `us-west1`), rodando Linux + Node 26 via `systemd` e SQLite local com backup diário.
- **Motivo:** WhatsApp WebSocket exige conexão persistente 24/7 com estado local (Cloud Run cobraria instância mínima sempre ativa ~US\$ 15–25/mês).
- **Custo pós-créditos promocionais (US\$ 300):**
  - A VM `e2-micro` + 30 GB `pd-standard` custam **US\$ 0/mês** no *Always Free*.
  - Atenção ao **IPv4 externo**, que o GCP cobra à parte (~US\$ 3,65/mês). Na Fase 5, testaremos **IPv6-only** (tanto WhatsApp quanto Gemini API suportam IPv6 nativamente) para aproximar a infraestrutura de **US\$ 0/mês**; caso alguma dependência operacional exija IPv4, o custo teto da VM permanece ~US\$ 3,65/mês.
- Os US\$ 300 promocionais do GCP cobrem apenas infraestrutura (não a Gemini API); o consumo de IA usa os créditos do Google AI Pro (~US\$ 10/mês, saldo atual ~R\$ 65 no GDP) dentro dos tetos rígidos configurados.

## 4. Limitações conhecidas e riscos

| Risco / Limitação | Mitigação |
|---|---|
| Cliente WhatsApp não oficial (violação de ToS) | Número dedicado, baixo volume, silêncio padrão, recusa de chamadas, sem disparos em massa |
| Mudanças de protocolo ou LIDs não resolvidos | Adaptador isolado (`WhatsAppPort`), versão fixa, mapeamento persistido, suspensão em caso de incerteza |
| Áudios/mensagens anteriores à entrada do bot | `targetUnavailable` explícito para o modelo nunca inventar conteúdo ausente |
| Recall puramente lexical para sinônimos conceituais abstratos | Expansão bilíngue de termos na Fase 2; avaliação de busca semântica/embeddings só se métricas reais da Fase 4 indicarem necessidade |
| Privacidade (LGPD) em grupos privados | Avisar participantes, logs sem texto por padrão, sem retenção de arquivos de áudio após transcrição, comandos de pausa e exclusão |
| Prompt injection em mensagens de grupo | Mensagens entram como dados delimitados; o bot não executa ações externas nem expõe ferramentas |
| Imagens, vídeos e documentos | Fora do escopo do MVP (Fase 6 opcional) |
