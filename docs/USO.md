# Guia de uso do Claude2Deep

Este guia ensina a usar o Claude2Deep no dia a dia, para quem **nunca programou**. A ideia é simples: você pede as coisas ao Claude em português normal, e ele usa o DeepSeek para fazer o trabalho pesado. Você não precisa saber nomes técnicos.

Antes, faça a instalação: [INSTALACAO.md](INSTALACAO.md).

---

## Como funciona

Pense num **chefe e um assistente**.

- O **Claude** é o chefe: entende o seu pedido, planeja, divide o trabalho em partes e **revisa** tudo o que recebe.
- O **DeepSeek** é o assistente: faz o trabalho braçal em quantidade (escrever, reescrever, gerar código, traduzir, resumir). Ele é barato, por isso vale a pena deixar esse volume com ele.

Você conversa só com o chefe.

**Importante:** o DeepSeek **não vê a sua conversa** nem os seus arquivos. Ele só recebe o que o Claude **envia** em cada chamada, como uma folha de instruções entregue ao assistente.

```
   VOCÊ
     │  pede em português
     ▼
   CLAUDE ── entende, planeja e divide o trabalho
     │  envia instrução + material necessário
     ▼
   DEEPSEEK ── executa o volume (escreve, gera, traduz)
     │  devolve o resultado
     ▼
   CLAUDE ── REVISA, corrige e junta as partes
     │
     ▼
   VOCÊ ── recebe o resultado revisado
```

O conector fica **atrelado à sua conta Claude**: funciona no claude.ai, no aplicativo desktop, no celular e no Claude Code, em qualquer computador logado na mesma conta.

---

## Primeiro uso

1. Abra uma **conversa nova** no Claude.
2. No chat, confira no menu de ferramentas/conectores (perto do campo de mensagem) que o **DeepSeek Agent** está ativado.
3. Peça algo simples:

   > Use o deepseek_task para dizer olá em 3 idiomas.

A resposta traz um rodapé técnico como este:

```
[ds id=1 · fim=stop · in=120 · out=15 · ≈US$ 0.0000 · 2s · raw: https://deepseek-mcp.SEU-SUBDOMINIO.workers.dev/r/1?e=…&s=…]
```

| Campo | Significado |
|---|---|
| `id` | Número da chamada (aparece também no painel) |
| `fim` | `stop` = terminou normalmente; qualquer outro valor = resposta incompleta, e o texto vem com o aviso `⚠ Resposta CORTADA` e o motivo (`length` = limite do modelo; `insufficient_system_resource` = DeepSeek sem recursos; `content_filter` = filtro de conteúdo) |
| `in` / `out` | Tokens de entrada (o que foi enviado) e de saída (o que foi gerado, incluindo o raciocínio) |
| `≈US$` | Custo estimado da chamada |
| `2s` | Quanto o DeepSeek levou |
| `raw` | Link temporário (24 h) para baixar o texto completo, usado pelo Claude para salvar resultados em arquivo |

Quando há um **job** (veja abaixo), aparece também o acumulado daquele trabalho.

**Modelo:** o Claude2Deep usa **sempre o DeepSeek-V4.1-Flash** (identificador `deepseek-flash`), o melhor custo-benefício atual. Não há como escolher outro modelo: é uma decisão a menos para o Claude, e o custo fica previsível.

> **Diferença entre chat e Claude Code:** no Claude Code, o Claude lê seus arquivos e pode enviá-los ao DeepSeek **por link**, sem gastar tokens copiando o conteúdo (veja "Como o Claude economiza"). No chat, você cola ou anexa o material na conversa.

---

## As ferramentas

O Claude ganha sete ferramentas. **Você não precisa digitar os nomes**: basta descrever o que quer, e o Claude escolhe. Os nomes ajudam quando você quer ser específico.

| Ferramenta | Para que serve | Exemplo de pedido |
|---|---|---|
| **deepseek_task** | Uma tarefa: instrução + material. | "Peça ao DeepSeek um resumo deste texto." |
| **deepseek_batch** | A **mesma** instrução para até **25 itens** ao mesmo tempo. | "Traduza estes 20 parágrafos para o inglês usando o DeepSeek em lote." |
| **deepseek_json** | Resposta em **JSON** (dados organizados, que o Claude transforma em tabela). | "Use o DeepSeek para extrair partes, valor e vigência destes contratos." |
| **deepseek_wait** | Busca o resultado de tarefas demoradas e pega textos grandes em partes. | O Claude usa sozinho quando precisa. |
| **deepseek_upload_url** | Gera um link para o Claude enviar arquivos ao servidor com `curl` (Claude Code). | O Claude usa sozinho: "gere testes para os arquivos de src/". |
| **deepseek_script_token** | Token temporário para scripts automatizarem laços sem gastar turnos do Claude (Claude Code). | "Faça isso num script com o ds.mjs." |
| **deepseek_usage** | Mostra quanto já foi gasto e se o PARAR está ativo. | "Quanto já gastei com o DeepSeek hoje?" |

---

## Ajustes que você pode pedir

Nada disso é obrigatório: o Claude escolhe por você. Mas você pode mencionar em português.

**job: o nome do trabalho.** Agrupa todas as chamadas de um mesmo trabalho no painel, com o custo total.
*"Faça tudo no job 'artigo-previdencia'."*

**step: o nome da etapa.** Identifica cada parte no painel.
*"Marque cada seção como uma etapa."*

**preset: o perfil do assistente.**

| Preset | Quando usar |
|---|---|
| `general` | Uso geral (padrão) |
| `code` | Programação: código pronto para uso, separado por arquivo |
| `extract` | Extrair dados com fidelidade total à fonte, sem inventar |
| `draft` | Primeiros rascunhos completos, para o Claude editar |
| `translate` | Tradução fiel, sem comentários |
| `summarize` | Resumos que preservam números, prazos e obrigações |
| `review` | Crítica: aponta erros e riscos, do mais grave ao menos grave |

*"Use o preset extract."*

**reasoning: quanto o DeepSeek "pensa" antes de responder.**

| Valor | Quando usar |
|---|---|
| `off` | Tarefas mecânicas: traduzir, formatar, converter, extrair dados simples. **Bem mais rápido e barato.** |
| `low` | Tarefas simples que ainda pedem um pouco de análise |
| `high` | Padrão: redação, código, revisão |
| `max` | O que exige mais profundidade |

Exemplo real: resumir um texto com `off` levou 1 s e custou US$ 0,0002. Uma revisão de código com `low` levou 6 s e US$ 0,0017, porque o raciocínio também conta como tokens de saída.
*"Traduza com o raciocínio desligado."*

**temperature: criatividade.** Só vale com o raciocínio desligado (`off`). `0` = preciso; perto de `1` = mais variado.

**system: regra extra**, somada ao preset. *"Oriente o DeepSeek a escrever em linguagem jurídica formal."*

**deliver: como o resultado volta.** `inline` (padrão) traz o texto completo. `link` traz só uma prévia e o link de download, útil quando o Claude vai salvar o texto num arquivo e não precisa lê-lo inteiro.

---

## Como o Claude economiza

Cada palavra que o Claude **escreve** custa caro para o seu plano. Por isso o Claude2Deep evita que ele reescreva conteúdo:

- **Arquivos por link (Claude Code):** em vez de copiar o conteúdo de um arquivo para dentro do pedido, o Claude pede um link de envio (`deepseek_upload_url`), manda os arquivos com um comando `curl` e passa só os ids (`files: ["f12"]`). Para "gere testes para cada arquivo de src/", usa `item_files`: um item do lote por arquivo.
- **Reaproveitar resultados (`use_results`):** para encadear etapas (rascunho → crítica → versão final), o Claude passa o id da etapa anterior, e o servidor insere o texto sozinho.
- **Salvar sem reescrever:** para gravar um resultado num arquivo, o Claude baixa pelo link `raw` com `curl -o`, em vez de digitar o texto de novo.
- **Um comando em vez de quatro (Claude Code):** com terminal, o Claude usa o cliente `ds.mjs`: um único comando envia os arquivos, chama o DeepSeek, espera e grava o resultado. Com `--apply`, os arquivos de código da resposta já são gravados nos lugares certos. O Claude lê só uma linha de resumo. Veja a próxima seção.
- **Cache do DeepSeek:** o servidor monta o pedido com o material fixo (arquivos) primeiro e a tarefa por último. Quando os mesmos arquivos voltam em outra etapa, o DeepSeek cobra 50 vezes menos por essa parte. O painel mostra a porcentagem da entrada que veio do cache.

Você não precisa pedir nada disso: o servidor explica essas técnicas ao Claude. Mas pode reforçar: *"envie os arquivos por link em vez de colar"*.

---

## Automação: a maior economia (Claude Code)

**Por que importa:** a cada turno (cada vez que o Claude age e recebe uma resposta), ele relê a conversa inteira. Em sessões longas, como o desenvolvimento de um jogo, isso pode ser centenas de milhares de tokens **por turno**. Um laço mecânico do tipo "pedir código ao DeepSeek → aplicar → rodar os testes → mandar o erro de volta → repetir" pode custar 5, 10, 20 turnos.

**A solução:** esse laço roda num **script**, e o Claude só entra no começo (montar o pedido) e no fim (revisar). O laço inteiro custa **1 turno**, não importa quantas voltas dê.

Como funciona, sem você configurar nada:

1. O Claude pede ao servidor um **token de script temporário** (ferramenta `deepseek_script_token`). Ele vale por algumas horas e expira sozinho.
2. Ele baixa o cliente `ds.mjs` direto do seu servidor e faz o login com o token.
3. O script de laço chama o `ds.mjs`, que envia arquivos, chama o DeepSeek, espera e salva o resultado num arquivo, imprimindo só uma linha de resumo.

**Segurança do token:**
- Serve **só** para acionar o DeepSeek: não abre o painel, não emite outros tokens, **obedece ao PARAR** e aparece no painel como qualquer chamada.
- Fica salvo em `~/.claude2deep.json`, fora da pasta do projeto, para não ir parar no Git.
- Expira em até 24 h. Se você trocar a senha do servidor, todos os tokens morrem na hora.

**Exemplo real:** num teste, um script pediu ao DeepSeek uma função, aplicou, rodou os testes e verificaria o erro para pedir correção, tudo numa única ação do Claude. Custo do DeepSeek: US$ 0,0005.

Pedidos que acionam isso:

> Monte um script que gere o código com o DeepSeek, rode `npm run check` e, se falhar, mande o erro de volta ao DeepSeek até passar (máximo 5 voltas). Use o ds.mjs.

> Gere a documentação de todos os arquivos de src/ com o DeepSeek, via script, salvando em docs/api/.

**Gravar o código direto (`--apply`):** quando o DeepSeek devolve vários arquivos, cada um vem marcado com o caminho (`### src/a.js`). O `--apply` grava cada bloco no arquivo indicado, sem o Claude copiar nada. Por segurança, ele não grava fora da pasta do projeto nem dentro de `.git`, e não grava nada se a resposta veio cortada ou sem os marcadores; nesses casos a resposta fica guardada em `ds-saida/` para o Claude examinar. Revise as mudanças com `git diff` antes de aceitar.

Comandos do cliente (o Claude conhece; ficam aqui como referência):

```bash
node ds.mjs check                                   # a credencial ainda vale?
node ds.mjs task --task-file pedido.md --files src/a.js --preset code --out resposta.md
node ds.mjs task --task-file pedido.md --files src/a.js --preset code --apply   # grava os arquivos de código
node ds.mjs apply resposta.md --dry-run             # mostra o que seria gravado de uma resposta salva
node ds.mjs batch --task-file pedido.md --item-files "src/*.js" --out-dir saida/
node ds.mjs task --task "descreva a tela" --images tela.png --reasoning off --out desc.md
node ds.mjs usage
```

---

## Imagens e vídeo

O DeepSeek **enxerga imagens**: lê textos em prints, descreve fotos, interpreta gráficos, compara telas.

- **Formatos aceitos:** JPEG, PNG, GIF e WebP, até 10 MB cada e até 50 por chamada. Cada imagem conta no máximo uns 1.000 tokens de entrada, então é barato: ler uma imagem simples custou **US$ 0,0001** no teste.
- **No Claude Code:** o Claude envia as imagens com `curl` (como os arquivos de texto) e passa os ids em `images`. Imagens enviadas em `files` também são reconhecidas.
- **Links:** imagens públicas na internet podem ir direto pelo endereço `https://...`.
- **Em lote:** *"descreva cada uma destas 20 fotos"* vira um lote com uma imagem por item.
- **HEIC/AVIF** (comuns em fotos de iPhone) **não são aceitos**. O Claude converte para JPEG antes de enviar.

**Vídeo não é aceito pelo DeepSeek.** O caminho é extrair quadros do vídeo e enviá-los como imagens. No Claude Code, se o programa `ffmpeg` estiver instalado, o Claude faz isso sozinho; o servidor ensina o comando quando recebe um vídeo. Por exemplo, um quadro por segundo:

```bash
ffmpeg -i video.mp4 -vf "fps=1,scale=1024:-1" quadro_%03d.jpg
```

Para vídeos longos, use menos quadros (por exemplo `fps=1/5`, um a cada 5 segundos).

Exemplos de pedido:

> Envie estes 12 prints de tela ao DeepSeek e peça uma lista de todos os textos de erro que aparecem.

> Extraia um quadro a cada 2 segundos deste vídeo e peça ao DeepSeek para descrever o que acontece em cada trecho.

---

## Tarefas longas

Não há limite de tamanho para a resposta: cada chamada pode usar até o máximo do modelo (**384 mil tokens** no flash). Tarefas grandes podem levar minutos.

O Claude não espera uma ferramenta para sempre (o limite documentado é de 4 minutos por chamada no claude.ai e nos apps). Por isso o Claude2Deep funciona assim:

1. Cada chamada espera **até 3 minutos**.<!-- JSON simples (ex.: ds.mjs): 40 s -->
2. Se o DeepSeek terminar antes, o resultado vem direto.
3. Se não terminar, a resposta é **"⏳ AINDA EM EXECUÇÃO ... ids=[N]"**. A tarefa **continua rodando no servidor**; nada se perde.
4. O Claude busca o resultado com o `deepseek_wait`, até concluir.

Esperar mais por chamada economiza tokens do Claude: cada nova espera é um turno em que ele relê a conversa inteira. Se alguma chamada longa passar a falhar por tempo no seu aplicativo, volte à espera curta: no `wrangler.toml`, em `[vars]`, acrescente `WAIT_MS = "40000"` e publique de novo.

**Você não precisa fazer nada.** Só não peça para refazer a tarefa: isso gastaria em dobro.

Se o Claude disser que a ferramenta `deepseek_wait` não existe (lista de ferramentas antiga), diga a ele: *"use deepseek_task com task `__wait__ N`"*, trocando N pelo id. Para atualizar a lista, veja [PROBLEMAS.md](PROBLEMAS.md#6-o-claude-só-mostra-a-ferramenta-deepseek_task-lista-antiga).

Textos com mais de **40 mil caracteres** voltam em partes, e o Claude pede as seguintes sozinho.

**Tamanho × revisão:** você *pode* pedir um texto enorme de uma vez, mas costuma ser melhor pedir **por partes lógicas** (uma seção, um módulo) para o Claude revisar cada uma antes de seguir. Divida para ganhar qualidade, não por causa do tempo.

---

## O painel de consumo

Endereço (salve nos favoritos):

```
https://deepseek-mcp.SEU-SUBDOMINIO.workers.dev/painel#SUA_SENHA
```

A parte depois do `#` fica só no seu navegador; ela não é enviada ao servidor. O painel **atualiza a cada 2 segundos enquanto há chamadas rodando** (a cada 15 segundos em repouso, e pausa quando a aba não está visível, para poupar a cota gratuita do Cloudflare) e mostra:

- **Em andamento:** chamadas rodando agora, com os tokens **subindo ao vivo**.
- **Última hora / Últimas 24h / Total:** tokens, custo estimado e número de chamadas.
- **Gráfico:** tokens por minuto nos últimos 60 minutos.
- **Chamadas em andamento:** job, etapa, modelo, tempo decorrido e custo parcial.
- **Jobs:** consumo agrupado por trabalho.
- **Chamadas recentes:** status de cada uma (`ok`, `cortada`, `interrompida`, `erro`, `perdida`, `rodando`).

**Botões:**

- **■ PARAR:** interrompe **na hora** as chamadas em andamento (o texto já gerado é guardado) e **recusa novas** até você retomar. O Claude recebe a instrução de parar e perguntar a você como seguir. Use se achar que o gasto está fora de controle.
- **▶ Retomar:** libera as chamadas de novo.
- **Zerar histórico:** apaga os registros de consumo. Não funciona enquanto houver chamadas rodando.

---

## Quanto custa

Preços do DeepSeek-V4.1-Flash em **dólares por 1 milhão de tokens**:

| | Pico | Fora do pico |
|---|---|---|
| Entrada (repetida, em cache) | US$ 0,006 | US$ 0,003 |
| Entrada (nova) | US$ 0,30 | US$ 0,15 |
| Saída (inclui raciocínio) | US$ 1,20 | US$ 0,60 |

- O pico é das **01:00 às 04:00** e das **06:00 às 10:00 UTC**, em dias úteis (no horário de Brasília, UTC−3: **22:00–01:00** e **03:00–07:00**).
- O painel estima pelo preço de pico, então o gasto real tende a ser **igual ou menor**. O valor oficial fica em [platform.deepseek.com](https://platform.deepseek.com).
- "Token" é um pedaço de palavra. Um texto de 10 páginas tem alguns milhares de tokens.
- **Exemplos reais:** um conto de ~5.400 tokens custou **≈ US$ 0,007**; três guias completos deste repositório (~18 mil tokens de saída) custaram **≈ US$ 0,026**.
- O **Cloudflare** é gratuito para uso pessoal.

Lembre que o **Claude também consome** o seu plano ao orquestrar e revisar.

---

## Quando vale a pena usar e quando não

**Vale a pena:**
- Pedido **curto** e resultado **longo**: testes, documentação, rascunhos, dados de exemplo.
- **Volume repetitivo**: a mesma tarefa em muitos itens (lote).
- **Traduções** e **resumos** de muitos textos.
- **Extração de dados** de muitos documentos.

**Não vale a pena:**
- Mandar **arquivos enormes para mudar pouca coisa**: o Claude gasta para reenviar o conteúdo, e ele mesmo faria mais barato.
- Tarefas **difíceis ou sutis**: raciocínio complexo, bugs difíceis, estratégia.
- **Decisões finais**, que ficam com o Claude e com você.

---

## Bons pedidos: exemplos prontos para copiar

**1. Programação: testes**
> Leia os arquivos de src/ e use o DeepSeek em lote, com preset code, para gerar testes das funções que ainda não têm. Depois rode os testes e corrija o que falhar.

**2. Programação: documentação**
> Use o DeepSeek para escrever a documentação de cada função deste arquivo. Revise antes de aplicar.

**3. Dados: extração de contratos**
> Aqui estão 12 contratos. Use o deepseek_json para extrair partes, objeto, valor, vigência e multa de cada um. Monte uma tabela e aponte inconsistências.

**4. Texto longo em etapas**
> Escreva um artigo de 15 mil palavras sobre [tema], em etapas (job 'artigo-tema'): peça ao DeepSeek o rascunho de cada seção com preset draft, revise cada uma antes de seguir e no fim junte tudo.

**5. Jurídico com trava de verificação**
> Peça ao DeepSeek um rascunho de parecer sobre [tema], usando só as fontes que colei abaixo. Tudo o que não estiver nas fontes (decisões, números de processo, citações) deve vir marcado com [VERIFICAR]. Depois confira os pontos marcados.

**6. Tradução em lote**
> Traduza estes 20 parágrafos para o inglês usando o DeepSeek em lote, preset translate, mantendo os termos técnicos.

**7. Resumos**
> Use o DeepSeek, preset summarize, para resumir cada um destes 15 relatórios em 5 tópicos. Depois me dê as conclusões gerais.

**8. Dados de exemplo**
> Peça ao DeepSeek 200 linhas de dados fictícios de clientes (nome, cidade, data de cadastro, valor) em CSV, para testar minha planilha.

**9. Segunda opinião**
> Peça ao DeepSeek, com preset review e raciocínio max, uma crítica deste plano de projeto. Depois diga quais críticas procedem.

**10. Consumo**
> Quanto já gastei com o DeepSeek hoje? E no job 'artigo-tema'?

---

## Cuidados

- **Revise sempre.** O DeepSeek é rápido e barato, mas erra mais. Peça ao Claude para revisar, e dê a palavra final.
- **Dados sensíveis (LGPD).** Tudo o que vai ao DeepSeek é processado nos servidores da empresa DeepSeek, na China. **Não envie** dados pessoais, dados de clientes, segredos comerciais ou processos sigilosos.
- **Proteja a senha.** Quem tiver a sua senha (`MCP_SECRET`) usa os seus créditos. Não compartilhe; se vazar, troque ([INSTALACAO.md](INSTALACAO.md#trocar-a-senha)).
- **Compartilhar com amigos** é compartilhar o *repositório*, não o seu servidor: cada um instala a própria cópia, com a própria chave.
