# AGENTS.md — Instruções para agentes de IA neste repositório

## Contexto
SinoBridge: assistente bilíngue pt-BR ⇄ zh-Hans para grupos do WhatsApp. Leia [ARCHITECTURE.md](ARCHITECTURE.md) (decisões ADR) e [ROADMAP.md](ROADMAP.md) (fase atual e critérios de aceitação) antes de qualquer alteração.

## Regras invioláveis
1. **Não publicar** (`git push`, PRs, releases) sem autorização explícita do proprietário.
2. **Não modificar** `..\wispbot`. Ela serve apenas como referência de leitura.
3. **Não usar APIs pagas, não provisionar nuvem e não conectar o WhatsApp** sem autorização para a fase correspondente.
4. **Nunca** pedir, gravar ou registrar em log credenciais reais. Segredos ficam só em `.env` (ignorado pelo Git).
5. Não adicionar dependências sem justificativa no PR ou commit. Prefira as APIs nativas do Node (`node:sqlite`, `node:test`, `fetch`).
6. Não usar `child_process`, autoatualização nem servidor HTTP exposto sem uma ADR aprovada.
7. Código portado do WispBot ou de qualquer terceiro deve: (a) levar um cabeçalho de atribuição no arquivo; (b) ser registrado em [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Convenções
- **Runtime:** Node.js ≥ 26, ESM, TypeScript executado nativamente. Só sintaxe *apagável*: sem `enum`, `namespace`, parameter properties ou decorators. Imports relativos com extensão `.ts`.
- **Arquitetura:** `src/domain` é código puro, sem I/O. Adaptadores (`whatsapp/`, `ai/`, `memory/`) implementam portas. Casos de uso em `src/app`.
- **Idioma:** código, identificadores e commits em inglês; documentação e textos para o usuário em pt-BR; prompts podem ser bilíngues.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…), pequenos e focados.
- **Testes:** `node:test` em `test/**/*.test.ts`. Todo caso de uso deve ter teste com fakes, sem rede.
- **Logs:** pino em JSON; **nunca** registrar o conteúdo das mensagens, exceto com `LOG_MESSAGE_CONTENT=true`.
- **Dados:** tudo em `DATA_DIR`, que fica fora do Git e, de preferência, fora do OneDrive.

## Comandos
```powershell
npm test              # testes (sem rede)
npm run typecheck     # tsc --noEmit (a partir da Fase 1)
```

## Economia de tokens (produto e agentes)
- O bot não chama o LLM para mensagens que não são gatilhos.
- Use o modelo rápido por padrão; o modelo inteligente só para perguntas sobre o histórico.
- Envie ao modelo apenas o contexto recuperado (FTS + janela + resumos), nunca o histórico inteiro.
- Agentes: leia arquivos de forma direcionada e evite reler documentos grandes sem necessidade.

## Definição de pronto
Testes e typecheck passando, critérios de aceitação da fase atendidos, documentação atualizada (ADR, se houver decisão nova) e nenhum segredo no diff.
