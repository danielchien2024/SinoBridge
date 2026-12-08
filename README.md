# SinoBridge

Assistente conversacional bilíngue (**português brasileiro ⇄ chinês simplificado**) que participa de grupos do WhatsApp como um integrante virtual: acompanha as conversas, entende textos e áudios, mantém memória persistente e **só fala quando é chamado**.

> [!IMPORTANT]
> Status: **Fase 0, fundação.** Ainda não há código funcional. Veja o [ROADMAP](ROADMAP.md).

## O que ele fará

- **Traduzir sob demanda:** responda a uma mensagem (texto ou áudio) com `/t` ou `/翻译`.
- **Responder sobre o histórico:** `@SinoBridge o que o fornecedor disse ontem sobre o prazo?` A resposta vem no idioma da pergunta e cita autor e data.
- **Transcrever áudios** uma única vez e guardar o texto na memória.
- **Ficar em silêncio** em qualquer outra situação, sem gastar tokens.
- Funcionar **apenas nos grupos autorizados**.

## Stack

| Camada | Escolha |
|---|---|
| Runtime | Node.js 26 LTS, TypeScript executado nativamente (sem build) |
| WhatsApp | [Baileys](https://github.com/WhiskeySockets/Baileys) v7 (não oficial) |
| IA | Gemini API via `@google/genai` (modelo rápido + modelo inteligente) |
| Memória | SQLite embutido (`node:sqlite`) + busca FTS5 |
| Testes | `node:test` (nativo) |

Os detalhes e as justificativas estão em [ARCHITECTURE.md](ARCHITECTURE.md). A análise do projeto de referência está em [docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md).

## Pré-requisitos

- Node.js ≥ 26 (já instalado: v26.14.0)
- Um número de WhatsApp **dedicado** ao bot (necessário a partir da Fase 3)
- Uma chave da Gemini API configurada no seu `.env` local (necessária a partir da Fase 2)

## Configuração (a partir da Fase 1)

```powershell
Copy-Item .env.example .env   # preencha localmente; nunca versione o .env
npm install
npm test
```

## Aviso

O Baileys é um cliente **não oficial** do WhatsApp Web. Usá-lo viola os Termos de Uso do WhatsApp e pode levar ao banimento do número. Use um número que você aceite perder e avise os membros dos grupos de que um assistente registra as conversas.

## Créditos

Algumas decisões e padrões vieram do [WispBot](https://github.com/najibelmokhtari/wispbot) (MIT, © 2026 Najib El Mokhtari). Veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Licença

Repositório privado. A licença ainda não foi definida pelo proprietário.
