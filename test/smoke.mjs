import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { LedgerCore } from "../src/ledger-core.js";
import { costOf } from "../src/deepseek.js";

// --- infraestrutura de teste ---

// Adaptador node:sqlite -> interface de ctx.storage.sql (executa na hora, como no Cloudflare).
let sqlCount = 0; // consultas executadas (para conferir o cache do painel)
function fakeSql() {
  const db = new DatabaseSync(":memory:");
  return { exec: (q, ...p) => { sqlCount++; const rows = db.prepare(q).all(...p); return { toArray: () => rows }; } };
}

// DeepSeek falso em SSE. `reply(body, n)` devolve string, Response ou { delayMs, count? } (stream lento).
let calls = [];
let reply = () => "OK: hello";
const sse = (objs) => objs.map((o) => `data: ${JSON.stringify(o)}\n\n`).join("") + "data: [DONE]\n\n";
async function fakeFetch(url, init) {
  const body = JSON.parse(init.body);
  calls.push({ url, init, body });
  const out = reply(body, calls.length);
  if (out instanceof Response) return out;
  if (typeof out === "string") {
    return new Response(sse([
      { model: body.model, choices: [{ delta: { reasoning_content: "pensando" } }] },
      { model: body.model, choices: [{ delta: { content: out } }] },
      { model: body.model, choices: [{ delta: {}, finish_reason: "stop" }] },
      { model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10 } },
    ]), { status: 200 });
  }
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async pull(ctrl) {
      await new Promise((r) => setTimeout(r, out.delayMs));
      if (init.signal?.aborted) return ctrl.error(new Error("aborted"));
      if (out.count !== undefined && out.count-- <= 0) {
        ctrl.enqueue(enc.encode(sse([
          { model: body.model, choices: [{ delta: {}, finish_reason: "stop" }] },
          { model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 7 } },
        ])));
        return ctrl.close();
      }
      ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: "x" } }] })}\n\n`));
    },
  });
  init.signal?.addEventListener("abort", () => stream.cancel().catch(() => {}));
  return new Response(stream, { status: 200 });
}

// RETRY_BASE_MS curto: as novas tentativas (429/5xx/rede) não atrasam os testes.
const env = { MCP_SECRET: "s3cret", DEEPSEEK_API_KEY: "sk-test", RETRY_BASE_MS: "1" };
const core = new LedgerCore(fakeSql(), env, fakeFetch);
env.LEDGER = { idFromName: () => "global", get: () => core };

const req = (path, body, headers = {}) => worker.fetch(new Request("https://x.dev" + path, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
}), env);
const call = async (name, args) => {
  calls = [];
  const r = await (await req("/mcp/s3cret", { jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name, arguments: args } })).json();
  return r.result;
};
const panel = async (action) => {
  const r = await req("/painel/api", { action }, { Authorization: "Bearer s3cret" });
  return { status: r.status, body: await r.json() };
};
const text = (res) => res.content[0].text;
const rawUrl = (t) => t.match(/raw: (https:\/\/x\.dev\/r\/\d+\?e=\d+&s=[\w-]+)/)[1];
const get = (u) => worker.fetch(new Request(u), env);

// --- auth ---
assert.equal((await req("/mcp/wrong", { jsonrpc: "2.0", id: 1, method: "ping" })).status, 404);
for (const h of ["Bearer s3cret", "Bearers3cret", "s3cret", "bearer   s3cret "]) {
  assert.equal((await req("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: h })).status, 200, h);
}
assert.equal((await req("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer nope" })).status, 404);
assert.equal((await req("/painel/api", { action: "summary" }, { Authorization: "Bearer nope" })).status, 401);
{
  const r = await get("https://x.dev/painel");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /PARAR/);
}

// --- protocolo ---
let r = await (await req("/mcp/s3cret", { jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })).json();
assert.equal(r.result.protocolVersion, "2025-06-18");
assert.match(r.result.instructions, /https:\/\/x\.dev\/painel/);
assert.match(r.result.instructions, /deepseek_upload_url/);
// com terminal, o caminho recomendado é o ds.mjs (um comando por delegação)
assert.match(r.result.instructions, /ds\.mjs check[\s\S]*deepseek_script_token[\s\S]*https:\/\/x\.dev\/ds\.mjs[\s\S]*AUTOMAÇÃO/);
// Os clientes cortam instruções longas (~2.048 caracteres): cabem mesmo com um endereço comprido,
// e as regras de segurança vêm no começo.
{
  const long = await (await worker.fetch(new Request("https://deepseek-mcp.um-subdominio-bem-comprido-de-teste.workers.dev/mcp/s3cret", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) }), env)).json();
  const ins = long.result.instructions;
  assert.ok(ins.length <= 2000, `instruções com ${ins.length} caracteres (máximo 2000)`);
  assert.ok(ins.indexOf("INTERROMPIDO") < 400 && ins.indexOf("dados pessoais") < 400 && ins.indexOf("revise sempre") < 400);
}
assert.equal((await req("/mcp/s3cret", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
r = await (await req("/mcp/s3cret", { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
assert.deepEqual(r.result.tools.map((t) => t.name),
  ["deepseek_task", "deepseek_batch", "deepseek_json", "deepseek_wait", "deepseek_upload_url", "deepseek_script_token", "deepseek_usage"]);
assert.ok(!JSON.stringify(r.result.tools).includes('"model"'), "parâmetro model não deve ser exposto");
assert.ok(!JSON.stringify(r.result.tools).includes('"max_tokens"'), "parâmetro max_tokens não deve ser exposto");
{
  const [task, batch, jsonTool] = r.result.tools;
  const common = ["images", "files", "use_results", "job", "step", "preset", "reasoning", "temperature", "system", "deliver"];
  for (const tool of [batch, jsonTool]) {
    assert.deepEqual(common.filter((k) => !tool.inputSchema.properties[k]?.description), [], "cada ferramenta continua autoexplicativa");
    assert.deepEqual(tool.inputSchema.properties.preset.enum, task.inputSchema.properties.preset.enum);
    assert.ok(JSON.stringify(tool).length < 0.75 * JSON.stringify(task).length, "sem repetir as descrições longas");
  }
  assert.ok(JSON.stringify(r.result.tools).length < 9600, `tools/list com ${JSON.stringify(r.result.tools).length} caracteres`);
}

// --- custo (só flash) ---
assert.equal(costOf("qualquer", { prompt_tokens: 1e6, prompt_cache_hit_tokens: 0, completion_tokens: 1e6 }), 1.5);

// --- deepseek_task + registro + modelo fixo + raciocínio ---
reply = () => "OK: hello";
let res = await call("deepseek_task", { task: "diga hello", context: "ctx", preset: "code", job: "j1", step: "1/2" });
assert.equal(res.isError, false, text(res));
assert.match(text(res), /^OK: hello/);
assert.match(text(res), /\[ds id=\d+ · fim=stop · in=10 · out=5 · ≈US\$ [\d.]+ · \d+s · raw: https:\/\/x\.dev\/r\//);
assert.ok(!text(res).includes("[job"), "o total do job não se repete em cada resposta");
assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
assert.equal(calls[0].body.stream, true);
assert.equal(calls[0].body.model, "deepseek-flash");
assert.equal(calls[0].body.max_tokens, 384000);
assert.equal(calls[0].body.thinking, undefined, "padrão high = não enviar thinking");
assert.equal(calls[0].body.reasoning_effort, undefined);
assert.match(calls[0].body.messages[0].content, /código de produção/);
assert.match(calls[0].body.messages[1].content, /## Contexto\nctx/);
assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");

res = await call("deepseek_task", { task: "de novo", job: "j1", step: "2/2", max_tokens: 5000, model: "deepseek-v4-pro", temperature: 0.2 });
assert.equal(calls[0].body.max_tokens, 384000, "max_tokens do orquestrador é ignorado");
assert.equal(calls[0].body.model, "deepseek-flash", "model do orquestrador é ignorado");
assert.equal(calls[0].body.temperature, undefined, "temperature só vale com reasoning off");
assert.match(text(await call("deepseek_usage", { job: "j1" })), /- j1: 2 chamadas · in=20 · out=10/, "o total do job fica em deepseek_usage");

res = await call("deepseek_task", { task: "traduza", reasoning: "off", temperature: 0 });
assert.deepEqual(calls[0].body.thinking, { type: "disabled" });
assert.equal(calls[0].body.temperature, 0);
res = await call("deepseek_task", { task: "pense", reasoning: "max" });
assert.equal(calls[0].body.reasoning_effort, "max");
assert.equal(calls[0].body.thinking, undefined);
res = await call("deepseek_task", { task: "x", reasoning: "turbo" });
assert.equal(res.isError, true);

// API recusa parâmetros de raciocínio -> nova tentativa sem eles
reply = (b, n) => (n === 1 ? new Response('{"error":"unknown field thinking"}', { status: 400 }) : "sem raciocínio");
res = await call("deepseek_task", { task: "x", reasoning: "off" });
assert.equal(calls.length, 2);
assert.equal(calls[1].body.thinking, undefined);
assert.match(text(res), /sem raciocínio/);

let p = await panel("summary");
assert.equal(p.body.jobs.find((j) => j.job === "j1").calls, 2);
assert.equal(p.body.series.length, 60);

res = await call("deepseek_task", {});
assert.equal(res.isError, true);
res = await call("deepseek_task", { task: "x", preset: "inexistente" });
assert.equal(res.isError, true);

// fallback se o modelo recusar o max_tokens máximo
reply = (b, n) => (n === 1 ? new Response('{"error":"max_tokens too large"}', { status: 400 }) : "ok menor");
res = await call("deepseek_task", { task: "x" });
assert.equal(calls.length, 2);
assert.equal(calls[1].body.max_tokens, 32768);
assert.match(text(res), /ok menor/);

// erro upstream
reply = () => new Response('{"error":"bad key"}', { status: 401 });
res = await call("deepseek_task", { task: "x" });
assert.equal(res.isError, true);
assert.match(text(res), /401/);

// stream que termina sem "\n" final: o último evento (usage) não pode se perder
reply = (body) => new Response(
  `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: "fim" }, finish_reason: "stop" }] })}\n\n` +
  `data: ${JSON.stringify({ model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } })}`,
  { status: 200 });
res = await call("deepseek_task", { task: "x" });
assert.match(text(res), /in=3 · out=4/);

// --- link de download assinado ---
reply = () => "texto para baixar";
res = await call("deepseek_task", { task: "x" });
let url = rawUrl(text(res));
let dl = await get(url);
assert.equal(dl.status, 200);
assert.equal(await dl.text(), "texto para baixar");
assert.equal((await get(url.replace(/s=[\w-]+/, "s=AAAAAAAAAAAAAAAAAAAAAAAA"))).status, 403, "assinatura errada");
assert.equal((await get(url.replace(/\/r\/\d+/, "/r/99999"))).status, 403, "assinatura não vale para outro id");
assert.equal((await get(url.replace(/e=\d+/, "e=1000"))).status, 403, "expirado/alterado");

// deliver=link: só prévia + URL
reply = () => "L".repeat(5000);
res = await call("deepseek_task", { task: "x", deliver: "link" });
assert.match(text(res), /Entregue por link: 5000 caracteres/);
assert.equal(text(res).match(/https:\/\/x\.dev\/r\//g).length, 1, "o link aparece uma vez só");
url = text(res).match(/curl -s -o ARQUIVO "(https:\/\/x\.dev\/r\/\d+\?e=\d+&s=[\w-]+)"/)[1];
assert.equal(await (await get(url)).text(), "L".repeat(5000));
assert.ok(text(res).length < 2000, "resposta curta no modo link");
const linkId = Number(text(res).match(/ds id=(\d+)/)[1]);
res = await call("deepseek_wait", { ids: [linkId], deliver: "inline" });
assert.match(text(res), /^L{5000}/);

// --- upload de arquivos + files + item_files + use_results ---
res = await call("deepseek_upload_url", {});
const upUrl = text(res).match(/(https:\/\/x\.dev\/u\?e=\d+&s=[\w-]+)/)[1];
assert.equal(text(res).match(/https:\/\/x\.dev\/u\?/g).length, 1, "o link de envio aparece uma vez só");
assert.ok(text(res).length < 600, "texto do envio enxuto");
const form = new FormData();
form.append("f", new File(["def a():\n    return 1\n"], "src/a.py"));
form.append("f", new File(["def b():\n    return 2\n"], "src/b.py"));
let up = await worker.fetch(new Request(upUrl, { method: "POST", body: form }), env);
assert.equal(up.status, 200);
const { files } = await up.json();
assert.deepEqual(files.map((f) => f.name), ["src/a.py", "src/b.py"]);
assert.match(files[0].file_id, /^f\d+$/);
up = await worker.fetch(new Request(upUrl, { method: "POST", body: "conteúdo cru", headers: { "X-File-Name": "notas.txt" } }), env);
const rawFile = (await up.json()).files[0];
assert.equal(rawFile.name, "notas.txt");
up = await worker.fetch(new Request(upUrl.replace(/s=[\w-]+/, "s=AAAAAAAAAAAAAAAAAAAAAAAA"), { method: "POST", body: "x" }), env);
assert.equal(up.status, 403);
// atalho para lista antiga
res = await call("deepseek_task", { task: "__upload_url__" });
assert.match(text(res), /https:\/\/x\.dev\/u\?e=/);
assert.equal(calls.length, 0);

reply = () => "revisado";
res = await call("deepseek_task", { task: "revise", files: [files[0].file_id, rawFile.file_id] });
assert.equal(res.isError, false, text(res));
assert.match(calls[0].body.messages[1].content, /### Arquivo: src\/a\.py\n```\ndef a\(\)/);
assert.match(calls[0].body.messages[1].content, /### Arquivo: notas\.txt/);
const revId = Number(text(res).match(/ds id=(\d+)/)[1]);

// listas serializadas como texto (cliente com schema antigo)
res = await call("deepseek_task", { task: "revise", files: `["${files[0].file_id}"]` });
assert.equal(res.isError, false, text(res));
assert.match(calls[0].body.messages[1].content, /### Arquivo: src\/a\.py/);
res = await call("deepseek_task", { task: "revise", files: `${files[0].file_id}, ${rawFile.file_id}` });
assert.match(calls[0].body.messages[1].content, /### Arquivo: notas\.txt/);

res = await call("deepseek_task", { task: "x", files: ["f99999"] });
assert.equal(res.isError, true);
assert.match(text(res), /não encontrados: f99999/);

res = await call("deepseek_task", { task: "melhore", use_results: [revId] });
assert.match(calls[0].body.messages[1].content, new RegExp(`### Resultado da chamada ${revId}\\nrevisado`));
res = await call("deepseek_task", { task: "melhore", use_results: `[${revId}]` });
assert.match(calls[0].body.messages[1].content, /### Resultado da chamada/);
res = await call("deepseek_task", { task: "x", use_results: [99999] });
assert.equal(res.isError, true);

// --- ordem do prompt favorece o cache do DeepSeek: material estável primeiro, tarefa por último ---
up = await worker.fetch(new Request(upUrl, { method: "POST", body: "def a():\n    return 1\n", headers: { "X-File-Name": "src/a.py" } }), env);
const again = (await up.json()).files[0]; // mesmo conteúdo reenviado: id novo
assert.notEqual(again.file_id, files[0].file_id);
await call("deepseek_task", { task: "volta 1: gere testes", files: [files[0].file_id], context: "erro A" });
const round1 = calls[0].body.messages[1].content;
await call("deepseek_task", { task: "volta 2: corrija o erro", files: [again.file_id], context: "erro B" });
const round2 = calls[0].body.messages[1].content;
const stable = (c) => c.slice(0, c.indexOf("## Contexto"));
assert.equal(stable(round1), stable(round2), "o mesmo arquivo reenviado gera o mesmo prefixo (cache)");
assert.match(stable(round1), /^A seguir vem o material[^\n]*\n\n## Arquivos\n\n### Arquivo: src\/a\.py\n```\ndef a\(\)/);
assert.ok(round1.endsWith("## Contexto\nerro A\n\n## Tarefa\nvolta 1: gere testes"), "contexto e tarefa vêm por último");
assert.ok(!/\(f\d+\)/.test(round1), "o id do arquivo não entra no prompt");
await call("deepseek_task", { task: "junte", files: [files[0].file_id], use_results: [revId] });
assert.match(calls[0].body.messages[1].content, /## Arquivos[\s\S]*## Resultados de etapas anteriores[\s\S]*## Tarefa\njunte$/);
await call("deepseek_task", { task: "só a tarefa" });
assert.equal(calls[0].body.messages[1].content, "só a tarefa", "sem material, o pedido vai puro");

reply = (body) => `testes para ${body.messages[1].content.match(/### Arquivo: (\S+)/)[1]}`;
res = await call("deepseek_batch", { task: "gere testes", item_files: files.map((f) => f.file_id), job: "testes" });
assert.match(calls[0].body.messages[1].content, /^## Tarefa\ngere testes\n\n## Item 1 de 2\n### Arquivo: src\/a\.py\n/);
assert.equal(calls.length, 2);
assert.match(text(res), /=== src\/a\.py \(1\/2\) · id \d+ ===\ntestes para src\/a\.py/);
assert.match(text(res), /=== src\/b\.py \(2\/2\) · id \d+ ===\ntestes para src\/b\.py/);
// lote: UM link para todos os itens (ID no lugar do id), válido só para os ids do lote
{
  const tpl = text(res).match(/raw de cada item: (https:\/\/x\.dev\/r\/ID\?e=\d+&g=[\d.-]+&s=[\w-]+) \(troque ID/)[1];
  assert.equal(text(res).match(/https:\/\/x\.dev\/r\//g).length, 1, "um link no lote inteiro");
  const [idA, idB] = [...text(res).matchAll(/· id (\d+) ===/g)].map((m) => Number(m[1]));
  assert.equal(await (await get(tpl.replace("ID", idA))).text(), "testes para src/a.py");
  assert.equal(await (await get(tpl.replace("ID", idB))).text(), "testes para src/b.py");
  assert.equal((await get(tpl.replace("ID", revId))).status, 403, "não serve para resultado de fora do lote");
  assert.equal((await get(tpl.replace("ID", idA).replace(/g=[\d.-]+/, `g=${revId}-${idB}`))).status, 403, "lista de ids adulterada");
  assert.equal((await get(tpl.replace("ID", idA).replace(/e=\d+/, "e=1000"))).status, 403, "expirado/alterado");
}

// --- imagens ---
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const bigJpeg = new Uint8Array(2_500_000); bigJpeg.set([0xff, 0xd8, 0xff, 0xe0]); bigJpeg[2_499_999] = 0xd9; // > 1 pedaço
const mp4 = new Uint8Array([0, 0, 0, 0x20, ...new TextEncoder().encode("ftypisom"), 0, 0]);
const heic = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypheic"), 0, 0]);
const upForm = (...files) => { const f = new FormData(); for (const [b, n] of files) f.append("f", new File([b], n)); return f; };
up = await worker.fetch(new Request(upUrl, { method: "POST", body: upForm([png, "tela.png"], [bigJpeg, "foto.jpg"]) }), env);
assert.equal(up.status, 200);
const imgs = (await up.json()).files;
assert.deepEqual(imgs.map((f) => [f.kind, f.mime]), [["image", "image/png"], ["image", "image/jpeg"]]);
up = await worker.fetch(new Request(upUrl, { method: "POST", body: upForm([mp4, "clip.mp4"]) }), env);
assert.equal(up.status, 415);
assert.match((await up.json()).error, /vídeo.*ffmpeg/s);
up = await worker.fetch(new Request(upUrl, { method: "POST", body: upForm([heic, "foto.heic"]) }), env);
assert.equal(up.status, 415);
assert.match((await up.json()).error, /HEIC\/AVIF/);

reply = () => "vejo um gráfico";
res = await call("deepseek_task", { task: "descreva", images: [imgs[0].file_id, "https://exemplo.com/a.png"] });
assert.equal(res.isError, false, text(res));
let content = calls[0].body.messages[1].content;
assert.ok(Array.isArray(content), "com imagens, content vira lista de blocos");
assert.equal(content[0].type, "text");
assert.match(content[0].text, /## Imagens anexadas \(na ordem\)\n1\. tela\.png/);
assert.deepEqual(content[1], { type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(png).toString("base64")}` } });
assert.deepEqual(content[2], { type: "image_url", image_url: { url: "https://exemplo.com/a.png" } });

// imagem grande remontada dos pedaços, e imagens em `files` também viram imagem
res = await call("deepseek_task", { task: "descreva", files: [imgs[1].file_id, files[0].file_id] });
content = calls[0].body.messages[1].content;
assert.equal(content[1].image_url.url, `data:image/jpeg;base64,${Buffer.from(bigJpeg).toString("base64")}`);
assert.match(content[0].text, /### Arquivo: src\/a\.py/);
assert.ok(!content[0].text.includes("/9j/"), "imagem não entra como texto");

// sem imagens o content continua texto puro
res = await call("deepseek_task", { task: "x" });
assert.equal(typeof calls[0].body.messages[1].content, "string");

// erros
res = await call("deepseek_task", { task: "x", images: [files[0].file_id] });
assert.equal(res.isError, true);
assert.match(text(res), /Não são imagens/);
res = await call("deepseek_task", { task: "x", images: ["ftp://x"] });
assert.equal(res.isError, true);

// lote: uma imagem por item
reply = (body) => `item com ${body.messages[1].content.length - 1} imagem`;
res = await call("deepseek_batch", { task: "descreva cada", item_files: imgs.map((f) => f.file_id) });
assert.equal(calls.length, 2);
assert.equal(calls[0].body.messages[1].content.length, 2);
assert.match(text(res), /=== tela\.png \(1\/2\)[^\n]*\nitem com 1 imagem/);

// --- PARAR interrompe uma chamada em andamento ---
reply = () => ({ delayMs: 5 });
const running = call("deepseek_task", { task: "longa", job: "j-longo", step: "infinita" });
await new Promise((r) => setTimeout(r, 1200));
p = await panel("summary");
assert.equal(p.body.active.length, 1);
assert.ok(p.body.active[0].live_tok > 0, "contador ao vivo deve subir");
p = await panel("stop");
assert.equal(p.body.stopped, true);
res = await running;
assert.equal(res.isError, true);
assert.match(text(res), /INTERROMPIDO PELO USUÁRIO/);
assert.match(text(res), /Saída parcial/);
p = await panel("summary");
assert.equal(p.body.active.length, 0);
assert.equal(p.body.recent[0].status, "interrompida");
assert.ok(p.body.recent[0].out_tok > 0);

reply = () => "não deveria";
res = await call("deepseek_task", { task: "x" });
assert.equal(res.isError, true);
assert.equal(calls.length, 0);
res = await call("deepseek_usage", {});
assert.match(text(res), /PARADO/);
assert.match(text(res), /DeepSeek-V4\.1-Flash/);
p = await panel("resume");
assert.equal(p.body.stopped, false);

// --- deepseek_batch com itens em texto ---
reply = (body) => {
  const item = body.messages[1].content.match(/## Item (\d+)/)[1];
  if (item === "2") return new Response("boom", { status: 500 });
  return `resultado ${item}`;
};
res = await call("deepseek_batch", { task: "traduza", items: ["a", "b", "c"], shared_context: "glossário", job: "lote" });
assert.equal(calls.length, 5, "o item 2 (erro 500) é tentado 3 vezes");
assert.match(text(res), /respondeu 500[\s\S]*após 3 tentativas/);
assert.match(calls[0].body.messages[1].content, /^A seguir vem o material[^\n]*\n\n## Contexto comum\nglossário\n\n## Tarefa\ntraduza\n\n## Item 1 de 3\na$/);
let t = text(res);
assert.match(t, /=== item 1 \(1\/3\) · id \d+ ===\nresultado 1[\s\S]*=== item 2 \(2\/3\) · id \d+: ERRO ===[\s\S]*=== item 3 \(3\/3\) · id \d+ ===\nresultado 3/);
assert.match(t, /\[ds lote · 3 chamadas · ok=2 · erro=1 · in=20 · out=10 · ≈US\$ [\d.]+\]\n\[raw de cada item: /, "só contadores diferentes de zero");
assert.equal(res.isError, false);
res = await call("deepseek_batch", { task: "x", items: Array(26).fill("i") });
assert.equal(res.isError, true);
res = await call("deepseek_batch", { task: "x" });
assert.equal(res.isError, true);

// --- deepseek_json ---
reply = () => '```json\n{"nome":"Ana","valor":10}\n```';
res = await call("deepseek_json", { task: "extraia", schema: '{"nome":"string","valor":0}', context: "Ana pagou 10" });
assert.equal(res.isError, false);
assert.deepEqual(JSON.parse(text(res).split("\n\n[ds")[0]), { nome: "Ana", valor: 10 });
assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
reply = () => 'Aqui está: {"ok":true} fim';
res = await call("deepseek_json", { task: "x", schema: '{"ok":true}' });
assert.match(text(res), /"ok": true/);
reply = () => "nunca json";
res = await call("deepseek_json", { task: "x", schema: "{}" });
assert.equal(res.isError, true);

// --- execução assíncrona ---
env.TEST_WAIT_MS = "200";
reply = () => ({ delayMs: 20, count: 30 }); // ~600 ms
res = await call("deepseek_task", { task: "longa", job: "async", step: "1/1" });
assert.equal(res.isError, false);
assert.match(text(res), /AINDA EM EXECUÇÃO/);
const asyncId = Number(text(res).match(/ids=\[(\d+)\]/)[1]);
env.TEST_WAIT_MS = "5000";
res = await call("deepseek_wait", { ids: [asyncId] });
assert.equal(res.isError, false, text(res));
assert.match(text(res), /^x{30}/);
assert.match(text(res), new RegExp("ds id=" + asyncId));
res = await call("deepseek_task", { task: `__wait__ ${asyncId}` });
assert.equal(calls.length, 0, "__wait__ não chama o DeepSeek");
assert.match(text(res), /^x{30}/);

env.TEST_WAIT_MS = "200";
reply = (body) => (/Item 2/.test(body.messages[1].content) ? { delayMs: 20, count: 30 } : "rápido");
res = await call("deepseek_batch", { task: "t", items: ["a", "b"], job: "async" });
assert.match(text(res), /item 1 \(1\/2\) · id \d+ ===\nrápido/);
assert.match(text(res), /pendentes=1/);
assert.ok(text(res).length < 700, "aviso de pendente curto");
const pendId = Number(text(res).match(/item 2 \(2\/2\) · id (\d+): EM EXECUÇÃO/)[1]);
env.TEST_WAIT_MS = "5000";
res = await call("deepseek_wait", { ids: [pendId] });
assert.match(text(res), /^x{30}/);

// paginação
reply = () => "a".repeat(40000) + "b".repeat(30000);
res = await call("deepseek_task", { task: "enorme" });
assert.match(text(res), /caracteres 0–40000 de 70000/);
assert.ok(text(res).length < 50000, "resposta abaixo do limite de 50.000 caracteres do Claude Code");
const bigId = Number(text(res).match(/deepseek_wait ids=\[(\d+)\] offset=40000/)[1]);
res = await call("deepseek_wait", { ids: [bigId], offset: 40000 });
assert.match(text(res), /^b{30000}\n\n\[Trecho: caracteres 40000–70000 de 70000\.\]/);
// lote grande: o total (25 itens de 5.000 caracteres) também fica abaixo do limite
reply = () => "z".repeat(5000);
res = await call("deepseek_batch", { task: "t", items: Array(25).fill("i") });
assert.ok(text(res).length < 50000, `lote devolveu ${text(res).length} caracteres`);
assert.match(text(res), /ok=25/);
// lote por link: sem repetir a frase de instrução nem o link em cada item
res = await call("deepseek_batch", { task: "t", items: Array(25).fill("i"), deliver: "link" });
assert.equal(text(res).match(/https:\/\/x\.dev\/r\//g).length, 1);
assert.equal(text(res).match(/curl -s -o/g).length, 1);
assert.match(text(res), /=== item 1 \(1\/25\) · id \d+ ===\n\(5000 caracteres; prévia\)\nz{300}\n\[…\]/);
// JSON grande demais: só o link, sem cortar o JSON no meio
reply = () => JSON.stringify({ blob: "j".repeat(60000) });
res = await call("deepseek_json", { task: "x", schema: "{}" });
assert.match(text(res), /grande demais[\s\S]*curl -s -o ARQUIVO "https:\/\/x\.dev\/r\//);
assert.ok(text(res).length < 2000);
delete env.TEST_WAIT_MS;

// --- novas tentativas em falhas transitórias ---
reply = (b, n) => (n === 1 ? new Response("ocupado", { status: 503 }) : "depois do 503");
res = await call("deepseek_task", { task: "x" });
assert.equal(calls.length, 2);
assert.match(text(res), /^depois do 503/);
reply = () => new Response("limite", { status: 429 });
res = await call("deepseek_task", { task: "x" });
assert.equal(calls.length, 3);
assert.equal(res.isError, true);
assert.match(text(res), /429[\s\S]*após 3 tentativas/);
reply = (b, n) => { if (n === 1) throw new TypeError("fetch failed"); return "depois da queda"; };
res = await call("deepseek_task", { task: "x" });
assert.equal(calls.length, 2, "queda de rede antes de qualquer texto é repetida");
assert.match(text(res), /^depois da queda/);
// PARAR durante a espera entre tentativas encerra a chamada na hora
env.RETRY_BASE_MS = "60000";
reply = () => new Response("ocupado", { status: 503 });
const retrying = call("deepseek_task", { task: "x" });
await new Promise((r) => setTimeout(r, 100));
await panel("stop");
res = await retrying;
assert.match(text(res), /INTERROMPIDO PELO USUÁRIO/);
await panel("resume");
env.RETRY_BASE_MS = "1";

// --- resposta incompleta não passa como "ok" ---
const endsWith = (finish) => (body) => new Response(sse([
  { model: body.model, choices: [{ delta: { content: "parcial" } }] },
  ...(finish ? [{ model: body.model, choices: [{ delta: {}, finish_reason: finish }] }] : []),
  { model: body.model, choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } },
]), { status: 200 });
reply = endsWith("insufficient_system_resource");
res = await call("deepseek_task", { task: "x" });
assert.match(text(res), /^parcial\n⚠ Resposta CORTADA por falta de recursos no DeepSeek/);
assert.equal((await panel("summary")).body.recent[0].status, "cortada");
reply = endsWith("length");
assert.match(text(await call("deepseek_task", { task: "x" })), /CORTADA pelo limite do modelo/);
reply = endsWith(null); // stream acabou sem finish_reason
assert.match(text(await call("deepseek_task", { task: "x" })), /CORTADA antes do fim/);
reply = endsWith("stop");
assert.ok(!text(await call("deepseek_task", { task: "x" })).includes("CORTADA"));

// --- resposta em stream (SSE) com espera longa ---
const sseCall = async (name, args, meta) => {
  const resp = await worker.fetch(new Request("https://x.dev/mcp/s3cret", {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }) }), env);
  const body = await resp.text();
  const events = [...body.matchAll(/^event: message\ndata: (.*)$/gm)].map((m) => JSON.parse(m[1]));
  return { type: resp.headers.get("Content-Type"), body, events };
};
env.WAIT_MS = "1000"; // espera do modo stream (padrão 180 s)
env.TEST_KEEPALIVE_MS = "200";
reply = () => ({ delayMs: 50, count: 50 }); // ~2,5 s
let ev = await sseCall("deepseek_task", { task: "longa em stream" }, { progressToken: "p1" });
assert.match(ev.type, /^text\/event-stream/);
assert.ok(ev.body.startsWith(": stream\n\n"), "a resposta começa na hora");
const progress = ev.events.filter((e) => e.method === "notifications/progress");
assert.ok(progress.length >= 2, "progresso periódico mantém a conexão viva");
assert.equal(progress[0].params.progressToken, "p1");
assert.ok(progress.at(-1).params.progress >= progress[0].params.progress);
assert.equal(ev.events.at(-1).id, 21);
assert.match(ev.events.at(-1).result.content[0].text, /AINDA EM EXECUÇÃO/, "WAIT_MS define a espera do stream");
const streamId = Number(ev.events.at(-1).result.content[0].text.match(/ids=\[(\d+)\]/)[1]);
env.TEST_WAIT_MS = "5000";
ev = await sseCall("deepseek_wait", { ids: [streamId] });
assert.match(ev.body, /: keep-alive\n\n/, "sem progressToken, comentário SSE");
assert.equal(ev.events.length, 1);
assert.match(ev.events[0].result.content[0].text, /^x{50}/);
ev = await sseCall("deepseek_usage", {});
assert.match(ev.type, /^application\/json/, "ferramentas que não esperam continuam em JSON");
delete env.WAIT_MS; delete env.TEST_KEEPALIVE_MS; delete env.TEST_WAIT_MS;

// --- painel: índices e agregados em cache ---
assert.equal(core.rows(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'calls_%'`).length, 4);
assert.match(JSON.stringify(core.rows(`EXPLAIN QUERY PLAN SELECT id FROM calls WHERE status = 'rodando'`)), /calls_running/);
assert.match(JSON.stringify(core.rows(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM calls WHERE job = 'j1'`)), /calls_job/);
p = await panel("summary");
const callsBefore = p.body.total.calls;
let sqlBefore = sqlCount;
await panel("summary");
assert.equal(sqlCount - sqlBefore, 2, "painel em repouso: só PARAR e chamadas ativas vão ao banco");
assert.equal(typeof p.body.total.cache_tok, "number", "o painel mostra quanto da entrada veio do cache");
reply = () => "invalida o cache";
await call("deepseek_task", { task: "x", job: "cache" });
p = await panel("summary");
assert.equal(p.body.total.calls, callsBefore + 1, "chamada nova invalida o cache");
assert.equal(p.body.jobs.find((j) => j.job === "cache").calls, 1);
assert.equal(p.body.recent[0].job, "cache");

// --- tokens de script ---
res = await call("deepseek_script_token", { hours: 2 });
assert.equal(res.isError, false, text(res));
const stoken = text(res).match(/(c2d_\d+\.[\w-]+)/)[1];
assert.match(text(res), /fetch\('https:\/\/x\.dev\/ds\.mjs'\)[^\n]*; node ds\.mjs login --url https:\/\/x\.dev --token c2d_/, "preparo em um comando só");
assert.match(text(res), /--apply/);
const exp = Number(stoken.match(/^c2d_(\d+)/)[1]);
assert.ok(exp > Date.now() + 1.9 * 3600e3 && exp < Date.now() + 2.1 * 3600e3, "validade de 2 h");
const asScript = (body) => req("/mcp", body, { Authorization: "Bearer " + stoken });
reply = () => "via script";
let sr = await (await asScript({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deepseek_task", arguments: { task: "x" } } })).json();
assert.match(sr.result.content[0].text, /^via script/);
sr = await (await asScript({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "deepseek_script_token", arguments: {} } })).json();
assert.equal(sr.result.isError, true, "token de script não emite outro token");
assert.equal((await req("/painel/api", { action: "summary" }, { Authorization: "Bearer " + stoken })).status, 401, "token de script não abre o painel");
assert.equal((await asScript({ jsonrpc: "2.0", id: 3, method: "ping" })).status, 200);
const forged = stoken.replace(/\.[\w-]+$/, ".AAAAAAAAAAAAAAAAAAAAAAAA");
assert.equal((await req("/mcp", { jsonrpc: "2.0", id: 4, method: "ping" }, { Authorization: "Bearer " + forged })).status, 404);
const extended = stoken.replace(/^c2d_\d+/, "c2d_" + (exp + 3600e3));
assert.equal((await req("/mcp", { jsonrpc: "2.0", id: 5, method: "ping" }, { Authorization: "Bearer " + extended })).status, 404, "não dá para estender a validade");
// lote chamado por script: um link por item, como antes (cópias antigas do ds.mjs leem do texto)
reply = () => "lote de script";
sr = await (await asScript({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "deepseek_batch", arguments: { task: "x", items: ["a", "b"] } } })).json();
assert.equal(sr.result.content[0].text.match(/· id \d+ · raw: https:\/\/x\.dev\/r\/\d+\?e=\d+&s=[\w-]+ ===/g).length, 2);
assert.ok(!sr.result.content[0].text.includes("/r/ID?"));
// metadados estruturados só para scripts (o Claude no conector não paga por eles)
reply = () => "conteúdo";
sr = await (await asScript({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "deepseek_task", arguments: { task: "x", job: "meta" } } })).json();
const metaLine = sr.result.content[0].text.split("\n").at(-1);
assert.match(metaLine, /^\[ds-meta\] \{/);
const meta = JSON.parse(metaLine.slice(10));
assert.equal(meta.ids.length, 1);
assert.deepEqual(meta.pending, []);
assert.match(meta.links[meta.ids[0]], /\/r\/\d+\?e=/);
assert.equal(meta.summary[meta.ids[0]].finish, "stop");
assert.equal(meta.job.name, "meta");
res = await call("deepseek_task", { task: "x" });
assert.ok(!text(res).includes("[ds-meta]"), "conector não recebe [ds-meta]");

// atalho para lista de ferramentas antiga
res = await call("deepseek_task", { task: "__script_token__ 3" });
assert.match(text(res), /c2d_\d+\./);
assert.equal(calls.length, 0);
sr = await (await asScript({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "deepseek_task", arguments: { task: "__script_token__" } } })).json();
assert.equal(sr.result.isError, true, "atalho também bloqueado para token de script");
// PARAR vale para scripts
await panel("stop");
sr = await (await asScript({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "deepseek_task", arguments: { task: "x" } } })).json();
assert.match(sr.result.content[0].text, /INTERROMPIDO/);
await panel("resume");

// --- reset ---
p = await panel("reset");
assert.equal(p.status, 200);
assert.equal(p.body.total.calls, 0);

console.log("smoke: all passed");
