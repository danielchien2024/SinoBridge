# Arquitetura do SinoBridge

> **As Fases 0 a 3 estão aprovadas e integradas à `main`.** A Fase 3 inclui a revalidação do Baileys v7 no WhatsApp real e o refinamento de identidade contextual. A implementação da Fase 4 aguarda aprovação do planejamento. O uso do Google Cloud depende da aprovação da Fase 5.

## 1. Visão do produto e requisitos consolidados

O **SinoBridge** (cujo nome visível do assistente no WhatsApp é **`ICEstente`**, via `BOT_NAME`) é um **intérprete conversacional bilíngue com memória contextual** (pt-BR ⇄ zh-Hans), de uso privado e pequena escala, que participa de grupos comuns do WhatsApp — incluindo grupos profissionais (com empresário, despachantes aduaneiros, advogados, contadores e responsáveis técnicos) e grupos de amigos. A intenção implícita padrão é **compreensão contextualizada** (com liberdade para combinar tradução natural, explicação e contextualização, preservando integralmente valores, prazos, condições, exigências, ressalvas e terminologia profissional, sem repetições desnecessárias).

Na proposta da Fase 4, o ICEstente também atua como assistente pessoal de ICE. Cada conversa mantém uma memória própria. No privado de ICE, o assistente pode consultar fontes pertinentes de grupos autorizados dos quais ele participa. As respostas públicas permanecem restritas ao grupo de destino.

### Identidade operacional e papéis (identificadores reais apenas em `.env` local)
- **Assistente:** projeto `SinoBridge`; nome visível no WhatsApp: **`ICEstente`** (`BOT_NAME=ICEstente`), preservando o nome próprio **`ICE`** em caracteres latinos nas traduções, transcrições e explicações sempre que identificado.
- **Cliente principal (`ICE`):** usuário autorizado, falante nativo de chinês, com **chinês simplificado (`zh-Hans`)** como idioma preferencial no privado (`DM_DEFAULT_LANG=zh`).
- **Administrador (`Daniel`):** usuário autorizado e administrador (`ADMIN_NUMBERS`), destinado à administração (`/status`, `/pausar`, `/retomar`) e aos testes, sem necessidade de memória pessoal consolidada.

| ID | Requisito | Categoria |
|---|---|---|
| R1 | **Autorização por presença:** qualquer grupo com ≥ 1 pessoa autorizadora ativa o serviço para todos os participantes; grupos sem autorizador não são processados e são abandonados após confirmação; saída da última autorizadora interrompe o serviço; incerteza suspende o processamento; privado de não autorizados é ignorado | Segurança / Funcional |
| R2 | Compreender **mensagens textuais e áudios**, incluindo áudios passivos não direcionados ao bot, com transcrição única reutilizável e sem retenção desnecessária de mídias | Funcional |
| R3 | **Memória persistente** com originais e transcrições como fontes primárias, deduplicação, recuperação após falhas e rastreabilidade (`sources`). Na Fase 4 proposta, notas por escopo e consulta entre grupos apenas no privado de ICE, conforme a ADR-009. | Funcional |
| R4 | **Experiência contextual:** menção isolada → compreensão da mensagem citada ou relevante anterior; resposta ao bot → continuidade; encaminhamentos/áudios no privado por autorizados → compreensão em `DM_DEFAULT_LANG` (`pt` padrão); tradução/transcrição integral quando pedida; instruções explícitas prevalecem | Funcional |
| R5 | Responder perguntas fundamentadas no histórico no **idioma do solicitante**, sem inventar informações nem presumir contexto indisponível | Funcional |
| R6 | **Silêncio absoluto** quando não solicitado (sem chamadas de IA para decidir gatilhos ou autorização) | Funcional / Custo |
| R7 | Recusar ligações 1:1, chamadas em grupo e videochamadas quando possível, ignorando nos demais casos | Operacional |
| R8 | Na Fase 4, limite mensal único de US$ 10 para admissão, com reserva preventiva persistente e conclusão de trabalhos já admitidos. O regime em execução na Fase 3 está registrado na ADR-007. | Custo |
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
  ENG -- "encaminhamentos em lote (DM)" --> BAT["Batching temporal\n(debounce por chat)"]
  ENG -- "gatilho determinístico" --> RET["Retrieval seletivo\n(alvo + vizinhos + FTS + janela)"]
  BAT --> RET
  RET --> DB
  TR --> BUD["BudgetLedger\n(reserva preventiva em SQLite)"]
  ENG --> BUD
  BUD --> LLM["LlmPort\n(Fase 2: Gemini API)"]
  ENG --> PORT
```

### Estrutura de diretórios

```
src/
  config.ts                  # leitura/validação fail-fast de env + DATA_DIR portátil
  domain/                    # código puro, sem I/O
    types.ts                 # tipos agnósticos de transporte e IA
    text.ts                  # detecção de idioma pt/zh (0 tokens), estimativa de tokens
    identity.ts              # normalização JID/LID/telefone
    authorization.ts         # regra pura de acesso por presença (autorizado/não/incerto)
    interaction.ts           # gatilhos determinísticos e idioma padrão (linguagem natural no Gemini)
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
    transcriber.ts           # fila passiva sequencial + sob demanda, deduplicação em voo
    engine.ts                # orquestração de mensagens, chamadas, comandos admin, recovery
  ops/                       # observabilidade, .env nativo e respostas de sistema
    env.ts                   # carga nativa de .env via process.loadEnvFile
    logger.ts                # JSON estruturado com redação de conteúdo por padrão
    replies.ts               # mensagens operacionais em pt-BR e zh-Hans
  ai/                        # adaptador Gemini (@google/genai)
    models.ts                # catálogo de preços e thinkingConfig por geração
    prompts.ts               # prompts bilíngues versionados (intérprete contextual)
    gemini.ts                # GeminiLlmAdapter implementando LlmPort
  whatsapp/                  # adaptador WhatsApp (Baileys v7.2.0)
    auth-store.ts            # sessão + chaves Signal em node:sqlite (wa-session.db)
    normalize.ts             # normalização pura de mensagens, LIDs, participantes e chamadas
    baileys-adapter.ts       # ciclo de vida, reconexão exponencial, QR/código, citações e modo sombra
  main.ts                    # composição e inicialização (npm start / npm run start:shadow)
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

- **Decisão:** manter **Baileys v7** (`baileys@7.2.0`, versão fixa, nunca autoatualizar) + `qrcode-terminal@0.12.0` (0 dependências transitivas) isolados atrás de `WhatsAppPort`:
  - **Sessão isolada em `node:sqlite` (`<DATA_DIR>/wa-session.db`):** substitui `useMultiFileAuthState` sem exigir binários nativos (`better-sqlite3`), evita contenção de escrita com `sinobridge.db` e separa chaves criptográficas Signal dos backups de memória.
  - **Zero arquivos de mídia em disco com recuperação pós-reinício:** apenas o ponteiro mínimo de download do WhatsApp (`key` + metadados `audioMessage`, ~400 bytes, nunca os bytes do áudio) é persistido temporariamente em `messages.media_ref` enquanto a transcrição está pendente (incluindo retries de 503, adiamentos por orçamento e reinícios), sendo removido (`NULL`) assim que conclui ou falha terminalmente. Um mapa limitado em memória (100 itens) dentro de `BaileysAdapter` retém apenas o necessário para citações quando o envio está habilitado.
  - **Modo silencioso/sombra (`WA_SHADOW_MODE=true` por padrão na Fase 3):** executa todo o ciclo real (conexão, autorização por presença, mapeamento LID↔telefone, transcrição passiva, recusa de chamadas e avaliação das respostas Gemini em log), suprimindo envios ao WhatsApp sem gravar respostas simuladas na tabela `messages` (evitando contaminação do histórico e colisões de `wa_id` após reinícios). A migração aditiva v4 realiza limpeza pontual de eventuais respostas artificiais antigas (`is_bot = 1` e `wa_id` com prefixo `shadow_`), desvinculando `requests.response_message_id` e preservando mensagens reais, `requests` e `budget_ledger`.
  - Se durante o teste real da Fase 3 o Baileys v7 apresentar instabilidade de sessão ou LID, troca-se apenas `src/whatsapp/` para uma ponte **Whatsmeow** sem tocar o núcleo.

### ADR-004 — Autorização por presença (fail-closed)
- **Decisão:** substituir lista fixa de grupos por verificação de presença de `AUTHORIZED_NUMBERS` (telefones E.164 e/ou LIDs).
  - **Grupo com ≥ 1 autorizador confirmado** → `active` (todos os membros podem interagir).
  - **Incerteza** (metadados indisponíveis, lista vazia ou participantes com LID não resolvido sem nenhum autorizador confirmado) → `suspended` (interrompe processamento; **nunca** abandona o grupo por incerteza).
  - **Sem autorizador** (todos os participantes não-bot resolvidos e nenhum autorizador) → `pending_leave` com prazo `LEAVE_CONFIRM_DELAY_MS` (padrão 10 min); após o prazo, realiza nova consulta fresca de participantes e só chama `leaveGroup` se continuar confirmado não autorizado.
  - **Ciclo de vida de saída, reingresso, saída do próprio bot e verificação centralizada:** eventos `group-participants.update` de mudança de membros (`remove`, `add`, `modify`) são serializados por grupo em `AuthService` (`promote`/`demote` são ignorados) e enriquecidos via `signalRepository.lidMapping` quando chegam apenas com LID.
    - Um rastreador transitório unificado por grupo (`transient`, TTL de 60s) registra mudanças recentes `remove` e `add` para compensar `groupMetadata` obsoleto:
      - Em `remove` de participante: os identificadores removidos são filtrados por 60s (sobrepondo eventual `add` anterior) e `evaluated_at` é invalidado sincronamente — garantindo revogação imediata mesmo com `groupMetadata` obsoleto.
      - Em `add` de participante: os recém-adicionados entram como `add` por 60s (limpo em `remove`, `onDisconnect`, `onReconnect` e ignorado na confirmação final de `processPendingLeaves`), **reativando imediatamente** a autorização a todos os participantes quando um autorizador retorna (sem depender de mensagem dele) e retomando transcrições pendentes.
    - Em remoção/saída do **próprio bot** (após `auth.group_left` ou remoção por admin) ou eventos `remove`/`modify` em grupo já `left`: o estado `left` é mantido/registrado diretamente **sem consultar `groupMetadata`** (evitando erro `forbidden` e regressão indevida para `suspended`).
    - Em desconexões (`onDisconnect`), startup (`recover`) e reconexões (`onReconnect`), todos os grupos `active` têm `evaluated_at` invalidado sincronamente (com guarda geracional impedindo que metadados em voo de antes da desconexão reativem o grupo). A checagem de autorização e conectividade (`AuthService.isChatAuthorized`) é centralizada nos pontos comuns: entrada de processamento, fronteira de chamadas ao Gemini (`callAuthorizedLlm` para `expandQuery`, `respond` e retries, além de `Transcriber`) e fronteira de envio (`sendAndStoreReply` para respostas, avisos de orçamento e erros). O prazo `LEAVE_CONFIRM_DELAY_MS` (10 min) rege exclusivamente `leaveGroup`.
  - **Privado (DM) e concorrência estável:** privados não autorizados são ignorados sem armazenamento; apenas `ADMIN_NUMBERS` executam `/status`, `/pausar`, `/retomar`. Sem cooldown/tetos horários artificiais: `SinoBridgeEngine` serializa pedidos por conversa (`chatChains`) com concorrência global limitada a 3 chamadas simultâneas (sem descartes).
  - **Identidade LID ↔ telefone:** mapeamentos `LID ↔ telefone` são aprendidos de eventos Baileys e do store local `signalRepository.lidMapping` (sem chamadas extras de rede) e persistidos em `identity_links`. A correspondência de `AUTHORIZED_NUMBERS` é sempre exata (sem equivalência automática de 9º dígito: números brasileiros devem ser cadastrados no formato reconhecido pelo WhatsApp e/ou por `@lid`).

### ADR-005 — Persistência e busca bilíngue (`node:sqlite` + FTS5 com Han espaçado)
- **Decisão:** SQLite embutido (`node:sqlite`, SQLite 3.54.1, modo WAL, zero binários nativos) com migrações versionadas (`PRAGMA user_version`) e deduplicação por `UNIQUE(chat_id, wa_id)`.
- **Revisão importante em relação à Fase 0:** o tokenizador `trigram` do FTS5 **não encontra termos chineses de 1 ou 2 caracteres** (como `钱`, `合同`, `发票`, `开会`). Por isso, adotamos `unicode61 remove_diacritics 2` pré-processando caracteres Han com espaços ao redor (`"合同明天签"` → `"合 同 明 天 签"`) e consultando termos chineses como frases exatas (`"合 同"`), combinados com prefixos e stemming leve em português (`fornecedor*`, `reuni*`).
- **Resultados:** busca precisa para termos chineses de **1+ caracteres** e português sem sensibilidade a acentos/plural, mantendo o texto original intacto na tabela `messages`.
- **Recuperação seletiva e entre idiomas:** `retrieveContext` prioriza alvo + vizinhos + fontes anteriores + **janela cronológica recente** (mais recentes primeiro) antes de preencher o orçamento restante com busca lexical FTS5 (desempate BM25 por `ts DESC`), evitando que mensagens antigas ou decisões já substituídas expulsem o estado vigente. O `LlmPort.expandQuery` opcional gera termos equivalentes em pt e zh apenas em perguntas abertas de histórico em grupos (sem alvo explícito e fora de follow-up imediato de resposta do bot) quando o histórico ultrapassa `HISTORY_WINDOW_MESSAGES`. Embeddings vetoriais permanecem adiados até que testes reais na Fase 4 demonstrem lacuna efetiva de recall.
- **Armazenamento portátil:** por padrão `%LOCALAPPDATA%\SinoBridge` no Windows (fora do OneDrive) e `$XDG_DATA_HOME/sinobridge` (`~/.local/share/sinobridge`) no Linux, sobrescrevível via `DATA_DIR`.

### ADR-006 — Interação determinística e intenção padrão contextual
- **Decisão:** nenhuma chamada de IA decide gatilhos ou autorização.
  - **Grupos:** responde apenas a `@menção`, resposta a mensagem do bot (`continue`) ou comando `/` (`/t`, `/翻译`, `/transcrever`, `/e`, `/p`, `/问`…). Qualquer outra mensagem é apenas armazenada em silêncio (0 tokens interativos).
  - **Menção isolada:** intenção `explain` sobre a mensagem citada ou a mensagem relevante anterior de outro participante.
  - **Privado autorizado, encaminhamentos e menções isoladas:** texto encaminhado isoladamente dispara `translate` (tradução direta para o idioma oposto `pt-BR ⇄ zh-Hans`); áudio encaminhado isoladamente e rajadas de múltiplos encaminhamentos disparam `explain` em `DM_DEFAULT_LANG` (padrão `pt`; `zh` no setup local do cliente). Apenas mensagens encaminhadas (`isForwarded`) no mesmo privado entram no debounce (`FORWARD_BATCH_WINDOW_MS`, padrão 2,5s; teto de 10 itens / 12s) para gerar uma única chamada ao Gemini (`<TARGET_MESSAGES>`), sem duplicar os alvos dentro de `<CONVERSATION_CONTEXT>`. Mensagens não encaminhadas em qualquer idioma chegam como `ask` preservando `<USER_INSTRUCTION>` (o Gemini distingue instruções explícitas de textos colados de terceiros sem heurística por idioma); se chegarem durante um lote pendente, disparam o flush do lote à sua frente e executam em ordem. Menções isoladas (`@ICEstente` sem texto/citação) no privado enquanto há lote pendente ou requisição em voo disparam o flush imediato do lote (se houver) e são suprimidas sem gerar resposta redundante; após a resposta, são atendidas com as fontes da resposta anterior para explicação contextual mais ampla.
  - **Transcrição única, reutilizável e resiliente:** áudios são transcritos uma vez (passivamente em dreno sequencial `eager` ou sob demanda em `lazy`), com deduplicação em voo (`inFlight`), deduplicação por hash `SHA-256` (`audio_sha256`), retry com backoff persistido (`transcript_next_retry_at`, migração v3: 30s / 90s / 180s) e metadados mínimos de download persistidos temporariamente em `media_ref` até a conclusão ou falha terminal (recuperando após 503, adiamento por orçamento e reinícios). A seleção passiva (`claimNextTranscript`) exige grupos com autorização fresca (`evaluated_at IS NOT NULL`) e avança um cursor monotônico (`m.id > afterId`), interrompendo o dreno imediatamente em pausas, desconexões, tetos de orçamento ou erro de configuração — eliminando loops de re-seleção. Pedidos puros de `/transcrever` reutilizam a transcrição salva com **0 tokens adicionais**.
  - **Idioma de resposta e linguagem natural no Gemini:** o núcleo determinístico (`interaction.ts`) decide apenas gatilhos e um idioma padrão (`default_response_lang`): nos grupos, em pedidos de tradução ou compreensão (`translate` | `explain`), usa o **idioma oposto ao conteúdo alvo** (`pt-BR ⇄ zh-Hans`); em perguntas (`ask` / `continue`), usa o idioma da instrução ou o idioma predominante do solicitante (`participant_profiles`); no privado, usa `DM_DEFAULT_LANG`. Diretivas em linguagem natural (ex.: `"@ICEstente traduza pro ICE"`, `"responda em chinês"`, `"用葡语解释"`), conteúdo bilíngue/ambíguo e dúvidas naturais são interpretados diretamente pelo Gemini a partir de `<USER_INSTRUCTION>` e `<CONVERSATION_CONTEXT>`, sem classificadores ou regexes determinísticos redundantes. Mensagens encaminhadas não alteram `participant_profiles` nem devem atribuir ao remetente do encaminhamento a autoria do conteúdo original sem evidência.
  - O campo `requester` leva ao Gemini o nome informado pelo WhatsApp. Se o evento omitir o nome, o motor reutiliza o `display_name` de `participant_profiles` ou o nome do mesmo remetente nas mensagens já selecionadas. Nos encaminhamentos, a mensagem indica quem a repassou. O Gemini interpreta pelo conteúdo quem falou, a quem o recado se dirigia e se ICE foi apenas citado. Quando ICE pede a explicação de um recado dirigido a ele, a resposta usa a segunda pessoa. Uma referência a ICE no texto ou na fala dispensa @menção e, por si só, não aciona o bot no grupo.
  - **Comportamentos entregues em modo sombra para validação interativa na Fase 4**
    - **Privado (DM):** texto encaminhado isoladamente → tradução direta; áudio encaminhado isoladamente → explicação breve e direta no idioma preferencial do usuário (com transcrição integral sob demanda); múltiplos textos/áudios encaminhados simultaneamente → compreensão integrada; menção isolada durante processamento em andamento → suprimir redundância; menção isolada após a resposta → compreensão contextual mais ampla; instruções explícitas em linguagem natural (pt/zh) prevalecem sempre. Priorizar baixa latência aproveitando o agrupamento natural dos encaminhamentos sem esperas artificiais e preservando solicitações independentes.
    - **Grupos:** manter silêncio absoluto padrão; menções isoladas compreendem o conjunto relevante de mensagens recentes do contexto do grupo, com prioridade máxima a citações explícitas.
    - **Dúvidas naturais e reformulação didática (pt/zh):** manifestações naturais de dúvida ou dificuldade de compreensão (sem comandos ou citações) são interpretadas diretamente pelo Gemini sobre o `<CONVERSATION_CONTEXT>` — abrangendo mensagens recentes, encaminhamentos, transcrições de áudios e respostas anteriores do assistente (com recuperação automática das fontes da resposta anterior imediatamente precedente quando não citada). Quando uma explicação anterior não tiver sido suficiente, o assistente reformula de forma mais simples e esclarecedora em vez de repetir a resposta, sem ampliar o classificador determinístico nem adicionar chamadas extras à IA.
  - **Eficiência e baixa latência na expansão bilíngue:** `expandQuery` só roda em perguntas abertas de histórico em grupos (`chatType='group'`, `intent='ask'`, sem alvo explícito, fora de follow-up recente do bot e com termos pesquisáveis) quando o histórico ultrapassa `HISTORY_WINDOW_MESSAGES` — eliminando chamadas extras ao Gemini em encaminhamentos, áudios, menções isoladas, citações, continuidade, dúvidas imediatas e privado.

### ADR-007 — IA (Gemini API) e controle preventivo de gastos
- **Decisão:** preferencialmente Gemini API via `@google/genai` (Fase 2), mantendo modelo, `GEMINI_THINKING_LEVEL` e preços configuráveis (`src/ai/models.ts` + overrides em `GEMINI_PRICING_JSON`).
  - **Seleção validada na Fase 2 (modelo único):** **`gemini-4-hydrogen`** para todas as tarefas (`respond`, `transcribe`, `expand`) com **`GEMINI_THINKING_LEVEL=low`** (ver relatório detalhado em [docs/FASE2_AVALIACAO.md](docs/FASE2_AVALIACAO.md)). A avaliação empresarial `LOW` × `MEDIUM` × `HIGH` confirmou que `LOW` preserva 100% dos valores, prazos, condições, ressalvas e terminologia profissional com metade do custo/latência de `MEDIUM`/`HIGH`.
  - **Comportamento de `GEMINI_THINKING_LEVEL` por operação:**
    - `respond`: aplica `GEMINI_THINKING_LEVEL` (padrão `low`; no Gemini 4 e 3.6–3.8 Flash, `minimal` é ajustado automaticamente para `low`, pois a API rejeita `MINIMAL`).
    - `transcribe` e `expandQuery`: usam sempre o menor nível suportado pelo modelo (`LOW` no Gemini 4 / 3.6+; `MINIMAL` no 3.1/3.5 Flash-Lite; `thinkingBudget: 0` no 2.5 Flash), evitando gasto desnecessário de raciocínio se `GEMINI_THINKING_LEVEL` for elevado.
  - **Coerência de thinking, limites e truncamento:** `resolveEffectiveThinkingLevel()` e `effectiveMaxOutputTokens()` ([pricing.ts](src/budget/pricing.ts)) são a fonte única de verdade compartilhada entre `thinkingConfigFor()` ([models.ts](src/ai/models.ts)), reserva preventiva no `BudgetLedger` e chamadas ao `GeminiLlmAdapter`. Se `respond` retornar `finishReason=MAX_TOKENS`, o `SinoBridgeEngine` tenta uma nova geração com teto dobrado (até 8192 tokens) e, persistindo truncamento, anexa aviso explícito ao usuário.
  - **Robustez do adaptador:** contabiliza tokens de áudio (`promptTokensDetails`) e `thoughtsTokenCount` no custo; rejeita transcrições truncadas (`finishReason=MAX_TOKENS`) escalando `maxOutputTokens` pela duração do áudio; aplica estimativa conservadora quando `usageMetadata` vier ausente.
  - **Indexação FTS5 enriquecida:** `message_fts` indexa também `sender_name` e marcador bilíngue de áudio (`audio voz 语音`), permitindo recuperar áudios por remetente/tipo mesmo sem repetir palavras do conteúdo.

- **Controle de orçamento entregue na Fase 3.** A regra mensal aprovada para o planejamento da Fase 4 e sua transição estão descritas na ADR-009.
  - **Fail-closed:** modelos sem preço configurado são recusados antes de chamar a API.
  - **Conclusão de tarefas iniciadas e prioridade interativa:** limites impedem o início de **novas** tarefas quando atingidos, sem interromper solicitações diretas já em andamento (`continuation: true`), aceitando pequenas ultrapassagens de conclusão. Reservas atômicas em `BEGIN IMMEDIATE` impedem rajadas concorrentes após o teto.
  - **Precedência:** limite mensal bruto (padrão **US\$ 20**) sempre prevalece sobre o limite diário (**US\$ 2**). Subteto diário para trabalho passivo (`BUDGET_PASSIVE_DAILY_SHARE`, padrão 50%) prioriza solicitações diretas sobre transcrições passivas.
  - **Alerta mensal:** disparado uma única vez por mês (`kv`) quando o gasto acumulado atinge **US\$ 15**, notificando os administradores no privado.
  - **Falhas, retries, recuperação imediata e encerramento gracioso:** erros pré-chamada (`possiblyBilled: false`, ex.: download falhou ou HTTP 429/400) liberam a reserva (`released`); erros ambíguos (timeout) são liquidados conservadoramente no valor reservado para nunca subcontar o consumo. Como há apenas uma instância operacional, `engine.recover()` reconcilia imediatamente no startup todas as reservas `reserved`, reenfileira transcrições `processing` (marcando como `failed` se `media_ref` estiver ausente), expira `requests` pendentes (`interrupted_on_restart`) e invalida grupos ativos até reconexão. No encerramento (`SIGINT`/`SIGTERM`), o adaptador interrompe primeiro a recepção de novos eventos (`stopReceiving`/`beginShutdown`), drena lotes, chains e transcrições em voo via `Promise.allSettled` com timeout antes de fechar o socket e o SQLite.

### ADR-008 — Hospedagem econômica no Google Cloud (Fase 5)
- **Decisão preliminar:** VM única **Compute Engine `e2-micro`** (2 vCPU compartilhadas, 1 GB RAM) + **30 GB `pd-standard`** em região elegível ao *Always Free* (`us-central1`, `us-east1` ou `us-west1`), rodando Linux + Node 26 via `systemd` e SQLite local com backup diário.
- **Motivo:** WhatsApp WebSocket exige conexão persistente 24/7 com estado local (Cloud Run cobraria instância mínima sempre ativa ~US\$ 15–25/mês).
- **Custo pós-créditos promocionais (US\$ 300):**
  - A VM `e2-micro` + 30 GB `pd-standard` custam **US\$ 0/mês** no *Always Free*.
  - Atenção ao **IPv4 externo**, que o GCP cobra à parte (~US\$ 3,65/mês). Na Fase 5, testaremos **IPv6-only** (tanto WhatsApp quanto Gemini API suportam IPv6 nativamente) para aproximar a infraestrutura de **US\$ 0/mês**; caso alguma dependência operacional exija IPv4, o custo teto da VM permanece ~US\$ 3,65/mês.
- Os US\$ 300 promocionais do GCP cobrem apenas infraestrutura (não a Gemini API); o consumo de IA usa os créditos do Google AI Pro (~US\$ 10/mês, saldo atual ~R\$ 65 no GDP) dentro dos tetos rígidos configurados.

### ADR-009 — Memória pessoal de ICE e memória de cada grupo (plano final para aprovação)

O privado de ICE reúne o que o assistente sabe sobre a rotina, atividades profissionais, contatos, parceiros, decisões e prazos dele. A visão global combina o perfil privado com a memória dos grupos elegíveis no instante do pedido. Cada grupo conserva sua própria memória. Um prazo aprendido em um grupo pode informar ICE no privado sem ser copiado para o perfil permanente nem aparecer em outro grupo.

#### Conteúdo e atualização após a interação

Uma migração aditiva cria em SQLite um registro por escopo (ICE ou grupo). A memória contém notas de texto livre com IDs das mensagens que as sustentam. Datas, autoria, encaminhamentos e transcrições continuam nos originais. O Gemini recebe a memória anterior e as novidades disponíveis até o início do trabalho. Decide quais fatos incorporar, corrigir ou retirar e pode indicar que nada mudou. Valida-se a forma da saída e se os IDs pertencem ao escopo e às fontes admitidas. O modelo decide a relevância. A memória cresce conforme o conhecimento útil, com instrução de fundir redundâncias. Os limites técnicos do modelo, o orçamento mensal e a seleção de contexto por pedido continuam aplicáveis. A proposta dispensa cota de tokens por memória.

- **Gatilho.** Uma menção ao bot aceita em um grupo autorizado habilita a atualização, inclusive sobre mensagens comuns acumuladas desde o último processamento. O privado de ICE usa as interações com o próprio assistente. Reutilizar o sinal determinístico de menção já reconhecido em `interaction.ts`. Contar todas as `requests` incluiria comandos e respostas sem menção. Um grupo pode ser consultado no privado de ICE antes da primeira menção.
- **Execução.** Ao finalizar a resposta, inclusive a simulada no modo sombra, registrar a interação pendente e sinalizar um dreno assíncrono do motor. A resposta ao usuário não aguarda essa tarefa. Menções que se sobrepõem acumulam-se em uma pendência por escopo. O dreno dá prioridade às interações e processa cada delta uma vez em operação normal. Sem material novo, termina localmente. Se houver material novo, a própria consolidação avalia a utilidade, em uma chamada. Tráfego comum isolado não cria rodadas. O fluxo usa eventos, sem varredura periódica, intervalo fixo ou limite horário.
- **Continuidade.** Gravar notas e posição processada na mesma transação. Avançar a posição também quando o Gemini indicar que nada mudou. Preservar eventos posteriores ao corte da rodada e considerar IDs de transcrições que ficaram prontas depois da passagem do cursor. Duplicatas, áudios já transcritos e respostas do bot não viram novos fatos. Na primeira interação, começar pelas fontes e pelo contexto recente, mantendo o histórico antigo disponível. Falha ou saída truncada conserva a última versão válida. Recuperar pendências no reinício ou na próxima oportunidade autorizada, evitando tentativas contínuas quando falta saldo. [Interações](src/domain/interaction.ts) · [Motor](src/app/engine.ts) · [Persistência](src/memory/store.ts)

#### Quem pode consultar o quê

| Destino | Contexto permitido |
|---|---|
| Grupo autorizado | Apenas notas, originais e transcrições do grupo de destino, mesmo quando ICE faz a pergunta. |
| Privado confirmado de ICE | Perfil privado e conteúdo pertinente de **todos** os grupos autorizados em que a presença atual de ICE está confirmada. A elegibilidade é automática. |
| Outro privado autorizado | Apenas a própria conversa. |

Vincular ICE uma vez à sua identidade canônica autorizada. O nome exibido ajuda a interpretar uma conversa. O acesso usa a identidade resolvida por LID/telefone. Aproveitar a mesma avaliação de participantes e os mesmos eventos de remoção, reingresso e reconexão do `AuthService` para determinar se **ICE** está presente. Hoje `active` significa que *algum* autorizador está presente. A saída de ICE exclui o grupo da consulta privada mesmo que outro autorizador mantenha o serviço ativo. A presença incerta suspende aquela origem até a reconfirmação. Essa regra dispensa cadastro, consentimento configurável ou lista manual de grupos. Respeitar os períodos de participação verificáveis, inclusive lacunas de ausência conhecidas. [Autorização](src/app/auth-service.ts)

Preservar a recuperação local de `retrieveContext` nos grupos. Na consulta privada de ICE, passar à busca somente os IDs elegíveis e identificar nas candidatas o grupo, o remetente e a data. Aplicar o escopo em SQLite antes de enviar notas e mensagens ao Gemini. Revalidar as origens usadas na fronteira de chamada e antes do envio se a participação mudar durante o pedido. Registrar em `requests.sources` os IDs fornecidos, inclusive originais apontados pelas notas. Uma explicação privada anterior, sua citação ou um follow-up só pode voltar ao prompt enquanto as origens continuarem elegíveis. Consolidar o perfil com fatos atribuíveis a ICE no privado, distinguindo declarações dele, conteúdo encaminhado e respostas do assistente. Assim, uma nota privada não perpetua a informação de um grupo após a saída de ICE.

#### Exemplo de consulta global

Em “DEBORAH 说什么” (“o que Deborah disse?”), uma citação explícita e o assunto em andamento dão a primeira pista. Se forem insuficientes, procurar nas notas e mensagens dos grupos elegíveis usando os nomes, assuntos e parceiros pertinentes. Para atribuir a fala, priorizar mensagens **de** Deborah e conferir remetente, data e indicação de encaminhamento. Entre candidatas compatíveis, favorecer a atividade das últimas **24 horas**, inclusive mensagens ainda não consolidadas. Uma fala de ontem sobre o lote certo pode explicar melhor o pedido do que uma saudação de hoje. Manter candidatas mais antigas e respeitar referências explícitas a outro período. As 24 horas orientam a ordenação e jamais encerram a busca.

No ensaio local da busca existente, a mesma pergunta recuperou uma mensagem de Deborah e outra de Ana que apenas citava Deborah. A seleção pode usar a tokenização pt/zh, o nome do remetente indexado e timestamps que o SQLite já tem. Entregar poucas candidatas com autoria e contexto ao Gemini na chamada habitual. Se duas Deborahs ou dois assuntos continuarem plausíveis, oferecer a distinção concreta ou sugerir a ICE que mencione o ICEstente junto à mensagem no grupo correspondente. Avaliar navegação adicional por citações, expansão ou outra busca apenas para erros residuais reproduzíveis após o uso da memória. [Busca bilíngue](src/memory/search.ts) · [Recuperação seletiva](src/memory/retrieval.ts)

#### Orçamento único e simplificações

Na Fase 4, **US$ 10 por mês** é o único limite de admissão para respostas, expansão, áudio e consolidação. Antes da primeira chamada de um trabalho, o `BudgetLedger` soma o custo liquidado e as reservas abertas do mês de cobrança. Propõe-se admitir quando a primeira reserva estimada couber no saldo. A verificação e a inserção da reserva ocorrem no mesmo `BEGIN IMMEDIATE`. As próximas etapas necessárias de um trabalho já admitido podem terminar mesmo que o total ultrapasse US$ 10. Cada chamada continua reservada e contabilizada. Um novo pedido ou uma consolidação pós-resposta precisa de admissão própria. A autorização da conversa continua obrigatória em todas as etapas.

| Oportunidade verificada no código | Mudança proposta |
|---|---|
| `BudgetLedger.snapshotFor` consulta dia, mês e fração passiva. `settle` e `settleUnknown` também disparam alerta, que o motor e o transcritor precisam entregar. | Usar uma única soma mensal. Remover limites diários, subteto passivo, alerta separado de US$ 15, callback de aviso e seus estados. `/status` mostra consumo e saldo mensal. O aviso de bloqueio mensal pode continuar deduplicado por chat. |
| `callAuthorizedLlm` e `Transcriber` tratam a reserva e o resultado da cobrança por caminhos paralelos. A transcrição tem uma nova tentativa exclusiva para `passive_daily_limit`. | Compartilhar o trecho de reserva, liquidação, liberação e falha ambígua. Manter download, SHA-256, fila e backoff no transcritor. A reutilização em cache custa zero. Se ainda for preciso gerar uma resposta e o pedido não tiver reserva paga, ela requer admissão. Carregar a admissão real pelas etapas do mesmo pedido, inclusive lotes com vários áudios e retries. |
| Os CLIs de teste e avaliação abrem ledgers separados. Instalações existentes podem ter `BUDGET_MONTHLY_LIMIT_USD=20` e as três opções de dia, alerta e fração passiva. | Fixar a política de US$ 10 em um só lugar e retirar do contrato de configuração os limites antigos. Preservar o fuso de cobrança e os preços por modelo. Encaminhar as chamadas pagas ao mesmo ledger mensal, inclusive avaliações isoladas, mantendo os dados sintéticos à parte. Na transição, reconciliar o gasto do mês nos bancos existentes uma única vez, sem dupla contagem, edição do `.env` ou perda do histórico. |
| Autorização, filas por conversa, rastreabilidade, recuperação após falha e busca bilíngue já funcionam. | Estender os pontos existentes. Concentrar elegibilidade em `AuthService`, seleção das fontes em `memory` e consolidação em uma operação de `LlmPort`. O adaptador Baileys entrega eventos. A tarefa de memória pertence ao motor e não exige um novo agendador, serviço externo, grafo de contatos ou classificador. |

Liquidar pelo uso efetivo, liberar a reserva de erro pré-cobrança e reconciliar conservadoramente cobranças ambíguas ou reservas órfãs. A recuperação atual liquida todas as reservas abertas e pressupõe instância única. Manter um único responsável pela recuperação e executar ensaios pagos sob esse mesmo ciclo de execução, para que o início de uma avaliação não liquide trabalho em voo. Preservar a serialização das reservas concorrentes, o preço conhecido antes de gastar e a interrupção de novas tarefas quando o saldo acaba. Remover um limite financeiro de trabalho passivo não elimina a prioridade operacional das respostas. [Ledger](src/budget/ledger.ts) · [Transcritor](src/app/transcriber.ts) · [Avaliação](src/cli/eval.ts)

#### Validação

Comparar a recuperação atual e as respostas com memória, com o mesmo histórico disponível no instante de cada pergunta. Para escolher o raciocínio da consolidação, comparar `LOW`, `MEDIUM` e `HIGH` em sequências idênticas de deltas, mantendo o leitor em `LOW`. Conferir se notas e respostas preservam prazos vigentes, valores, autoria, ressalvas e distinção entre hipótese e confirmação. Medir erros de fusão, custo por ciclo, tokens de raciocínio, tamanho da memória e latência interativa com consolidação em andamento. No ensaio isolado, as notas de `LOW`, `MEDIUM` e `HIGH` sustentaram, respectivamente, 17, 19 e 19 respostas corretas em 20. Propõe-se `MEDIUM` para a consolidação no piloto. Reavaliar o ganho em conversas mais longas, mantendo a resposta interativa em `LOW`. [Ensaio isolado da Fase 4](docs/FASE4_ENSAIO_MEMORIA.md)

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
