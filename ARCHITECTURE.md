# Arquitetura do SinoBridge

> Status: **proposta aguardando aprovação** (Fase 0). Nenhuma funcionalidade foi implementada ainda.

## 1. Objetivo e requisitos

Assistente bilíngue (**pt-BR ⇄ zh-Hans**) que participa de grupos comuns do WhatsApp como um integrante virtual.

| ID | Requisito | Tipo |
|---|---|---|
| R1 | Acompanhar apenas os grupos **autorizados** (lista de permissões explícita) | Funcional |
| R2 | Entender texto e **áudio** (transcrição) | Funcional |
| R3 | Guardar uma **memória persistente** completa (sem descartar mensagens) | Funcional |
| R4 | Traduzir mensagens **sob demanda** (texto ou áudio citado) | Funcional |
| R5 | Responder perguntas **com base no histórico**, citando a fonte | Funcional |
| R6 | Responder no **idioma de quem perguntou** | Funcional |
| R7 | **Silêncio absoluto** quando não for acionado (sem chamadas de LLM para decidir) | Funcional |
| R8 | Custo mensal bem abaixo de US\$ 10, com teto rígido | Não funcional |
| R9 | Funcionamento contínuo, com reconexão automática | Não funcional |
| R10 | Segurança e privacidade (LGPD): sem segredos no repositório e logs sem conteúdo das mensagens | Não funcional |

## 2. Visão geral

Arquitetura **hexagonal (portas e adaptadores)**: o núcleo não depende do Baileys nem do Gemini. Assim, os testes rodam offline e qualquer adaptador pode ser trocado (por exemplo, se o Baileys deixar de funcionar).

```mermaid
flowchart LR
  WA["WhatsApp (grupos)"] <--> BA["Adaptador Baileys v7"]
  BA --> ING["Ingestão + filtro de grupos permitidos"]
  ING --> DB[("SQLite node:sqlite\nmensagens · FTS5 · resumos")]
  ING -- "áudio" --> TR["Transcrição (modelo rápido)"]
  TR --> DB
  ING --> TRG{"Gatilho?\nmenção · resposta ao bot · comando"}
  TRG -- "não" --> SIL["Silêncio (0 tokens)"]
  TRG -- "traduzir" --> TL["Tradução (modelo rápido + cache)"]
  TRG -- "perguntar" --> QA["Recuperação (FTS + janela + resumos)\n→ resposta (modelo inteligente)"]
  TL --> BUD["Controle de orçamento"]
  QA --> BUD
  BUD --> GEM["Adaptador Gemini (@google/genai)"]
  TL --> BA
  QA --> BA
  SUM["Resumos diários (modelo rápido)"] --> DB
```

### Estrutura de diretórios (a criar a partir da Fase 1)

```
src/
  main.ts              # ponto de composição: monta as dependências e inicia
  config.ts            # lê e valida variáveis de ambiente (falha rápido se algo estiver errado)
  domain/              # código puro: tipos, detecção de idioma, parser de gatilhos, formatação
  memory/              # node:sqlite, migrações, repositórios, busca FTS, resumos
  ai/                  # porta LlmClient + adaptador Gemini + prompts versionados
  whatsapp/            # adaptador Baileys: conexão, normalização, sessão em SQLite
  app/                 # casos de uso: ingest, transcribe, translate, ask, budget
  ops/                 # logger (pino), health, backup
test/                  # node:test; fakes de LlmClient e WhatsApp
docs/                  # auditoria, ADRs complementares
```

## 3. Decisões arquiteturais (ADRs)

### ADR-001 — Estratégia: implementação própria com reaproveitamento seletivo
- **Decisão:** abordagem híbrida C+B (ver [auditoria](docs/AUDITORIA_WISPBOT.md#8-comparação-das-três-estratégias)).
- **Motivo:** 58% do WispBot é painel web; a memória descarta mensagens; o áudio não é transcrito; o SDK está descontinuado; e há autoatualização insegura.
- **Consequência:** trechos portados levam atribuição MIT ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

### ADR-002 — Runtime: Node.js 26 LTS + TypeScript executado nativamente
- Node 26.14 já está instalado e executa `.ts` diretamente (testado), sem etapa de build.
- Só será usada sintaxe TS "apagável" (`erasableSyntaxOnly`): sem `enum`, `namespace` nem parameter properties. O `tsc --noEmit` serve apenas para checar tipos.
- **Alternativas descartadas:** JS puro (sem tipos em um código que trata protocolos complexos); Bun/Deno (não instalados e com menor compatibilidade com o Baileys); Python (não instalado e o Baileys é JS).

### ADR-003 — WhatsApp: Baileys v7 (pacote `baileys`), versão fixa
- **Por quê:** é a única forma prática de entrar em **grupos comuns**. A Cloud API oficial não entra em grupos já existentes (só em grupos criados pela própria empresa, com até 8 participantes, e exige conta oficial verificada).
- **Alternativas:** whatsapp-web.js (Chromium, 300–500 MB de RAM); whatsmeow (Go, robusto, mas outra linguagem; fica como plano B pelo adaptador); Evolution API (servidor Docker que encapsula o Baileys: mais pesado).
- **Regras:** versão **exata** no `package.json`; **nunca** autoatualizar em execução; sessão salva em SQLite (não usar `useMultiFileAuthState`); `markOnlineOnConnect: false`; usar um número dedicado.

### ADR-004 — LLM: Gemini via `@google/genai`, em dois níveis de modelo
- **Modelo rápido** (família *Flash-Lite*): transcrição, tradução, palavras-chave de busca e resumos.
- **Modelo inteligente** (família *Flash*): perguntas sobre o histórico.
- Os modelos são definidos por variável de ambiente, sem nomes fixos no código, porque a linha de modelos muda com frequência.
- `systemInstruction` estável no início do prompt, para aproveitar o cache implícito; *thinking* desligado ou baixo; `maxOutputTokens` com limite; saída em JSON estruturado quando aplicável.
- **Alternativa descartada:** Whisper local (exige Python e ffmpeg, que não estão instalados, além de muita CPU).

### ADR-005 — Persistência: SQLite embutido do Node (`node:sqlite`) + FTS5 trigram
- Não há dependência nativa para compilar no Windows (o `sqlite3` do WispBot exige isso). Testado: SQLite 3.54.1 com FTS5 `trigram` encontra trechos em **chinês e português**.
- Modo WAL, migrações versionadas, `UNIQUE(group_jid, wa_msg_id)` para deduplicação real.
- **Os dados ficam fora do OneDrive** (`DATA_DIR`): a sincronização do OneDrive pode travar ou corromper o WAL do SQLite e os arquivos de sessão.
- Embeddings vetoriais ficam **adiados** (ADR-007).

### ADR-006 — Gatilhos determinísticos e silêncio por padrão
- O bot só age quando é **@mencionado**, quando alguém **responde a uma mensagem dele** ou com um **comando** (`/t`, `/tr`, `/翻译`, `/p`, `/问`…).
- Nenhuma chamada de LLM é feita para decidir se deve falar. O único processamento automático é a transcrição de áudio (configurável: `eager` | `lazy` | `off`).
- **Idioma da resposta:** detectado localmente pela proporção de caracteres CJK (0 tokens), com uma preferência por usuário como alternativa.

### ADR-007 — Memória em camadas, sem embeddings no MVP
1. **Registro completo** de mensagens e transcrições, consultável por FTS.
2. **Janela recente** das últimas N mensagens.
3. **Resumos diários** por grupo, feitos de forma incremental pelo modelo rápido.
4. **Pergunta → busca:** o modelo rápido gera palavras-chave em pt **e** zh (só assim a busca funciona entre idiomas), e o FTS retorna as mensagens relevantes. A resposta cita autor e data.
- **Motivo:** é suficiente para grupos pequenos e médios, custa quase nada e não exige um banco vetorial. Embeddings podem ser revistos se as métricas de acerto ficarem abaixo do critério de aceitação.

### ADR-008 — Sem painel web no MVP
- A configuração fica no `.env` e em comandos de administrador no WhatsApp, aceitos apenas de `OWNER_NUMBERS`. Isso reduz a superfície de ataque e o tamanho do código.

### ADR-009 — Orçamento e limites
- Controle de orçamento: custo estimado registrado por chamada e **teto diário e mensal rígido** (ao ser atingido, o bot avisa uma única vez e para de usar o LLM).
- Intervalo mínimo por usuário, limite por grupo e duração máxima de áudio.

### ADR-010 — Dependências mínimas
- Execução: `baileys`, `@google/genai` (+ `pino`, que já vem com o Baileys). Pareamento por **código** (sem QR) ou `qrcode-terminal` opcional.
- Desenvolvimento: `typescript`, `@types/node`. Testes com `node:test` (nativo).
- Comparação: o WispBot tem 17 dependências diretas.

## 4. Modelo de dados (rascunho)

| Tabela | Campos principais |
|---|---|
| `groups` | `jid` PK, `name`, `enabled`, `settings` JSON |
| `participants` | `jid` PK, `lid`, `phone`, `display_name`, `preferred_lang` |
| `messages` | `id` PK, `group_jid`, `wa_msg_id`, `sender_jid`, `ts`, `kind`, `text`, `transcript`, `lang`, `quoted_wa_msg_id`, `UNIQUE(group_jid, wa_msg_id)` |
| `messages_fts` | FTS5 trigram (conteúdo externo: `text`, `transcript`) |
| `translations` | `message_id`, `target_lang`, `text`, `model` (cache) |
| `summaries` | `group_jid`, `day`, `text`, `last_message_id` |
| `usage` | `day`, `model`, `input_tokens`, `output_tokens`, `cost_usd` |
| `wa_auth` | chave/valor da sessão do Baileys |

## 5. Estimativa de custo (ordem de grandeza)

Cenário de referência: 3 grupos, 300 mensagens/dia, 20 áudios/dia de 40 s, 20 traduções/dia e 10 perguntas/dia. O áudio é tokenizado a cerca de 25 tokens/s. Preços de referência por 1M de tokens: rápido ≈ US\$ 0,50 de entrada (áudio) e US\$ 1,50 de saída; inteligente ≈ US\$ 1,50 de entrada e US\$ 7,50 de saída (estimativa conservadora).

| Uso | Estimativa mensal |
|---|---|
| Transcrição de áudio (~0,8M tokens) | ≈ US\$ 0,50 |
| Traduções | ≈ US\$ 0,20 |
| Perguntas (~1,2M de entrada) | ≈ US\$ 2,50 |
| Resumos diários | ≈ US\$ 0,40 |
| **Total** | **≈ US\$ 3–4** (meta de teto: US\$ 8) |

> [!WARNING]
> Os preços e nomes de modelos do Gemini mudam com frequência. Eles devem ser confirmados no AI Studio na Fase 2. Também falta confirmar se os créditos mensais do Google AI Pro podem pagar o uso da Gemini API (exige um projeto com faturamento, o que **não** será feito sem autorização).

## 6. Limitações e riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Baileys é **não oficial** e viola os Termos de Uso do WhatsApp | O número pode ser banido | Número dedicado, baixo volume, só responde quando acionado, sem envios em massa |
| Mudanças de protocolo do WhatsApp | Interrupção | Versão fixa, atualização manual revisada, adaptador isolado (plano B: whatsmeow) |
| LID substitui o número de telefone | Identidade inconsistente | Tabela `participants` com `lid` e `phone`; mapeamento persistido |
| PC Windows desligado, suspenso ou atualizando | Indisponibilidade | Fase 5: Agendador de Tarefas/serviço; avaliar uma VM gratuita (com autorização) |
| Projeto dentro do OneDrive | Corrupção de SQLite e sessão, `node_modules` lento | `DATA_DIR` fora do OneDrive; recomendado mover o repositório para `C:\dev\SinoBridge` |
| Alucinação nas respostas sobre o histórico | Informação falsa | Responder só com base nas mensagens recuperadas, citar a fonte e dizer "não encontrei" quando não houver base |
| Prompt injection via mensagens do grupo | Comportamento indevido | As mensagens entram como dados delimitados; o bot não executa ações nem tem ferramentas |
| Privacidade (LGPD) | Problema legal ou de confiança | Avisar os membros, retenção configurável, comando de exclusão, áudio apagado após transcrição |
| Free tier ou créditos insuficientes | Bot sem resposta | Teto de orçamento, cache de traduções, modelo rápido por padrão |
| Imagens, vídeos e documentos | Fora do MVP | Fase 6 (opcional) |

## 7. Segurança

- Segredos apenas no `.env` (ignorado pelo Git). A sessão do WhatsApp e o banco ficam em `DATA_DIR`, também fora do Git.
- Logs **sem conteúdo de mensagens** por padrão (`LOG_MESSAGE_CONTENT=false`).
- Lista de grupos permitidos: mensagens de outros grupos são descartadas **antes** de serem armazenadas.
- Sem `child_process`, sem autoatualização e sem servidor HTTP exposto no MVP.
- `npm audit` e versões fixas; `package-lock.json` versionado.
