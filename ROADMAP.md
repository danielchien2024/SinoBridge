# Roadmap do SinoBridge

Cada fase só começa depois da **aprovação explícita** do responsável pelo projeto. Toda publicação no GitHub (`git push`) também exige autorização.

| Fase | Entrega | Recursos externos |
|---|---|---|
| 0 | Auditoria e fundação | Nenhum |
| 1 | Núcleo offline (domínio + memória) | Nenhum |
| 2 | Adaptador Gemini (tradução, transcrição, orçamento) | Chave da Gemini API (free tier), configurada pelo próprio usuário |
| 3 | Conexão com o WhatsApp (somente ingestão, em silêncio) | Número dedicado |
| 4 | Tradução e perguntas no grupo | Fases 2 e 3 |
| 5 | Operação contínua | Decisão de hospedagem |
| 6 | Melhorias opcionais | A definir |

---

## Fase 0 — Auditoria e fundação ✅ (aguardando aprovação)

- [x] Auditoria do WispBot ([docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md))
- [x] Comparação de estratégias e recomendação (ADR-001)
- [x] Inventário das ferramentas instaladas
- [x] `README.md`, `AGENTS.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `.gitignore`, `.env.example`, `THIRD_PARTY_NOTICES.md`
- [x] Repositório local vinculado a `origin` (sem push)

**Critérios de aceitação:** documentos revisados e aprovados; nenhum segredo no repositório; a pasta do WispBot não foi alterada.

## Fase 1 — Núcleo offline

- `npm install` apenas das dependências de desenvolvimento (`typescript`, `@types/node`)
- `config.ts` com validação das variáveis de ambiente
- Detecção de idioma (pt/zh/outro) e parser de gatilhos e comandos
- `node:sqlite`: migrações, repositórios, FTS5 trigram, deduplicação
- Controle de orçamento (cálculo e teto) com relógio injetável
- Fakes de `LlmClient` e `WhatsAppPort`

**Critérios de aceitação**
- `npm test` e `npm run typecheck` passam sem acesso à rede.
- Detecção de idioma ≥ 98% de acerto em um conjunto de teste com 100 frases reais de pt e zh.
- O parser de gatilhos ignora 100% das mensagens que não são gatilhos no conjunto de teste.
- Inserir a mesma mensagem duas vezes gera um único registro.
- Uma busca FTS em zh e pt retorna a mensagem esperada.

## Fase 2 — Adaptador Gemini

- `@google/genai`, prompts versionados em `src/ai/prompts/`
- Casos de uso `translate` (com cache) e `transcribe` (JSON: idioma e texto)
- Registro de uso e custo; teto diário e mensal
- CLI local de teste (`node src/cli/try.ts`), sem WhatsApp

**Critérios de aceitação**
- Tradução pt→zh e zh→pt revisada manualmente em 30 frases, com ≥ 90% avaliadas como naturais.
- Repetir uma tradução usa o cache (0 tokens).
- Ao atingir o teto, a chamada é bloqueada e o motivo é registrado.
- Nenhuma chave aparece em logs ou no Git.

## Fase 3 — WhatsApp em modo silencioso

- Baileys v7 com versão exata; sessão em SQLite; pareamento por código
- Normalizador de mensagens (com atribuição ao WispBot, se houver porte), mapeamento LID↔telefone persistido
- Lista de grupos permitidos; ingestão de texto e áudio; transcrição `eager` com limite de duração; áudio apagado depois de transcrito
- Reconexão com espera exponencial; deduplicação; mensagens recebidas offline são armazenadas e nunca respondidas

**Critérios de aceitação**
- 48 h conectado em um grupo de teste: **0 mensagens enviadas**, 100% das mensagens armazenadas e sem duplicatas.
- Mensagens de grupos fora da lista não são gravadas.
- Depois de um reinício, a sessão é retomada sem novo pareamento.

## Fase 4 — Tradução e perguntas no grupo

- Gatilhos: @menção, resposta ao bot, `/t` `/tr` `/翻译` (tradução da mensagem citada), `/p` `/问` (pergunta)
- Respostas no idioma de quem perguntou; recuperação por FTS + janela recente + resumos diários; citação de autor e data
- Intervalo mínimo por usuário; indicador "digitando…"; atraso curto

**Critérios de aceitação**
- Tradução de uma mensagem citada (texto ou áudio) em ≤ 10 s no p95.
- Em 20 perguntas com resposta conhecida, ≥ 85% corretas e com citação; nas perguntas sem base, responde "não encontrei" (0 alucinações).
- Idioma da resposta = idioma da pergunta em ≥ 98% dos casos.
- Custo projetado ≤ US\$ 5/mês no cenário de referência do ARCHITECTURE.md.

## Fase 5 — Operação contínua

- Supervisão do processo (Agendador de Tarefas/serviço no Windows ou systemd em Linux)
- Backup diário do SQLite, rotação de logs, verificação de saúde, alerta ao dono por mensagem privada
- Retenção configurável e comandos de administrador: pausar, retomar, esquecer período e status/custo
- Decisão sobre hospedagem 24/7 (PC local × VM gratuita), **com autorização**

**Critérios de aceitação:** 7 dias seguidos sem intervenção manual; a restauração do backup funciona; o comando "esquecer" remove os dados do período.

## Fase 6 — Opcional

Descrição de imagens sob demanda; embeddings se o acerto da Fase 4 ficar abaixo da meta; glossário por grupo (termos comerciais e nomes próprios); resumo diário bilíngue sob demanda.
