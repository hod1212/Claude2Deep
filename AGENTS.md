# AGENTS.md: guia para agentes de IA

Este arquivo é para **assistentes de IA** (Claude Code, Codex, Cursor etc.) que vão **instalar, diagnosticar ou modificar** o Claude2Deep para um usuário. Humanos: comecem pelo [README](README.md).

## Resumo

Claude2Deep é um **servidor MCP remoto** em **Cloudflare Workers** que expõe o DeepSeek (API compatível com OpenAI) como ferramentas para o Claude. O Claude orquestra e revisa; o DeepSeek executa. O servidor é registrado pelo usuário como **conector personalizado** na conta claude.ai, e por isso fica disponível no claude.ai, nos apps e no Claude Code de qualquer máquina logada na conta.

Cada usuário faz o deploy da **própria** instância, com a própria conta Cloudflare e a própria chave DeepSeek. Não existe instância compartilhada.

## Arquitetura

```
Claude (cliente MCP)
  │  POST /mcp   Authorization: Bearer <MCP_SECRET>     (JSON-RPC, Streamable HTTP, stateless)
  ▼
Worker (src/index.js) ── auth, protocolo MCP, ferramentas, painel (/painel)
  │  RPC
  ▼
Durable Object "Ledger" (src/ledger.js → src/ledger-core.js), instância única "global", SQLite
  │  - registra cada chamada (tabela calls) e o estado do PARAR (tabela kv)
  │  - executa as chamadas em segundo plano, guarda o resultado
  │  - alarme de keepalive a cada 20 s enquanto houver chamadas ativas
  │  fetch com stream (SSE)
  ▼
DeepSeek  POST {DEEPSEEK_BASE_URL}/chat/completions   (src/deepseek.js)
```

| Arquivo | Papel |
|---|---|
| `src/worker.js` | Entrypoint (`main` do wrangler): reexporta o handler e a classe `Ledger` |
| `src/index.js` | Rotas HTTP, auth, JSON-RPC MCP, definição e execução das ferramentas, presets |
| `src/ledger.js` | Casca do Durable Object (RPC + `alarm()`) |
| `src/ledger-core.js` | Lógica testável: `start`, `wait`, `run`, `state`, `execute`, `summary`, `setStopped`, `reset`, `addFiles`, `getFiles`, `getResults`, `resultText` |
| `src/deepseek.js` | `MODEL` fixo, cliente de streaming, tabela de preços (`PRICES`) e `costOf` |
| `src/dashboard.js` | HTML/JS do painel, servido em `GET /painel` |
| `tools/ds.mjs` | Cliente de linha de comando para scripts (também servido em `GET /ds.mjs`) |
| `test/ds-client.mjs` | Teste de ponta a ponta do `ds.mjs` contra o Worker em HTTP local |
| `test/smoke.mjs` | Testes (Node ≥ 22.13, usa `node:sqlite` para simular o SQLite do DO) |
| `wrangler.toml` | Config do Worker, vars, binding `LEDGER` e migração `new_sqlite_classes` |

## Decisões de projeto (não reverter sem motivo)

1. **Assíncrono com espera limitada, em dois modos (v7.2).** Toda ferramenta que chama o DeepSeek faz `ledger.start()` e depois `ledger.wait(ids, espera)`. Se não terminou, responde `⏳ AINDA EM EXECUÇÃO ... ids=[N]` e a execução continua no DO; `deepseek_wait` busca o resultado. Cada espera extra é um turno do Claude (que reenvia o contexto inteiro), então vale esperar o máximo que o cliente permite:
   - **Resposta em JSON** (cliente sem `Accept: text/event-stream`, como o `ds.mjs`): o cliente desiste se a resposta não **começar** em ~60 s, então a espera é `JSON_WAIT_MS` (40 s). **Nunca** passe de ~45 s neste modo.
   - **Resposta em stream (SSE)** (`streamToolCall`, quando o cliente aceita `text/event-stream`, só para `deepseek_task/batch/json/wait`): a resposta começa na hora, um sinal a cada 15 s mantém a conexão (`notifications/progress` se veio `_meta.progressToken`; senão um comentário SSE) e a resposta JSON-RPC é o último evento. A espera é `STREAM_WAIT_MS` (180 s), ajustável pela var `WAIT_MS` (teto de 230 s). Limites documentados dos clientes: 240 s por chamada no claude.ai/Desktop; no Claude Code, 5 min sem resposta nem progresso. Se um cliente abortar chamadas longas, defina `WAIT_MS = "40000"` no `wrangler.toml` para voltar ao comportamento antigo.
2. **Sem `max_tokens` do orquestrador.** O payload sempre usa `DEFAULT_MAX_TOKENS` (384000, o máximo do deepseek-flash); qualquer `max_tokens` recebido é ignorado. Se a API recusar (400 citando max_tokens), há uma nova tentativa com 32768. O usuário controla o gasto pelo **painel/PARAR**, e não por limites.
3. **PARAR é autoritativo.** `setStopped(true)` aborta todas as chamadas ativas (AbortController) e faz `start()` recusar novas. A mensagem `STOP_MESSAGE` instrui o orquestrador a parar e consultar o usuário. Não crie caminhos que contornem isso.
4. **Fallback `__wait__`.** O claude.ai guarda a lista de ferramentas do momento do vínculo. `deepseek_task` com `task: "__wait__ 45"` (ou `"__wait__ 45,46 offset=40000"`) equivale a `deepseek_wait`. Mantenha isso para clientes com lista antiga.
5. **Auth tolerante.** `MCP_SECRET` é comparado com `trim()`. O header aceita `Bearer <s>`, `Bearer<s>` ou `<s>`; o segredo também é aceito no caminho (`/mcp/<s>`). Tudo isso veio de falhas reais: pipe do PowerShell adiciona `\r\n`, e usuários digitam "Bearer" sem espaço. Rotas MCP sem auth respondem **404** (esconder o servidor); a API do painel responde 401.
6. **Painel sem segredo no servidor.** `/painel` é HTML estático; a senha vem no fragmento (`#`), que o navegador não envia; o JS a manda como `Authorization` para `POST /painel/api` (`summary`, `stop`, `resume`, `reset`).
7. **Paginação.** Respostas acima de 40.000 caracteres (`MAX_RETURN_CHARS`) são recortadas com instrução de `offset`; no lote, o orçamento por item é calculado para o total caber nesse limite, e JSON grande demais é entregue só por link. O motivo é o cliente: o Claude Code grava em disco (em vez de mostrar) resultados acima de 50.000 caracteres e avisa acima de ~10 mil tokens. O texto guardado por chamada é limitado a 1,5 M caracteres (limite de 2 MB por valor no SQLite do DO).
8. **Custos estimados pelo preço de pico** (`PRICES` em `src/deepseek.js`). Atualize a tabela se o DeepSeek mudar os preços.
9. **Modelo fixo.** `MODEL = "deepseek-flash"` (`src/deepseek.js`), o ID principal do **DeepSeek-V4.1-Flash** segundo a documentação oficial. Não há parâmetro `model`; qualquer valor recebido é ignorado. Não exponha escolha de modelo.
10. **Raciocínio explícito.** `reasoning`: `off` → `thinking: {type:"disabled"}` (e só então `temperature` é enviada, porque ela não tem efeito com raciocínio ligado); `low`/`max` → `reasoning_effort`; `high` (padrão) → nada é enviado. Se a API recusar esses campos (400 citando thinking/reasoning), há uma nova tentativa sem eles.
11. **O usuário é o Claude: poupe os tokens de saída dele.** O custo dominante de delegar é o Claude *reescrever* conteúdo (em `context`, ou ao salvar resultados). Por isso:
    - `deepseek_upload_url` emite uma URL assinada (HMAC-SHA256 com chave derivada do `MCP_SECRET`, validade de 60 min) para `POST /u` via `curl` (multipart com vários arquivos, ou corpo cru + `X-File-Name`). Os arquivos ficam na tabela `files` (TTL de 7 dias) e são referenciados por `files: ["f12"]` / `item_files`.
    - `use_results: [ids]` injeta resultados anteriores no contexto (encadeamento sem cópia).
    - Todo resultado traz `raw: <URL assinada, 24 h>` para `GET /r/<id>` (download com `curl -o`); `deliver: "link"` devolve só prévia + URL. No lote há **um** link para todos os itens (`/r/ID?e=…&g=12-14.16&s=…`, com `ID` no lugar do id): `g` lista os ids do lote de forma compacta e a assinatura cobre exatamente essa lista.
    - O contexto é montado no servidor (`material()` + `compose()`), **do mais estável ao mais variável (v7.3)**: frase fixa → `## Arquivos` → `## Resultados de etapas anteriores` → lista de imagens → `## Contexto` → `## Tarefa` por último. No lote: contexto comum → tarefa → item. O cabeçalho de cada arquivo é só `### Arquivo: <nome>`, **sem o id**. Motivo: o cache de contexto do DeepSeek é por prefixo e custa 50× menos que entrada nova; num laço que reenvia os mesmos arquivos com um pedido diferente a cada volta, todo o material vira prefixo repetido. Com a tarefa na frente, ou com o id (que muda a cada reenvio) no cabeçalho, nada era reaproveitado. Não ponha nada variável antes do material. O painel mostra a parcela da entrada que veio do cache.
12. **Entrada tolerante.** Clientes com schema antigo mandam listas como texto. `asList`/`asIntList` aceitam `["f1"]`, `'["f1"]'` e `'f1, f2'` em `files`, `item_files`, `use_results` e `ids` (`items` só como array JSON).
13. **Imagens (v6).** O upload detecta o tipo pelos *bytes* (`sniff()`), não pela extensão: JPEG/PNG/GIF/WebP viram `kind='image'`, guardados em base64 em pedaços de 1 M caracteres (`file_chunks`; valores do SQLite do DO têm limite de 2 MB). Vídeo (MP4/MOV/WebM/AVI) e HEIC/AVIF são recusados com 415 e instruções (extrair quadros com ffmpeg / converter para JPEG). Com imagens, o `content` do usuário vira lista `[{type:"text"}, {type:"image_url", image_url:{url}}...]` (data URL ou http(s)), **na ordem pedida**, e o texto ganha a lista "Imagens anexadas (na ordem)". Imagens em `files` são roteadas como imagem automaticamente; em `item_files`, cada imagem vira um item. Limites: 10 MB por imagem, 40 MB por envio, 50 imagens por chamada. Validado com o DeepSeek real (raciocínio `off` e padrão).
14. **Tokens de script + cliente `tools/ds.mjs` (v7): tirar laços de dentro do Claude.** O custo dominante de uma sessão longa é o reenvio do contexto a cada turno; laços mecânicos (pedir → aplicar → testar → corrigir) não devem ser turnos. `deepseek_script_token` (ou `deepseek_task` com `__script_token__ [horas]`) emite `c2d_<exp>.<HMAC(st::exp)>`, válido 1–24 h. `authorizedMcp()` devolve `"master"` (senha do conector) ou `"script"`; tokens de script acionam **só** as ferramentas MCP (painel → 401), não emitem outros tokens, obedecem ao PARAR e morrem se o `MCP_SECRET` for trocado. O cliente `tools/ds.mjs` (Node ≥ 18, sem dependências) é embutido no Worker como **texto** (regra `[[rules]] type="Text"` no `wrangler.toml`) e servido em `GET /ds.mjs`, então qualquer projeto o obtém na versão certa com `curl -so ds.mjs <origem>/ds.mjs`. Ele guarda a credencial em `~/.claude2deep.json` (fora do projeto), faz upload, chama, **espera sozinho** (`deepseek_wait` com `deliver:"link"`), baixa o texto completo pelo link `raw` e imprime uma linha. Códigos de saída: 0 ok, 1 erro, 2 PARAR, 3 token ausente/expirado. As instruções de `initialize` explicam esse fluxo para toda sessão nova (linha AUTOMAÇÃO). **v7.1:** respostas a chamadas com token de script terminam com uma linha `[ds-meta] {json}` (ids, pendentes, links, erros, PARAR, resumo, job), gerada pelo servidor depois de todo o conteúdo; o `ds.mjs` lê **só** essa linha, porque o texto gerado pelo DeepSeek (prévia/corpo) pode imitar rodapés, links `/r/N` ou "INTERROMPIDO" (defeito real encontrado em uso). O Claude no conector não recebe essa linha. Scripts devem consumir `ds.mjs --json` (1 linha JSON estável), nunca a linha de resumo legível. **v7.3: o `ds.mjs` é o caminho preferido sempre que há terminal**, não só em laços: pelas ferramentas uma delegação com arquivos custa 3 a 4 chamadas do Claude (link de envio → curl → tarefa → espera); pelo `ds.mjs` é **um** comando. Por isso as instruções de `initialize` mandam preferi-lo (linha COM TERMINAL) e o `deepseek_script_token` devolve o preparo em um comando só (baixa o cliente com o próprio Node, que funciona igual em bash e PowerShell, e faz o login). Comandos novos: `check` (credencial válida, 1 linha, código 3 se não) e `apply` / `task --apply` / `--to`, que gravam em disco os blocos `### caminho` + código da resposta (formato do preset `code`), para o Claude não redigitar nem separar arquivos. O `apply` confere tudo antes de gravar e não grava **nada** se a resposta veio cortada, se um bloco não fecha, se não há blocos com caminho ou se algum caminho é absoluto, usa `..`, cai em `.git` ou atravessa um link para fora de `--root`; nesse caso a resposta bruta fica em `ds-saida/resposta-<id>.md`. Um título comum (`### Explicação`) não é tratado como caminho. Curingas (`*`, `?`, `**`) são expandidos pelo próprio cliente, em ordem estável (o PowerShell não expande). O cliente nunca usa `process.exit()`: no Windows, encerrar à força logo após uma chamada de rede pode derrubar o Node com código de saída inválido; os erros sobem como `Exit` e viram `process.exitCode`.
15. **Instruções de `initialize` com menos de 2.000 caracteres e regras de segurança primeiro (v7.2).** Os clientes cortam instruções longas (observado: ~2.048 caracteres; o texto antigo perdia justamente "se receber INTERROMPIDO, pare", "não envie dados pessoais" e "revise sempre"). O teste verifica o tamanho com um endereço comprido. Detalhes de uso ficam nas descrições das ferramentas e na resposta do `deepseek_script_token`.
16. **Só `finish_reason: "stop"` é resposta completa (v7.2).** `length`, `content_filter`, `insufficient_system_resource` e stream encerrado sem sinal de fim ficam com status `cortada`: o texto é entregue com `⚠ Resposta CORTADA <motivo>`. O estado traz `cut`; não volte a tratar como `ok` o que não terminou em `stop`.
17. **Novas tentativas em falhas transitórias (v7.2).** 429, 500, 502, 503 e 504 do DeepSeek, e queda de rede **antes de qualquer texto**, são repetidos até 3 vezes (esperas de 2 s e 6 s; `RETRY_BASE_MS` encurta nos testes). Queda depois de texto parcial não é repetida (pagaria duas vezes). O PARAR interrompe também a espera entre tentativas.
18. **Painel barato para o Cloudflare (v7.2).** O plano gratuito limita linhas lidas e requisições por dia. Por isso: índices em `calls` (`started`, `ended`, `job` e um parcial para `status = 'rodando'`); os agregados de `summary()` ficam em memória (`cached`) e só são refeitos quando `version` muda (chamada iniciada/encerrada) ou o prazo vence; o que está rodando é somado a partir de `active`. Toda escrita que muda o estado de uma chamada precisa de `this.version++`. O painel consulta a cada 2 s só com chamadas ativas, a cada 15 s em repouso, e para com a aba oculta.
19. **Nada repetido no que o Claude lê (v7.3).** Tudo o que o servidor devolve fica na conversa e é relido a cada turno. Regras: rodapé `[ds id=N · fim=… · in=… · out=… · ≈US$ … · Ns · raw: URL]`, sem total do job (o total fica em `deepseek_usage`, no painel e no aviso de PARAR); cada link aparece **uma vez** por resposta (na entrega por link ele está no corpo, então o rodapé o omite; no lote há um link só, ver decisão 11); o resumo do lote só mostra contadores diferentes de zero; o aviso de pendente e a nota de paginação não repetem o que as instruções já dizem; `deepseek_batch` e `deepseek_json` usam `COMMON_PROPS_SHORT` (os mesmos parâmetros com descrições curtas, porque cada ferramenta pode ser carregada sozinha e precisa continuar autoexplicativa); a linha de resumo do `ds.mjs` mostra o caminho como foi passado, não o absoluto. Exceção: chamadas com token de script mantêm um link por item no lote, porque não custam tokens do Claude e cópias antigas do `ds.mjs` leem os links do texto. Antes de acrescentar texto a uma resposta, pergunte se o Claude já não sabe aquilo.

## Ferramentas MCP expostas

| Nome | Entrada principal | Comportamento |
|---|---|---|
| `deepseek_task` | `task`, `context` | Uma chamada. Atalhos p/ schema antigo: `task` = `__wait__ N[,M] [offset=K]` → `deepseek_wait`; `__upload_url__` → `deepseek_upload_url` |
| `deepseek_batch` | `task`, `items[]` e/ou `item_files[]` (≤25 no total), `shared_context` | Uma chamada por item, em paralelo; saída `=== <rótulo> (i/n) · id N ===` e, no fim, um link `raw` para o lote inteiro |
| `deepseek_json` | `task`, `schema`, `context` | `response_format: json_object`; valida/normaliza JSON no retorno |
| `deepseek_wait` | `ids[]`, `offset`, `deliver` | Espera por todos os ids (40 s em JSON, 180 s em stream); devolve concluídos e lista pendentes; reemite links |
| `deepseek_upload_url` | — | URL assinada (60 min) + exemplo de `curl` para enviar arquivos |
| `deepseek_script_token` | `hours?` | Token temporário para scripts (só com a senha do conector; ver decisão 14) |
| `deepseek_usage` | `job?` | Totais, 24 h, jobs, estado do PARAR |

Comuns (task/batch/json): `images`, `files`, `use_results`, `job`, `step`, `preset` (`general|code|extract|draft|translate|summarize|review`), `reasoning` (`off|low|high|max`), `temperature` (só com `off`), `system`, `deliver` (`inline|link`).

Rotas HTTP além de `/mcp`: `GET /` (texto fixo), `GET /painel`, `POST /painel/api`, `POST /u?e&s` (upload assinado), `GET /r/<id>?e&s` (download assinado), `GET /ds.mjs` (cliente de linha de comando, público).

## Instalar para o usuário (roteiro para o agente)

Faça no terminal do usuário, **na pasta do repositório**. Pare e peça ao usuário nas etapas marcadas com 👤: elas envolvem login, segredos ou telas que só ele pode operar. **Nunca** peça que o usuário cole a chave DeepSeek ou a senha no chat, e não as digite você: os comandos `wrangler secret put` pedem o valor no terminal do próprio usuário.

1. Verifique pré-requisitos: `node --version` (≥ 18; os testes pedem ≥ 22.13), conta Cloudflare, conta DeepSeek com saldo e chave, plano Claude com conectores personalizados.
2. `npm install` (no Windows, se a política de execução bloquear, use `npm.cmd`/`npx.cmd`).
3. `npm test`: deve imprimir `smoke: all passed`.
4. 👤 `npx wrangler login` (abre o navegador; o usuário autoriza).
5. 👤 `npx wrangler secret put DEEPSEEK_API_KEY`: o usuário cola a chave no terminal.
6. 👤 Gere a senha **no terminal do usuário**, sem exibi-la no chat se possível, e peça que ele a guarde. Windows: `-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})`; Unix: `openssl rand -hex 20`. Depois `npx wrangler secret put MCP_SECRET` (o usuário cola).
7. `npx wrangler deploy`. Na primeira vez em uma conta, o wrangler pede para registrar um subdomínio `workers.dev` (interativo) 👤. Anote a URL `https://deepseek-mcp.<sub>.workers.dev`.
8. Verifique: `GET /` → `deepseek-agent MCP server` (DNS novo pode levar 2–5 min); `POST /mcp` sem auth → 404 (esperado).
9. 👤 Oriente o cadastro no claude.ai (Configurações → Conectores → Adicionar conector personalizado): URL `.../mcp`; a verificação mostra 404 → "Continuar mesmo assim"; Autenticação "Sem login"; cabeçalho `Authorization: Bearer <senha>`; Adicionar; Vincular.
10. 👤 Painel: `https://deepseek-mcp.<sub>.workers.dev/painel#<senha>` (favoritar).
11. Teste: conversa nova, "Use o deepseek_task para dizer olá em 3 idiomas".

Se o usuário usa Claude Code **sem** conta claude.ai, o servidor também pode ser adicionado localmente: `claude mcp add --transport http deepseek https://deepseek-mcp.<sub>.workers.dev/mcp --header "Authorization: Bearer <senha>"`.

## Diagnóstico

- `npx wrangler tail`: logs ao vivo. Falha de auth registra `auth-fail <método> /mcp/ hasAuthHeader=… authLen=… secretLen=…` (sem o valor). `authLen` esperado com `Bearer ` + 40 chars = 47.
- `npx wrangler secret list`: confirma que `DEEPSEEK_API_KEY` e `MCP_SECRET` existem.
- `npx wrangler deployments list`: versão publicada.
- "Não foi possível alcançar" no Vincular → quase sempre header/senha divergentes (ver acima).
- Ferramentas novas não aparecem no cliente → lista cacheada; reconectar o conector; fallback `__wait__`.
- Chamadas `perdida` → o DO reiniciou (ex.: deploy durante execução).
- Logo após um `wrangler deploy`, o Worker já roda o código novo, mas a instância do Durable Object pode levar **alguns minutos** para ser trocada. Sintoma: respostas misturando comportamento novo (Worker) e antigo (DO), como upload de imagem voltando sem `kind`. Espere e repita antes de investigar.

## Desenvolvimento

- **Testes:** `npm test` roda `test/smoke.mjs` contra o handler real, com `LedgerCore` sobre `node:sqlite` e um DeepSeek falso em SSE (inclusive streams lentos, para PARAR/assíncrono). `env.TEST_WAIT_MS` encurta a espera nos testes, `env.TEST_KEEPALIVE_MS` o sinal periódico do stream e `env.RETRY_BASE_MS` a espera entre novas tentativas.
- **Teste de integração local:** `npx wrangler dev` roda no workerd (mesmo runtime do Cloudflare). Para não gastar créditos, suba um mock SSE e aponte `--var DEEPSEEK_BASE_URL:http://127.0.0.1:<porta>`; segredos locais vão em `.dev.vars` (git-ignored).
- **Adicionar ferramenta:** defina em `TOOLS` (`src/index.js`), trate em `callTool`, espere sempre via `present()` (que aplica a espera do modo da resposta) e, se a ferramenta esperar pelo DeepSeek, inclua-a em `WAITING_TOOLS`, cubra em `test/smoke.mjs` e documente em `docs/USO.md` e aqui. Lembre que clientes existentes só veem ferramentas novas após reconectar.
- **Mudar o schema SQLite:** apenas `ALTER TABLE ... ADD COLUMN` idempotente no construtor de `LedgerCore` (ver colunas da v4). Não mude a migração `v1` do `wrangler.toml`; classes novas exigem nova tag de migração.
- **Nunca** commite segredos. `.dev.vars`, `.wrangler/` e `node_modules/` estão no `.gitignore`.

## Segurança e privacidade

- Quem tem o `MCP_SECRET` gasta os créditos DeepSeek do dono. Não o registre em logs, URLs de issues ou mensagens.
- O conteúdo enviado ao DeepSeek sai para servidores da DeepSeek. Oriente o usuário a não enviar dados pessoais/sigilosos (LGPD).
- Endpoints sem auth: `GET /` (texto fixo) e `GET /painel` (HTML sem dados). `/u` e `/r/<id>` exigem assinatura HMAC válida e não expirada; o resto exige o segredo.
- Links `raw` (24 h) e de upload (60 min) aparecem na conversa: quem os tiver pode ler aquele resultado (no link de lote, só os resultados daquele lote) ou enviar arquivos até expirarem, mas **não** consegue acionar o DeepSeek (isso exige o `MCP_SECRET`). Trocar o `MCP_SECRET` invalida todos os links.
