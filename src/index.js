// Servidor MCP remoto (Streamable HTTP, stateless) que expõe o DeepSeek-V4.1-Flash como agente
// operacional do Claude. O usuário desta API é sempre o Claude: ele orquestra e revisa; o DeepSeek
// executa. Todo consumo passa pelo Durable Object Ledger (registro, PARAR, execução assíncrona).
//
// MCP:      POST /mcp            (Authorization: Bearer <MCP_SECRET>)  ou  POST /mcp/<MCP_SECRET>
// Painel:   GET  /painel#<MCP_SECRET>   (API: POST /painel/api com o mesmo header)
// Upload:   POST /u?e=..&s=..    (URL assinada, emitida por deepseek_upload_url)
// Download: GET  /r/<id>?e=..&s=.. (URL assinada, emitida em cada resultado)
// Secrets: DEEPSEEK_API_KEY, MCP_SECRET     Vars: DEEPSEEK_BASE_URL

import { DEFAULT_MAX_TOKENS, STOP_MESSAGE } from "./ledger-core.js";
import { MODEL } from "./deepseek.js";
import { DASHBOARD_HTML } from "./dashboard.js";
// No Worker, tools/ds.mjs é importado como TEXTO (regra em wrangler.toml) e servido em /ds.mjs.
// Fora do Worker (testes em Node) é um módulo comum, sem export default.
import * as dsClientModule from "../tools/ds.mjs";
const DS_CLIENT_SOURCE = dsClientModule.default;

const SERVER_INFO = { name: "deepseek-agent", version: "7.3.0" };
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// Quanto cada chamada de ferramenta espera pelo DeepSeek antes de responder "AINDA EM EXECUÇÃO"
// (o que não terminar continua no servidor e é buscado com deepseek_wait).
// - Resposta em JSON simples: o cliente desiste se a resposta não COMEÇAR em ~60 s, então a espera
//   fica em JSON_WAIT_MS.
// - Resposta em stream (SSE), usada quando o cliente aceita text/event-stream: a resposta começa na
//   hora e vale o limite por chamada do cliente (documentado: 240 s no claude.ai/Desktop; 5 min sem
//   progresso no Claude Code). A espera é STREAM_WAIT_MS, ajustável pela var WAIT_MS. Cada espera
//   extra é um turno do Claude, que reenvia o contexto inteiro: por isso vale esperar mais.
const JSON_WAIT_MS = 40000;
const STREAM_WAIT_MS = 180000;
const STREAM_WAIT_MAX_MS = 230000;
const KEEPALIVE_MS = 15000;
const WAITING_TOOLS = new Set(["deepseek_task", "deepseek_batch", "deepseek_json", "deepseek_wait"]);
// O Claude Code grava em disco (em vez de mostrar) resultados acima de 50.000 caracteres e avisa
// acima de ~10 mil tokens: o que passar daqui é paginado (offset) ou baixado pelo link raw.
const MAX_RETURN_CHARS = 40000;
const BATCH_ITEM_OVERHEAD_CHARS = 420; // cabeçalho, link raw e aviso de recorte de cada item do lote
const PREVIEW_CHARS = 600;
const BATCH_MAX_ITEMS = 25;
const LINK_TTL_MS = 24 * 3600 * 1000;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const UPLOAD_MAX_FILES = 25;
const UPLOAD_MAX_TOTAL_CHARS = 5_000_000;
const UPLOAD_MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_CALL = 50;
const MAX_IMAGE_URL_CHARS = 8192;
const VIDEO_HINT =
  "O DeepSeek não aceita vídeo, só imagens (JPEG, PNG, GIF, WebP). Extraia quadros e envie-os como imagens, " +
  'ex.: ffmpeg -i video.mp4 -vf "fps=1,scale=1024:-1" quadro_%03d.jpg (1 quadro/s; ajuste fps à duração e ' +
  "use no máximo ~50 quadros por chamada). Cite os tempos (quadro N = segundo N) na instrução.";

const REASONING = ["off", "low", "high", "max"];
const DELIVER = ["inline", "link"];

const BASE_SYSTEM =
  "Você é um agente executor subordinado a um orquestrador (outro modelo de IA), que revisará seu " +
  "trabalho. Cumpra a tarefa com precisão, sem pedir esclarecimentos: se algo for ambíguo, escolha a " +
  "interpretação mais razoável. Entregue apenas o resultado, pronto para uso, sem preâmbulos nem " +
  "comentários sobre o que você fez.";

const PRESETS = {
  general: "",
  code:
    "Você escreve código de produção: correto, idiomático, com tratamento de erros e sem " +
    "dependências desnecessárias. Siga o estilo do código fornecido no contexto. Responda com o " +
    "código em blocos ``` com a linguagem indicada; se houver vários arquivos, preceda cada bloco " +
    "com uma linha `### caminho/do/arquivo`. Explicações só se pedidas, e curtas.",
  extract:
    "Você extrai informação com fidelidade absoluta à fonte. Nunca invente: se um dado não " +
    "estiver no texto, use null ou 'não informado'. Preserve números, datas e nomes exatamente.",
  draft:
    "Você produz primeiros rascunhos claros e bem estruturados, no tom e formato pedidos. " +
    "Prefira completude a brevidade; o orquestrador vai editar.",
  translate:
    "Você traduz com fidelidade de sentido e registro, preservando formatação, termos técnicos " +
    "e nomes próprios. Não adicione notas nem comentários.",
  summarize:
    "Você resume com precisão: preserve fatos, números, prazos e obrigações; não acrescente " +
    "interpretação. Use tópicos quando ajudar a leitura.",
  review:
    "Você é um revisor crítico. Aponte erros, riscos, inconsistências e omissões de forma " +
    "objetiva e priorizada (mais grave primeiro), citando o trecho. Não reescreva o material inteiro.",
};

// --- definição das ferramentas (o leitor destas descrições é o Claude) ---

const COMMON_PROPS = {
  images: {
    type: "array",
    items: { type: "string" },
    description:
      "Imagens para o DeepSeek ver (JPEG, PNG, GIF, WebP): file_ids de upload (\"f12\") e/ou links " +
      "http(s). Imagens passadas em `files` também funcionam. Vídeo não é aceito: extraia quadros " +
      "(ffmpeg) e envie como imagens.",
  },
  files: {
    type: "array",
    items: { type: "string" },
    description:
      "Ids de arquivos enviados via deepseek_upload_url (ex.: [\"f12\",\"f13\"]). O servidor insere o " +
      "conteúdo no contexto (o DeepSeek os vê pelo nome: cite-os assim na tarefa). Prefira isto a colar " +
      "arquivos em `context`: não custa seus tokens de saída.",
  },
  use_results: {
    type: "array",
    items: { type: "integer" },
    description:
      "Ids de chamadas anteriores cujo resultado deve entrar como contexto (encadear etapas: " +
      "rascunho → crítica → versão final) sem você copiar o texto.",
  },
  job: {
    type: "string",
    description: "Nome curto do trabalho (o mesmo em todas as etapas). O painel agrupa o custo por job.",
  },
  step: { type: "string", description: "Rótulo da etapa (ex.: '2/5 testes de parser.py')." },
  preset: {
    type: "string",
    enum: Object.keys(PRESETS),
    description:
      "Perfil do executor: code, extract (fiel à fonte, sem inventar), draft, translate, summarize, " +
      "review (crítica priorizada), general (padrão).",
  },
  reasoning: {
    type: "string",
    enum: REASONING,
    description:
      "Raciocínio do modelo antes de responder. off = mais rápido e barato, para tarefas mecânicas " +
      "(tradução, formatação, extração simples, conversões); high = padrão (redação, código); " +
      "low/max = menos/mais profundidade.",
  },
  temperature: {
    type: "number",
    minimum: 0,
    maximum: 2,
    description: "Só tem efeito com reasoning='off'. 0 = determinístico; ~1 = variado.",
  },
  system: { type: "string", description: "Instrução de sistema adicional; soma-se ao preset." },
  deliver: {
    type: "string",
    enum: DELIVER,
    description:
      "inline (padrão) = texto completo na resposta. link = só prévia + URL de download (use quando " +
      "for salvar em arquivo com curl -o e não precisar ler tudo; poupa seu contexto).",
  },
};

// Os mesmos parâmetros em versão curta, para deepseek_batch e deepseek_json. Cada ferramenta pode
// ser carregada sozinha, então continua autoexplicativa; as orientações longas ficam em
// deepseek_task e nas instruções, em vez de aparecerem três vezes.
const COMMON_PROPS_SHORT = {
  images: { type: "array", items: { type: "string" }, description: "Imagens: file_ids do upload e/ou links http(s)." },
  files: { type: "array", items: { type: "string" }, description: 'Ids de arquivos enviados (ex.: ["f12"]); entram no contexto.' },
  use_results: { type: "array", items: { type: "integer" }, description: "Ids de chamadas cujo resultado entra no contexto." },
  job: { type: "string", description: "Nome do trabalho (o mesmo em todas as etapas)." },
  step: { type: "string", description: "Rótulo da etapa." },
  preset: { type: "string", enum: Object.keys(PRESETS), description: "Perfil do executor (padrão: general)." },
  reasoning: { type: "string", enum: REASONING, description: "off = tarefas mecânicas (rápido, barato); high = padrão." },
  temperature: { type: "number", minimum: 0, maximum: 2, description: "Só com reasoning='off'." },
  system: { type: "string", description: "Instrução de sistema adicional." },
  deliver: { type: "string", enum: DELIVER, description: "link = só prévia + URL para baixar (padrão: inline)." },
};

const TOOLS = [
  {
    name: "deepseek_task",
    title: "DeepSeek: executar etapa",
    description:
      "Delega UMA etapa de execução ao DeepSeek-V4.1-Flash (barato, rápido): redigir, gerar código/" +
      "testes/docs, traduzir, resumir, extrair, criticar, descrever/ler imagens (`images`). Vale a pena quando a saída esperada é muito " +
      "maior que o que você precisa enviar; não vale para pequenas edições em arquivos grandes nem para " +
      "raciocínio difícil ou decisões finais (faça você). O DeepSeek não vê a conversa nem arquivos: " +
      "passe o necessário em `context`, `files` ou `use_results`. Sempre revise o resultado. " +
      "Resposta pode vir como '⏳ AINDA EM EXECUÇÃO ids=[N]' → use deepseek_wait.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Instrução completa e autocontida." },
        context: { type: "string", description: "Material curto em texto. Para arquivos, use `files`." },
        ...COMMON_PROPS,
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "deepseek_batch",
    title: "DeepSeek: lote em paralelo",
    description:
      `Aplica a MESMA instrução a até ${BATCH_MAX_ITEMS} itens independentes, em paralelo (uma chamada ` +
      "por item). Itens podem ser textos (`items`) e/ou arquivos enviados (`item_files`, um item por " +
      "arquivo). `shared_context`/`files` vão para todos os itens. Saída numerada por item, com id; " +
      "itens pendentes são buscados com deepseek_wait.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Instrução aplicada a cada item." },
        items: { type: "array", items: { type: "string" }, description: "Itens em texto." },
        item_files: {
          type: "array",
          items: { type: "string" },
          description: "Ids de arquivos enviados; cada arquivo vira um item.",
        },
        shared_context: { type: "string", description: "Contexto comum a todos os itens." },
        ...COMMON_PROPS_SHORT,
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "deepseek_json",
    title: "DeepSeek: saída JSON",
    description:
      "Executa uma etapa em modo JSON e devolve o objeto já validado (ou a saída bruta, se inválida). " +
      "Use para extração estruturada e classificação. Descreva o formato em `schema`.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "O que extrair/produzir." },
        schema: { type: "string", description: 'Exemplo JSON ou JSON Schema. Ex.: {"nome":"string","valor":0}' },
        context: { type: "string", description: "Fonte curta em texto. Para arquivos, use `files`." },
        ...COMMON_PROPS_SHORT,
      },
      required: ["task", "schema"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "deepseek_wait",
    title: "DeepSeek: aguardar resultado",
    description:
      "Aguarda (até alguns minutos) e devolve execuções pendentes ('⏳ AINDA EM EXECUÇÃO ids=[...]'). Chame de " +
      "novo até concluir; nunca refaça a tarefa. Também pagina textos longos (`offset`) e reemite " +
      "links de download (`deliver`).",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", minItems: 1, maxItems: 50, items: { type: "integer" }, description: "Ids pendentes." },
        offset: { type: "integer", minimum: 0, description: "Texto longo (um id): continuar deste caractere." },
        deliver: { type: "string", enum: DELIVER, description: "Sobrepõe o modo de entrega original." },
      },
      required: ["ids"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "deepseek_upload_url",
    title: "DeepSeek: URL para enviar arquivos",
    description:
      "Gera uma URL assinada (60 min) para você enviar arquivos de texto e imagens com curl, sem gastar tokens de " +
      "saída copiando conteúdo. Devolve os file_ids para usar em `files` ou `item_files`. Só funciona " +
      "onde você executa comandos (ex.: Claude Code); lá, o cliente ds.mjs faz envio + tarefa + espera + " +
      "gravação em um comando só (veja deepseek_script_token).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "deepseek_script_token",
    title: "DeepSeek: token para scripts",
    description:
      "Emite um token TEMPORÁRIO (padrão 12 h, máx. 24 h) e o comando que instala o cliente ds.mjs. Com " +
      "ele, cada delegação é UM comando de terminal (envia arquivos, executa, espera, grava o resultado " +
      "e os arquivos de código) e laços (gerar → aplicar → testar → corrigir) rodam num script, sem " +
      "custar turnos seus, que reenviam todo o contexto. " +
      "O token só aciona as ferramentas do DeepSeek (passa pelo painel e obedece ao PARAR), não emite " +
      "outros tokens e expira sozinho. Só funciona onde você executa comandos (ex.: Claude Code).",
    inputSchema: {
      type: "object",
      properties: { hours: { type: "number", minimum: 1, maximum: 24, description: "Validade em horas (padrão 12)." } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "deepseek_usage",
    title: "DeepSeek: consumo",
    description:
      "Consumo de tokens e custo estimado (total, 24 h, por job) e se o usuário acionou PARAR. " +
      "Consulte ao planejar trabalhos grandes e entre etapas longas.",
    inputSchema: {
      type: "object",
      properties: { job: { type: "string", description: "Filtrar por um job." } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

// Os clientes cortam instruções longas (observado: ~2.048 caracteres). Este texto fica abaixo de
// 2.000 e traz as regras de segurança primeiro; test/smoke.mjs verifica o tamanho.
function instructionsFor(origin) {
  return [
    "Claude2Deep: delegue EXECUÇÃO ao DeepSeek-V4.1-Flash (barato); você planeja, divide e revisa.",
    "REGRAS: (1) se receber INTERROMPIDO, o usuário acionou PARAR: pare e pergunte como seguir, sem " +
      "contornar; (2) não envie dados pessoais ou sigilosos; (3) revise sempre o resultado: o DeepSeek " +
      "só vê o que você enviar ou referenciar, não a conversa.",
    "QUANDO USAR: saída esperada muito maior que o que você precisa enviar (rascunhos, testes, docs, " +
      "traduções, extrações em lote). QUANDO NÃO: pequenas edições em arquivos grandes, raciocínio " +
      "difícil, decisões finais.",
    "COM TERMINAL (ex.: Claude Code), prefira o cliente ds.mjs às ferramentas: UM comando envia os " +
      "arquivos, executa, espera e grava o resultado em disco (`--apply` grava os arquivos de código), " +
      "e você lê só 1 linha. Preparo: `node ds.mjs check`; se falhar, chame deepseek_script_token e " +
      `rode o comando que ele devolve (cliente em ${origin}/ds.mjs). AUTOMAÇÃO: laços mecânicos (gerar → ` +
      "aplicar → testar → corrigir) rodam num SCRIPT com o ds.mjs, não em turnos seus, que reenviam " +
      "todo o contexto.",
    "SEM O ds.mjs: não cole arquivos em `context` (com shell: deepseek_upload_url + curl e " +
      "`files`/`item_files`); encadeie etapas com `use_results`; para salvar em arquivo, use " +
      "deliver='link' e curl -o no link `raw`.",
    "RACIOCÍNIO: reasoning='off' em tarefas mecânicas (mais rápido e barato); padrão 'high'; 'max' só " +
      "se necessário.",
    "IMAGENS: JPEG/PNG/GIF/WebP via `images` (file_ids do upload ou links). Vídeo: extraia quadros com ffmpeg.",
    "TAREFAS LONGAS: resposta '⏳ AINDA EM EXECUÇÃO ids=[..]' → deepseek_wait (ou deepseek_task com " +
      "task '__wait__ N'); nunca refaça. Use o mesmo `job` em todas as etapas.",
    `GASTO: não há max_tokens; o usuário acompanha e pode PARAR em ${origin}/painel.`,
  ].join("\n");
}

// --- HTTP ---

export default {
  async fetch(request, env, execCtx) {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return new Response("deepseek-agent MCP server", { status: 200 });
    }

    if (url.pathname === "/painel" && request.method === "GET") {
      return new Response(DASHBOARD_HTML, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    if (url.pathname === "/painel/api") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      if (!checkSecret(request.headers.get("Authorization"), env)) return json({ error: "unauthorized" }, 401);
      return handleDashboardApi(request, env);
    }

    const dl = url.pathname.match(/^\/r\/(\d+)$/);
    if (dl && request.method === "GET") return handleDownload(Number(dl[1]), url, env);

    if (url.pathname === "/u") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      return handleUpload(request, url, env);
    }

    if (url.pathname === "/ds.mjs" && request.method === "GET") {
      if (typeof DS_CLIENT_SOURCE !== "string") return new Response("Cliente indisponível neste build.", { status: 503 });
      return new Response(DS_CLIENT_SOURCE, {
        headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    const access = await authorizedMcp(url, request, env); // "master" | "script" | null
    if (!access) {
      return new Response("Not found", { status: 404 });
    }

    if (request.method === "GET") {
      // Sem stream SSE iniciado pelo servidor neste modo stateless.
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let body;
    try {
      body = await request.json();
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }

    // Chamada que espera pelo DeepSeek, de um cliente que aceita stream: responde em SSE.
    if (wantsStream(request, body)) return streamToolCall(body, env, url.origin, access, execCtx);

    const waitMs = Math.min(JSON_WAIT_MS, streamWaitMs(env));
    const messages = Array.isArray(body) ? body : [body];
    const responses = [];
    for (const msg of messages) {
      const res = await handle(msg, env, url.origin, access, waitMs);
      if (res) responses.push(res);
    }

    if (responses.length === 0) return new Response(null, { status: 202 });
    return json(Array.isArray(body) ? responses : responses[0]);
  },
};

// --- resposta em stream (SSE) para chamadas que esperam pelo DeepSeek ---

function streamWaitMs(env) {
  const v = Number(env.WAIT_MS);
  return Number.isFinite(v) && v >= 1000 ? Math.min(v, STREAM_WAIT_MAX_MS) : STREAM_WAIT_MS;
}

function wantsStream(request, msg) {
  return (
    !Array.isArray(msg) &&
    msg?.jsonrpc === "2.0" &&
    msg.method === "tools/call" &&
    "id" in msg &&
    WAITING_TOOLS.has(msg.params?.name) &&
    /text\/event-stream/i.test(request.headers.get("Accept") || "")
  );
}

/**
 * Responde a um tools/call em SSE (Streamable HTTP): a resposta começa na hora, um sinal periódico
 * mantém a conexão viva (notifications/progress se o cliente mandou progressToken; senão um
 * comentário SSE) e a resposta JSON-RPC vai como último evento.
 */
function streamToolCall(msg, env, origin, access, execCtx) {
  const waitMs = streamWaitMs(env);
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const write = (text) => writer.write(enc.encode(text)).catch(() => {}); // cliente pode ter desconectado
  const send = (obj) => write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
  const progressToken = msg.params?._meta?.progressToken;
  const started = Date.now();

  write(": stream\n\n");
  const work = (async () => {
    const beat = setInterval(() => {
      const secs = Math.round((Date.now() - started) / 1000);
      if (progressToken == null) return write(": keep-alive\n\n");
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken, progress: secs, total: Math.round(waitMs / 1000), message: `DeepSeek trabalhando (${secs} s)` },
      });
    }, Number(env.TEST_KEEPALIVE_MS) || KEEPALIVE_MS);
    try {
      let res;
      try {
        res = await handle(msg, env, origin, access, waitMs);
      } catch (err) {
        res = rpcError(msg.id, -32603, `Erro interno: ${err?.message || err}`);
      }
      await send(res);
    } finally {
      clearInterval(beat);
      await writer.close().catch(() => {});
    }
  })();
  execCtx?.waitUntil?.(work);
  return new Response(readable, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// --- autenticação ---

function secretOf(env) {
  // trim: segredos gravados via pipe no PowerShell podem vir com \r\n no final.
  return (env.MCP_SECRET || "").trim();
}

function checkSecret(authHeader, env) {
  const secret = secretOf(env);
  if (!secret) return false;
  const auth = (authHeader || "").trim();
  // Aceita "Bearer <segredo>", "Bearer<segredo>" ou apenas "<segredo>".
  const token = auth.replace(/^bearer\s*/i, "").trim();
  return safeEqual(token, secret) || safeEqual(auth, secret);
}

/** Devolve "master" (senha do conector), "script" (token temporário) ou null. */
async function authorizedMcp(url, request, env) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "mcp") return null;
  const header = request.headers.get("Authorization");
  if (safeEqual(parts[1], secretOf(env)) || checkSecret(header, env)) return "master";
  const bearer = (header || "").trim().replace(/^bearer\s*/i, "").trim();
  if (await verifyScriptToken(env, bearer)) return "script";
  const auth = (header || "").trim();
  console.log(
    `auth-fail ${request.method} ${url.pathname.slice(0, 5)} hasAuthHeader=${Boolean(auth)} ` +
      `authLen=${auth.length} secretLen=${secretOf(env).length}`
  );
  return null;
}

// Tokens de script: "c2d_<expiraEmMs>.<assinatura>", emitidos por deepseek_script_token.
// Valem só para as ferramentas MCP (não para o painel), expiram sozinhos, não emitem novos
// tokens, e trocar o MCP_SECRET invalida todos.
async function mintScriptToken(env, ttlMs) {
  const exp = Date.now() + ttlMs;
  return { token: `c2d_${exp}.${await sign(env, `st::${exp}`)}`, exp };
}

async function verifyScriptToken(env, token) {
  const m = /^c2d_(\d+)\.([\w-]+)$/.exec(token || "");
  if (!m || !secretOf(env)) return false;
  const exp = Number(m[1]);
  if (!(exp > Date.now())) return false;
  return safeEqual(m[2], await sign(env, `st::${exp}`));
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// --- URLs assinadas (download de resultados e upload de arquivos) ---

async function sign(env, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`claude2deep-url:${secretOf(env)}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  let bin = "";
  for (const b of mac.slice(0, 18)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_");
}

async function signedUrl(env, origin, kind, id, ttl) {
  const e = Date.now() + ttl;
  const s = await sign(env, `${kind}:${id}:${e}`);
  return kind === "r" ? `${origin}/r/${id}?e=${e}&s=${s}` : `${origin}/u?e=${e}&s=${s}`;
}

async function verifySigned(env, url, kind, id) {
  if (!secretOf(env)) return false;
  const e = Number(url.searchParams.get("e"));
  const s = url.searchParams.get("s") || "";
  if (!Number.isFinite(e) || e < Date.now()) return false;
  return safeEqual(s, await sign(env, `${kind}:${id}:${e}`));
}

// --- um link para vários resultados (lote) ---
// Em vez de um link assinado por item, o lote traz um só, com ID no lugar do id. O parâmetro "g"
// lista os ids permitidos de forma compacta ("12-14.16") e a assinatura cobre exatamente essa
// lista: o link não serve para nenhum outro resultado.
function packIds(ids) {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(j > i ? `${sorted[i]}-${sorted[j]}` : `${sorted[i]}`);
    i = j;
  }
  return out.join(".");
}

function inPack(g, id) {
  return g.split(".").some((part) => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    return m && id >= Number(m[1]) && id <= Number(m[2] ?? m[1]);
  });
}

async function groupUrl(env, origin, ids, ttl) {
  const e = Date.now() + ttl;
  const g = packIds(ids);
  return `${origin}/r/ID?e=${e}&g=${g}&s=${await sign(env, `rg:${g}:${e}`)}`;
}

async function verifyGroup(env, url, id) {
  if (!secretOf(env)) return false;
  const e = Number(url.searchParams.get("e"));
  const g = url.searchParams.get("g") || "";
  if (!Number.isFinite(e) || e < Date.now() || !/^[\d.-]{1,600}$/.test(g) || !inPack(g, id)) return false;
  return safeEqual(url.searchParams.get("s") || "", await sign(env, `rg:${g}:${e}`));
}

async function handleDownload(id, url, env) {
  const ok = url.searchParams.has("g") ? await verifyGroup(env, url, id) : await verifySigned(env, url, "r", id);
  if (!ok) {
    return new Response("Link inválido ou expirado. Chame deepseek_wait com o id para gerar outro.", { status: 403 });
  }
  const text = await ledger(env).resultText(id);
  if (text == null) return new Response("Resultado não encontrado.", { status: 404 });
  return new Response(text, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function handleUpload(request, url, env) {
  if (!(await verifySigned(env, url, "u", ""))) {
    return json({ error: "URL de upload inválida ou expirada. Chame deepseek_upload_url de novo." }, 403);
  }
  const raw = []; // { name, bytes: Uint8Array }
  const type = request.headers.get("Content-Type") || "";
  try {
    if (type.includes("multipart/form-data")) {
      const form = await request.formData();
      for (const [key, value] of form.entries()) {
        if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
          raw.push({ name: value.name || key, bytes: new Uint8Array(await value.arrayBuffer()) });
        } else {
          raw.push({ name: key, bytes: new TextEncoder().encode(String(value)) });
        }
      }
    } else {
      raw.push({ name: request.headers.get("X-File-Name") || "arquivo", bytes: new Uint8Array(await request.arrayBuffer()) });
    }
  } catch (err) {
    return json({ error: `Não consegui ler o envio: ${err.message}` }, 400);
  }
  if (!raw.length) return json({ error: "Nenhum arquivo recebido." }, 400);
  if (raw.length > UPLOAD_MAX_FILES) return json({ error: `Máximo de ${UPLOAD_MAX_FILES} arquivos por envio.` }, 413);
  const totalBytes = raw.reduce((a, f) => a + f.bytes.length, 0);
  if (totalBytes > UPLOAD_MAX_TOTAL_BYTES) {
    return json({ error: `Envio grande demais (${totalBytes} bytes; máximo ${UPLOAD_MAX_TOTAL_BYTES}). Divida em vários envios.` }, 413);
  }

  const files = [];
  let textChars = 0;
  for (const f of raw) {
    const kind = sniff(f.bytes);
    if (kind.video) {
      return json({ error: `"${f.name}" é um vídeo (${kind.video}). ${VIDEO_HINT}` }, 415);
    }
    if (kind.unsupported) {
      return json({
        error: `"${f.name}" é ${kind.unsupported}, formato que o DeepSeek não aceita. Converta para JPEG ou PNG ` +
          `(ex.: ffmpeg -i foto.heic foto.jpg, ou magick foto.heic foto.jpg) e envie de novo.`,
      }, 415);
    }
    if (kind.image) {
      if (f.bytes.length > MAX_IMAGE_BYTES) {
        return json({ error: `Imagem "${f.name}" tem ${f.bytes.length} bytes; máximo ${MAX_IMAGE_BYTES}. Reduza a resolução.` }, 413);
      }
      files.push({ name: f.name, kind: "image", mime: kind.image, bytes: f.bytes.length, base64: toBase64(f.bytes) });
    } else {
      const content = new TextDecoder().decode(f.bytes);
      textChars += content.length;
      files.push({ name: f.name, content });
    }
  }
  if (textChars > UPLOAD_MAX_TOTAL_CHARS) {
    return json({ error: `Texto demais (${textChars} caracteres; máximo ${UPLOAD_MAX_TOTAL_CHARS}).` }, 413);
  }
  return json({ files: await ledger(env).addFiles(files) });
}

// Detecta o tipo pelo conteúdo (como o DeepSeek faz), não pela extensão.
function sniff(b) {
  const at = (i, ...xs) => xs.every((x, k) => b[i + k] === x);
  const ascii = (i, s) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (at(0, 0xff, 0xd8, 0xff)) return { image: "image/jpeg" };
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { image: "image/png" };
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return { image: "image/gif" };
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return { image: "image/webp" };
  if (ascii(0, "RIFF") && ascii(8, "AVI ")) return { video: "AVI" };
  if (ascii(4, "ftyp")) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (/^(avif|avis|heic|heix|hevc|mif1|msf1)/.test(brand)) return { unsupported: "HEIC/AVIF" };
    return { video: brand.startsWith("qt") ? "MOV" : "MP4" };
  }
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return { video: "WebM/MKV" };
  return {};
}

function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// --- painel ---

function ledger(env) {
  return env.LEDGER.get(env.LEDGER.idFromName("global"));
}

async function handleDashboardApi(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const l = ledger(env);
  switch (body.action || "summary") {
    case "summary":
      return json(await l.summary());
    case "stop":
      await l.setStopped(true);
      return json(await l.summary());
    case "resume":
      await l.setStopped(false);
      return json(await l.summary());
    case "reset": {
      const r = await l.reset();
      if (!r.ok) return json(r, 409);
      return json(await l.summary());
    }
    default:
      return json({ error: "ação desconhecida" }, 400);
  }
}

// --- MCP ---

async function handle(msg, env, origin, access = "master", waitMs = JSON_WAIT_MS) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return msg && "id" in msg ? rpcError(msg.id, -32600, "Invalid Request") : null;
  }
  const isNotification = !("id" in msg);
  if (isNotification) return null;

  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: instructionsFor(origin),
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call":
      return rpcResult(id, await callTool(params, env, origin, access, waitMs));
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// Atalhos via deepseek_task para clientes que guardaram uma lista de ferramentas antiga:
// task = "__wait__ 45" | "__wait__ 45,46 offset=60000" | "__upload_url__".
const WAIT_VIA_TASK = /^\s*__wait__\s+([\d,\s]+?)(?:\s+offset=(\d+))?\s*$/;
const UPLOAD_VIA_TASK = /^\s*__upload_url__\s*$/;
const TOKEN_VIA_TASK = /^\s*__script_token__(?:\s+(\d+(?:\.\d+)?))?\s*$/; // "__script_token__ 12" (horas)

async function callTool(params, env, origin, access = "master", waitMs = JSON_WAIT_MS) {
  const args = params.arguments || {};
  const ctx = { env, origin, script: access === "script", waitMs };
  switch (params.name) {
    case "deepseek_script_token":
      // Token de script não emite outro token: a renovação passa sempre pelo Claude no conector.
      if (access !== "master") return toolError("Tokens de script não podem emitir novos tokens. Peça um novo ao Claude.");
      return runScriptToken(args, ctx);
    case "deepseek_usage":
      return runUsage(args, ctx);
    case "deepseek_wait":
      return runWait(args, ctx);
    case "deepseek_upload_url":
      return runUploadUrl(ctx);
  }

  if (typeof args.task !== "string" || !args.task.trim()) return toolError("O argumento `task` é obrigatório.");
  if (params.name === "deepseek_task") {
    const w = args.task.match(WAIT_VIA_TASK);
    if (w) {
      const ids = w[1].split(/[\s,]+/).filter(Boolean).map(Number);
      return runWait({ ids, offset: w[2] ? Number(w[2]) : 0 }, ctx);
    }
    if (UPLOAD_VIA_TASK.test(args.task)) return runUploadUrl(ctx);
    const tk = args.task.match(TOKEN_VIA_TASK);
    if (tk) {
      if (access !== "master") return toolError("Tokens de script não podem emitir novos tokens. Peça um novo ao Claude.");
      return runScriptToken({ hours: tk[1] }, ctx);
    }
  }

  if (!env.DEEPSEEK_API_KEY) return toolError("DEEPSEEK_API_KEY não configurada no servidor.");
  const bad = validateCommon(args);
  if (bad) return toolError(bad);

  switch (params.name) {
    case "deepseek_task":
      return runTask(args, ctx);
    case "deepseek_batch":
      return runBatch(args, ctx);
    case "deepseek_json":
      return runJson(args, ctx);
    default:
      return toolError(`Ferramenta desconhecida: ${params.name}`);
  }
}

function validateCommon(args) {
  if (args.preset && !(args.preset in PRESETS)) {
    return `preset inválido: ${args.preset}. Use: ${Object.keys(PRESETS).join(", ")}.`;
  }
  if (args.reasoning && !REASONING.includes(args.reasoning)) {
    return `reasoning inválido: ${args.reasoning}. Use: ${REASONING.join(", ")}.`;
  }
  if (args.deliver && !DELIVER.includes(args.deliver)) {
    return `deliver inválido: ${args.deliver}. Use: ${DELIVER.join(", ")}.`;
  }
  return null;
}

async function runTask(args, ctx) {
  const m = await material(ctx.env, args);
  if (m.error) return toolError(m.error);
  const s = await start(ctx.env, args, "deepseek_task", compose(args.task, args.context, m.text), { images: m.images });
  if (!s.ok) return failure(s);
  return present(ctx, [s.id]);
}

async function runJson(args, ctx) {
  const m = await material(ctx.env, args);
  if (m.error) return toolError(m.error);
  const instructions =
    `${args.task}\n\nResponda SOMENTE com um objeto JSON válido (sem markdown, sem texto fora do JSON) ` +
    `no seguinte formato:\n${args.schema}`;
  const s = await start(ctx.env, args, "deepseek_json", compose(instructions, args.context, m.text), { json: true, images: m.images });
  if (!s.ok) return failure(s);
  return present(ctx, [s.id]);
}

async function runBatch(args, ctx) {
  // `items` como string só é aceito se for um array JSON (textos podem conter vírgulas).
  let rawItems = args.items;
  if (typeof rawItems === "string") {
    try {
      rawItems = JSON.parse(rawItems);
    } catch {
      rawItems = [rawItems];
    }
  }
  const items = (Array.isArray(rawItems) ? rawItems : []).map((text, i) => ({ label: `item ${i + 1}`, text: String(text) }));
  const itemFileIds = parseFileIds(args.item_files);
  if (itemFileIds.error) return toolError(itemFileIds.error);
  if (itemFileIds.ids.length) {
    const r = await ledger(ctx.env).getFiles(itemFileIds.ids);
    if (r.missing.length) return toolError(missingFiles(r.missing));
    for (const f of r.found) {
      // Imagem vira um item com a imagem anexada (ex.: "descreva cada foto").
      if (f.kind === "image") items.push({ label: f.name, text: `(imagem anexada: ${f.name})`, images: [{ url: f.dataUrl }] });
      else items.push({ label: f.name, text: fileBlock(f) });
    }
  }
  if (!items.length) return toolError("Informe `items` e/ou `item_files`.");
  if (items.length > BATCH_MAX_ITEMS) {
    return toolError(`Máximo de ${BATCH_MAX_ITEMS} itens por lote (recebi ${items.length}); divida em lotes.`);
  }

  const m = await material(ctx.env, args);
  if (m.error) return toolError(m.error);
  const shared = [m.text, args.shared_context].filter(Boolean).join("\n\n");

  const ids = [];
  for (let i = 0; i < items.length; i++) {
    // Prefixo comum (contexto comum, depois a tarefa) primeiro e o item por último: os itens do
    // lote, e lotes seguintes sobre o mesmo material, aproveitam o cache de contexto do DeepSeek.
    const parts = shared ? [MATERIAL_FIRST, `## Contexto comum\n${shared}`] : [];
    parts.push(`## Tarefa\n${args.task}`);
    parts.push(`## Item ${i + 1} de ${items.length}\n${items[i].text}`);
    const step = `${args.step ? args.step + " · " : ""}${items[i].label} (${i + 1}/${items.length})`;
    const images = [...m.images, ...(items[i].images || [])]; // imagens comuns + a do item
    const s = await start(ctx.env, { ...args, step }, "deepseek_batch", parts.join("\n\n"), { images });
    if (!s.ok) {
      if (!ids.length) return failure(s);
      break; // PARAR acionado no meio do disparo: devolve o que já começou
    }
    ids.push(s.id);
  }
  return present(ctx, ids, { batch: true });
}

async function runWait(args, ctx) {
  const list = asIntList(args.ids);
  const ids = Array.isArray(list) ? list : [];
  if (!ids.length) return toolError("Informe `ids`: a lista de ids devolvida pela chamada anterior.");
  if (args.deliver && !DELIVER.includes(args.deliver)) return toolError(`deliver inválido: ${args.deliver}.`);
  return present(ctx, ids, { offset: args.offset, batch: ids.length > 1, deliver: args.deliver });
}

async function runUploadUrl(ctx) {
  const url = await signedUrl(ctx.env, ctx.origin, "u", "", UPLOAD_TTL_MS);
  const until = new Date(Date.now() + UPLOAD_TTL_MS).toISOString().slice(11, 16);
  return toolText(
    [
      `Envie com (link válido até ${until} UTC; no PowerShell use curl.exe; o \`filename\` vira o nome do arquivo):`,
      `curl -s -X POST "${url}" -F "f=@src/a.py;filename=src/a.py" -F "f=@src/b.py;filename=src/b.py"`,
      `Aceita texto (UTF-8) e imagens (JPEG/PNG/GIF/WebP, até 10 MB cada), até ${UPLOAD_MAX_FILES} arquivos por envio; expiram em 7 dias.`,
      'Resposta: {"files":[{"file_id":"f12","name":"src/a.py","chars":1234}, ...]}. Use os ids em `files`, `images` ou `item_files`.',
    ].join("\n")
  );
}

async function runScriptToken(args, ctx) {
  const hours = Math.min(24, Math.max(1, Number(args.hours) || 12));
  const { token, exp } = await mintScriptToken(ctx.env, hours * 3600 * 1000);
  const o = ctx.origin;
  // O download usa o próprio Node (funciona igual em bash e PowerShell, onde `curl` é outro comando)
  // e os dois passos vão numa linha só, separados por ";": um único comando para o Claude.
  return toolText(
    [
      `Token de script (válido até ${new Date(exp).toISOString().slice(0, 16).replace("T", " ")} UTC). Preparo, em UM comando:`,
      `  node -e "fetch('${o}/ds.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('ds.mjs',t))"; node ds.mjs login --url ${o} --token ${token}`,
      "",
      "Depois, cada delegação é um comando (envia os arquivos, espera o DeepSeek, grava e imprime 1 linha):",
      "  node ds.mjs task --task-file pedido.md --files src/a.js src/b.js --preset code --apply   (grava os arquivos \"### caminho\" da resposta)",
      "  node ds.mjs task --task-file pedido.md --files notas.md --out resposta.md --job X --step Y",
      '  node ds.mjs batch --task-file pedido.md --item-files "src/*.js" --out-dir saida/',
      "  node ds.mjs check   (credencial ainda válida?)",
      "Em scripts, acrescente --json (1 linha JSON estável). Saída: 0 ok · 1 erro · 2 PARAR · 3 token ausente/expirado.",
      "`node ds.mjs` mostra todas as opções (--to, --root, --dry-run, --images, --schema-file, --use-results…).",
      "",
      "Não grave o token em arquivos do projeto nem em commits; ao expirar, peça outro. Ele aciona só as " +
        "ferramentas do DeepSeek (registrado no painel, obedece ao PARAR) e não emite outros tokens.",
    ].join("\n")
  );
}

async function runUsage(args, ctx) {
  const s = await ledger(ctx.env).summary();
  const t = (x) => `${x.calls} chamadas · in=${x.in_tok} · out=${x.out_tok} · ≈US$ ${fmtUsd(x.cost)}`;
  const lines = [
    `Estado: ${s.stopped ? "⛔ PARADO pelo usuário (novas chamadas são recusadas)" : "liberado"}`,
    `Total: ${t(s.total)}`,
    `24 h: ${t(s.day)}`,
    `Em andamento: ${s.active.length}${s.active.length ? ` (ids ${s.active.map((a) => a.id).join(", ")})` : ""}`,
  ];
  const jobs = args.job ? s.jobs.filter((j) => j.job === args.job) : s.jobs.slice(0, 10);
  if (jobs.length) {
    lines.push("Jobs:");
    for (const j of jobs) lines.push(`- ${j.job}: ${t(j)}`);
  }
  lines.push(`Modelo: ${MODEL} (DeepSeek-V4.1-Flash). Custos estimados pelo preço de pico (fora do pico ≈ metade).`);
  return toolText(lines.join("\n"));
}

// --- montagem do contexto (arquivos enviados e resultados anteriores) ---

/**
 * Aceita lista de verdade ou lista serializada como texto ('["f1","f2"]' ou 'f1, f2'): clientes com
 * lista de ferramentas antiga (sem o parâmetro no schema) enviam o valor como string.
 */
function asList(v) {
  if (v == null || Array.isArray(v)) return v;
  if (typeof v === "number") return [v];
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (s.startsWith("[")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return s.split(/[\s,]+/).filter(Boolean);
}

function asIntList(v) {
  const list = asList(v);
  return Array.isArray(list) ? list.map((x) => Number(x)).filter(Number.isInteger) : list;
}

function parseFileIds(list) {
  list = asList(list);
  if (list == null) return { ids: [] };
  if (!Array.isArray(list)) return { error: "`files`/`item_files` deve ser uma lista de ids (ex.: [\"f12\"])." };
  const ids = [];
  for (const v of list) {
    const m = String(v).trim().match(/^f?(\d+)$/i);
    if (!m) return { error: `Id de arquivo inválido: ${v}. Use os file_ids devolvidos pelo upload (ex.: "f12").` };
    ids.push(Number(m[1]));
  }
  return { ids };
}

function missingFiles(ids) {
  return (
    `Arquivos não encontrados: ${ids.map((i) => "f" + i).join(", ")}. Eles expiram em 7 dias; ` +
    "envie de novo com deepseek_upload_url."
  );
}

// Sem o id no cabeçalho: o mesmo arquivo reenviado (id novo) gera exatamente o mesmo texto, e o
// prefixo do prompt continua batendo no cache de contexto do DeepSeek.
function fileBlock(f) {
  return `### Arquivo: ${f.name}\n\`\`\`\n${f.content}\n\`\`\``;
}

/**
 * Monta o material de contexto: texto (arquivos de texto + resultados anteriores) e imagens
 * (`images` + imagens que vierem em `files`). Devolve { text, images: [{ url, label }] } ou { error }.
 */
async function material(env, args) {
  const parts = [];
  const images = [];

  // `images`: ids de imagens enviadas ("f12") e/ou links http(s).
  const imgList = asList(args.images);
  if (imgList != null) {
    if (!Array.isArray(imgList)) return { error: "`images` deve ser uma lista de ids (\"f12\") e/ou links http(s)." };
    // Preserva a ordem pedida: a lista "Imagens anexadas" numera as imagens nessa ordem.
    const slots = [];
    const ids = [];
    for (const v of imgList) {
      const s = String(v).trim();
      if (/^https?:\/\//i.test(s)) {
        if (s.length > MAX_IMAGE_URL_CHARS) return { error: `Link de imagem longo demais (máximo ${MAX_IMAGE_URL_CHARS} caracteres).` };
        slots.push({ url: s, label: s.slice(0, 80) });
      } else {
        const m = s.match(/^f?(\d+)$/i);
        if (!m) return { error: `Imagem inválida: ${s}. Use file_ids do upload ("f12") ou links http(s).` };
        slots.push({ id: Number(m[1]) });
        ids.push(Number(m[1]));
      }
    }
    if (ids.length) {
      const r = await ledger(env).getFiles(ids);
      if (r.missing.length) return { error: missingFiles(r.missing) };
      const notImg = r.found.filter((f) => f.kind !== "image");
      if (notImg.length) {
        return { error: `Não são imagens: ${notImg.map((f) => `f${f.id} (${f.name})`).join(", ")}. Passe-os em \`files\`.` };
      }
      const byId = new Map(r.found.map((f) => [f.id, f]));
      for (const slot of slots) {
        if (slot.id == null) continue;
        const f = byId.get(slot.id);
        slot.url = f.dataUrl;
        slot.label = f.name;
      }
    }
    images.push(...slots.map(({ url, label }) => ({ url, label })));
  }

  const fileIds = parseFileIds(args.files);
  if (fileIds.error) return { error: fileIds.error };
  if (fileIds.ids.length) {
    const r = await ledger(env).getFiles(fileIds.ids);
    if (r.missing.length) return { error: missingFiles(r.missing) };
    const texts = r.found.filter((f) => f.kind !== "image");
    // Imagens passadas em `files` também viram imagens (o Claude não precisa separar).
    for (const f of r.found.filter((f) => f.kind === "image")) images.push({ url: f.dataUrl, label: f.name });
    if (texts.length) parts.push(`## Arquivos\n\n${texts.map(fileBlock).join("\n\n")}`);
  }

  if (images.length > MAX_IMAGES_PER_CALL) {
    return { error: `Máximo de ${MAX_IMAGES_PER_CALL} imagens por chamada (recebi ${images.length}); divida em etapas ou use deepseek_batch.` };
  }
  if (args.use_results != null) {
    const list = asIntList(args.use_results);
    const ids = Array.isArray(list) ? list : [];
    if (!ids.length) return { error: "`use_results` deve ser uma lista de ids de chamadas (inteiros)." };
    const r = await ledger(env).getResults(ids);
    if (r.missing.length) {
      return { error: `Sem resultado utilizável para os ids: ${r.missing.join(", ")} (inexistentes, com erro ou ainda rodando).` };
    }
    parts.push(
      `## Resultados de etapas anteriores\n\n` +
        r.found.map((c) => `### Resultado da chamada ${c.id}${c.step ? ` (${c.step})` : ""}\n${c.result}`).join("\n\n")
    );
  }
  if (images.length) {
    parts.push(`## Imagens anexadas (na ordem)\n${images.map((im, i) => `${i + 1}. ${im.label}`).join("\n")}`);
  }
  return { text: parts.join("\n\n"), images };
}

// Ordem do prompt: material estável primeiro (arquivos, resultados), tarefa por ÚLTIMO. Num laço
// que reenvia os mesmos arquivos com um pedido diferente a cada volta, todo o material vira prefixo
// repetido e bate no cache de contexto do DeepSeek (50× mais barato que entrada nova); com a tarefa
// na frente, nada depois dela era reaproveitado. A frase inicial é fixa, para não quebrar o prefixo.
const MATERIAL_FIRST = 'A seguir vem o material de referência; a tarefa está no final, em "## Tarefa".';

function compose(task, context, material) {
  if (!context && !material) return task;
  const parts = [MATERIAL_FIRST];
  if (material) parts.push(material);
  if (context) parts.push(`## Contexto\n${context}`);
  parts.push(`## Tarefa\n${task}`);
  return parts.join("\n\n");
}

// --- DeepSeek via Ledger ---

function start(env, args, tool, userContent, { json = false, images = [] } = {}) {
  const system = [BASE_SYSTEM, PRESETS[args.preset || "general"], args.system].filter(Boolean).join("\n\n");
  // Com imagens, o conteúdo do usuário vira lista de blocos (texto + image_url), formato OpenAI.
  const content = images.length
    ? [{ type: "text", text: userContent }, ...images.map((im) => ({ type: "image_url", image_url: { url: im.url } }))]
    : userContent;
  const payload = {
    // Modelo fixo (DeepSeek-V4.1-Flash); qualquer `model` recebido é ignorado.
    model: MODEL,
    messages: [{ role: "system", content: system }, { role: "user", content }],
    // Sempre o máximo do modelo: o gasto é controlado pelo usuário no painel (PARAR),
    // nunca por limite escolhido pelo orquestrador. `max_tokens` recebido é ignorado.
    max_tokens: DEFAULT_MAX_TOKENS,
  };
  const reasoning = args.reasoning || "high";
  if (reasoning === "off") {
    payload.thinking = { type: "disabled" };
    if (typeof args.temperature === "number") payload.temperature = args.temperature;
  } else if (reasoning !== "high") {
    payload.reasoning_effort = reasoning;
  }
  if (json) payload.response_format = { type: "json_object" };
  return ledger(env).start(payload, {
    job: args.job,
    step: args.step,
    tool,
    kind: json ? "json" : "",
    deliver: args.deliver || "inline",
  });
}

// --- apresentação dos resultados para o Claude ---

/** Espera até ctx.waitMs e formata o estado das chamadas `ids`. */
async function present(ctx, ids, opts = {}) {
  const { env } = ctx;
  const states = await ledger(env).wait(ids, Number(env.TEST_WAIT_MS) || ctx.waitMs || JSON_WAIT_MS);
  for (const s of states) {
    if (s.done && (s.ok || s.partial)) s.raw = await signedUrl(env, ctx.origin, "r", s.id, LINK_TTL_MS);
    if (s.done && opts.deliver) s.deliver = opts.deliver;
  }
  // Lote: um único link para todos os itens (o Claude troca ID pelo id), em vez de um por item.
  // Chamadas de script mantêm um link por item: não custam tokens do Claude, e cópias antigas do
  // ds.mjs (anteriores ao [ds-meta]) leem os links do texto.
  let rawTemplate;
  if (!ctx.script && (opts.batch || ids.length !== 1)) {
    const linkable = states.filter((s) => s.raw).map((s) => s.id);
    if (linkable.length) rawTemplate = await groupUrl(env, ctx.origin, linkable, LINK_TTL_MS);
  }
  const result = presentStates(states, ids, { ...opts, rawTemplate, perItemLinks: Boolean(ctx.script) });
  if (ctx.script) appendMeta(result, states);
  return result;
}

/**
 * Para chamadas de script (ds.mjs), anexa como ÚLTIMA linha os metadados em JSON. O cliente lê só
 * essa linha: o texto gerado pelo DeepSeek (que aparece antes, na prévia ou no corpo) pode conter
 * algo parecido com um rodapé "[ds id=N …]", um link /r/N ou "INTERROMPIDO", e não deve ser
 * interpretado. O Claude no conector não recebe esta linha (não gasta tokens com ela).
 */
function appendMeta(result, states) {
  const meta = { v: 1, ids: [], pending: [], links: {}, errors: {}, stopped: false, summary: {}, job: null };
  for (const s of states) {
    meta.ids.push(s.id);
    if (s.job && s.job.name !== "(sem job)") meta.job = s.job;
    if (!s.done) {
      meta.pending.push(s.id);
      continue;
    }
    if (s.raw) meta.links[s.id] = s.raw;
    if (s.stopped) meta.stopped = true;
    else if (!s.ok) meta.errors[s.id] = String(s.error || "erro").slice(0, 500);
    if (s.ok) {
      meta.summary[s.id] = {
        finish: s.finish ?? null,
        cut: isCut(s),
        in: s.usage?.prompt_tokens ?? null,
        out: s.usage?.completion_tokens ?? null,
        cost: Number((s.cost || 0).toFixed(6)),
        secs: s.ended && s.started ? Math.round((s.ended - s.started) / 1000) : null,
      };
    }
  }
  result.content[0].text += `\n[ds-meta] ${JSON.stringify(meta)}`;
}

function presentStates(states, ids, { offset = 0, batch = false, rawTemplate, perItemLinks = false } = {}) {
  const pending = states.filter((s) => !s.done);
  const done = states.filter((s) => s.done);

  if (!batch && ids.length === 1) {
    const s = states[0];
    if (!s.done) return toolText(pendingMessage(pending));
    if (!s.ok) return failure(s);
    if (s.deliver === "link") return toolText(linkBody(s, PREVIEW_CHARS) + footer(s, false)); // o link já está no corpo
    if (s.kind === "json") return presentJson(s);
    return toolText(page(s, offset, MAX_RETURN_CHARS) + footer(s));
  }

  // Orçamento por item: o lote inteiro (corpos + cabeçalhos) cabe em MAX_RETURN_CHARS.
  const budget = Math.max(
    300,
    Math.floor((MAX_RETURN_CHARS - states.length * BATCH_ITEM_OVERHEAD_CHARS) / Math.max(1, done.length))
  );
  let inTok = 0;
  let outTok = 0;
  let cost = 0;
  let failed = 0;
  let stopped = 0;
  let truncated = 0;
  let byLink = false;
  const blocks = states.map((s) => {
    const label = `=== ${s.step || "chamada"} · id ${s.id}`;
    if (!s.done) return `${label}: EM EXECUÇÃO (${s.live_tok || 0} tokens até agora) ===`;
    inTok += s.usage?.prompt_tokens || 0;
    outTok += s.usage?.completion_tokens || 0;
    cost += s.cost || 0;
    if (!s.ok) {
      failed++;
      if (s.stopped) {
        stopped++;
        return `${label}: INTERROMPIDO ===${s.partial ? `\n(parcial)\n${s.partial.slice(0, budget)}` : ""}`;
      }
      return `${label}: ERRO ===\n${s.error}`;
    }
    const cut = isCut(s);
    if (cut) truncated++;
    let body;
    if (s.deliver === "link" && perItemLinks) body = linkBody(s, 300);
    else if (s.deliver === "link") {
      byLink = true;
      const text = s.text || "";
      body = `(${text.length} caracteres; prévia)\n${text.slice(0, 300)}${text.length > 300 ? "\n[…]" : ""}`;
    } else if (s.kind === "json") body = clipTo(jsonOrRaw(s.text), budget, s);
    else body = page(s, 0, budget);
    const raw = perItemLinks && s.deliver !== "link" && s.raw ? ` · raw: ${s.raw}` : "";
    return `${label}${cut ? " (CORTADO)" : ""}${raw} ===\n${body}`;
  });

  const head = stopped ? `${STOP_MESSAGE}\n\n` : "";
  const tail = pending.length ? `\n\n${pendingMessage(pending)}` : "";
  // Só os contadores diferentes de zero, e um link para o lote inteiro.
  const counts = [`ok=${done.length - failed}`];
  if (failed - stopped) counts.push(`erro=${failed - stopped}`);
  if (stopped) counts.push(`interrompidas=${stopped}`);
  if (pending.length) counts.push(`pendentes=${pending.length}`);
  if (truncated) counts.push(`cortadas=${truncated}`);
  const how = byLink ? '; baixe com curl -s -o ARQUIVO "URL" ou leia aqui com deepseek_wait ids=[id] deliver="inline"' : "";
  const links = rawTemplate ? `\n[raw de cada item: ${rawTemplate} (troque ID pelo id do item${how})]` : "";
  const summary =
    `\n\n[ds lote · ${states.length} chamadas · ${counts.join(" · ")} · in=${inTok} · out=${outTok} · ≈US$ ${fmtUsd(cost)}]` + links;
  return {
    content: [{ type: "text", text: head + blocks.join("\n\n") + summary + tail }],
    isError: stopped > 0 || (done.length === states.length && failed === states.length),
  };
}

function presentJson(s) {
  const parsed = tryParseJson(s.text);
  if (parsed === undefined) {
    return toolError(
      "O DeepSeek não produziu JSON válido. Revise a saída abaixo ou refaça a etapa com instruções mais claras.\n" +
        `Saída:\n${s.text.slice(0, MAX_RETURN_CHARS)}${footer(s)}`
    );
  }
  // JSON grande: primeiro sem indentação; se ainda não couber, só o link (cortar invalidaria o JSON).
  const pretty = JSON.stringify(parsed, null, 2);
  const out = pretty.length <= MAX_RETURN_CHARS ? pretty : JSON.stringify(parsed);
  if (out.length > MAX_RETURN_CHARS) {
    return toolText(
      `[JSON válido com ${out.length} caracteres: grande demais para esta resposta. Baixe com: ` +
        `curl -s -o ARQUIVO "${s.raw}". Início:]\n${out.slice(0, PREVIEW_CHARS)}\n[…]` +
        footer(s, false)
    );
  }
  return toolText(out + footer(s));
}

function clipTo(text, limit, s) {
  if (text.length <= limit) return text;
  return (
    `${text.slice(0, limit)}\n[… recortado: ${text.length} caracteres no total. Baixe tudo pelo link raw ` +
    `ou chame deepseek_wait ids=[${s.id}].]`
  );
}

/** Resposta incompleta? (`cut` vem do livro-caixa; o teste de `finish` cobre um DO ainda na versão anterior.) */
function isCut(s) {
  return s.cut ?? s.finish === "length";
}

function cutWarning(s) {
  if (!isCut(s)) return "";
  const why =
    {
      length: "pelo limite do modelo",
      content_filter: "pelo filtro de conteúdo do DeepSeek",
      insufficient_system_resource: "por falta de recursos no DeepSeek; refaça a etapa",
    }[s.finish] || "antes do fim (o stream terminou sem conclusão); refaça a etapa";
  return `\n⚠ Resposta CORTADA ${why}.`;
}

function jsonOrRaw(text) {
  const parsed = tryParseJson(text);
  return parsed === undefined ? `(JSON inválido)\n${text}` : JSON.stringify(parsed, null, 2);
}

function linkBody(s, previewChars) {
  const text = s.text || "";
  const more = text.length > previewChars ? "\n[…]" : "";
  return (
    `[Entregue por link: ${text.length} caracteres. Baixe com: curl -s -o ARQUIVO "${s.raw}" ` +
    `(ou deepseek_wait ids=[${s.id}] deliver="inline" para ler aqui). Prévia:]\n` +
    text.slice(0, previewChars) +
    more
  );
}

/** Recorta textos grandes e explica como buscar o resto. */
function page(s, offset, limit) {
  const text = s.text || "";
  const from = Math.max(0, Math.min(offset || 0, text.length));
  const to = Math.min(text.length, from + limit);
  const chunk = text.slice(from, to);
  if (from === 0 && to === text.length) return chunk;
  const more =
    to < text.length
      ? ` Continue com deepseek_wait ids=[${s.id}] offset=${to}, ou baixe tudo pelo link raw.`
      : "";
  return `${chunk}\n\n[Trecho: caracteres ${from}–${to} de ${text.length}.${more}]`;
}

// Curto de propósito: o Claude lê isto a cada espera, e as regras completas já estão nas instruções.
function pendingMessage(pending) {
  const ids = pending.map((s) => s.id).join(", ");
  const live = pending.reduce((a, s) => a + (s.live_tok || 0), 0);
  return (
    `⏳ AINDA EM EXECUÇÃO no servidor: ids=[${ids}] (${live} tokens até agora). ` +
    `Chame deepseek_wait com ids=[${ids}]; não refaça a tarefa: o resultado não se perde.`
  );
}

function failure(r) {
  if (r.stopped) {
    const partial = r.partial ? `\n\nSaída parcial até a interrupção:\n${r.partial.slice(0, MAX_RETURN_CHARS)}` : "";
    return toolError(STOP_MESSAGE + partial + jobLine(r.job));
  }
  return toolError(r.error);
}

function footer(r, withRaw = true) {
  const u = r.usage || {};
  const warn = cutWarning(r);
  const secs = r.ended && r.started ? ` · ${Math.round((r.ended - r.started) / 1000)}s` : "";
  const raw = withRaw && r.raw ? ` · raw: ${r.raw}` : "";
  return (
    `${warn}\n\n[ds id=${r.id} · fim=${r.finish} · in=${u.prompt_tokens ?? "?"} · out=${u.completion_tokens ?? "?"} · ` +
    `≈US$ ${fmtUsd(r.cost)}${secs}${raw}]`
  );
}

// Total acumulado do job: só no aviso de PARAR (em toda resposta seria repetição; o total fica em
// deepseek_usage e no painel). Sem job nomeado, o acumulado misturaria chamadas sem relação entre si.
function jobLine(job) {
  if (!job || !job.calls || job.name === "(sem job)") return "";
  return `\n[job "${job.name}": ${job.calls} chamadas · in=${job.in_tok} · out=${job.out_tok} · ≈US$ ${fmtUsd(job.cost)}]`;
}

function fmtUsd(v) {
  return (v || 0).toFixed(4);
}

function tryParseJson(text) {
  const cleaned = (text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {}
  // Tolera texto em volta do objeto.
  const a = cleaned.indexOf("{");
  const b = cleaned.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(cleaned.slice(a, b + 1));
    } catch {}
  }
  return undefined;
}

function toolText(text) {
  return { content: [{ type: "text", text }], isError: false };
}

function toolError(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
