/**
 * Íntegras do STJ nos Dados Abertos: decisões terminativas (monocráticas) e acórdãos publicados no
 * DJe, de 2008 até hoje, em dois conjuntos (2008–2020 e Diário da Justiça, 2021 em diante). Cada dia
 * tem um arquivo de metadados (JSON) e um ZIP com os textos.
 *
 * - ingerirIndiceIntegrasStj: monta o índice compacto (decisoes_stj) a partir dos metadados.
 * - textoIntegraStj: baixa o ZIP do dia e extrai o texto de uma decisão (sob demanda).
 */
import type { Acervo } from "../db.js";
import { extrairDoZip } from "../legislacao/docx.js";
import { buscarComRetentativa, limparHtml } from "../fontes/tipos.js";
import { interpretarProcesso } from "../classes.js";

const CKAN = "https://dadosabertos.web.stj.jus.br/api/3/action";
export const CONJUNTOS_INTEGRAS = {
  A: "integras-de-decisoes-terminativas-e-acordaos-2008-2020",
  B: "integras-de-decisoes-terminativas-e-acordaos-do-diario-da-justica",
} as const;
type Conjunto = keyof typeof CONJUNTOS_INTEGRAS;
const FONTE = "stj-integras";

interface Recurso {
  id: string;
  name: string;
  url: string;
  format: string;
}

const cacheRecursos = new Map<Conjunto, { em: number; lista: Recurso[] }>();
async function recursos(conjunto: Conjunto, fetchImpl?: typeof fetch): Promise<Recurso[]> {
  const guardado = cacheRecursos.get(conjunto);
  if (guardado && Date.now() - guardado.em < 6 * 3600_000) return guardado.lista;
  const r = await buscarComRetentativa(`${CKAN}/package_show?id=${CONJUNTOS_INTEGRAS[conjunto]}`, { fetchImpl, signal: AbortSignal.timeout(120_000), tentativas: 3 });
  if (!r.ok) throw new Error(`Dados Abertos do STJ: HTTP ${r.status}`);
  const lista = ((await r.json()) as { result: { resources: Recurso[] } }).result.resources;
  cacheRecursos.set(conjunto, { em: Date.now(), lista });
  return lista;
}

const dataNumero = (s: unknown) => {
  const m = String(s ?? "").match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? Number(m[1] + m[2] + m[3]) : null;
};

/** Um registro dos metadados → linha do índice ("REsp 1709960" + recurso "EDcl" → classe REsp, número 1709960). */
export function linhaDeMetadado(r: Record<string, any>, lote: string) {
  const seq = Number(r.SeqDocumento);
  const processo = String(r.processo ?? "").trim();
  const m = processo.match(/^([A-Za-z]+)\s+(\d+)/);
  if (!seq || !m) return null;
  const tipo = String(r.tipoDocumento ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
  const recurso = String(r.recurso ?? "").trim() || null;
  return {
    seq,
    classe: m[1],
    numero: Number(m[2]),
    recurso,
    acordao: tipo.startsWith("ACORD"),
    ministro: String(r.NM_MINISTRO ?? "").trim() || null,
    data_publicacao: dataNumero(r.dataPublicacao),
    registro: Number(String(r.numeroRegistro ?? "").replace(/\D/g, "")) || null,
    lote,
  };
}

export async function ingerirIndiceIntegrasStj(
  acervo: Acervo,
  opts: { paralelo?: number; log?: (m: string) => void; fetchImpl?: typeof fetch; conjuntos?: Conjunto[] } = {},
): Promise<number> {
  const log = opts.log ?? console.error;
  const pendentes: { chave: string; url: string; lote: string }[] = [];
  // do mais recente ao mais antigo (2021 em diante primeiro): o que mais se cita entra antes
  for (const conjunto of opts.conjuntos ?? (["B", "A"] as Conjunto[])) {
    const metadados = (await recursos(conjunto, opts.fetchImpl))
      .filter((x) => /^metadados\d{8}/i.test(x.name))
      .sort((x, y) => y.name.localeCompare(x.name));
    for (const rec of metadados) {
      // o id do recurso, não o nome: há nomes repetidos (dois "metadados20261218")
      const chave = `${conjunto}/${rec.id}`;
      if (!acervo.jaIngerido(FONTE, chave)) pendentes.push({ chave, url: rec.url, lote: `${conjunto}${rec.name.match(/\d{8}/)![0]}` });
    }
  }
  log(`Íntegras do STJ: ${pendentes.length} arquivos de metadados a importar`);
  let total = 0, feitos = 0, proximo = 0;
  const trabalhador = async () => {
    while (proximo < pendentes.length) {
      const { chave, url, lote } = pendentes[proximo++];
      try {
        const r = await buscarComRetentativa(url, { fetchImpl: opts.fetchImpl, signal: AbortSignal.timeout(300_000), tentativas: 3 });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const dados = (await r.json()) as Record<string, any>[];
        const linhas = (Array.isArray(dados) ? dados : []).map((x) => linhaDeMetadado(x, lote)).filter((x): x is NonNullable<typeof x> => !!x);
        if (Array.isArray(dados) && dados.length && !linhas.length) throw new Error(`${dados.length} registros, nenhum reconhecido (o formato mudou?)`);
        acervo.salvarDecisoesStj(linhas);
        acervo.registrarIngestao(FONTE, chave, linhas.length);
        total += linhas.length;
        if (++feitos % 50 === 0 || feitos === pendentes.length) log(`Íntegras do STJ: ${feitos}/${pendentes.length} arquivos, ${total} decisões`);
      } catch (e) {
        log(`! ${chave}: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.paralelo ?? 4) }, trabalhador));
  return total;
}

/**
 * Texto integral de uma decisão do índice. O ZIP dos textos é do mesmo dia dos metadados ou de um
 * dia útil anterior (no conjunto 2008–2020 os nomes não coincidem): tenta do mais próximo ao mais antigo.
 */
export async function textoIntegraStj(seq: number, lote: string, fetchImpl?: typeof fetch): Promise<{ texto: string; fonte_url: string }> {
  const conjunto = lote[0] as Conjunto;
  const dia = lote.slice(1);
  const zips = (await recursos(conjunto, fetchImpl))
    .filter((x) => String(x.format).toUpperCase() === "ZIP")
    .map((x) => ({ ...x, dia: x.url.match(/(\d{8})\.zip$/i)?.[1] ?? x.name.match(/(\d{8})/)?.[1] ?? "" }))
    .filter((x) => x.dia && x.dia <= dia)
    .sort((a, b) => b.dia.localeCompare(a.dia))
    .slice(0, 4);
  for (const z of zips) {
    const r = await buscarComRetentativa(z.url, { fetchImpl, signal: AbortSignal.timeout(300_000), tentativas: 2 });
    if (!r.ok) continue;
    const bytes = Buffer.from(await r.arrayBuffer());
    if (bytes.length > 200_000_000) continue;
    const arquivo = extrairDoZip(bytes, `${seq}.txt`);
    if (arquivo) return { texto: textoSemMarcacao(arquivo.toString("utf8")), fonte_url: z.url };
  }
  throw new Error("texto não localizado nos arquivos diários do STJ");
}

/** Os arquivos do STJ trazem quebras em HTML (<br>, <p>); o texto devolvido é limpo. */
export function textoSemMarcacao(bruto: string): string {
  const t = bruto.replace(/\r\n/g, "\n");
  return /<\/?(br|p|div|span|b|i|u|strong|em)\b[^>]*>/i.test(t) ? (limparHtml(t) ?? "") : t;
}

/** Linhas do índice para um processo (classe e número) já interpretado. */
export function decisoesDoProcesso(acervo: Acervo, classe: string, numero: string) {
  return (acervo.db.prepare("SELECT * FROM decisoes_stj WHERE numero = ? ORDER BY data_publicacao DESC").all(Number(numero)) as any[])
    .filter((r) => r.classe === classe || interpretarProcesso(`${r.classe} ${r.numero}`)?.classe === classe);
}
