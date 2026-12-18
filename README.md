# SinoBridge

O **ICEstente** interpreta conversas em português brasileiro e chinês simplificado no WhatsApp. Traduz, explica nuances, transcreve áudios, lê imagens e documentos sob demanda e acompanha decisões, prazos e relações de trabalho. O nome visível é configurável.

## Como usar

Em um grupo autorizado, o assistente envia automaticamente uma apresentação curta em português apenas ao ser adicionado. Para interagir, mencione o assistente ou responda a uma mensagem dele. Uma menção isolada explica a mensagem citada ou a fala anterior relevante. Figurinhas são ignoradas.

| Pedido | Exemplo no grupo |
| --- | --- |
| Explicar no contexto | `@ICEstente` (sozinho ou respondendo a uma mensagem/áudio) |
| Traduzir direto | `Olá, como você está? @ICEstente t` ou `@ICEstente t` (respondendo ou sobre a última mensagem) |
| Tirar dúvida / continuar | `@ICEstente qual foi o prazo confirmado?` ou responder a uma mensagem do assistente |
| Ver orientações de uso | `@ICEstente help` (sem custo de IA) |

No privado, os autorizadores podem escrever, falar ou encaminhar mensagens sem menção. Use `<texto> t` ou `t` (citando ou sobre a anterior) para tradução direta. Um texto encaminhado sozinho pede tradução; uma sequência de encaminhamentos próximos recebe uma explicação conjunta.

**Só ICE pode consultar outros grupos no privado.** Uma pergunta como “帮我看看 Deborah 说什么” pode recuperar falas de Deborah nos grupos autorizados em que ICE está presente. Se houver dúvida sobre a pessoa ou o assunto, mencione o assistente junto à mensagem no grupo correspondente. Cada grupo recebe respostas com o contexto do próprio grupo.

## Preparação local

Use Node.js 26 ou superior e execute os comandos na raiz do projeto. A instalação baixa as dependências. Os testes usam SQLite temporário e adaptadores simulados.

```sh
npm ci
npm test
npm run typecheck
```

Crie `.env` a partir de [`.env.example`](.env.example) somente na primeira instalação. O ambiente do processo tem precedência. Mantenha as credenciais fora do Git e do armazenamento sincronizado.

- `AUTHORIZED_NUMBERS` aceita telefones com DDI ou LIDs separados por vírgulas. Confira os identificadores reconhecidos pelo WhatsApp. Uma lista vazia impede o atendimento e pode provocar saídas de grupos.
- `ICE_ID` identifica uma única conta estável dessa lista. Vazio desativa a memória pessoal e as consultas entre grupos.
- `GEMINI_API_KEY` habilita os recursos de IA. `MONTHLY_BUDGET_USD` define o teto mensal em dólares (padrão `100`; `0` registra gastos sem bloquear). `TIMEZONE` define o horário das mensagens e das notas. `DM_DEFAULT_LANG` define o idioma de referência no privado (`pt` ou `zh`).
- `AUDIO_TRANSCRIPTION` aceita `eager` para transcrever ao receber, `lazy` sob demanda ou `off`. O limite padrão é 600 segundos. Imagens (`jpeg`, `png`, `webp` até 6 MB) e documentos (`.pdf`, `.xlsx`, `.docx`, `.csv`, `.txt` até 12 MB) são lidos sob demanda (0 download passivo na chegada). `FORWARD_BATCH_WINDOW_MS` agrupa encaminhamentos por 2,5 segundos por padrão. Zero desativa o agrupamento temporal.

## Hospedagem contínua

O [guia de implantação](deploy/README.md) cobre provisionamento no Google Cloud, transferência segura, backup, alertas, atualizações e reversão. Uma única VM mantém a sessão e os bancos SQLite mesmo com o computador de origem desligado. O serviço lê o `.env` da VM. Confira o [roteiro de validação conjunta](ROADMAP.md) e obtenha confirmação antes de habilitar envios no piloto.

## Operação local

Use um número dedicado e informe os participantes sobre o armazenamento e o processamento pelo Gemini. A integração não oficial com Baileys envolve risco de bloqueio da conta.

1. Antes de conectar, confira `UNAUTHORIZED_GROUP_ACTION` e `REJECT_CALLS`. Por padrão o bot sai de grupos sem autorizador após reconfirmação e tenta recusar chamadas.
2. Com autorização para operação real, use `npm run start:shadow`. No primeiro acesso, leia o QR do terminal com o WhatsApp ou configure `WA_PAIRING_NUMBER` para parear por código. Proteja o QR e o código como credenciais.
3. Confira `shadowMode=true` em `startup.ready` e `wa.connected`. **A sombra suprime o envio de mensagens. Conexão, saídas de grupos, recusa de chamadas, gravações e custos continuam reais.** O limite mensal configurado em `MONTHLY_BUDGET_USD` (padrão US$ 100; `0` registra sem bloquear) controla novas admissões. Trabalhos já admitidos podem elevar o gasto acima desse valor.
4. `npm start` respeita `WA_SHADOW_MODE`, cujo padrão é `true`. Use `false` somente quando o envio estiver aprovado. Encerre com Ctrl+C antes de reiniciar. Execute uma instância por diretório de dados.

Os logs JSON omitem o conteúdo por padrão. Para inspeção local autorizada, `LOG_MESSAGE_CONTENT=true` inclui textos, respostas e transcrições. Desative após o teste. A opção `--reset-session` apaga o pareamento salvo e exige nova autenticação. Reserve-a para recuperação de uma sessão inválida.

## Dados e continuidade

`DATA_DIR` aponta para o diretório local. Os padrões são `%LOCALAPPDATA%\SinoBridge` no Windows, `$XDG_DATA_HOME/sinobridge` ou `~/.local/share/sinobridge` no Linux e `~/Library/Application Support/SinoBridge` no macOS.

| Arquivo | Conteúdo a proteger |
| --- | --- |
| `sinobridge.db` | Conversas, transcrições, identidades, solicitações, notas e fontes |
| `budget.db` | Histórico financeiro e reservas. Necessário para preservar o saldo ao reinstalar ou trocar de diretório |
| `wa-session.db` | Credenciais e chaves do WhatsApp para reutilizar o pareamento |

Faça cópias consistentes com o processo encerrado, incluindo arquivos auxiliares do SQLite que ainda existam. Proteja também o `.env`. **Antes da limpeza de desenvolvimento**, preserve os lançamentos financeiros detalhados dos bancos antigos conforme o [guia de transferência](deploy/README.md). A inicialização não importa saldos de outros arquivos.

Consulte a [arquitetura](ARCHITECTURE.md) e os [critérios de aceite](ROADMAP.md). Projeto privado (`UNLICENSED`). Atribuição e licença do WispBot em [avisos de terceiros](THIRD_PARTY_NOTICES.md).
