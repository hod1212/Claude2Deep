#!/usr/bin/env node
// ds.mjs: cliente de linha de comando do Claude2Deep (Node >= 18, sem dependências).
//
// Delega ao DeepSeek com UM comando: envia os arquivos, chama, espera, grava o resultado em disco
// (e, com --apply, os arquivos de código) e imprime só uma linha. Assim o Claude não gasta turnos
// com envio, espera e cópia, e laços automáticos (gerar → aplicar → testar → corrigir) rodam num
// script, sem turno nenhum.
//
// Credencial: um token de script temporário, obtido pelo Claude com a ferramenta MCP
// `deepseek_script_token`. Salve uma vez com `login`; os outros comandos o leem de
// ~/.claude2deep.json (ou das variáveis DS_URL e DS_TOKEN).
//
// Uso:
//   node ds.mjs login --url https://deepseek-mcp.SEU.workers.dev --token c2d_...
//   node ds.mjs check                      (credencial válida? 1 linha; código 3 se não)
//   node ds.mjs task  --task "..." | --task-file pedido.md  [opções] [--out resultado.md]
//   node ds.mjs task  --task-file pedido.md --files src/a.js --preset code --apply
//   node ds.mjs batch --task-file pedido.md --item-files "src/*.js" [opções] --out-dir saida/
//   node ds.mjs apply resposta.md [--root pasta] [--to caminho] [--dry-run]
//   node ds.mjs upload a.js b.png          (imprime os file_ids)
//   node ds.mjs usage
//
// Opções de task/batch:
//   --files a.js "src/*.js"  arquivos de contexto (texto ou imagem; enviados automaticamente)
//   --images x.png y.jpg   imagens (arquivos locais ou links http(s))
//   --context-file f.md    contexto curto em texto
//   --schema-file s.json   saída JSON (usa deepseek_json)
//   --use-results 12,13    reaproveita resultados anteriores
//   --preset code|extract|draft|translate|summarize|review|general
//   --reasoning off|low|high|max     --temperature 0..2     --system "..."
//   --job nome  --step rótulo
//   --out arquivo (task)   --out-dir pasta (batch)   sem --out, o texto vai para a saída padrão
//   --json                 saída estável para scripts: 1 linha JSON {ok, id, finish, in,
//                          out_tokens, cost, job, chars, file|text|applied}. Prefira isto a ler o resumo.
//
// Gravar código direto nos arquivos (task --apply, ou o comando apply sobre uma resposta salva):
//   --apply                grava cada bloco "### caminho" + bloco de código da resposta nesse caminho
//   --to caminho           grava o ÚNICO bloco de código da resposta nesse arquivo
//   --root pasta           pasta de destino (padrão: a atual); nada é gravado fora dela nem em .git
//   --dry-run              só lista o que seria gravado
//   Se a resposta veio cortada, sem blocos ou com caminho inseguro, NADA é gravado (código 1).
//
// Curingas (* ? **) em --files, --images, --item-files e upload são expandidos pelo próprio cliente
// (o PowerShell não expande): use aspas, ex.: --item-files "src/**/*.js".
//
// Saída: resultado em arquivo + uma linha de resumo (ou o texto, se não houver --out).
// Códigos de saída: 0 ok · 1 erro · 2 interrompido pelo PARAR do painel · 3 token ausente/expirado.

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, readdirSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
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

// Sair com erro sem process.exit(): no Windows, encerrar o processo à força logo depois de uma
// chamada de rede pode derrubar o Node (código de saída inválido em vez de 1/2/3). O erro sobe até
// o fim do arquivo, que grava o código em process.exitCode e deixa o processo terminar sozinho.
class Exit extends Error {
  constructor(message, code) {
    super(message || "");
    this.code = code;
  }
}

function die(msg, code = 1) {
  throw new Exit(msg, code);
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

// --- curingas ---

// O próprio cliente expande * ? ** (o PowerShell e o cmd não expandem; o bash só sem aspas).
// A lista sai ordenada: a mesma ordem a cada execução mantém o prompt igual (cache do DeepSeek).
function expandGlobs(patterns) {
  const out = [];
  for (const raw of patterns) {
    if (!/[*?]/.test(raw)) {
      out.push(raw);
      continue;
    }
    const found = globOne(raw.replace(/\\/g, "/"));
    if (!found.length) die(`nenhum arquivo corresponde a ${raw}`);
    out.push(...found);
  }
  return out;
}

function globOne(pattern) {
  const parts = pattern.split("/");
  const first = parts.findIndex((seg) => /[*?]/.test(seg));
  const base = parts.slice(0, first).join("/") || (pattern.startsWith("/") ? "/" : ".");
  const toRe = (seg) =>
    new RegExp("^" + seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]") + "$");
  const at = (dir, name) => (dir === "." ? name : `${dir.replace(/\/$/, "")}/${name}`);
  const walk = (dir, segs) => {
    const [seg, ...tail] = segs;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    if (seg === "**") {
      // ** = esta pasta e as subpastas (sem node_modules nem pastas ocultas)
      const deeper = entries
        .filter((e) => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith("."))
        .flatMap((e) => walk(at(dir, e.name), segs));
      return [...(tail.length ? walk(dir, tail) : []), ...deeper];
    }
    const re = toRe(seg);
    return entries
      .filter((e) => re.test(e.name))
      .flatMap((e) => (tail.length ? (e.isDirectory() ? walk(at(dir, e.name), tail) : []) : e.isFile() ? [at(dir, e.name)] : []));
  };
  return [...new Set(walk(base, parts.slice(first)))].sort();
}

// --- gravar os arquivos de uma resposta (apply) ---

// Extrai os blocos de código da resposta. `files`: blocos precedidos por um cabeçalho com caminho
// ("### src/a.js", como pede o preset code); `loose`: blocos sem caminho; `unclosed`: a resposta
// terminou no meio de um bloco (cortada).
function parseFileBlocks(text) {
  const lines = text.split(/\r?\n/);
  const files = [];
  const loose = [];
  let unclosed = false;
  let pending = null;
  for (let i = 0; i < lines.length; i++) {
    const head = /^#{2,4}\s+(.+?)\s*$/.exec(lines[i]);
    if (head) {
      pending = headerPath(head[1]);
      continue;
    }
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (!open) {
      if (lines[i].trim()) pending = null; // texto entre o cabeçalho e o bloco: não é um arquivo
      continue;
    }
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]);
      if (close && close[1][0] === open[1][0] && close[1].length >= open[1].length) break;
      body.push(lines[j]);
    }
    if (j >= lines.length) unclosed = true;
    const content = body.join("\n") + "\n";
    if (pending) files.push({ path: pending, content });
    else loose.push({ content });
    pending = null;
    i = j;
  }
  return { files, loose, unclosed };
}

// "### src/a.js", "### `src/a.js`", "### Arquivo: src/a.js (novo)" -> "src/a.js". Um título comum
// ("### Explicação", "### Como usar") não é caminho: exige "/" ou "." ou um nome conhecido.
function headerPath(raw) {
  let h = raw.replace(/^(?:arquivo|file|caminho|path)\s*:\s*/i, "").trim();
  const quoted = /^`([^`]+)`/.exec(h);
  h = quoted ? quoted[1] : h.replace(/^\*\*(.+?)\*\*/, "$1").replace(/\s+\(.*\)\s*$/, "");
  if (!h || /\s/.test(h)) return null;
  return /[./]/.test(h) || /^(Makefile|Dockerfile|Procfile|LICENSE|Gemfile|Rakefile)$/.test(h) ? h : null;
}

// Caminho relativo e seguro dentro de `rootAbs`: nada absoluto, sem "..", fora de .git, sem
// atravessar links para fora da pasta.
function safeTarget(rootAbs, rel) {
  const p = String(rel).replace(/\\/g, "/");
  if (/^(?:[a-zA-Z]:|\/|~)/.test(p)) return { error: "caminho absoluto" };
  const segs = p.split("/").filter((x) => x && x !== ".");
  if (!segs.length) return { error: "caminho vazio" };
  if (segs.includes("..")) return { error: 'usa ".."' };
  if (segs.some((x) => x.toLowerCase() === ".git")) return { error: "fica dentro de .git" };
  const abs = resolve(rootAbs, segs.join("/"));
  if (existsSync(rootAbs)) {
    let probe = dirname(abs); // a pasta existente mais próxima, seguindo links
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    const real = realPath(probe);
    const root = realPath(rootAbs);
    if (real !== root && !real.startsWith(root + sep)) return { error: "aponta para fora da pasta de destino" };
    if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) return { error: "é um link simbólico" };
  }
  return { abs, rel: segs.join("/") };
}

/**
 * Grava em disco os arquivos de uma resposta. Devolve { files: [{ path, bytes, status }] } ou
 * { error }. Tudo é conferido antes: havendo qualquer problema, nada é gravado.
 */
function applyText(text, { root = ".", to, dryRun = false } = {}) {
  const { files, loose, unclosed } = parseFileBlocks(text);
  if (unclosed) return { error: "a resposta termina no meio de um bloco de código (cortada?)" };
  let targets;
  if (to) {
    const blocks = [...files, ...loose];
    if (blocks.length !== 1) return { error: `--to precisa de exatamente 1 bloco de código na resposta (há ${blocks.length})` };
    targets = [{ path: to, content: blocks[0].content }];
  } else {
    if (!files.length) return { error: 'a resposta não tem blocos "### caminho" seguidos de código' };
    targets = files;
  }
  const rootAbs = resolve(root);
  const plan = [];
  for (const t of targets) {
    const safe = safeTarget(rootAbs, t.path);
    if (safe.error) return { error: `caminho recusado "${t.path}": ${safe.error}` };
    plan.push({ ...safe, content: t.content });
  }
  const done = [];
  for (const t of plan) {
    const status = existsSync(t.abs) ? "atualizado" : "novo";
    if (!dryRun) {
      mkdirSync(dirname(t.abs), { recursive: true });
      writeFileSync(t.abs, t.content);
    }
    done.push({ path: t.rel, bytes: Buffer.byteLength(t.content), status });
  }
  return { files: done };
}

function describeApplied(files, dryRun) {
  const shown = files.slice(0, 8).map((f) => `${f.path} (${f.status})`).join(", ");
  const more = files.length > 8 ? ` +${files.length - 8}` : "";
  const verb = dryRun ? (files.length === 1 ? "seria gravado" : "seriam gravados") : files.length === 1 ? "gravado" : "gravados";
  return `${files.length} ${files.length === 1 ? "arquivo" : "arquivos"} ${verb}: ${shown}${more}`;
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
  // Curta de propósito: é a linha que o Claude lê. O total do job fica em --json, em usage e no painel.
  return s.length ? `${ids} · in=${sum("in")} · out=${sum("out")} · ≈US$ ${sum("cost").toFixed(4)}` : ids;
}

/** Espera todas as chamadas `ids` terminarem e devolve os metadados finais. */
async function finish(creds, ids) {
  for (let round = 0; round < WAIT_ROUNDS; round++) {
    const r = await call(creds, "deepseek_wait", { ids, deliver: "link" });
    const meta = metaOf(r.text);
    if (meta.stopped) die("interrompido pelo PARAR do painel.", 2);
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
  const files = await upload(creds, expandGlobs(a.many("files")));
  if (files.length) args.files = files;
  const imgs = a.many("images");
  const local = expandGlobs(imgs.filter((i) => !/^https?:\/\//i.test(i)));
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
  if (a.has("apply") || a.one("to")) {
    // Grava os arquivos de código direto no projeto; a resposta bruta só é guardada se --out for
    // dado ou se algo impedir a gravação (para o Claude poder olhar).
    const dryRun = a.has("dry-run");
    const applied = warn
      ? { error: "a resposta veio CORTADA (fim=" + (sum.finish ?? "sem sinal de fim") + ")" }
      : applyText(text, { root: a.one("root") || ".", to: a.one("to"), dryRun });
    let saved = out;
    if (applied.error && !saved) {
      mkdirSync("ds-saida", { recursive: true });
      saved = join("ds-saida", `resposta-${id}.md`);
    }
    if (saved) writeFileSync(saved, text);
    const base = { id, finish: sum.finish ?? null, in: sum.in ?? null, out_tokens: sum.out ?? null, cost: sum.cost ?? null, job: done.job?.name ?? null, chars: text.length };
    if (applied.error) {
      if (a.has("json")) {
        console.log(JSON.stringify({ ok: false, ...base, error: applied.error, file: resolve(saved) }));
        die("", 1); // o erro já foi impresso em JSON
      }
      die(`${applied.error}: nada foi gravado. Resposta em ${saved.replace(/\\/g, "/")}`);
    }
    if (a.has("json")) console.log(JSON.stringify({ ok: true, ...base, applied: applied.files, ...(saved ? { file: resolve(saved) } : {}) }));
    else console.log(`ok · ${describe(done)} · ${describeApplied(applied.files, dryRun)}`);
    return;
  }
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
    console.log(`ok · ${describe(done)}${warn} → ${out} (${text.length} caracteres)`);
  } else {
    process.stdout.write(text);
    process.stderr.write(`\nds: ${describe(done)}${warn}\n`);
  }
}

async function cmdBatch(a) {
  const creds = loadCreds(a);
  const args = await commonArgs(creds, a);
  args.deliver = "link";
  const itemPaths = expandGlobs(a.many("item-files"));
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
  console.log(`ok · ${written.length}/${ids.length} resultados em ${dir} · ${describe(done)}`);
  for (const [id, e] of Object.entries(done.errors)) console.log(`erro id=${id}: ${e.replace(/\n/g, " ")}`);
  if (written.length < ids.length) process.exitCode = 1;
}

async function cmdUpload(a) {
  const creds = loadCreds(a);
  const paths = expandGlobs(a.opts._);
  if (!paths.length) die("informe os arquivos: node ds.mjs upload a.js b.png");
  const ids = await upload(creds, paths);
  paths.forEach((p, i) => console.log(`${ids[i]}\t${p}`));
}

async function cmdUsage(a) {
  const creds = loadCreds(a);
  console.log((await call(creds, "deepseek_usage", {})).text);
}

// Grava os arquivos de uma resposta já salva (não precisa de credencial).
function cmdApply(a) {
  const src = a.opts._[0];
  if (!src) die("uso: node ds.mjs apply resposta.md [--root pasta] [--to caminho] [--dry-run]");
  const dryRun = a.has("dry-run");
  const applied = applyText(readFileSync(src, "utf8"), { root: a.one("root") || ".", to: a.one("to"), dryRun });
  if (a.has("json")) {
    console.log(JSON.stringify(applied.error ? { ok: false, error: applied.error } : { ok: true, applied: applied.files }));
    if (applied.error) process.exitCode = 1;
    return;
  }
  if (applied.error) die(`${applied.error}: nada foi gravado.`);
  console.log(`ok · ${describeApplied(applied.files, dryRun)}`);
}

// Credencial válida? Uma linha; código 3 se faltar, expirou ou o servidor recusou.
async function cmdCheck(a) {
  const creds = loadCreds(a);
  const res = await fetch(`${creds.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  if (res.status === 404) die("servidor recusou o token (expirado, inválido ou senha trocada). Peça um novo com deepseek_script_token.", 3);
  if (!res.ok) die(`servidor respondeu ${res.status}`);
  const exp = Number(String(creds.token).match(/^c2d_(\d+)\./)?.[1]);
  console.log(`ok · ${creds.url}${exp ? ` · token válido até ${new Date(exp).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}`);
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
  // A ajuda é o comentário do topo deste arquivo (até a primeira linha que não é comentário).
  const src = readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1);
  const HELP = src.slice(0, src.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
  const a = parseArgs(process.argv.slice(2));
  const commands = { task: cmdTask, batch: cmdBatch, apply: cmdApply, check: cmdCheck, upload: cmdUpload, usage: cmdUsage, login: cmdLogin };
  Promise.resolve()
    .then(() => {
      if (commands[a.cmd]) return commands[a.cmd](a);
      console.log(HELP);
      if (a.cmd) process.exitCode = 1;
    })
    .catch((err) => {
      const message = err instanceof Exit ? err.message : err?.stack || String(err);
      if (message) process.stderr.write(`ds: ${message}\n`);
      process.exitCode = err instanceof Exit ? err.code : 1;
    });
}
