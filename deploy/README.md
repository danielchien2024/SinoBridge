# Operação no Google Cloud

Uma única VM mantém o bot, a sessão, o orçamento e a memória com o computador de origem desligado. Provisionar, instalar e importar deixam o bot parado. A ativação conecta o WhatsApp e pode consumir Gemini. Nunca execute duas instâncias da mesma sessão.

## Custo e decisão de provisionar

A estimativa de infraestrutura é **US$ 0 por mês dentro das franquias disponíveis na conta de faturamento**, independentemente dos créditos promocionais. Confira os relatórios de faturamento de todos os projetos antes de criar recursos. Um projeto dedicado ajuda a separar a infraestrutura do Gemini. Use uma conta de faturamento ativa e configure um [orçamento com alertas de custo real e previsto](https://cloud.google.com/billing/docs/how-to/budgets). A cobrança de [recursos persistentes](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) pode continuar após um alerta.

| Recurso | Escolha e limite a conferir |
| --- | --- |
| [Compute Engine e disco](https://cloud.google.com/free/docs/free-cloud-features) | Uma `e2-micro` regular em `us-east1-b`. A franquia soma as horas do mês em `us-east1`, `us-central1` e `us-west1`. Um único disco de inicialização `pd-standard` de 30 GB consome a cota de 30 GB-mês. O disco permanece se a VM for excluída. |
| [Rede](https://cloud.google.com/vpc/network-pricing) | IPv6 externo sem tarifa pelo endereço. Planejar até 1 GB/mês de saída elegível da América do Norte, com exclusões para China e Austrália. Medir o tráfego efetivo, inclusive destinos de mídia. IPv4 externo em uso a US$ 0,005/h custaria cerca de US$ 3,65 em 730 h. |
| [Cloud Storage](https://cloud.google.com/storage/pricing) | Standard regional em `us-east1`, na região da VM. Conferir 5 GB-mês, 5.000 operações A e 50.000 B na [camada gratuita](https://cloud.google.com/free/docs/free-cloud-features). Projetar a ocupação média com cerca de sete cópias diárias comprimidas. A exclusão é assíncrona e o excedente pode gerar cobrança. |
| [Cloud Monitoring](https://cloud.google.com/products/observability/pricing) | Um ponto a cada cinco minutos, cerca de 8.640 em 30 dias. Conferir os primeiros 150 MiB gratuitos da conta. O Google prevê cobrança de alertas a partir de 01/09/2027, no mínimo US$ 0,35/mês por referência de métrica, mais consultas. Reavaliar antes dessa data e desativar a política se o custo não for aprovado. |

Sem Cloud NAT, balanceador, snapshots de disco ou agente de logs. O limite mensal configurável (`MONTHLY_BUDGET_USD`, padrão US$ 100; `0` registra sem bloquear) regula a admissão de novos trabalhos na aplicação, separadamente da infraestrutura. Trabalhos já admitidos podem terminar.

### Por que Cloud Storage

O [backup nativo do WhatsApp](https://faq.whatsapp.com/481135090640375/?cms_platform=android) protege as conversas do aplicativo e [ocupa espaço da conta Google](https://support.google.com/googleone/answer/9004014?hl=pt-BR). Ele não contém os bancos locais do SinoBridge com sessão vinculada, notas, fontes e histórico financeiro. Enviá-los à parte pelo Drive aproveitaria eventual espaço livre, mas [exigiria OAuth de usuário ou um drive compartilhado](https://developers.google.com/workspace/drive/api/guides/handle-errors).

O Cloud Storage usa a identidade temporária da VM sem token pessoal. O bucket privado permite ao bot apenas criar objetos. O ciclo de vida cuida da retenção. O custo depende do volume armazenado. Acompanhe a fatura sem interromper o backup quando uma cópia crescer.

## 1. Preparar o projeto

Use uma estação com Git, Bash, [gcloud](https://cloud.google.com/sdk/docs/install) autenticado, SSH e SCP. Os exemplos usam Bash. No Windows, execute os scripts em Git Bash com o SDK no PATH. Mantenha o estado fora do repositório. Proteja o `.env` local ignorado pelo Git.

O operador precisa de permissão para ativar APIs e criar recursos no projeto. Para acesso administrativo, configure [IAP](https://cloud.google.com/iap/docs/using-tcp-forwarding) limitado à porta 22, [OS Login](https://cloud.google.com/compute/docs/oslogin/set-up-oslogin) com `roles/compute.osAdminLogin`, leitura da instância e `roles/iam.serviceAccountUser` na conta anexada. Restrinja esses acessos aos operadores. A VM usa uma identidade própria, com criação de objetos no bucket e escrita de métricas no projeto. Não gere chave de serviço.

```bash
PROJECT=seu-projeto
ZONE=us-east1-b
bash deploy/provision.sh "$PROJECT"
```

Revise o plano. Apenas após confirmar cotas, preços, permissões e autorização, execute uma vez em projeto sem recursos homônimos.

```bash
bash deploy/provision.sh "$PROJECT" --apply
```

Confirme na descrição o tipo da VM, `stackType: IPV4_IPV6`, um `networkIP` privado, `ipv6AccessConfigs` com IPv6 externo e ausência de `accessConfigs[].natIP`. Confira o disco, as rotas e o firewall. Se uma etapa falhar, confira os recursos existentes e retome pelo comando pendente do plano. A criação não apaga recursos para tentar novamente. Com a VM parada, o disco continua ocupando a franquia.

## 2. Entregar a versão

Na raiz do projeto, use um commit publicado e uma árvore limpa. Transfira o pacote pelo túnel. A VM não precisa de acesso ao GitHub. O exemplo usa um diretório local privado apontado por `WORK`.

```bash
REV=$(git rev-parse HEAD)
WORK="$HOME/sinobridge-transfer"
mkdir -m 700 -p "$WORK"
git archive --format=tar.gz -o "$WORK/$REV.tar.gz" "$REV"
IAP=(--project="$PROJECT" --zone="$ZONE" --tunnel-through-iap)
gcloud compute ssh sinobridge "${IAP[@]}" --command="install -d -m 700 stage/$REV"
gcloud compute scp "$WORK/$REV.tar.gz" "sinobridge:stage/$REV/app.tar.gz" "${IAP[@]}"
gcloud compute ssh sinobridge "${IAP[@]}"
```

Na VM Debian 13 x86-64, use uma conta administrativa comum com `sudo`. Substitua o valor de `REV` pelo SHA completo acima.

```bash
REV=sha_completo_do_commit
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils
cd "$HOME/stage/$REV"
tar -xzf app.tar.gz
bash deploy/install.sh "$REV"
```

O instalador configura [1 GiB de swap](https://manpages.debian.org/trixie/util-linux/mkswap.8.en.html) no disco existente se não houver swap ativa nem o arquivo reservado. Verifica o SHA-256 do Node, testa TLS com preferência por IPv6, instala o lockfile sem scripts de pacotes e roda os testes offline em série. Código e runtime ficam em `/opt/sinobridge/releases/<SHA>`, sob propriedade de root.

### Rede

Valide na própria VM com `node/bin/node src/ops/network.ts --ipv6-only`. O teste aceita nomes adicionais de servidores de mídia, sem URLs ou parâmetros. Testa TLS sem login ou chamadas de IA. A saída indica a família de IP utilizada. O IPv4 privado serve ao IAP e ao [acesso privado às APIs do Google](https://cloud.google.com/vpc/docs/private-google-access).

Se uma dependência essencial falhar de forma reproduzível, verifique DNS, rotas, certificados e o host de mídia real. Se precisar de IPv4 externo, [adicione um endereço efêmero](https://docs.cloud.google.com/sdk/gcloud/reference/compute/instances/add-access-config) pelo terminal administrativo. Mantenha o firewall e o IPv6. Registre custo e motivo.

```bash
gcloud compute instances add-access-config sinobridge --project="$PROJECT" --zone="$ZONE" --network-tier=PREMIUM
```

Repita `node/bin/node src/ops/network.ts` e a operação afetada. Se não houver benefício, remova o endereço com `gcloud compute instances delete-access-config sinobridge --project="$PROJECT" --zone="$ZONE" --access-config-name=external-nat`. Para repetir uma instalação incompleta, extraia o pacote em diretório novo.

## 3. Transferir a primeira instalação

Encerre o bot de origem com Ctrl+C e aguarde a saída. Na estação, use o mesmo `DATA_DIR` da instalação existente. A exportação exige um destino novo. Os comandos seguintes usam `WORK` e `IAP` definidos no passo 2.

```bash
node src/ops/state.ts export "$WORK/state"
node src/ops/state.ts check "$WORK/state/runtime"
gcloud compute ssh sinobridge "${IAP[@]}" --command='install -d -m 700 stage/private'
gcloud compute scp --recurse "$WORK/state/runtime" .env sinobridge:stage/private/ "${IAP[@]}"
```

Confira totais mensais em microdólares, contagem de lançamentos e arquivos de histórico financeiro `*.db.jsonl`. O detalhamento dos lançamentos anteriores à migração fica protegido na origem. Há também uma cópia financeira sem referências a conversas em `financial/2026-12-prior-ledgers.jsonl` no bucket privado, fora da expiração de `daily/`. Seus valores já integram `budget.db` nas linhas de migração. Nunca os some novamente. Mantenha uma cópia segura independente do `.env`. Para uma virada autorizada, pare o serviço e o temporizador antes de executar `export NOVO_DESTINO --fresh` no estado mais recente. A cópia preserva sessão e saldo e cria um banco de conversas vazio com o instante de corte. Substitua apenas o banco de conversas com o serviço parado e sem arquivos WAL/SHM antigos. A exportação preserva os originais. Para uma limpeza definitiva, descarte também cópias pendentes, marcadores de backup, objetos remotos e transferências anteriores, mantendo os arquivos financeiros. Gere e verifique um novo backup. Só restaure conjuntos posteriores ao corte com o mesmo `history_start_ms`.

Na VM, a importação recusa uma instalação existente. Confira os totais novamente. Proteja e remova as cópias temporárias da transferência após a aceitação, sem remover os originais, os arquivos financeiros ou os backups necessários.

```bash
cd "$HOME/stage/$REV"
bash deploy/import.sh "$REV" "$HOME/stage/private/runtime" "$HOME/stage/private/.env"
```

## 4. Conferir e ativar

O serviço lê `/etc/sinobridge/.env`. O systemd mantém os três bancos em `/var/lib/sinobridge`, mesmo se a origem tiver outro `DATA_DIR`. Exige sessão pareada, chave Gemini e `ICE_ID` autorizado. Deixe `WA_PAIRING_NUMBER` vazio. QR e código nunca são impressos pelo serviço. Se a sessão for revogada, pare o serviço para refazer o pareamento de forma controlada.

Antes da primeira conexão, revise o arquivo com `sudoedit /etc/sinobridge/.env`. Para o teste técnico, use os valores abaixo. A sombra suprime apenas o envio de mensagens. A presença, a gravação e as chamadas ao Gemini continuam reais.

```dotenv
WA_SHADOW_MODE=true
UNAUTHORIZED_GROUP_ACTION=ignore
REJECT_CALLS=false
WA_MARK_ONLINE=false
LOG_MESSAGE_CONTENT=false
```

Execute a prévia na VM. Ela mostra os cinco ajustes efetivos sem abrir os bancos ou conectar a sessão.

```bash
bash deploy/activate.sh "$REV"
```

Com os ajustes conferidos e a conexão autorizada, ative a versão.

```bash
bash deploy/activate.sh "$REV" --start
sudo systemctl status sinobridge.service sinobridge-maintenance.timer
sudo journalctl --namespace=sinobridge -u sinobridge -u sinobridge-maintenance -f
```

Confirme `startup.ready`, `wa.connected` e o modo esperado. **Somente após confirmação do proprietário para o piloto**, ajuste `WA_SHADOW_MODE=false` e as políticas de grupos e chamadas no mesmo arquivo. Repita a prévia e reinicie com `sudo systemctl restart sinobridge.service`. Para interromper inclusive no próximo boot, use `sudo systemctl disable --now sinobridge-maintenance.timer sinobridge.service` e confira se a manutenção terminou.

O [journal exclusivo](https://manpages.debian.org/trixie/systemd/journald.conf.5.en.html) gira diariamente com retenção de até sete dias e meta de 64 MiB em disco. Verifique `sudo journalctl --namespace=sinobridge --disk-usage`. Os identificadores nos logs são privados.

## 5. Monitorar e restaurar

Após o primeiro `backup.uploaded` e `health.ok`, crie um canal de e-mail no Monitoring. Na estação, associe o canal verificado à política abaixo. Aguarde outro ponto após criá-la. Um [alerta por ausência](https://cloud.google.com/monitoring/alerts/metric-absence) precisa desse ponto inicial.

```bash
gcloud monitoring policies create --project="$PROJECT" --policy-from-file=deploy/alert.json \
  --notification-channels="projects/$PROJECT/notificationChannels/ID"
gcloud storage ls -l "gs://$PROJECT-sinobridge/daily/"
```

A cada minuto o bot registra a conexão. Na primeira execução e a cada 24 h, prepara uma cópia online dos três bancos, em sequência. A manutenção roda a cada cinco minutos, valida, compacta e envia a cópia antes de registrar o sucesso. Se o envio falhar, a próxima execução tenta novamente com a cópia pendente. Se a verificação local falhar, a manutenção registra `backup.invalid` e descarta apenas `snapshot.ready`. A próxima verificação do bot refaz a cópia vencida. Reserve espaço para os originais, a cópia SQLite, o arquivo comprimido e as versões instaladas.

O sinal exige processo responsivo, WhatsApp conectado, mais de 2 GiB livres e backup confirmado com menos de 25 h. Pouco espaço dispara aviso sem vetar o envio. Após 20 minutos sem sinal, confira a VM, ambas as unidades, conexão, data do último objeto, permissões e faturamento. O sinal não mede a qualidade das respostas. Corrija a causa e teste com `sudo systemctl start sinobridge-maintenance.service`.

### Capacidade da e2-micro

Confira o uso durante áudio, consolidação e backup. Repita após reiniciar para verificar a swap persistente.

```bash
free -h
swapon --show
df -h /var/lib/sinobridge
vmstat 2 10
sudo systemctl show sinobridge.service -p MemoryCurrent -p MemoryPeak -p NRestarts
sudo journalctl -k -g 'oom|Out of memory|Killed process'
```

A swap absorve picos. Verifique entradas e saídas contínuas (`si`/`so`), espera por disco (`wa`), CPU e latência p95. Investigue o processo responsável antes de propor uma máquina maior. Usar swap ocasionalmente não justifica aumentar a VM.

### Restauração

A conta da VM só cria objetos. Para restauração, um operador com acesso de leitura baixa uma cópia em diretório privado. Confira a origem e o conteúdo antes de extrair. A cópia contém sessão e mensagens sensíveis. O bucket usa [criptografia do Google](https://cloud.google.com/storage/docs/encryption/default-keys), acesso uniforme, bloqueio público e [expiração](https://cloud.google.com/storage/docs/lifecycle) após sete dias. A recuperação adicional por `soft delete` está desativada. Preserve uma cópia independente antes de uma pausa prolongada.

```bash
mkdir -m 700 "$WORK/restore"
gcloud storage cp "gs://$PROJECT-sinobridge/daily/NOME.tar.gz" "$WORK/restore.tar.gz"
tar -tzf "$WORK/restore.tar.gz"
tar -xzf "$WORK/restore.tar.gz" -C "$WORK/restore" sinobridge.db wa-session.db budget.db
node src/ops/state.ts check "$WORK/restore"
```

Para recuperação real, isole a instância anterior, prefira o disco preservado e reconcilie eventuais cobranças posteriores ao backup antes de retomar. Se precisar restaurar, use o conjunto verificado no passo 3 em máquina limpa com o `.env` protegido. Uma sessão restaurada pode exigir novo pareamento. A perda possível corresponde ao tempo desde a última cópia bem-sucedida, tipicamente até um dia mais o intervalo de verificação. As cópias são consistentes por banco, feitas em sequência.

## 6. Atualizar ou reverter

Verifique o backup e o espaço livre. Repita o passo 2 para outro commit aprovado e o passo 4 para trocar o link `current`. Não repita a importação. Para reverter, execute `bash /opt/sinobridge/releases/SHA_ANTERIOR/deploy/activate.sh SHA_ANTERIOR --start` com uma versão compatível com o schema atual. Valide a reconexão e a retomada do sinal. Mantenha a versão anterior disponível. Revise mensalmente os pacotes Debian, a versão e o hash [oficiais do Node](https://nodejs.org/dist/v26.14.0/SHASUMS256.txt), o espaço das versões instaladas e a fatura sem créditos promocionais. Não há atualização automática da aplicação.
