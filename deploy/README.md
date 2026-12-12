# Operação no Google Cloud

A entrega prepara **uma instância em sombra**. Provisionar, importar e ativar são operações separadas. A instalação não inicia o bot. Somente a ativação conecta a sessão e permite consumo do Gemini. Não rode a mesma conta em dois computadores.

## Custo e decisão de provisionar

A estimativa de infraestrutura é **US$ 0 por mês dentro das franquias disponíveis na conta de faturamento**, independentemente dos créditos promocionais. Confira os relatórios de faturamento de todos os projetos antes de criar recursos. Um projeto dedicado ajuda a separar a infraestrutura do Gemini. Use uma conta de faturamento ativa e configure um [orçamento com alertas de custo real e previsto](https://cloud.google.com/billing/docs/how-to/budgets). A cobrança de [recursos persistentes](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) pode continuar após um alerta.

| Recurso | Escolha e limite a conferir |
| --- | --- |
| [Compute Engine e disco](https://cloud.google.com/free/docs/free-cloud-features) | Uma `e2-micro` regular em `us-east1-b`. A franquia soma as horas do mês em `us-east1`, `us-central1` e `us-west1`. Um único disco de inicialização `pd-standard` de 30 GB consome a cota de 30 GB-mês. O disco permanece se a VM for excluída. |
| [Rede](https://cloud.google.com/vpc/network-pricing) | IPv6 externo sem tarifa pelo endereço. Planejar até 1 GB/mês de saída elegível da América do Norte, com exclusões para China e Austrália. Medir o tráfego efetivo, inclusive destinos de mídia. IPv4 externo em uso a US$ 0,005/h custaria cerca de US$ 3,65 em 730 h. |
| [Cloud Storage](https://cloud.google.com/storage/pricing) | Standard regional em `us-east1`, na região da VM. Conferir 5 GB-mês, 5.000 operações A e 50.000 B na [camada gratuita](https://cloud.google.com/free/docs/free-cloud-features). Sete cópias de 450 MiB somam cerca de 3,30 GB. Exclusão por ciclo de vida é assíncrona. |
| [Cloud Monitoring](https://cloud.google.com/products/observability/pricing) | Um ponto a cada cinco minutos, cerca de 8.640 em 30 dias. Conferir os primeiros 150 MiB gratuitos da conta. O Google prevê cobrança de alertas a partir de 01/09/2027, no mínimo US$ 0,35/mês por referência de métrica, mais consultas. Reavaliar antes dessa data e desativar a política se o custo não for aprovado. |

A VM fica sem IPv4 público, Cloud NAT, balanceador, snapshots de disco e agente de logs. O [IPv4 privado](https://cloud.google.com/vpc/docs/private-google-access) permite SSH via IAP e acesso privado a APIs do Google. Para a internet geral, o caminho é IPv6. Se um destino essencial exigir IPv4, suspenda a implantação e avalie a alternativa com o proprietário. O limite de US$ 10 do Gemini é independente.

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

O instalador verifica o SHA-256 do Node Linux, testa DNS e TLS por IPv6, instala o lockfile sem scripts de pacotes e roda os testes offline em série. Código e runtime ficam em `/opt/sinobridge/releases/<SHA>`, sob propriedade de root. Verifique a conectividade da própria VM antes de levar a sessão. Repita com `node/bin/node src/ops/network.ts`. O teste aceita hosts adicionais de mídia e não autentica no WhatsApp nem faz inferência.

## 3. Transferir a primeira instalação

Encerre o bot de origem com Ctrl+C e aguarde a saída. Na estação, use o mesmo `DATA_DIR` da instalação existente. A exportação exige um destino novo. Os comandos seguintes usam `WORK` e `IAP` definidos no passo 2.

```bash
node src/ops/state.ts export "$WORK/state"
node src/ops/state.ts check "$WORK/state/runtime"
gcloud compute ssh sinobridge "${IAP[@]}" --command='install -d -m 700 stage/private'
gcloud compute scp --recurse "$WORK/state/runtime" .env sinobridge:stage/private/ "${IAP[@]}"
```

Confira totais mensais em microdólares, contagem de lançamentos e arquivos de histórico financeiro `*.db.jsonl`. Estes últimos ficam protegidos na origem e contêm o detalhe dos ledgers antigos. Evite somá-los novamente ao `budget.db`. Mantenha uma cópia segura independente do `.env`. Só depois de aprovada a limpeza, `export NOVO_DESTINO --fresh` permite preparar outro conjunto com conversas vazias, os mesmos lançamentos e a mesma sessão, preservando os originais.

Na VM, a importação recusa uma instalação existente. Confira os totais novamente. Proteja e remova as cópias temporárias da transferência após a aceitação, sem remover os originais, os arquivos financeiros ou os backups necessários.

```bash
cd "$HOME/stage/$REV"
bash deploy/import.sh "$REV" "$HOME/stage/private/runtime" "$HOME/stage/private/.env"
```

## 4. Ativar somente para a validação autorizada

```bash
bash deploy/activate.sh "$REV" --shadow
sudo systemctl status sinobridge.service sinobridge-maintenance.timer
sudo journalctl --namespace=sinobridge -u sinobridge -u sinobridge-maintenance -f
```

O serviço usa `/etc/sinobridge/.env` e `/var/lib/sinobridge`. `--managed` força sombra, ausência de conteúdo nos logs, permanência silenciosa em grupos sem autorização e recusa de chamadas desabilitada. Não imprime QR nem código. Confirme `startup.ready` e `wa.connected`. Revogação de sessão exige intervenção e novo pareamento controlado. Para interromper a operação e evitar reinício no boot, use `sudo systemctl disable --now sinobridge-maintenance.timer sinobridge.service` e confira se há manutenção em andamento.

O [journal exclusivo](https://manpages.debian.org/trixie/systemd/journald.conf.5.en.html) gira diariamente com retenção de até sete dias e meta de 64 MiB em disco. Verifique `sudo journalctl --namespace=sinobridge --disk-usage`. Os identificadores nos logs são privados.

## 5. Monitorar e restaurar

Após o primeiro `backup.uploaded` e `health.ok`, crie um canal de e-mail no Monitoring. Na estação, associe o canal verificado à política abaixo. Aguarde outro ponto após criá-la. Um [alerta por ausência](https://cloud.google.com/monitoring/alerts/metric-absence) precisa desse ponto inicial.

```bash
gcloud monitoring policies create --project="$PROJECT" --policy-from-file=deploy/alert.json \
  --notification-channels="projects/$PROJECT/notificationChannels/ID"
gcloud storage ls -l "gs://$PROJECT-sinobridge/daily/"
```

Sem sinal por 20 minutos, verifique a VM, as duas unidades, a conexão, `df -h`, a data do último objeto, permissões e faturamento. O sinal global depende do processo responsivo, WhatsApp conectado, mais de 2 GiB livres e backup atualizado. A partir de 450 MiB comprimidos, o envio é bloqueado até a revisão da franquia. Ele não mede a qualidade do Gemini. Um primeiro envio que falhe exige inspeção manual. Corrija a causa e rode `sudo systemctl start sinobridge-maintenance.service`.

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

Verifique o backup e o espaço livre. Repita o passo 2 para outro commit aprovado e o passo 4 para trocar o link `current`. Não repita a importação. Para reverter, execute `bash /opt/sinobridge/releases/SHA_ANTERIOR/deploy/activate.sh SHA_ANTERIOR --shadow` com uma versão compatível com o schema atual. Valide a reconexão e a retomada do sinal. Mantenha a versão anterior disponível. Revise mensalmente os pacotes Debian, a versão e o hash [oficiais do Node](https://nodejs.org/dist/v26.14.0/SHASUMS256.txt), o espaço das versões instaladas e a fatura sem créditos promocionais. Não há atualização automática da aplicação.
