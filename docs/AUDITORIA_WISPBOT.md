# Auditoria técnica do WispBot (projeto de referência)

- **Data:** 2026-12-08
- **Objeto:** cópia local `C:\Users\danie\OneDrive\Desktop\wispbot` (commit `6e48097`, 8 commits, último em 2026-03-04)
- **Origem:** https://github.com/najibelmokhtari/wispbot (MIT, © 2026 Najib El Mokhtari)
- **Método:** leitura do código e da documentação, execução da suíte de testes (`npm test`) e inspeção de dependências. Nenhum arquivo do WispBot foi modificado.

> [!NOTE]
> A cópia local já tinha alterações **não commitadas** antes desta auditoria: `package.json` e `package-lock.json` (sharp 0.34→0.35.6, sqlite3 5→6.0.1, `overrides` de protobufjs/tar). Essas alterações não foram feitas por esta auditoria e foram mantidas como estavam.

## 1. Visão geral

| Item | Situação |
|---|---|
| Linguagem | JavaScript CommonJS, sem tipagem nem linter |
| Tamanho | ~12,5 mil linhas em `src/`, das quais ~7,3 mil (58%) são do painel administrativo (Express + EJS) |
| Entrada | `src/bot.js` (1.374 linhas: conexão, adaptadores, roteamento, mídia, reconexão e autoatualização) |
| Testes | 35 testes unitários (`node:test`), **todos passando**, mas cobrem só módulos utilitários; não há testes de fluxo |
| Dependências diretas | 17 (incluindo módulos nativos `sqlite3` e `sharp`) |
| Licença | MIT: permite reutilizar código desde que o aviso de copyright e a licença sejam mantidos |

## 2. Arquitetura

```
Baileys (WhatsApp Web) ─► bot.js (adaptadores imitando a API do whatsapp-web.js)
   ├─► conversation-store (SQLite, no máximo 1000 mensagens por grupo)
   ├─► message-queue (agrupa mensagens → Gemini → resposta/TTS)
   ├─► active-listener (o LLM decide se o bot deve falar)
   ├─► background-processor → memories.js (o LLM reescreve um .md por grupo)
   └─► admin-server (Express 5, EJS, sessão, CSRF, assistente de configuração)
```

A migração de whatsapp-web.js para Baileys foi feita com **camadas de adaptação** (`createClientAdapter` e `createMessageAdapter`), que reproduzem a forma de objetos antigos (`id._serialized`, `getChat()`). Isso ajudou a migração, mas aumenta o acoplamento e dificulta a manutenção.

## 3. Integração com o WhatsApp

- `@whiskeysockets/baileys@6.7.24`. A linha estável atual é a **v7** (pacote `baileys`), que muda a forma de identificar usuários (**LID**) e o armazenamento de autenticação. Qualquer reaproveitamento exigirá migração.
- Sessão salva com `useMultiFileAuthState`, que a própria documentação do Baileys não recomenda para produção.
- O mapa LID→telefone fica **só em memória** e se perde a cada reinício.
- `getMessage` retorna `undefined`, então o reenvio de mensagens que falharam ao descriptografar não funciona.
- Pontos positivos: reconexão com espera exponencial, tratamento de `loggedOut`, deduplicação por ID em memória, detecção de mensagens recebidas offline e aviso claro sobre o risco de violação dos Termos de Uso.

## 4. Memória persistente

- A tabela `conversations` guarda **no máximo 1000 mensagens por grupo**; as mais antigas são **apagadas**. Isso não atende a uma memória realmente persistente.
- `INSERT OR IGNORE` sem índice `UNIQUE` em `whatsapp_message_id`, ou seja, a deduplicação no banco não funciona.
- A cada inserção, o código recarrega 1000 linhas (desperdício de I/O).
- A memória de longo prazo é **um único arquivo Markdown que o LLM reescreve inteiro** a cada lote. Isso perde informação aos poucos, pode ser truncado e não permite busca nem citação de fontes.
- Não há busca textual (FTS) nem recuperação por relevância.

## 5. Processamento multimodal

- Áudio e imagem são baixados e salvos em disco (`data/audio`, `data/images`) com IDs `Date.now()`, que podem colidir.
- **O áudio nunca é transcrito e armazenado.** O histórico registra só `"Sent audio id: …"`, e o arquivo bruto é reenviado ao Gemini a cada pedido. Consequências: (a) a memória de longo prazo não conhece o conteúdo dos áudios; (b) o custo se repete a cada uso.
- Os arquivos de mídia nunca são apagados (impacto em privacidade e espaço em disco).
- TTS (síntese de voz) via Gemini/Vertex: fora do escopo do SinoBridge.

## 6. Integração com o Gemini

- Usa `@google/generative-ai@0.24.1`, SDK **descontinuado** pela Google e substituído por `@google/genai`.
- O prompt de sistema é enviado como um turno falso de "user"/"model" em vez de `systemInstruction`.
- `maxOutputTokens: 16000` e modelo padrão **Pro** (`gemini-3.1-pro-preview`): caro para uso contínuo.
- A escuta ativa faz uma chamada ao LLM por rajada de mensagens só para decidir se deve responder. Isso contraria o requisito do SinoBridge de "silêncio quando não solicitado".
- Pontos positivos: acompanhamento de tokens e custo por grupo e usuário, novas tentativas em caso de erro, escolha de modelo por grupo.

## 7. Segurança

| Severidade | Achado |
|---|---|
| **Alta** | **Autoatualização em execução** (`npm update @whiskeysockets/baileys` via `child_process.exec`): altera `node_modules` com o bot rodando, sem revisão. Risco de cadeia de suprimentos e de quebra silenciosa. |
| Alta | Senha do painel guardada em texto puro no `.env` e comparada com `===` (sem hash e sem comparação de tempo constante). |
| Média | O conteúdo das mensagens é registrado no log em nível `info` (privacidade/LGPD). |
| Média | O assistente web grava segredos no `.env` (aumenta a superfície de ataque). |
| Média | Grupos são registrados automaticamente; a proteção depende de `is_active=0` por padrão, e não de uma lista explícita de grupos permitidos. |
| Baixa | O regex de comandos `/!(\w+)/` encontra `!` em qualquer posição do texto. |
| Positivo | CSRF, limite de tentativas de login, painel restrito a `127.0.0.1` por padrão, `.gitignore` abrangente. Não foi encontrado o `.env.bup` citado em `ISSUES.md` no histórico local (`git log --all`): o histórico foi reescrito antes de ser publicado. |

## 8. Comparação das três estratégias

Notas de 1 (ruim) a 5 (ótimo) para os objetivos do SinoBridge.

| Critério | A. Adaptar o WispBot inteiro | B. Reaproveitar componentes | C. Implementação própria |
|---|:-:|:-:|:-:|
| Tempo até a 1ª resposta | **5** | 4 | 3 |
| Aderência aos requisitos (silêncio, tradução, memória completa, áudio transcrito) | 2 | 4 | **5** |
| Qualidade técnica e testabilidade | 2 | 4 | **5** |
| Manutenção futura | 2 | 4 | **4** |
| Custo operacional (tokens) | 2 | 4 | **5** |
| Segurança e superfície de ataque | 2 | 4 | **5** |
| Complexidade total | 2 (12,5 mil linhas herdadas) | **4** | 4 |
| **Total** | 17 | **28** | **31** |

- **A — Adaptar tudo:** dá um resultado rápido, mas herda o painel web (58% do código), personas, TTS, escuta ativa por LLM, SDK descontinuado, Baileys v6, memória que descarta mensagens e autoatualização insegura. Seria preciso remover e reescrever a maior parte de qualquer forma.
- **B — Reaproveitar componentes:** aproveita trechos que já funcionam (normalização de mensagens do Baileys, reconexão, detecção de mensagens offline, resolução de menções e padrão de testes), mas ainda exige migrar para Baileys v7 e para o novo SDK.
- **C — Implementação própria:** núcleo pequeno, tipado e testável, desenhado para os requisitos de tradução e memória.

## 9. Recomendação

**Abordagem híbrida C+B:** implementação própria, enxuta, com **reaproveitamento seletivo e atribuído** de padrões do WispBot quando houver ganho real. Na prática, a maior parte será reescrita em TypeScript contra o Baileys v7 e o `@google/genai`. Os trechos portados terão atribuição MIT no cabeçalho e em [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).

Itens que podem ser reaproveitados (como referência ou porte com atribuição):

| Origem no WispBot | Uso no SinoBridge |
|---|---|
| `bot.js` 183–247: extração de texto, tipo e mensagem citada | Normalizador de mensagens do Baileys v7 |
| `bot.js` 1128–1229: tratamento de desconexão e espera exponencial | Supervisor de conexão (**sem** autoatualização) |
| `bot.js` 623–664: detecção de mensagens offline (`connectionOpenedAt`) | Evitar responder a gatilhos antigos após reconectar |
| `message-queue.js` `resolveMentions` | Menções na resposta (se necessário) |
| `pricing-config.js`, `token-usage-tracker.js` (ideia) | Controle de orçamento diário e mensal |
| `test/*.test.js` (padrão `node:test`) | Testes sem dependências extras |

Itens descartados: painel administrativo, personas, TTS, escuta ativa por LLM, assistente web, personas da comunidade, autoatualização, `sqlite3`/`sharp` nativos e o SDK `@google/generative-ai`.
