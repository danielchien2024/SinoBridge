# SinoBridge

**Intérprete conversacional bilíngue com memória contextual** (**português brasileiro ⇄ chinês simplificado**) para grupos comuns do WhatsApp (nome visível do assistente no WhatsApp: **`ICEstente`**). Ferramenta privada e de pequena escala voltada a comunicação objetiva e sem ruídos em grupos profissionais (despachantes aduaneiros, advogados, contadores, responsáveis técnicos) e grupos de amigos.

> [!IMPORTANT]
> **A Fase 3 foi aprovada e integrada à `main`.** O adaptador Baileys v7 foi revalidado no WhatsApp em modo silencioso. A Fase 4 está em planejamento e sua implementação aguarda aprovação. O uso do Google Cloud depende da aprovação da Fase 5. [Roadmap](ROADMAP.md) · [Arquitetura](ARCHITECTURE.md)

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
| IA (Fase 2) | Gemini API via `@google/genai` (`gemini-4-hydrogen`, `thinkingLevel=LOW`, configurável) |
| Memória e busca | SQLite nativo (`node:sqlite`) + FTS5 bilíngue (suporte a termos chineses de 1+ caracteres) |
| Orçamento | Controle preventivo e persistente em SQLite (diário US\$ 2 · alerta US\$ 15 · limite mensal US\$ 20) |
| Testes | `node:test` (100% offline com adaptadores simulados) |
| Hospedagem (Fase 5) | Google Cloud (`e2-micro` Always Free em Linux) |

Detalhes em [ARCHITECTURE.md](ARCHITECTURE.md) e auditoria do projeto de referência em [docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md).

## Desenvolvimento local

```powershell
Copy-Item .env.example .env   # preencha localmente; nunca versione o .env
npm install
npm run typecheck
npm test
npm run start:shadow          # executa em modo silencioso (WA_SHADOW_MODE=true)
```

Por padrão, os dados locais ficam em `%LOCALAPPDATA%\SinoBridge` no Windows (fora do OneDrive) e `~/.local/share/sinobridge` no Linux.

## Aviso

O acesso a grupos comuns do WhatsApp utiliza clientes não oficiais (como Baileys), o que viola os Termos de Uso do WhatsApp e implica risco de banimento da conta. Use um número dedicado e informe os participantes do grupo.

## Créditos e licença

Referência arquitetural: [WispBot](https://github.com/najibelmokhtari/wispbot) (MIT, © 2026 Najib El Mokhtari) — veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Repositório privado (`UNLICENSED`).
