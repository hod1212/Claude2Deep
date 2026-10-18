#!/usr/bin/env node
// ds.mjs: cliente de linha de comando do Claude2Deep (Node >= 18, sem dependências).
//
// Feito para scripts e laços automáticos (gerar → aplicar → testar → corrigir) rodarem SEM gastar
// turnos do Claude: o script faz upload, chama o DeepSeek, espera, baixa o resultado em arquivo e
// imprime só um resumo de uma linha.
//
// Credencial: um token de script temporário, obtido pelo Claude com a ferramenta MCP
// `deepseek_script_token`. Salve uma vez com `login`; os outros comandos o leem de
// ~/.claude2deep.json (ou das variáveis DS_URL e DS_TOKEN).
//
// Uso:
//   node ds.mjs login --url https://deepseek-mcp.SEU.workers.dev --token c2d_...
//   node ds.mjs task  --task "..." | --task-file pedido.md  [opções] [--out resultado.md]
//   node ds.mjs batch --task-file pedido.md --item-files a.js b.js [opções] --out-dir saida/
//   node ds.mjs upload a.js b.png          (imprime os file_ids)
//   node ds.mjs usage
//
// Opções de task/batch:
//   --files a.js b.js      arquivos de contexto (texto ou imagem; enviados automaticamente)
//   --images x.png y.jpg   imagens (arquivos locais ou links http(s))
//   --context-file f.md    contexto curto em texto
//   --schema-file s.json   saída JSON (usa deepseek_json)
//   --use-results 12,13    reaproveita resultados anteriores
//   --preset code|extract|draft|translate|summarize|review|general
//   --reasoning off|low|high|max     --temperature 0..2     --system "..."
//   --job nome  --step rótulo
//   --out arquivo (task)   --out-dir pasta (batch)   sem --out, o texto vai para a saída padrão
//
// Saída: resultado em arquivo + uma linha de resumo (ou o texto, se não houver --out).
// Códigos de saída: 0 ok · 1 erro · 2 interrompido pelo PARAR do painel · 3 token ausente/expirado.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG = join(homedir(), ".claude2deep.json");
const WAIT_ROUNDS = 400; // ~4,5 h no máximo (40 s por espera)

// --- argumentos ---

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { _: [] };
  let key = null;
  for (const a of rest) {
    if (a.startsWith("--")) {
      key = a.slice(2);
      opts[key] = opts[key] ?? [];
    } else if (key) {
      opts[key].push(a);
    } else {
      opts._.push(a);
    }
  }
  const one = (k) => (opts[k] && opts[k].length ? opts[k].join(" ") : undefined);
  const many = (k) => (opts[k] ? opts[k].flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean) : []);
  return { cmd, opts, one, many, has: (k) => k in opts };
}

function die(msg, code = 1) {
  process.stderr.write(`ds: ${msg}\n`);
  process.exit(code);
}

// --- credencial ---

function loadCreds(a) {
  let url = a.one("url") || process.env.DS_URL;
  let token = a.one("token") || process.env.DS_TOKEN;
  if ((!url || !token) && existsSync(CONFIG)) {
    try {
      const c = JSON.parse(readFileSync(CONFIG, "utf8"));
      url = url || c.url;
      token = token || c.token;
    } catch {}
  }
  if (!url || !token) {
    die(
      "sem credencial. Peça ao Claude um token com a ferramenta deepseek_script_token e rode " +
        "`node ds.mjs login --url <URL> --token <TOKEN>`.",
      3
    );
  }
  const exp = Number(String(token).match(/^c2d_(\d+)\./)?.[1]);
  if (exp && exp < Date.now()) die("token de script expirado. Peça um novo com deepseek_script_token.", 3);
  return { url: url.replace(/\/+$/, "").replace(/\/mcp$/, ""), token };
}

// --- chamadas ao servidor ---

let rpcId = 0;
async function call(creds, name, args) {
  const res = await fetch(`${creds.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (res.status === 404) die("servidor recusou o token (expirado, inválido ou senha trocada). Peça um novo.", 3);
  if (!res.ok) die(`servidor respondeu ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.json();
  if (body.error) die(`erro do servidor: ${body.error.message}`);
  return { text: body.result.content.map((c) => c.text).join("\n"), isError: body.result.isError };
}

async function upload(creds, paths) {
  if (!paths.length) return [];
  const r = await call(creds, "deepseek_upload_url", {});
  const url = r.text.match(/https?:\/\/\S+\/u\?e=\d+&s=[\w-]+/)?.[0];
  if (!url) die("não consegui obter a URL de upload.");
  const form = new FormData();
  for (const p of paths) {
    const buf = readFileSync(p);
    form.append("f", new Blob([buf]), p.replace(/\\/g, "/"));
  }
  const res = await fetch(url, { method: "POST", body: form });
  const body = await res.json();
  if (!res.ok) die(`upload falhou: ${body.error || res.status}`);
  return body.files.map((f) => f.file_id);
}

const STOPPED = /INTERROMPIDO PELO USUÁRIO/;
const PENDING = /AINDA EM EXECUÇÃO|EM EXECUÇÃO/;

function idsIn(text) {
  const ids = new Set();
  for (const m of text.matchAll(/ds id=(\d+)|· id (\d+)|\/r\/(\d+)\?/g)) ids.add(Number(m[1] || m[2] || m[3]));
  const pend = text.match(/ids=\[([\d,\s]+)\]/);
  if (pend) for (const n of pend[1].split(/[,\s]+/).filter(Boolean)) ids.add(Number(n));
  return [...ids];
}

/** Espera todas as chamadas `ids` terminarem e devolve { id: URL de download }. */
async function finish(creds, ids) {
  for (let round = 0; round < WAIT_ROUNDS; round++) {
    const r = await call(creds, "deepseek_wait", { ids, deliver: "link" });
    if (STOPPED.test(r.text)) {
      process.stderr.write(r.text.split("\n")[0] + "\n");
      process.exit(2);
    }
    if (!PENDING.test(r.text)) {
      const links = {};
      for (const m of r.text.matchAll(/(https?:\/\/\S+?\/r\/(\d+)\?e=\d+&s=[\w-]+)/g)) links[Number(m[2])] = m[1];
      const errors = r.text.match(/=== .*?: ERRO ===\n[^\n]*/g) || [];
      if (r.isError && !Object.keys(links).length) die(r.text.slice(0, 1500));
      return { links, errors, summary: r.text.match(/\[ds lote[^\]]*\]|\[ds id=[^\]]*\]/)?.[0] || "", job: r.text.match(/\[job [^\]]*\]/)?.[0] || "" };
    }
  }
  die("tempo máximo de espera esgotado; as chamadas continuam no servidor: " + ids.join(","));
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) die(`download falhou (${res.status}): ${url}`);
  return res.text();
}

// --- montagem dos argumentos comuns ---

async function commonArgs(creds, a) {
  const args = {};
  if (a.one("task-file")) args.task = readFileSync(a.one("task-file"), "utf8");
  else if (a.one("task")) args.task = a.one("task");
  if (!args.task) die("informe --task \"...\" ou --task-file arquivo.");
  if (a.one("context-file")) args.context = readFileSync(a.one("context-file"), "utf8");
  for (const k of ["preset", "reasoning", "system", "job", "step"]) if (a.one(k)) args[k] = a.one(k);
  if (a.one("temperature")) args.temperature = Number(a.one("temperature"));
  const files = await upload(creds, a.many("files"));
  if (files.length) args.files = files;
  const imgs = a.many("images");
  const local = imgs.filter((i) => !/^https?:\/\//i.test(i));
  const remote = imgs.filter((i) => /^https?:\/\//i.test(i));
  const imgIds = await upload(creds, local);
  if (imgIds.length || remote.length) args.images = [...imgIds, ...remote];
  const used = a.many("use-results").map(Number).filter(Number.isInteger);
  if (used.length) args.use_results = used;
  return args;
}

// --- comandos ---

async function cmdTask(a) {
  const creds = loadCreds(a);
  const args = await commonArgs(creds, a);
  args.deliver = "link";
  let tool = "deepseek_task";
  if (a.one("schema-file")) {
    tool = "deepseek_json";
    args.schema = readFileSync(a.one("schema-file"), "utf8");
  }
  const first = await call(creds, tool, args);
  if (STOPPED.test(first.text)) die(first.text.split("\n")[0], 2);
  if (first.isError && !PENDING.test(first.text)) die(first.text.slice(0, 1500));
  const id = idsIn(first.text)[0];
  if (!id) die("resposta inesperada do servidor:\n" + first.text.slice(0, 500));
  const done = await finish(creds, [id]);
  if (!done.links[id]) die(done.errors.join("\n") || `sem resultado para o id ${id}`);
  const text = await download(done.links[id]);
  const out = a.one("out");
  if (out) {
    writeFileSync(out, text);
    console.log(`ok · ${done.summary} → ${resolve(out)} (${text.length} caracteres) ${done.job}`.trim());
  } else {
    process.stdout.write(text);
    process.stderr.write(`\n${done.summary} ${done.job}\n`);
  }
}

async function cmdBatch(a) {
  const creds = loadCreds(a);
  const args = await commonArgs(creds, a);
  args.deliver = "link";
  const itemPaths = a.many("item-files");
  const itemIds = await upload(creds, itemPaths);
  if (itemIds.length) args.item_files = itemIds;
  if (a.one("items-file")) args.items = JSON.parse(readFileSync(a.one("items-file"), "utf8"));
  if (a.one("shared-context-file")) args.shared_context = readFileSync(a.one("shared-context-file"), "utf8");
  const first = await call(creds, "deepseek_batch", args);
  if (STOPPED.test(first.text)) die(first.text.split("\n")[0], 2);
  if (first.isError && !PENDING.test(first.text) && !/· id \d+/.test(first.text)) die(first.text.slice(0, 1500));
  const ids = idsIn(first.text);
  const done = await finish(creds, ids);
  const dir = a.one("out-dir") || "ds-saida";
  mkdirSync(dir, { recursive: true });
  // O servidor ordena: primeiro os itens em texto (`items`), depois um item por arquivo.
  const textCount = Array.isArray(args.items) ? args.items.length : 0;
  const names = itemPaths.map((p) => basename(p));
  const written = [];
  for (const [i, id] of ids.entries()) {
    if (!done.links[id]) continue;
    const file = i >= textCount ? names[i - textCount] : null;
    const name = (file ? `${file}.out` : `item-${i + 1}.out`) + ".md";
    writeFileSync(join(dir, name), await download(done.links[id]));
    written.push(name);
  }
  console.log(`ok · ${written.length}/${ids.length} resultados em ${resolve(dir)} · ${done.summary} ${done.job}`.trim());
  for (const e of done.errors) console.log(e.replace(/\n/g, " "));
  if (written.length < ids.length) process.exitCode = 1;
}

async function cmdUpload(a) {
  const creds = loadCreds(a);
  const paths = a.opts._;
  if (!paths.length) die("informe os arquivos: node ds.mjs upload a.js b.png");
  const ids = await upload(creds, paths);
  paths.forEach((p, i) => console.log(`${ids[i]}\t${p}`));
}

async function cmdUsage(a) {
  const creds = loadCreds(a);
  console.log((await call(creds, "deepseek_usage", {})).text);
}

function cmdLogin(a) {
  const url = a.one("url");
  const token = a.one("token");
  if (!url || !token) die("uso: node ds.mjs login --url https://deepseek-mcp.SEU.workers.dev --token c2d_...");
  writeFileSync(CONFIG, JSON.stringify({ url: url.replace(/\/+$/, "").replace(/\/mcp$/, ""), token }, null, 2), { mode: 0o600 });
  const exp = Number(token.match(/^c2d_(\d+)\./)?.[1]);
  console.log(`ok · credencial salva em ${CONFIG}${exp ? ` · válida até ${new Date(exp).toISOString()}` : ""}`);
}

// Só executa quando rodado diretamente (`node ds.mjs ...`), não quando importado.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const HELP = readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 33).map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
  const a = parseArgs(process.argv.slice(2));
  const commands = { task: cmdTask, batch: cmdBatch, upload: cmdUpload, usage: cmdUsage, login: cmdLogin };
  if (!commands[a.cmd]) {
    console.log(HELP);
    process.exit(a.cmd ? 1 : 0);
  }
  Promise.resolve(commands[a.cmd](a)).catch((err) => die(err?.stack || String(err)));
}
