// Lógica do livro-caixa: registra chamadas, controla o botão PARAR e executa as chamadas ao
// DeepSeek. Independente do runtime: recebe um `sql` com a interface de ctx.storage.sql.

import { streamChat, costOf, priceFor } from "./deepseek.js";

export const DEFAULT_MAX_TOKENS = 384000; // máximo de saída do deepseek-flash
const FALLBACK_MAX_TOKENS = 32768; // se o modelo recusar o máximo
const PROGRESS_WRITE_MS = 1000;
// Falhas transitórias do DeepSeek (limite de concorrência, sobrecarga, gateway) e quedas de rede
// antes de qualquer texto: nova tentativa com espera crescente (2 s, 6 s), até MAX_ATTEMPTS.
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 2000;

export const STOP_MESSAGE =
  "⛔ INTERROMPIDO PELO USUÁRIO no painel de consumo do DeepSeek. Não tente de novo nem contorne " +
  "(nem fazendo o trabalho você mesmo sem autorização): pare, relate o que foi concluído até aqui " +
  "e pergunte ao usuário como prosseguir. Ele pode clicar em Retomar no painel.";

const FILE_TTL_MS = 7 * 24 * 3600 * 1000; // arquivos enviados expiram em 7 dias
const CHUNK_CHARS = 1_000_000; // pedaço de base64 por linha (limite de 2 MB por valor no SQLite do DO)

// Limite de texto gravado por chamada (valores no SQLite do Durable Object: até 2 MB).
const MAX_STORED_CHARS = 1_500_000;
function clip(text) {
  if (!text) return text || "";
  return text.length > MAX_STORED_CHARS
    ? text.slice(0, MAX_STORED_CHARS) + "\n\n[... texto excedeu o armazenamento e foi truncado ...]"
    : text;
}

export class LedgerCore {
  constructor(sql, env, fetchFn = (...a) => fetch(...a)) {
    this.sql = sql;
    this.env = env;
    this.fetchFn = fetchFn;
    this.active = new Map(); // id -> AbortController
    this.pending = new Map(); // id -> Promise da execução
    // Agregados do painel ficam em memória e só são recalculados quando uma chamada começa ou
    // termina (version muda) ou quando o prazo vence: o painel consulta a cada poucos segundos.
    this.version = 0;
    this.memo = new Map(); // chave -> { version, at, value }
    sql.exec(`CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job TEXT, step TEXT, tool TEXT, model TEXT, status TEXT,
      started INTEGER, ended INTEGER,
      in_tok INTEGER DEFAULT 0, cache_tok INTEGER DEFAULT 0, out_tok INTEGER DEFAULT 0,
      live_tok INTEGER DEFAULT 0, cost REAL DEFAULT 0, error TEXT)`);
    // Colunas da v4 (execução assíncrona) e v5 (deliver); ALTER falha se já existirem.
    for (const col of ["kind TEXT", "finish TEXT", "result TEXT", "http_status INTEGER", "deliver TEXT"]) {
      try {
        sql.exec(`ALTER TABLE calls ADD COLUMN ${col}`);
      } catch {}
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`);
    // Arquivos enviados pelo orquestrador (upload por URL assinada), referenciados como "f<id>".
    sql.exec(`CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, content TEXT, chars INTEGER, created INTEGER)`);
    // v6: imagens (kind='image', base64 em pedaços: valores do SQLite do DO vão até 2 MB).
    for (const col of ["kind TEXT", "mime TEXT", "bytes INTEGER"]) {
      try {
        sql.exec(`ALTER TABLE files ADD COLUMN ${col}`);
      } catch {}
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS file_chunks (file_id INTEGER, seq INTEGER, data TEXT, PRIMARY KEY (file_id, seq))`);
    // Índices: sem eles, cada consulta do painel e cada total de job varre a tabela inteira
    // (no plano gratuito do Cloudflare, as linhas lidas por dia são limitadas).
    sql.exec(`CREATE INDEX IF NOT EXISTS calls_started ON calls (started)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS calls_ended ON calls (ended)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS calls_job ON calls (job)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS calls_running ON calls (status) WHERE status = 'rodando'`);
    // Chamadas que ficaram "rodando" de uma instância anterior não vão terminar.
    sql.exec(`UPDATE calls SET status = 'perdida', ended = ? WHERE status = 'rodando'`, Date.now());
  }

  rows(query, ...params) {
    return this.sql.exec(query, ...params).toArray();
  }

  /** Valor em memória enquanto nenhuma chamada começar/terminar e o prazo não vencer. */
  cached(key, ttlMs, compute) {
    const m = this.memo.get(key);
    const now = Date.now();
    if (m && m.version === this.version && now - m.at < ttlMs) return m.value;
    const value = compute();
    this.memo.set(key, { version: this.version, at: now, value });
    return value;
  }

  /** Espera `ms`, ou menos se a chamada for abortada (PARAR). */
  pause(ms, signal) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  isStopped() {
    return this.rows(`SELECT v FROM kv WHERE k = 'stopped'`)[0]?.v === "1";
  }

  setStopped(stopped) {
    this.sql.exec(
      `INSERT INTO kv (k, v) VALUES ('stopped', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      stopped ? "1" : "0"
    );
    if (stopped) for (const ctrl of this.active.values()) ctrl.abort("stopped");
    return { stopped };
  }

  reset() {
    if (this.active.size) return { ok: false, error: "Há chamadas em andamento." };
    this.sql.exec(`DELETE FROM calls`);
    this.sql.exec(`DELETE FROM files`);
    this.sql.exec(`DELETE FROM file_chunks`);
    this.version++;
    return { ok: true };
  }

  // --- arquivos enviados e resultados reutilizáveis ---

  /**
   * Grava arquivos e devolve os ids. Texto: { name, content }. Imagem: { name, kind: "image",
   * mime, base64, bytes } (guardada em pedaços).
   */
  addFiles(files) {
    const expired = Date.now() - FILE_TTL_MS;
    this.sql.exec(`DELETE FROM file_chunks WHERE file_id IN (SELECT id FROM files WHERE created < ?)`, expired);
    this.sql.exec(`DELETE FROM files WHERE created < ?`, expired);
    return files.map((f) => {
      if (f.kind === "image") {
        const id = this.rows(
          `INSERT INTO files (name, content, chars, created, kind, mime, bytes) VALUES (?, '', 0, ?, 'image', ?, ?) RETURNING id`,
          f.name, Date.now(), f.mime, f.bytes
        )[0].id;
        for (let i = 0, seq = 0; i < f.base64.length; i += CHUNK_CHARS, seq++) {
          this.sql.exec(`INSERT INTO file_chunks (file_id, seq, data) VALUES (?, ?, ?)`, id, seq, f.base64.slice(i, i + CHUNK_CHARS));
        }
        return { file_id: `f${id}`, name: f.name, kind: "image", mime: f.mime, bytes: f.bytes };
      }
      const content = clip(f.content);
      const id = this.rows(
        `INSERT INTO files (name, content, chars, created, kind) VALUES (?, ?, ?, ?, 'text') RETURNING id`,
        f.name, content, content.length, Date.now()
      )[0].id;
      return { file_id: `f${id}`, name: f.name, kind: "text", chars: content.length };
    });
  }

  /**
   * ids numéricos -> { found: [{ id, name, kind, content? , dataUrl? }], missing: [id] }.
   * Imagens voltam como data URL (data:<mime>;base64,...).
   */
  getFiles(ids) {
    const found = [];
    const missing = [];
    for (const id of ids) {
      const r = this.rows(`SELECT id, name, content, kind, mime FROM files WHERE id = ?`, id)[0];
      if (!r) {
        missing.push(id);
      } else if (r.kind === "image") {
        const data = this.rows(`SELECT data FROM file_chunks WHERE file_id = ? ORDER BY seq`, id).map((c) => c.data).join("");
        found.push({ id: r.id, name: r.name, kind: "image", dataUrl: `data:${r.mime};base64,${data}` });
      } else {
        found.push({ id: r.id, name: r.name, kind: "text", content: r.content });
      }
    }
    return { found, missing };
  }

  /** Texto de chamadas concluídas, para reuso como contexto. */
  getResults(ids) {
    const found = [];
    const missing = [];
    for (const id of ids) {
      const c = this.rows(`SELECT id, step, status, result FROM calls WHERE id = ?`, id)[0];
      if (c && ["ok", "cortada", "interrompida"].includes(c.status) && c.result) found.push(c);
      else missing.push(id);
    }
    return { found, missing };
  }

  /** Texto bruto de uma chamada (download). */
  resultText(id) {
    return this.rows(`SELECT result FROM calls WHERE id = ?`, id)[0]?.result ?? null;
  }

  /**
   * Inicia uma chamada em segundo plano e devolve { id } imediatamente (ou { stopped } se o
   * PARAR estiver ativo). O resultado fica gravado na linha da chamada; use wait(ids, ms).
   * meta = { job, step, tool, kind }
   */
  start(payload, meta = {}) {
    const job = meta.job || "(sem job)";
    if (this.isStopped()) return { ok: false, stopped: true, error: STOP_MESSAGE, job: this.jobTotals(job) };
    const id = this.rows(
      `INSERT INTO calls (job, step, tool, kind, deliver, model, status, started)
       VALUES (?, ?, ?, ?, ?, ?, 'rodando', ?) RETURNING id`,
      job, meta.step || "", meta.tool || "", meta.kind || "", meta.deliver || "inline", payload.model, Date.now()
    )[0].id;
    this.version++;
    const ctrl = new AbortController();
    this.active.set(id, ctrl);
    const p = this.execute(id, payload, job, ctrl).finally(() => {
      this.active.delete(id);
      this.pending.delete(id);
    });
    this.pending.set(id, p);
    return { ok: true, id };
  }

  /**
   * Espera até `ms` pela conclusão de TODAS as chamadas `ids` e devolve o estado de cada uma:
   * { id, done, ok, stopped, text, partial, finish, model, usage, cost, error, live_tok, job, ... }
   */
  async wait(ids, ms) {
    const proms = ids.map((id) => this.pending.get(id)).filter(Boolean);
    if (proms.length) {
      let timer;
      await Promise.race([
        Promise.allSettled(proms),
        new Promise((r) => (timer = setTimeout(r, ms))),
      ]);
      clearTimeout(timer);
    }
    return ids.map((id) => this.state(id));
  }

  /** Atalho síncrono-lógico: inicia e espera terminar. */
  async run(payload, meta = {}) {
    const s = this.start(payload, meta);
    if (!s.ok) return s;
    return (await this.wait([s.id], Infinity))[0];
  }

  state(id) {
    const c = this.rows(`SELECT * FROM calls WHERE id = ?`, id)[0];
    if (!c) return { id, done: true, ok: false, error: `Chamada ${id} não encontrada.` };
    if (c.status === "rodando" && !this.pending.has(id)) {
      // A instância que rodava esta chamada foi reiniciada: ela não vai terminar.
      this.sql.exec(`UPDATE calls SET status = 'perdida', ended = ? WHERE id = ?`, Date.now(), id);
      this.version++;
      c.status = "perdida";
    }
    const base = {
      id,
      step: c.step,
      kind: c.kind,
      deliver: c.deliver || "inline",
      model: c.model,
      started: c.started,
      ended: c.ended,
      live_tok: c.live_tok,
      job: this.jobTotals(c.job),
    };
    switch (c.status) {
      case "rodando":
        return { ...base, done: false };
      case "ok":
      case "cortada":
        return {
          ...base,
          done: true,
          ok: true,
          text: c.result || "",
          finish: c.finish,
          cut: c.status === "cortada", // incompleta: limite, filtro, falta de recursos ou stream interrompido
          usage: { prompt_tokens: c.in_tok, completion_tokens: c.out_tok },
          cost: c.cost,
        };
      case "interrompida":
        return { ...base, done: true, ok: false, stopped: true, error: STOP_MESSAGE, partial: c.result || "" };
      case "perdida":
        return {
          ...base,
          done: true,
          ok: false,
          error: "A execução foi perdida (o servidor reiniciou). Refaça esta subetapa se necessário.",
        };
      default:
        return { ...base, done: true, ok: false, status: c.http_status, error: c.error || "Erro desconhecido." };
    }
  }

  /** Corpo da chamada: streaming, progresso ao vivo e gravação do resultado. */
  async execute(id, payload, job, ctrl) {
    const model = payload.model;
    const acc = {};
    let lastWrite = 0;
    const onProgress = (est) => {
      const now = Date.now();
      if (now - lastWrite < PROGRESS_WRITE_MS) return;
      lastWrite = now;
      this.sql.exec(`UPDATE calls SET live_tok = ? WHERE id = ?`, est, id);
    };
    const call = (p) =>
      streamChat({
        fetchFn: this.fetchFn,
        baseUrl: this.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
        apiKey: this.env.DEEPSEEK_API_KEY,
        payload: p,
        signal: ctrl.signal,
        acc,
        onProgress,
      });

    // Uma chamada com novas tentativas para falhas transitórias. Erro de rede só é repetido se
    // nenhum texto chegou (repetir depois disso pagaria duas vezes pela mesma saída).
    const retryBase = this.env.RETRY_BASE_MS != null ? Number(this.env.RETRY_BASE_MS) : RETRY_BASE_MS;
    const attempt = async (p) => {
      for (let n = 1; ; n++) {
        let res, err;
        try {
          res = await call(p);
        } catch (e) {
          err = e;
        }
        const transient = err ? !acc.text : !res.ok && RETRY_STATUS.has(res.status);
        if (!transient || ctrl.signal.aborted || n >= MAX_ATTEMPTS) {
          if (err) throw err;
          if (transient && n > 1) res.error += ` (após ${n} tentativas)`;
          return res;
        }
        await this.pause(retryBase * 3 ** (n - 1), ctrl.signal);
        if (ctrl.signal.aborted) throw new Error("aborted"); // PARAR durante a espera
      }
    };

    let r;
    try {
      r = await attempt(payload);
      // Parâmetros de raciocínio recusados pela API: tenta de novo sem eles (modo padrão do modelo).
      if (!r.ok && r.status === 400 && /thinking|reasoning/i.test(r.error) && (payload.thinking || payload.reasoning_effort)) {
        const { thinking, reasoning_effort, ...rest } = payload;
        payload = rest;
        r = await attempt(payload);
      }
      if (!r.ok && r.status === 400 && /max_tokens/i.test(r.error) && payload.max_tokens > FALLBACK_MAX_TOKENS) {
        r = await attempt({ ...payload, max_tokens: FALLBACK_MAX_TOKENS });
      }
    } catch (err) {
      const stopped = ctrl.signal.aborted;
      const est = acc.est || 0;
      const cost = (est * priceFor(model).out) / 1e6;
      this.sql.exec(
        `UPDATE calls SET status = ?, ended = ?, out_tok = ?, live_tok = 0, cost = ?, error = ?, result = ? WHERE id = ?`,
        stopped ? "interrompida" : "erro", Date.now(), est, cost,
        stopped ? null : `Falha ao chamar o DeepSeek: ${err?.message || err}`, clip(acc.text), id
      );
      this.version++;
      return;
    }

    if (!r.ok) {
      this.sql.exec(
        `UPDATE calls SET status = 'erro', ended = ?, live_tok = 0, error = ?, http_status = ? WHERE id = ?`,
        Date.now(), r.error, r.status ?? null, id
      );
      this.version++;
      return;
    }

    const u = r.usage;
    // Só "stop" é uma resposta completa. "length" (limite do modelo), "content_filter",
    // "insufficient_system_resource" (DeepSeek sem recursos) e um stream que termina sem sinal de
    // fim ficam como "cortada": o texto é entregue, mas com aviso.
    const complete = r.finish === "stop";
    this.sql.exec(
      `UPDATE calls SET status = ?, ended = ?, model = ?, in_tok = ?, cache_tok = ?, out_tok = ?, live_tok = 0,
              cost = ?, finish = ?, result = ? WHERE id = ?`,
      complete ? "ok" : "cortada", Date.now(), r.model,
      u.prompt_tokens || 0, u.prompt_cache_hit_tokens || 0, u.completion_tokens || 0,
      costOf(r.model, u), r.finish ?? null, clip(r.text), id
    );
    this.version++;
  }

  jobTotals(job) {
    const t = this.rows(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(in_tok), 0) AS in_tok, COALESCE(SUM(out_tok), 0) AS out_tok,
              COALESCE(SUM(cost), 0) AS cost FROM calls WHERE job = ?`,
      job
    )[0];
    return { name: job, ...t };
  }

  summary() {
    const now = Date.now();
    const SUMS = `COUNT(*) AS calls, COALESCE(SUM(in_tok), 0) AS in_tok, COALESCE(SUM(out_tok), 0) AS out_tok,
                  COALESCE(SUM(cache_tok), 0) AS cache_tok, COALESCE(SUM(cost), 0) AS cost`;
    const totals = (since) =>
      since ? this.rows(`SELECT ${SUMS} FROM calls WHERE started >= ?`, since)[0] : this.rows(`SELECT ${SUMS} FROM calls`)[0];

    const active = this.rows(
      `SELECT id, job, step, tool, model, started, live_tok FROM calls WHERE status = 'rodando' ORDER BY id`
    ).map((c) => ({ ...c, live_cost: (c.live_tok * priceFor(c.model).out) / 1e6 }));

    // Totais por job das chamadas encerradas (em cache); o que está rodando é somado a partir de `active`.
    const settled = this.cached("jobs", Infinity, () =>
      this.rows(
        `SELECT job, COUNT(*) AS calls, SUM(in_tok) AS in_tok, SUM(out_tok) AS out_tok,
                SUM(cost) AS cost, MIN(started) AS first, MAX(COALESCE(ended, started)) AS last
         FROM calls GROUP BY job ORDER BY last DESC LIMIT 20`
      )
    );
    const jobs = settled.map((j) => {
      const mine = active.filter((c) => c.job === j.job);
      return { ...j, out_tok: j.out_tok + mine.reduce((sum, c) => sum + c.live_tok, 0), running: mine.length };
    });

    const recentQuery = () =>
      this.rows(
        `SELECT id, job, step, tool, model, status, started, ended, in_tok, out_tok, live_tok, cost, error
         FROM calls ORDER BY id DESC LIMIT 40`
      );
    const recent = active.length ? recentQuery() : this.cached("recent", Infinity, recentQuery);

    // Tokens por minuto nos últimos 60 minutos (pelo horário de término).
    const since = now - 60 * 60000;
    const perMin = this.cached("perMin", 15000, () =>
      this.rows(
        `SELECT CAST(ended / 60000 AS INTEGER) AS m, SUM(in_tok + out_tok) AS tok, SUM(cost) AS cost
         FROM calls WHERE ended >= ? GROUP BY m`,
        since
      )
    );
    const byMin = new Map(perMin.map((r) => [r.m, r]));
    const nowMin = Math.floor(now / 60000);
    const series = [];
    for (let m = nowMin - 59; m <= nowMin; m++) {
      const r = byMin.get(m);
      series.push({ t: m * 60000, tok: r?.tok || 0, cost: r?.cost || 0 });
    }
    const live = active.reduce((s, c) => s + c.live_tok, 0);
    if (live) series[series.length - 1].tok += live;

    return {
      now,
      stopped: this.isStopped(),
      total: this.cached("total", Infinity, () => totals(0)),
      day: this.cached("day", 60000, () => totals(now - 24 * 3600000)),
      hour: this.cached("hour", 15000, () => totals(since)),
      active,
      jobs,
      recent,
      series,
    };
  }
}
