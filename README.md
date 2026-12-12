# SinoBridge

**Intérprete conversacional bilíngue com memória contextual** (**português brasileiro ⇄ chinês simplificado**) para grupos comuns do WhatsApp (nome visível do assistente no WhatsApp: **`ICEstente`**). Ferramenta privada e de pequena escala voltada a comunicação objetiva e sem ruídos em grupos profissionais (despachantes aduaneiros, advogados, contadores, responsáveis técnicos) e grupos de amigos.

> [!IMPORTANT]
> **A Fase 3 foi aprovada e integrada à `main`.** O adaptador Baileys v7 foi revalidado no WhatsApp em modo silencioso. A Fase 4 está implementada na branch de desenvolvimento, com validação offline e ensaios sintéticos no Gemini. O uso do Google Cloud depende da aprovação da Fase 5. [Roadmap](ROADMAP.md) · [Arquitetura](ARCHITECTURE.md)

## Como funciona

- **Compreensão contextualizada por padrão:** ao mencionar o assistente isoladamente (`@ICEstente`), ele explica a mensagem citada ou a mensagem relevante anterior no idioma oposto ao conteúdo discutido (`pt-BR ⇄ zh-Hans`), considerando o histórico, nuances culturais e referências implícitas.
- Quando ICE pede uma explicação de um recado dirigido a ele, o assistente fala diretamente com ele. Textos, áudios e encaminhamentos também podem citar ICE pelo nome, em caracteres latinos, sem uma @menção.
- **Tradução e transcrição integrais sob demanda:** `/t`, `/翻译`, `/transcrever` ou instruções explícitas em linguagem natural.
- **Perguntas sobre o histórico:** responde no idioma de quem perguntou, citando o contexto recuperado, sem inventar informações.
- **Continuidade natural:** responder a uma mensagem do próprio bot continua o assunto com o contexto anterior.
- **Encaminhamentos no privado (inclusive em lote):** mensagens e áudios encaminhados simultaneamente no privado por pessoas autorizadas são agrupados em janela curta (`FORWARD_BATCH_WINDOW_MS`) e explicados no idioma preferencial configurado (`DM_DEFAULT_LANG`, ex.: `zh` para o cliente principal).
- **Áudios passivos:** compreende também áudios não direcionados ao bot, transcrevendo uma única vez e reutilizando o texto sem acumular arquivos de mídia.
- **Silêncio padrão e recusa de chamadas:** nunca fala sem ser chamado (0 tokens interativos) e recusa/ignora ligações e videochamadas.
- **Autorização por presença:** qualquer grupo com pelo menos uma pessoa autorizadora fica ativo para todos os membros; sem autorizador, o serviço é interrompido e o grupo é abandonado após confirmação.

## Stack

| Camada | Escolha |
|---|---|
| Runtime | Node.js 26 LTS + TypeScript executado nativamente (sem build) |
| WhatsApp (Fase 3) | Baileys v7 via `WhatsAppPort`, com Whatsmeow como Plano B |
| IA (Fase 2) | Gemini API via `@google/genai` (`gemini-4-hydrogen`, respostas em LOW e consolidação em MEDIUM) |
| Memória e busca | SQLite nativo (`node:sqlite`) + FTS5 bilíngue (suporte a termos chineses de 1+ caracteres) |
| Orçamento | Uma reserva por chamada, sob um limite mensal compartilhado de US$ 10 para novos trabalhos |
| Testes | `node:test` (100% offline com adaptadores simulados) |
| Hospedagem (Fase 5) | Google Cloud (`e2-micro` Always Free em Linux) |

Detalhes em [ARCHITECTURE.md](ARCHITECTURE.md) e auditoria do projeto de referência em [docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md).

## Memória pessoal de ICE

A configuração opcional `ICE_ID` identifica ICE por um telefone ou LID já presente em `AUTHORIZED_NUMBERS`. Com esse vínculo, “帮我看看Deborah说什么” pode recuperar no privado a fala de Deborah, com autoria e data, em qualquer grupo autorizado com participação confirmada de ICE. Nas respostas e na consolidação, o Gemini identifica ICE pelo vínculo de identidade. O nome original no WhatsApp é preservado. Ambos os fluxos interpretam as datas no fuso de `TIMEZONE`. Com o campo vazio, cada conversa usa seu próprio contexto.

A menção em grupo e a interação privada de ICE acionam a consolidação depois da resposta. O SQLite registra a origem de cada nota. Mensagens anteriores à primeira presença verificável continuam disponíveis no grupo de origem. O bot, o sandbox e a avaliação usam um único `budget.db` em `DATA_DIR`. Execute um desses processos pagos por vez. O primeiro uso importa os gastos do mês dos bancos anteriores e mantém seus registros originais. O ensaio pago `npm run eval:memory` usa apenas conversas sintéticas. [Método e medições](docs/FASE4_ENSAIO_MEMORIA.md)

Uma correção recente confirmada tem precedência sobre a memória. O nome completo de um único grupo elegível restringe a consulta. Se persistir dúvida entre pessoas ou grupos, o assistente pede a ICE que o mencione junto à mensagem no grupo correspondente. O [roteiro de revalidação em modo sombra](ROADMAP.md#revalidação-em-modo-sombra) descreve as configurações, os efeitos reais e os casos de teste.

## Desenvolvimento local

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm install
npm run typecheck
npm test
npm run start:shadow          # suprime respostas de texto, com conexão e custos reais
```

Por padrão, os dados locais ficam em `%LOCALAPPDATA%\SinoBridge` no Windows (fora do OneDrive) e `~/.local/share/sinobridge` no Linux.

## Aviso

O acesso a grupos comuns do WhatsApp utiliza clientes não oficiais (como Baileys), o que viola os Termos de Uso do WhatsApp e implica risco de banimento da conta. Use um número dedicado e informe os participantes do grupo.

## Créditos e licença

Referência arquitetural: [WispBot](https://github.com/najibelmokhtari/wispbot) (MIT, © 2026 Najib El Mokhtari) — veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Repositório privado (`UNLICENSED`).
