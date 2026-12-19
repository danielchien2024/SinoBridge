# AGENTS.md — Instruções para agentes de IA neste repositório

## Contexto
SinoBridge: intérprete conversacional bilíngue pt-BR ⇄ zh-Hans com memória contextual para grupos comuns do WhatsApp. Leia [ARCHITECTURE.md](ARCHITECTURE.md) (decisões ADR) e [ROADMAP.md](ROADMAP.md) (fase atual e critérios de aceitação) antes de qualquer alteração.

## Regras invioláveis
1. **Não publicar** (`git push`, PRs, releases) sem autorização explícita do proprietário.
2. **Não modificar** `..\wispbot`. Ela serve apenas como referência de leitura.
3. **Não usar APIs pagas, não provisionar nuvem e não conectar o WhatsApp** sem autorização para a fase correspondente.
4. **Nunca** pedir, gravar ou registrar em log credenciais reais. Segredos ficam só em `.env` (ignorado pelo Git).
5. Não adicionar dependências sem justificativa no PR ou commit. Prefira as APIs nativas do Node (`node:sqlite`, `node:test`, `fetch`).
6. Não usar `child_process`, autoatualização nem servidor HTTP/painel web sem uma ADR aprovada.
7. Código portado do WispBot ou de qualquer terceiro deve: (a) levar um cabeçalho de atribuição no arquivo; (b) ser registrado em [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Convenções
- **Runtime:** Node.js ≥ 26, ESM, TypeScript executado nativamente. Só sintaxe *apagável*: sem `enum`, `namespace`, parameter properties ou decorators. Imports relativos com extensão `.ts`.
- **Arquitetura:** `src/domain` é código puro, sem I/O. Persistência em `src/memory`, controle de gastos em `src/budget`, portas e casos de uso em `src/app`, utilidades operacionais em `src/ops`. Adaptadores externos (`whatsapp/`, `ai/`) implementam apenas as portas de `src/app/ports.ts`.
- **Idioma:** código, identificadores e commits em inglês; documentação e textos para o usuário em pt-BR (e respostas bilíngues pt-BR/zh-Hans quando aplicável).
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…), pequenos e focados.
- **Testes:** `node:test` em `test/**/*.test.ts`. Todo caso de uso deve ter teste determinístico com fakes, sem rede e sem esperas artificiais por tempo fixo.
- **Logs:** JSON estruturado; **nunca** registrar o conteúdo das mensagens, legendas, nomes de arquivo, extrações ou transcrições, exceto com `LOG_MESSAGE_CONTENT=true`.
- **Dados:** tudo em `DATA_DIR` (padrão `%LOCALAPPDATA%\SinoBridge` no Windows e `~/.local/share/sinobridge` no Linux), fora do Git e do OneDrive. Notas permanentes do revisor ficam versionadas em [docs/revisor.md](docs/revisor.md); `.scratch/` é estritamente para arquivos temporários ignorados pelo Git.

## Comandos
```powershell
npm test              # testes automatizados (100% offline)
npm run typecheck     # tsc --noEmit
```

## Economia de tokens e segurança
- Autorização por presença e detecção de gatilhos são 100% determinísticas (0 chamadas de IA).
- Toda chamada de IA passa pelo `BudgetLedger` com reserva preventiva. A primeira chamada deve caber no saldo mensal configurado em `MONTHLY_BUDGET_USD` (padrão US$ 100; `0` registra sem bloquear). Cada consolidação requer admissão própria.
- Áudios são transcritos uma única vez e reutilizados; imagens (≤ 6 MB) e documentos suportados (≤ 12 MB) são extraídos sob demanda uma única vez com `gemini-4-neon` (1 por vez, cache SHA-256). `media_ref` é descartado após concluir ou em falha definitiva, e preservado em falhas transitórias.
- Envie ao modelo apenas o contexto recuperado seletivamente sob orçamento de tokens, nunca o histórico inteiro.
- Agentes: leia arquivos de forma direcionada e evite reler documentos grandes sem necessidade.

## Definição de pronto
Testes e typecheck passando, critérios de aceitação da fase atendidos, documentação atualizada (ADR, se houver decisão nova) e nenhum segredo no diff.
