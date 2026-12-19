# Arquitetura do SinoBridge

Um processo Node.js executa TypeScript nativo em ESM. [`main.ts`](src/main.ts) conecta os adaptadores ao núcleo, recupera o trabalho interrompido e coordena o encerramento. Nenhum serviço de busca ou fila externo é necessário.

| Responsabilidade | Código |
| --- | --- |
| Identidade, autorização por presença, gatilhos, idioma e texto puro | [`domain`](src/domain) |
| Orquestração, autorização em tempo de execução, áudio, memória e chamadas pagas | [`app`](src/app) |
| SQLite, busca FTS5 e seleção de contexto | [`memory`](src/memory) |
| Preços, reservas e liquidação | [`budget`](src/budget) |
| Sessão, eventos e mídia do Baileys | [`whatsapp`](src/whatsapp) |
| Prompts, chamadas ao SDK Gemini e uso de tokens | [`ai`](src/ai) |
| Configuração, avisos bilíngues e logs | [`config.ts`](src/config.ts) e [`ops`](src/ops) |

Os adaptadores implementam [`WhatsAppPort` e `LlmPort`](src/app/ports.ts). Os testes substituem os adaptadores e o relógio mantendo o fluxo da aplicação e o SQLite real.

## ADR-004 · Presença e acesso

[`AuthService`](src/app/auth-service.ts) resolve telefones e LIDs pelos vínculos aprendidos do WhatsApp. Nomes de exibição servem como contexto. Somente identificadores resolvidos concedem acesso.

- Um autorizador confirmado ativa o grupo para todos os participantes. Falta de metadados ou identidade incerta suspende o processamento. Ausência confirmada inicia a espera para saída, com nova verificação após o prazo configurado. A opção `ignore` mantém o bot inativo no grupo.
- Eventos de participantes invalidam a avaliação anterior. Desconexões e reinícios exigem nova confirmação. Grupos suspensos ficam fora das consultas privadas até a reavaliação por atividade ou reconexão.
- O privado aceita apenas autorizadores. A conta de ICE depende de `ICE_ID`, estável na instalação, e libera memória pessoal e consulta entre grupos.
- A autorização é determinística. O motor verifica o acesso antes de cada tentativa paga e antes do envio. O modo sombra registra a solicitação e suas fontes sem inserir uma resposta simulada no histórico.

## ADR-005 · Persistência

[`schema.ts`](src/memory/schema.ts) cria diretamente a estrutura de conversas na versão 5 (`SCHEMA_VERSION = 5`). Bancos v5 existentes abrem sem reescrita e recebem de forma idempotente colunas anuláveis aditivas (como metadados e extração de mídia). Versões anteriores numeradas ou futuras são recusadas. Sessão e orçamento têm seus próprios arquivos e ciclos de vida.

`messages` mantém os originais, deduplicados pelo par conversa e ID do WhatsApp. `requests` registra gatilho, intenção, alvo, fontes, resultado, modelo e custo. O índice FTS5 inclui nome do remetente, texto/legenda, nome do arquivo, transcrição e extração das mensagens humanas. A busca aceita prefixos sem acentos em português e sequências de caracteres Han em chinês.

Em exportações com `--fresh`, o banco vazio recebe o instante de início em `kv.history_start_ms`. Após a virada, notificações e sincronizações anteriores ou sem data são ignoradas antes do processamento. Sincronizações posteriores mantêm o vínculo da citação sem recuperar texto embutido de um histórico apagado. O corte acompanha os backups e reinícios.

Na recuperação, solicitações interrompidas expiram e transcrições em processamento voltam ao estado compatível com o modo de áudio. A aplicação retoma as consolidações pendentes após reconfirmar o acesso.

## ADR-006 · Interação e áudio

[`engine.ts`](src/app/engine.ts) classifica a interação sem IA, ordena os pedidos por conversa e permite até três solicitações concorrentes. Figurinhas são descartadas na entrada sem gravação no banco. Em grupos, o bot responde apenas a `@menção` (incluindo sufixo `t` para tradução direta e `@bot help` a custo zero) ou resposta ao próprio bot; no privado, aceita também `<texto> t` / `t`, encaminhamentos e perguntas naturais. Ao ser adicionado a um grupo autorizado, envia automaticamente uma mensagem curta de apresentação em português (respeitando o modo sombra). Mensagens de sincronização podem compor o contexto, sem disparar respostas. A lista de alvos representa tanto uma citação quanto um lote. Uma instrução explícita pode definir idioma, formato e destinatário.

[`transcriber.ts`](src/app/transcriber.ts) atende a fila e as solicitações imediatas de áudio. A reserva da mensagem é atômica. Trabalhos em andamento e o hash SHA-256 do áudio evitam transcrições repetidas. Cada cópia conserva a própria origem e permissão. O arquivo de mídia é processado em memória. Conclusão ou falha definitiva descarta `media_ref`. A fila aguarda 30 e 90 segundos antes das duas novas tentativas em falhas transitórias.

[`media-extractor.ts`](src/app/media-extractor.ts) isola a leitura e seleção sob demanda de imagens (`jpeg`, `png`, `webp` até 6 MB) e documentos (`.pdf`, `.xlsx`, `.docx`, `.csv`, `.txt` até 12 MB), sem download passivo na chegada. Na ingestão grava apenas ponteiro mínimo (`media_ref`), MIME normalizado, nome do arquivo, tamanho e legenda; arquivos acima do limite ou fora dos formatos aceitos são recusados pelos metadados sem download, e o download sob demanda lê em fluxo contínuo abortando imediatamente ao exceder o teto do formato. A extração corre com concorrência máxima de 1 em memória, analisa exclusivamente o conteúdo do arquivo (sem legenda nem nome no prompt de extração) para reutilizar o cache SHA-256 entre conversas com segurança a custo zero, preserva legenda + nome + extração em cada mensagem e só limpa `media_ref` após sucesso ou falha definitiva (mantendo-o em falhas transitórias). Em perguntas sem citação direta, uma seleção leve (`gemini-4-hydrogen`) escolhe no máximo 3 arquivos elegíveis — limitando a busca complementar de mídias não abertas às últimas 72 horas (arquivos mais antigos só entram se já trazidos pelo contexto normal ou pela busca textual) e respeitando o isolamento de ICE em cada etapa paga e antes do envio.

## ADR-007 · Gemini e orçamento

[`pricing.ts`](src/budget/pricing.ts) fixa `gemini-4-hydrogen` (US$ 1,50 / US$ 7,50 por 1M tokens) para áudio, seleção, respostas e memória, e `gemini-4-neon` (US$ 3,00 / US$ 15,00 por 1M tokens) exclusivamente para extração de imagens e documentos. Alterar modelos exige revisar preço e testes juntos. A aplicação recusa modelos sem preço. O adaptador usa `LOW` na interação/extração/seleção e `MEDIUM` na consolidação. O mesmo limite de saída orienta a reserva e a geração de cada chamada.

[`callPaid`](src/app/paid-call.ts) exige autorização e reserva no [`BudgetLedger`](src/budget/ledger.ts). O primeiro passo pago precisa caber no teto mensal configurado por `MONTHLY_BUDGET_USD` (padrão **US$ 100**, ou `0` para registrar sem bloquear), incluindo reservas em voo. O mês segue `America/Los_Angeles`, independente do fuso das conversas.

- Um pedido admitido pode terminar seus áudios, expansão, resposta e repetição limitada mesmo ao exceder o saldo. Reutilizar uma transcrição é gratuito e não concede admissão.
- Cada transcrição passiva e cada lote de consolidação têm admissão própria. Todos usam o mesmo saldo.
- A liquidação registra microdólares inteiros. Entrada inclui áudio e saída inclui raciocínio. Ausência de métricas leva a uma estimativa. Rejeição sem cobrança libera a reserva. Falha de cobrança incerta ou interrupção conserva o valor reservado como gasto.
- O bloqueio exclusivo de `budget.db` impede que uma segunda instância liquide trabalho em curso. `budget_ledger` é a referência financeira. O custo de `requests` agrega as etapas do pedido e não deve ser somado ao do ledger.

## ADR-008 · Operação contínua

Uma VM `e2-micro` com Debian 13 em `us-east1` mantém o processo, a conexão do WhatsApp e os três bancos SQLite em disco persistente. A instância única preserva a exclusividade da sessão e do orçamento. Não há redundância entre zonas. O [sistema de arquivos local do Cloud Run](https://cloud.google.com/run/docs/container-contract) é efêmero e exigiria outra estratégia para o estado do bot.

- Uma [interface de pilha dupla](https://cloud.google.com/compute/docs/instances/create-ipv6-instance) fornece IPv6 público para saída e IPv4 privado para IAP e APIs do Google. IPv4 público é opcional para incompatibilidade comprovada. A única entrada permitida na VPC é SSH via IAP. Não há servidor HTTP. [Cloud NAT](https://cloud.google.com/nat/pricing) adicionaria custo fixo e por tráfego.
- O `systemd` supervisiona o processo sem privilégios. O Baileys recupera a conexão. O `.env` controla o comportamento local e na VM, inclusive a sombra. O diretório gerenciado de dados é compartilhado com a manutenção. Cada versão inclui runtime verificado e dependências do lockfile. A troca do link ativo preserva a configuração e os dados. A entrega por IAP dispensa GitHub na VM.
- O processo que detém o bloqueio do orçamento prepara uma cópia diária. A [API de backup do SQLite](https://nodejs.org/api/sqlite.html#sqlitebackupsourceDb-path-options) lê as próprias conexões abertas. A publicação local só ocorre após as três cópias. Um serviço de menor prioridade verifica a integridade e envia o arquivo ao Cloud Storage. A validação do [checksum](https://cloud.google.com/storage/docs/xml-api/put-object-upload) precede a confirmação de sucesso. A conta de serviço pode [criar objetos](https://cloud.google.com/storage/docs/access-control/iam-roles) sem ler ou substituir os anteriores.
- O journal do serviço tem retenção própria. A manutenção envia ao Monitoring um sinal global de saúde sem conteúdo de conversas. A política externa detecta ausência de sinal inclusive se a VM parar. Custos, procedimentos e limitações constam no [guia operacional](deploy/README.md).

## ADR-009 · Memória contextual e fontes

### Atualização incremental

A consolidação de memória é decidida dinamicamente. Ao responder em grupo ou no privado de ICE (exceto encaminhamentos), o Gemini retorna JSON estruturado `{ shouldConsolidate, reply }`:

- Quando `shouldConsolidate` é `true` (fatos novos duradouros ou alterações relevantes — decisões, prazos, valores, papéis ou correções, mesmo em uma única mensagem ou dentro de uma tradução), a conclusão do pedido e a marcação do trabalho de memória ocorrem na mesma transação. Em caso de `MAX_TOKENS`, o texto parcial é extraído com segurança para retry com limite dobrado ou aviso de truncamento sem expor JSON.
- Quando `shouldConsolidate` é `false` (perguntas, conversa fiada, traduções sem fato novo), o motor apenas avança `chats.memory_through` sem disparar consolidação (parando antes de eventuais áudios ainda em transcrição).
- Em grupos ativos com presença confirmada de ICE, acumular 30 mensagens humanas não vistas sem chamadas ao bot aciona uma consolidação em segundo plano do bloco antes de sair da janela recente.

[`MemoryWorker`](src/app/memory-worker.ts) processa os lotes fora da resposta, sem calendário fixo. O Gemini recebe notas anteriores e novidades, preserva fatos úteis com IDs de origem e pode sinalizar ausência de mudança. A memória pessoal usa declarações de ICE. Cada grupo mantém suas próprias notas.

`memory_changes.seq` ordena alterações independentemente do ID original. Uma transcrição tardia de mensagem já abrangida gera uma nova alteração. O SQLite grava notas, fontes e cursor em conjunto e retira apenas o lote confirmado. Falhas, IDs de fonte inválidos ou perda de autorização impedem o avanço. Sem pendências não há chamada.

### Seleção e isolamento

[`retrieval.ts`](src/memory/retrieval.ts) combina notas, mensagens recentes e originais sob orçamento de contexto. Reserva espaço para a atualização humana mais recente. Uma correção confirmada prevalece sobre a nota anterior. Resposta e consolidação projetam a identidade resolvida de ICE e o horário local sem alterar os registros originais.

1. Cada grupo e cada privado comum consultam apenas a própria conversa. No privado de ICE, todos os grupos ativos com sua presença confirmada são elegíveis. Para usar uma mensagem, a presença também precisa estar registrada na origem.
2. A pergunta escrita ou a transcrição da pergunta falada fornece termos. A busca privada prioriza autoria direta e atividade das últimas 24 horas, mantendo fontes antigas elegíveis. Traduções e encaminhamentos avulsos sem citação ficam locais.
3. Um nome completo e inequívoco pode restringir os grupos. O Gemini recebe as origens identificadas e, diante de ambiguidade persistente, pede que ICE mencione o assistente no grupo. A expansão bilíngue paga fica restrita a perguntas em grupos com histórico além da janela, sem alvo, continuação ou nota temática.
4. Notas derivadas de conteúdo restrito ficam no grupo. O motor verifica as fontes das notas e das respostas privadas anteriores, inclusive nas continuações. A saída de ICE bloqueia o acesso privado ao grupo mesmo se outro autorizador permanecer. O retorno não libera mensagens do período de ausência.
