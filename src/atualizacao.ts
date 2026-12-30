/**
 * Atualização da base em segundo plano, disparada pela ferramenta atualizar_acervo
 * (útil na instalação local, em que o usuário não usa o terminal).
 */
import type { Acervo } from "./db.js";
import type { Embedder } from "./embeddings.js";
import { importarCatalogo } from "./legislacao/importar.js";
import { ingerirEspelhos, ingerirTemas } from "./ingest/stj.js";
import { ingerirEnunciadosTst } from "./ingest/tst.js";
import { ingerirBnp } from "./ingest/bnp.js";
import { ingerirControleConcentradoStf } from "./ingest/stf-api.js";
import { ingerirIndiceTurmasStj } from "./ingest/stj-indice.js";
import { ingerirIndiceIntegrasStj } from "./ingest/stj-integras.js";
import { ingerirIndiceStf } from "./ingest/stf-indice.js";
import { vetorizarPendentes } from "./vetorizar.js";

export const ETAPAS = ["legislacao", "stf", "stj", "tst", "bnp", "vetorizar", "stj_turmas_historico", "stj_integras", "stf_indice"] as const;
export type Etapa = (typeof ETAPAS)[number];
/** Etapas de "atualize o acervo" sem etapa indicada; o histórico das Turmas (horas de download) só quando pedido. */
export const ETAPAS_PADRAO: Etapa[] = ["legislacao", "stf", "stj", "tst", "bnp", "vetorizar"];

export interface EstadoAtualizacao {
  em_andamento: boolean;
  etapa_atual: string | null;
  iniciada_em: string | null;
  concluida_em: string | null;
  registro: string[];
  erros: string[];
}

const estado: EstadoAtualizacao = { em_andamento: false, etapa_atual: null, iniciada_em: null, concluida_em: null, registro: [], erros: [] };

export const estadoAtualizacao = (): EstadoAtualizacao => ({ ...estado, registro: estado.registro.slice(-15) });

/** Inicia a atualização (se não houver outra em curso) e retorna sem esperar o fim. */
export function iniciarAtualizacao(
  acervo: Acervo,
  etapas: Etapa[],
  embedder?: Embedder | null,
  aoTerminar?: () => void,
): EstadoAtualizacao {
  if (estado.em_andamento) return estadoAtualizacao();
  Object.assign(estado, { em_andamento: true, etapa_atual: null, iniciada_em: new Date().toISOString(), concluida_em: null, registro: [], erros: [] });
  const log = (m: string) => {
    estado.registro.push(`${new Date().toISOString().slice(11, 19)} ${m}`);
    console.error(m);
  };
  void (async () => {
    for (const etapa of ETAPAS.filter((e) => etapas.includes(e))) {
      estado.etapa_atual = etapa;
      try {
        if (etapa === "legislacao") await importarCatalogo(acervo, undefined, log);
        if (etapa === "stf") await ingerirControleConcentradoStf(acervo, { meses: 6, log });
        if (etapa === "stj") {
          await ingerirTemas(acervo, { log });
          await ingerirEspelhos(acervo, { meses: 2, log });
        }
        if (etapa === "tst") await ingerirEnunciadosTst(acervo, log);
        if (etapa === "stj_turmas_historico") await ingerirIndiceTurmasStj(acervo, { log });
        if (etapa === "stj_integras") await ingerirIndiceIntegrasStj(acervo, { log });
        if (etapa === "stf_indice") await ingerirIndiceStf(acervo, { log });
        if (etapa === "bnp") await ingerirBnp(acervo, { log });
        if (etapa === "vetorizar" && embedder) {
          acervo.prepararVetores(embedder.id, embedder.dimensoes);
          await vetorizarPendentes(acervo, embedder, { log: (m) => (estado.registro.length % 20 === 0 ? log(m) : undefined) });
        }
        log(`etapa ${etapa} concluída`);
      } catch (e) {
        estado.erros.push(`${etapa}: ${(e as Error).message}`);
        log(`etapa ${etapa} falhou: ${(e as Error).message}`);
      }
    }
    Object.assign(estado, { em_andamento: false, etapa_atual: null, concluida_em: new Date().toISOString() });
    aoTerminar?.();
  })();
  return estadoAtualizacao();
}

const SEMANA_MS = 7 * 86_400_000;
const DIA_MS = 86_400_000;

/**
 * Atualização automática semanal (pacote do Mac): se a última passou de 7 dias, atualiza em
 * segundo plano legislação, STF (controle concentrado), STJ (com o índice das Turmas), TST e BNP;
 * sem o índice das Turmas, ele é baixado logo. A trava entre processos
 * evita que as várias cópias do servidor abertas pelo Claude Desktop atualizem ao mesmo tempo.
 */
export function agendarAtualizacaoAutomatica(
  acervo: Acervo,
  opts: { trava: (nome: string) => (() => void) | null; aoTerminar?: () => void; intervaloMs?: number },
): boolean {
  const ultima = acervo.lerMeta("atualizacao_automatica_em") ?? acervo.coberturaAcervo([]).atualizado_em;
  const semanaVencida = !ultima || Date.now() - Date.parse(ultima) >= (opts.intervaloMs ?? SEMANA_MS);
  // o índice das Turmas do STJ (única fonte aberta para conferir REsp/AREsp/HC das Turmas, desde que a
  // consulta processual passou a exigir CAPTCHA) é baixado já na primeira execução
  // índices locais ainda vazios (STJ: Turmas e íntegras; STF: acórdãos) são buscados já, sem esperar a semana
  const semIndiceStj =
    !acervo.db.prepare("SELECT 1 FROM processos_stj LIMIT 1").get() ||
    !acervo.db.prepare("SELECT 1 FROM decisoes_stj LIMIT 1").get() ||
    !acervo.db.prepare("SELECT 1 FROM processos_stf LIMIT 1").get();
  if (!semanaVencida && !semIndiceStj) return false;
  // depois de uma tentativa com falha, espera um dia (e não uma semana, nem a cada abertura)
  const tentativa = acervo.lerMeta("atualizacao_automatica_tentativa_em");
  if (tentativa && Date.now() - Date.parse(tentativa) < DIA_MS) return false;
  const liberar = opts.trava("atualizando");
  if (!liberar) return false;
  const etapas: Etapa[] = semanaVencida
    ? ["legislacao", "stf", "stj", "tst", "bnp", "stj_turmas_historico", "stj_integras", "stf_indice"]
    : ["stj_turmas_historico", "stj_integras", "stf_indice"];
  acervo.gravarMeta("atualizacao_automatica_tentativa_em", new Date().toISOString());
  iniciarAtualizacao(acervo, etapas, null, () => {
    // a semana só fica em dia se todas as etapas deram certo
    if (semanaVencida && !estado.erros.length) acervo.gravarMeta("atualizacao_automatica_em", new Date().toISOString());
    if (!estado.erros.length) acervo.gravarMeta("atualizacao_automatica_tentativa_em", "1970-01-01T00:00:00.000Z");
    liberar();
    opts.aoTerminar?.();
  });
  return true;
}
