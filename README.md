# SinoBridge

**Intérprete conversacional bilíngue com memória contextual** (**português brasileiro ⇄ chinês simplificado**) para grupos comuns do WhatsApp. Ferramenta privada e de pequena escala voltada a comunicação objetiva e sem ruídos em grupos profissionais (despachantes aduaneiros, advogados, contadores, responsáveis técnicos) e grupos de amigos.

> [!IMPORTANT]
> Status: **Fase 2 (adaptador Gemini, prompts e benchmarks reais) validada na branch `feat/phase-2-gemini`**, aguardando aprovação antes do merge e da Fase 3. WhatsApp e Google Cloud ainda não foram conectados. Veja [ROADMAP.md](ROADMAP.md) e [docs/FASE2_AVALIACAO.md](docs/FASE2_AVALIACAO.md).

## Como funciona

- **Compreensão contextualizada por padrão:** ao mencionar o bot isoladamente (`@SinoBridge`), ele explica a mensagem citada ou a mensagem relevante anterior considerando o histórico, nuances culturais e referências implícitas.
- **Tradução e transcrição integrais sob demanda:** `/t`, `/翻译`, `/transcrever` ou instruções explícitas em linguagem natural.
- **Perguntas sobre o histórico:** responde no idioma de quem perguntou, citando o contexto recuperado, sem inventar informações.
- **Continuidade natural:** responder a uma mensagem do próprio bot continua o assunto com o contexto anterior.
- **Encaminhamentos no privado:** mensagens e áudios encaminhados no privado por pessoas autorizadas são explicados em português brasileiro (configurável via `DM_DEFAULT_LANG`).
- **Áudios passivos:** compreende também áudios não direcionados ao bot, transcrevendo uma única vez e reutilizando o texto sem acumular arquivos de mídia.
- **Silêncio padrão e recusa de chamadas:** nunca fala sem ser chamado (0 tokens interativos) e recusa/ignora ligações e videochamadas.
- **Autorização por presença:** qualquer grupo com pelo menos uma pessoa autorizadora fica ativo para todos os membros; sem autorizador, o serviço é interrompido e o grupo é abandonado após confirmação.

## Stack

| Camada | Escolha |
|---|---|
| Runtime | Node.js 26 LTS + TypeScript executado nativamente (sem build) |
| WhatsApp (Fase 3) | Baileys v7 (preferencial, atrás de `WhatsAppPort`; Whatsmeow como Plano B) |
| IA (Fase 2) | Gemini API via `@google/genai` (`gemini-4-hydrogen`, `thinkingLevel=LOW`, configurável) |
| Memória e busca | SQLite nativo (`node:sqlite`) + FTS5 bilíngue (suporte a termos chineses de 1+ caracteres) |
| Orçamento | Controle preventivo e persistente em SQLite (diário US\$ 2 · alerta US\$ 15 · limite mensal US\$ 20) |
| Testes | `node:test` (100% offline com adaptadores simulados) |
| Hospedagem (Fase 5) | Google Cloud (`e2-micro` Always Free em Linux) |

Detalhes em [ARCHITECTURE.md](ARCHITECTURE.md) e auditoria do projeto de referência em [docs/AUDITORIA_WISPBOT.md](docs/AUDITORIA_WISPBOT.md).

## Desenvolvimento local

```powershell
Copy-Item .env.example .env   # preencha localmente; nunca versione o .env
npm install                   # instala apenas typescript e @types/node (Fase 1)
npm run typecheck
npm test
```

Por padrão, os dados locais ficam em `%LOCALAPPDATA%\SinoBridge` no Windows (fora do OneDrive) e `~/.local/share/sinobridge` no Linux.

## Aviso

O acesso a grupos comuns do WhatsApp utiliza clientes não oficiais (como Baileys), o que viola os Termos de Uso do WhatsApp e implica risco de banimento da conta. Use um número dedicado e informe os participantes do grupo.

## Créditos e licença

Referência arquitetural: [WispBot](https://github.com/najibelmokhtari/wispbot) (MIT, © 2026 Najib El Mokhtari) — veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Repositório privado (`UNLICENSED`).
