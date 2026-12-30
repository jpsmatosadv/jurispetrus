/**
 * Índice local dos acórdãos do STF (todas as classes, Plenário e Turmas), montado mês a mês pela
 * API da pesquisa de jurisprudência. O portal e a API do STF recusam acessos com frequência (403):
 * a etapa para na primeira recusa e continua de onde parou na próxima vez.
 */
import type { Acervo } from "../db.js";
import { buscarComRetentativa, dataIso } from "../fontes/tipos.js";

const API = "https://jurisprudencia.stf.jus.br/api/search/search";
const FONTE = "stf-indice";
const POR_PAGINA = 250;

export class StfRecusou extends Error {}

/** Meses de desdeAno até o atual, do mais recente ao mais antigo ("2026-12", "2026-11", ...). */
export function meses(desdeAno: number, hoje = new Date()): string[] {
  const out: string[] = [];
  for (let a = hoje.getUTCFullYear(), m = hoje.getUTCMonth() + 1; a >= desdeAno; ) {
    out.push(`${a}-${String(m).padStart(2, "0")}`);
    if (--m === 0) { m = 12; a--; }
  }
  return out;
}

export function linhaStf(s: Record<string, any>) {
  if (!s.id || !s.processo_numero) return null;
  const classe = s.processo_classe_processual_unificada_classe_sigla ?? String(s.titulo ?? "").split(" ")[0];
  if (!classe) return null;
  return {
    id: String(s.id),
    classe,
    numero: String(s.processo_numero),
    incidente: s.processo_classe_processual_unificada_incidente_sigla ?? null,
    orgao: s.orgao_julgador ?? null,
    relator: s.relator_processo_nome ?? null,
    redator: s.relator_acordao_nome ?? null,
    data_julgamento: dataIso(s.julgamento_data),
    data_publicacao: dataIso(s.publicacao_data),
    ementa: String(s.ementa_texto ?? "").replace(/\s+/g, " ").trim().slice(0, 20_000) || null,
    fonte_url: s.inteiro_teor_url ?? null,
  };
}

export async function ingerirIndiceStf(
  acervo: Acervo,
  opts: { desdeAno?: number; log?: (m: string) => void; fetchImpl?: typeof fetch; pausaMs?: number } = {},
): Promise<number> {
  const log = opts.log ?? console.error;
  const salvar = acervo.db.prepare(
    `INSERT OR REPLACE INTO processos_stf (id, classe, numero, incidente, orgao, relator, redator, data_julgamento, data_publicacao, ementa, fonte_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const todos = meses(opts.desdeAno ?? 2000);
  // os dois meses mais recentes são refeitos (acórdãos publicados depois); os demais, só uma vez
  const pendentes = todos.filter((m, i) => i < 2 || !acervo.jaIngerido(FONTE, m));
  log(`Índice do STF: ${pendentes.length} meses a importar`);
  let total = 0;
  for (const mes of pendentes) {
    const [a, m] = mes.split("-").map(Number);
    const fim = new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
    let doMes = 0;
    for (let de = 0; de < 10_000; de += POR_PAGINA) {
      const r = await buscarComRetentativa(API, {
        fetchImpl: opts.fetchImpl,
        signal: AbortSignal.timeout(60_000),
        tentativas: 2,
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          query: { bool: { filter: [{ term: { base: "acordaos" } }, { range: { julgamento_data: { gte: `${mes}-01`, lte: fim } } }] } },
          sort: [{ julgamento_data: { order: "asc" } }],
          from: de,
          size: POR_PAGINA,
          _source: [
            "id", "titulo", "processo_numero", "processo_classe_processual_unificada_classe_sigla", "processo_classe_processual_unificada_incidente_sigla",
            "orgao_julgador", "relator_processo_nome", "relator_acordao_nome", "julgamento_data", "publicacao_data", "ementa_texto", "inteiro_teor_url",
          ],
        }),
      });
      if ([401, 403, 429].includes(r.status)) throw new StfRecusou(`a API do STF recusou o acesso (HTTP ${r.status}); a importação continua na próxima atualização`);
      if (!r.ok) throw new Error(`STF: HTTP ${r.status}`);
      const j = (await r.json()) as { result?: { hits?: { hits?: { _source: Record<string, any> }[] } } };
      const hits = j.result?.hits?.hits ?? [];
      const linhas = hits.map((h) => linhaStf(h._source)).filter((x): x is NonNullable<typeof x> => !!x);
      acervo.db.exec("BEGIN");
      try {
        for (const l of linhas) salvar.run(l.id, l.classe, l.numero, l.incidente, l.orgao, l.relator, l.redator, l.data_julgamento, l.data_publicacao, l.ementa, l.fonte_url);
        acervo.db.exec("COMMIT");
      } catch (e) {
        acervo.db.exec("ROLLBACK");
        throw e;
      }
      doMes += linhas.length;
      if (hits.length < POR_PAGINA) break;
      if (opts.pausaMs !== 0) await new Promise((ok) => setTimeout(ok, opts.pausaMs ?? 500));
    }
    acervo.registrarIngestao(FONTE, mes, doMes);
    total += doMes;
    log(`Índice do STF: ${mes}, ${doMes} acórdãos`);
  }
  return total;
}
