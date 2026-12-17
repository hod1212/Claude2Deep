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
//   --json                 saída estável para scripts: 1 linha JSON {ok, id, finish, in,
//                          out_tokens, cost, job, chars, file|text}. Prefira isto a ler o resumo.
//
// Saída: resultado em arquivo + uma linha de resumo (ou o texto, se não houver --out).
// Códigos de saída: 0 ok · 1 erro · 2 interrompido pelo PARAR do painel · 3 token ausente/expirado.

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from "node:fs";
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

// Metadados estruturados que o servidor (v7.1+) anexa como ÚLTIMA linha das respostas a scripts.
// Só eles são confiáveis: o texto gerado pelo DeepSeek aparece antes (prévia/corpo) e pode conter
// coisas parecidas com rodapés, links /r/N ou "INTERROMPIDO".
function parseMeta(text) {
  const i = text.lastIndexOf("\n[ds-meta] ");
  const line = i >= 0 ? text.slice(i + 11) : text.startsWith("[ds-meta] ") ? text.slice(10) : null;
  if (line == null || line.includes("\n")) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// Reserva para servidores antigos, sem [ds-meta]: usa as ÚLTIMAS ocorrências (o rodapé do
// servidor vem depois do conteúdo). Menos confiável; atualize o servidor.
function legacyMeta(text) {
  const last = (re) => [...text.matchAll(re)].at(-1);
  const pend = last(/ids=\[([\d,\s]+)\]/g);
  const pending = /AINDA EM EXECUÇÃO|: EM EXECUÇÃO/.test(text) && pend ? pend[1].split(/[,\s]+/).filter(Boolean).map(Number) : [];
  const footerId = last(/\[ds id=(\d+) /g);
  const ids = [...new Set([...[...text.matchAll(/=== [^\n]*· id (\d+)/g)].map((m) => Number(m[1])), ...(footerId ? [Number(footerId[1])] : []), ...pending])];
  const links = {};
  for (const m of text.matchAll(/(https?:\/\/\S+?\/r\/(\d+)\?e=\d+&s=[\w-]+)/g)) if (ids.includes(Number(m[2]))) links[Number(m[2])] = m[1];
  return { v: 0, ids, pending, links, errors: {}, stopped: text.startsWith("⛔ INTERROMPIDO"), summary: {}, job: null };
}

const metaOf = (text) => parseMeta(text) || legacyMeta(text);

function describe(meta) {
  const s = Object.values(meta.summary || {});
  const sum = (k) => s.reduce((a, x) => a + (x[k] || 0), 0);
  const ids = meta.ids.length === 1 ? `id=${meta.ids[0]}` : `ids=${meta.ids.join(",")}`;
  const base = s.length ? `${ids} · in=${sum("in")} · out=${sum("out")} · ≈US$ ${sum("cost").toFixed(4)}` : ids;
  const job = meta.job ? ` · job "${meta.job.name}": ${meta.job.calls} chamadas, ≈US$ ${Number(meta.job.cost || 0).toFixed(4)}` : "";
  return base + job;
}

/** Espera todas as chamadas `ids` terminarem e devolve os metadados finais. */
async function finish(creds, ids) {
  for (let round = 0; round < WAIT_ROUNDS; round++) {
    const r = await call(creds, "deepseek_wait", { ids, deliver: "link" });
    const meta = metaOf(r.text);
    if (meta.stopped) {
      process.stderr.write("ds: interrompido pelo PARAR do painel.\n");
      process.exit(2);
    }
    if (!meta.pending.length) {
      if (r.isError && !Object.keys(meta.links).length) die(r.text.slice(0, 1500));
      return meta;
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
  const m0 = metaOf(first.text);
  if (m0.stopped) die("interrompido pelo PARAR do painel.", 2);
  const id = m0.ids[0];
  if (!id) die(first.text.slice(0, 1500)); // erro antes de iniciar (validação, saldo etc.)
  const done = await finish(creds, [id]);
  if (!done.links[id]) die(done.errors[id] || `sem resultado para o id ${id}`);
  const text = await download(done.links[id]);
  // Resposta incompleta: limite do modelo, filtro, falta de recursos no DeepSeek ou stream interrompido.
  const sum = done.summary[id] || {};
  const warn = (sum.cut ?? sum.finish === "length") ? ` · ⚠ CORTADA (fim=${sum.finish ?? "sem sinal de fim"})` : "";
  const out = a.one("out");
  if (a.has("json")) {
    // Saída estável para scripts: uma linha JSON (o texto vai para --out ou fica no campo "text").
    const s = done.summary[id] || {};
    const res = { ok: true, id, finish: s.finish ?? null, in: s.in ?? null, out_tokens: s.out ?? null, cost: s.cost ?? null, job: done.job?.name ?? null, chars: text.length };
    if (out) {
      writeFileSync(out, text);
      res.file = resolve(out);
    } else {
      res.text = text;
    }
    console.log(JSON.stringify(res));
    return;
  }
  if (out) {
    writeFileSync(out, text);
    console.log(`ok · ${describe(done)}${warn} → ${resolve(out)} (${text.length} caracteres)`);
  } else {
    process.stdout.write(text);
    process.stderr.write(`\nds: ${describe(done)}${warn}\n`);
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
  const m0 = metaOf(first.text);
  if (m0.stopped && !m0.ids.length) die("interrompido pelo PARAR do painel.", 2);
  const ids = m0.ids;
  if (!ids.length) die(first.text.slice(0, 1500));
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
  if (a.has("json")) {
    console.log(JSON.stringify({ ok: written.length === ids.length, ids, dir: resolve(dir), files: written, errors: done.errors, job: done.job?.name ?? null }));
    if (written.length < ids.length) process.exitCode = 1;
    return;
  }
  console.log(`ok · ${written.length}/${ids.length} resultados em ${resolve(dir)} · ${describe(done)}`);
  for (const [id, e] of Object.entries(done.errors)) console.log(`erro id=${id}: ${e.replace(/\n/g, " ")}`);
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

// Só executa quando rodado diretamente (`node ds.mjs ...`), não quando importado (o servidor
// importa este arquivo nos testes). Compara os caminhos REAIS dos dois lados: chamado por um
// symlink (ex.: tools/.bin em worktrees), argv[1] é o link e import.meta.url é o alvo.
function realPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
const selfPath = fileURLToPath(import.meta.url);
// Segunda garantia: se o arquivo chamado tem o mesmo nome deste, executa (nunca "sair com 0 sem
// fazer nada"). Quem importa este módulo (testes do servidor) roda a partir de outro arquivo.
const isMain =
  Boolean(process.argv[1]) &&
  (realPath(process.argv[1]) === realPath(selfPath) || basename(process.argv[1]) === basename(selfPath));
if (isMain) {
  const HELP = readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 33).map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
  const a = parseArgs(process.argv.slice(2));
  const commands = { task: cmdTask, batch: cmdBatch, upload: cmdUpload, usage: cmdUsage, login: cmdLogin };
  if (!commands[a.cmd]) {
    console.log(HELP);
    process.exit(a.cmd ? 1 : 0);
  }
  Promise.resolve(commands[a.cmd](a)).catch((err) => die(err?.stack || String(err)));
}
