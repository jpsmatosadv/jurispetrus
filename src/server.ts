import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Acervo } from "./db.js";
import { pesquisar, identificacao, type FiltrosPesquisa, type ResultadoPesquisa } from "./search.js";
import { verificarCitacao, interpretarCitacao } from "./citation.js";
import { consultarProcesso, cnjValido, formatarCnj, type ProcessoDataJud } from "./sources/datajud.js";
import { candidatosCnj, corrigirDv, numeroIncompleto } from "./cnj.js";
import { interpretarProcesso } from "./classes.js";
import { textoIntegraStj } from "./ingest/stj-integras.js";
import { localizarJulgado, type ResultadoLocalizacao } from "./localizar.js";
import type { JulgadoLocalizado } from "./fontes/processo-superior.js";
import { pesquisarSigen } from "./legislacao/fontes.js";
import type { Embedder } from "./embeddings.js";
import type { FonteAoVivo } from "./fontes/tipos.js";
import { expandirTribunais, pesquisarAoVivo, type RelatorioFonte } from "./federado.js";
import { baixarInteiroTeor, extrairEstrutura, temInteiroTeorBaixavel } from "./ratio.js";
import type { AnalistaIA, Questoes, Ratio } from "./ia.js";
import {
  interpretarCitacaoLegal,
  obterDispositivo,
  pesquisarDispositivos,
  vizinhos,
  normasIndexadas,
  normaIndexada,
  leisAlteradoras,
  type CitacaoLegal,
} from "./legislacao/indice.js";
import { CATALOGO, normaPorNumero, resolverNorma, type NormaCatalogo } from "./legislacao/catalogo.js";
import { historicoLegislativo, type HistoricoLegislativo } from "./historico.js";
import { importarNorma } from "./legislacao/importar.js";
import { ETAPAS, ETAPAS_PADRAO, estadoAtualizacao, iniciarAtualizacao, type Etapa } from "./atualizacao.js";

export const INSTRUCOES = `JurisPetrus: pesquisa de jurisprudência e legislação brasileiras com fonte oficial verificável.

Cada documento tem um nível de autoridade:
  A = vinculante forte (Súmula Vinculante, controle concentrado, súmulas STF/STJ/TST)
  B = precedente qualificado (tema repetitivo, repercussão geral, IRDR/IAC)
  C = observância qualificada (Corte Especial, Plenário, Órgão Especial)
  D = orientativo (acórdãos de turmas/câmaras)
  E = consulta (temas sem tese firmada, material de apoio)
Priorize A e B ao fundamentar; trate D como persuasivo.

Cobertura: o acervo indexado traz STF (súmulas, súmulas vinculantes, repercussão geral, controle concentrado),
STJ (acórdãos, súmulas e repetitivos) e os precedentes qualificados de TST, TNU, TRFs, TJs e TRTs.
Para jurisprudência comum de um tribunal (TJs, TRFs, TST, CARF, TCU), informe o tribunal em 'tribunais':
a pesquisa consulta o portal oficial dele em tempo real. Se o usuário pedir "tribunais estaduais", use 'ESTADUAIS'.
Quando um portal estiver indisponível, diga isso ao usuário em vez de concluir que não há julgados.

Para pesquisar bem: envie em consultas_alternativas de 2 a 4 outras formulações da mesma busca (sinônimos e expressões
de ementa); num caso concreto, use triagem: true com a questão em 'contexto' e cite só os candidatos pertinentes.
Sinônimos jurídicos usuais entram sozinhos, cópias do mesmo julgado vindas de fontes diferentes aparecem uma vez
(campo outras_fontes) e resultados muito abaixo do melhor em relevância são descartados.

Para conferir um julgado do STF ou do STJ citado por classe e número (inclusive antigos, de Turma e monocráticos),
use verificar_citacao ou localizar_julgado: consultam as fontes oficiais ao vivo e separam mérito, cautelar, referendo,
embargos e agravo. Em DIVERGENCIA, leia o motivo: as marcadas como explicáveis (redator do acórdão, data de publicação,
fim da sessão virtual) não indicam erro na citação. INDISPONIVEL significa fonte fora do ar, não julgado inexistente.
Se o portal recusar o acesso, a conferência é feita no acervo local (conferido_em: "acervo_local") e, sem o julgado
no acervo, citado_em lista julgados que o citam (indício, não confirmação). Para vários números CNJ, use
consultar_processo com numeros_cnj numa só chamada. Em legislação, NAO_INDEXADO e ARTIGO_NAO_ENCONTRADO significam
que o dispositivo citado não foi achado naquela norma: nunca use o artigo de mesmo número de outra lei.

Fluxo recomendado para um caso concreto: decomponha a narrativa em questões jurídicas e chame analisar_caso com elas;
depois leia os julgados centrais com extrair_razao_decidir e confira os dispositivos com buscar_legislacao.
Para legislação, use buscar_legislacao (texto consolidado vigente, artigo por artigo) e nunca cite artigo de memória.
Para a finalidade de uma norma ou a "vontade do legislador", use historico_legislativo (justificação, pareceres e vetos).
consultar_processo (e verificar_citacao com número CNJ) usa o DataJud do CNJ, que é lento: cada consulta costuma
levar de 20 a 60 s. Avise o usuário que está aguardando e não trate a demora como falha; se expirar, repita mais tarde,
pois o resultado fica guardado por 6 horas.

Regras de uso:
- Cite apenas julgados retornados pelas ferramentas, com tribunal, classe/número, órgão, relator, data e link da fonte.
- Antes de usar uma citação trazida pelo usuário ou lembrada de memória, confirme-a com verificar_citacao.
- NAO_ENCONTRADO significa que o julgado não está no acervo indexado, não que ele não exista; diga isso ao usuário e nunca invente número de processo, relator ou tese.
- Se a situação de um tema for cancelado/revisado/afetado, alerte que o entendimento não está consolidado.
- Escreva a resposta como parecer jurídico em prosa, indicando ao final as limitações da pesquisa e as fontes.`;

const autoridade = z.enum(["A", "B", "C", "D", "E"]);

function ok(dados: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(dados, null, 2) }] };
}

function erro(msg: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: msg }] };
}

export interface OpcoesServidor {
  datajudKey?: string;
  /** Chamado antes de cada ferramenta; deve lançar erro para bloquear (ex.: cota esgotada). */
  antesDeChamar?: (ferramenta: string) => void;
  fetchImpl?: typeof fetch;
  /** Provedor de embeddings para a busca semântica (opcional). */
  embedder?: Embedder | null;
  /** Conectores consultados ao vivo (tribunais estaduais, TRFs, CARF, TCU...). */
  fontes?: FonteAoVivo[];
  timeoutFontes?: number;
  /** Claude no servidor para análises estruturadas (opcional). */
  analista?: AnalistaIA | null;
  /** Expõe a ferramenta atualizar_acervo (instalação local). */
  permitirAtualizacao?: boolean;
}

/** Importações de normas em andamento (compartilhadas entre requisições do mesmo processo). */
const importacoes = new Map<string, Promise<undefined>>();
/** Consultas ao DataJud em andamento, para não repetir a mesma consulta lenta em paralelo. */
const consultasDataJud = new Map<string, Promise<{ alias: string; processos: ProcessoDataJud[] }>>();
const CACHE_DATAJUD_MS = 6 * 60 * 60 * 1000;
/** Fração mínima do acervo com vetor para ligar a busca híbrida. */
const COBERTURA_MINIMA_VETORES = 0.95;

/** Julgados do processo agrupados por espécie (mérito, cautelar, referendo, embargos, agravo...). */
function agruparPorEspecie(julgados: JulgadoLocalizado[]): Record<string, JulgadoLocalizado[]> {
  const out: Record<string, JulgadoLocalizado[]> = {};
  // os demais julgados vêm com o início da ementa, marcado; a íntegra sai com obter_documento(id)
  for (const j of julgados) {
    const longa = (j.ementa?.length ?? 0) > 1500;
    (out[j.especie] ??= []).push({ ...j, ementa: longa ? `${j.ementa!.slice(0, 1500)} […]` : j.ementa, ...(longa ? { ementa_truncada: true } : {}) });
  }
  return out;
}

/** O que o SDK entrega ao handler além dos argumentos (só o que é usado aqui). */
interface ExtraFerramenta {
  _meta?: { progressToken?: string | number };
  sendNotification?: (n: { method: "notifications/progress"; params: { progressToken: string | number; progress: number; message?: string } }) => Promise<void>;
}

export function criarServidor(acervo: Acervo, opts: OpcoesServidor = {}): McpServer {
  const server = new McpServer(
    { name: "jurispetrus", title: "JurisPetrus — Jurisprudência Brasileira", version: "0.1.0" },
    { instructions: INSTRUCOES },
  );

  /** Siglas presentes no acervo local ou cobertas por fonte ao vivo. */
  const tribunaisConhecidos = () => [
    ...new Set([
      ...(acervo.db.prepare("SELECT DISTINCT tribunal FROM documentos").all() as { tribunal: string }[]).map((r) => r.tribunal),
      ...(opts.fontes ?? []).flatMap((f) => f.tribunais),
    ]),
  ];

  /**
   * A busca híbrida só entra quando quase todo o acervo tem vetor: enquanto a vetorização em
   * segundo plano está no começo, os documentos já vetorizados levariam vantagem indevida.
   */
  let cobertura = { documentos: 0, dispositivos: 0, em: 0 };
  const coberturaSuficiente = (alvo: "documentos" | "dispositivos") => {
    if (Date.now() - cobertura.em > 30_000) cobertura = { ...acervo.coberturaVetores(), em: Date.now() };
    return cobertura[alvo] >= COBERTURA_MINIMA_VETORES;
  };

  /** Vetor da consulta para a busca semântica; falha silenciosa cai na busca lexical. */
  const vetorDaConsulta = async (consulta: string, alvo: "documentos" | "dispositivos" = "documentos"): Promise<Float32Array | null> => {
    // vetores de modelos diferentes não são comparáveis
    if (!opts.embedder || acervo.modeloVetorial !== opts.embedder.id) return null;
    if (!coberturaSuficiente(alvo)) return null;
    try {
      return (await opts.embedder.vetorizar([consulta], "consulta"))[0];
    } catch (e) {
      console.error("Falha ao vetorizar consulta:", (e as Error).message);
      return null;
    }
  };

  /** Pesquisa no acervo e, se pedido, nos portais ao vivo dos tribunais filtrados. */
  const buscarJurisprudencia = async (entrada: FiltrosPesquisa, aoVivo: boolean) => {
    const args = { ...entrada, tribunais: expandirTribunais(entrada.tribunais, tribunaisConhecidos()) };
    const [fontes, vetorConsulta] = await Promise.all([
      aoVivo && opts.fontes?.length && (args.pagina ?? 1) === 1
        ? pesquisarAoVivo(acervo, opts.fontes, args, {
            timeoutMs: opts.timeoutFontes ?? 25_000,
            fetchImpl: opts.fetchImpl,
            embedder: opts.embedder && acervo.modeloVetorial === opts.embedder.id ? opts.embedder : null,
          })
        : Promise.resolve([] as RelatorioFonte[]),
      vetorDaConsulta(args.consulta),
    ]);
    return { r: pesquisar(acervo, args, { vetorConsulta }), fontes };
  };

  const avisoFalhas = (fontes: RelatorioFonte[]) => {
    const falhas = fontes.filter((f) => f.status !== "ok");
    return falhas.length
      ? `Fontes indisponíveis agora: ${falhas.map((f) => f.tribunais.join("/")).join(", ")}. A pesquisa nelas pode estar incompleta.`
      : undefined;
  };

  /** Tribunais do filtro já expandidos (ESTADUAIS → TJs etc.), para informar a cobertura. */
  const args_tribunais = (t?: string[]) => (t?.length ? expandirTribunais(t, tribunaisConhecidos()) : undefined);

  /** Envolve o handler com o controle de cota e tratamento de erros. */
  const protegido =
    <A, X = unknown>(nome: string, fn: (args: A, extra: X) => Promise<CallToolResult> | CallToolResult) =>
    async (args: A, extra: X): Promise<CallToolResult> => {
      try {
        opts.antesDeChamar?.(nome);
        return await fn(args, extra);
      } catch (e) {
        return erro(e instanceof Error ? e.message : String(e));
      }
    };

  server.registerTool(
    "pesquisar_jurisprudencia",
    {
      title: "Pesquisar jurisprudência",
      description:
        "Pesquisa acórdãos e precedentes qualificados (temas repetitivos, IAC, IRDR) no acervo indexado. " +
        "Os resultados são ordenados por relevância, nível de autoridade (A a E) e atualidade. " +
        "Use termos jurídicos do caso (ex.: 'dano moral negativação indevida') e frases entre aspas para expressões exatas. " +
        "Para melhores resultados: (1) envie em 'consultas_alternativas' de 2 a 4 outras formulações da mesma busca, com os " +
        "sinônimos e expressões que os tribunais usam nas ementas; (2) num caso concreto, use triagem: true com a questão em " +
        "'contexto' e escolha, entre os candidatos, os que de fato decidem a questão antes de citá-los. " +
        "Sinônimos jurídicos usuais (ex.: negativação = inscrição indevida em cadastro de inadimplentes) são acrescentados automaticamente.",
      inputSchema: {
        consulta: z.string().min(2).describe("Termos de pesquisa em linguagem jurídica"),
        consultas_alternativas: z
          .array(z.string().min(2))
          .max(5)
          .optional()
          .describe(
            "Outras formulações da mesma pesquisa (ex.: para 'negativação indevida': ['inscrição indevida em cadastro de inadimplentes', " +
              "'dano moral in re ipsa SPC Serasa']). O julgado que aparece em várias formulações sobe no ranking.",
          ),
        triagem: z
          .boolean()
          .optional()
          .describe(
            "Devolve até 30 candidatos para seleção por pertinência. Com a análise automática ativa, o servidor avalia cada um " +
              "(alta/média/baixa) e devolve os pertinentes primeiro; sem ela, você recebe os candidatos resumidos para escolher.",
          ),
        contexto: z
          .string()
          .optional()
          .describe("Questão jurídica e fatos essenciais do caso, usados na triagem (padrão: a própria consulta)"),
        usar_sinonimos: z.boolean().optional().describe("Acrescenta expressões jurídicas equivalentes à consulta (padrão: sim)"),
        relevancia_minima: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Descarta resultados com relevância abaixo desta fração do melhor resultado (padrão 0,2; use 0 para não descartar)"),
        tribunais: z
          .array(z.string())
          .optional()
          .describe(
            "Siglas dos tribunais/órgãos, ex.: ['STJ'], ['TJSP','TJSC'], ['TRF4'], ['CARF'], ['TCU'], ['TST']. " +
              "Atalhos: 'ESTADUAIS' (todos os TJs), 'FEDERAIS' (TRFs), 'TRABALHISTAS', 'SUPERIORES', 'TODOS'. " +
              "Sem filtro, a pesquisa usa o acervo indexado (STF, STJ e precedentes qualificados de todos os tribunais); " +
              "com filtro, consulta também os portais oficiais desses tribunais em tempo real. Veja listar_fontes.",
          ),
        autoridade_minima: autoridade.optional().describe("Retorna só documentos com autoridade igual ou superior (A é a mais forte)"),
        orgao: z.string().optional().describe("Órgão julgador, ex.: 'TERCEIRA TURMA', 'SEGUNDA SEÇÃO'"),
        relator: z.string().optional().describe("Nome (ou parte) do relator"),
        data_inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Julgados a partir de (AAAA-MM-DD)"),
        data_fim: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Julgados até (AAAA-MM-DD)"),
        incluir_cancelados: z.boolean().optional().describe("Inclui temas cancelados/revisados (padrão: não)"),
        limite: z.number().int().min(1).max(30).optional().describe("Resultados por página (padrão 10)"),
        pagina: z.number().int().min(1).optional(),
        ao_vivo: z
          .boolean()
          .optional()
          .describe("Consulta também os portais oficiais dos tribunais pedidos em tempo real (padrão: sim)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("pesquisar_jurisprudencia", async ({ ao_vivo = true, triagem = false, contexto, ...entrada }) => {
      const limite = entrada.limite ?? 10;
      const { r, fontes } = await buscarJurisprudencia(
        // na triagem, quem separa o pertinente é o triador: o corte de relevância fica mais baixo
        triagem ? { ...entrada, limite: 30, pagina: 1, relevancia_minima: entrada.relevancia_minima ?? 0.05 } : entrada,
        ao_vivo,
      );
      // Consulta que é só classe e número de processo do STF/STJ: localiza na fonte oficial
      const proc = interpretarProcesso(entrada.consulta);
      const soNumero = proc && entrada.consulta.replace(/[^A-Za-zÀ-ú]/g, "").length <= proc.forma.replace(/[^A-Za-z]/g, "").length + 6;
      const localizacao =
        proc && soNumero && (proc.tribunal ?? proc.tribunais_possiveis[0]) && (entrada.pagina ?? 1) === 1
          ? resumoLocalizacao(await localizarJulgado(acervo, proc, { ementas: 0, fetchImpl: opts.fetchImpl }))
          : undefined;
      const transparencia = {
        fontes_consultadas: [
          { fonte: "acervo local", status: "ok", documentos_encontrados: r.total_candidatos },
          ...fontes,
          ...(localizacao?.fontes_consultadas ?? []),
        ],
        cobertura_acervo: {
          ...acervo.coberturaAcervo(args_tribunais(entrada.tribunais) ?? ["STF", "STJ"]),
          nota: entrada.tribunais?.length
            ? undefined
            : "Sem filtro de tribunal: cobertura do STF e do STJ. Dos demais tribunais, o acervo local traz os precedentes qualificados (BNP); acórdãos comuns vêm dos portais ao filtrar por tribunal.",
        },
      };
      if (!r.resultados.length && !localizacao?.processos.length) {
        return ok({
          estado: "SEM_RESULTADO",
          mensagem:
            "Nenhum julgado encontrado para esses termos e filtros. Não cite julgados que não tenham sido retornados. " +
            "Veja em cobertura_acervo o período coberto e em fontes_consultadas o que respondeu.",
          localizacao,
          ...transparencia,
        });
      }
      const comuns = { ...transparencia, localizacao };
      if (!triagem) return ok({ estado: "ENCONTRADO", ...r, ...comuns, aviso: avisoFalhas(fontes) });

      const questao = contexto?.trim() || entrada.consulta;
      const texto = (x: ResultadoPesquisa) => (x.tese ?? x.trecho).replace(/\s+/g, " ").slice(0, 600);
      let avisoTriagem: string | undefined;
      if (opts.analista) {
        try {
          const t = await opts.analista.triar(
            questao,
            r.resultados.map((x) => ({ id: x.id, identificacao: `${x.identificacao} (autoridade ${x.autoridade}, ${x.data_julgamento ?? "s/d"})`, texto: texto(x) })),
          );
          const avaliacao = new Map(t.avaliacoes.map((a) => [a.id, a]));
          const ordem = { alta: 0, media: 1, baixa: 2, nenhuma: 3 } as const;
          const avaliados = r.resultados
            .map((x, posicao) => ({ x, posicao, a: avaliacao.get(x.id) }))
            .filter(({ a }) => a?.pertinencia !== "nenhuma")
            .sort((p, q) => ordem[p.a?.pertinencia ?? "baixa"] - ordem[q.a?.pertinencia ?? "baixa"] || p.posicao - q.posicao);
          return ok({
            estado: "ENCONTRADO",
            ...r,
            total_candidatos: r.total_candidatos,
            triagem: {
              feita_por: `ia (${opts.analista.modelo})`,
              questao,
              avaliados: r.resultados.length,
              descartados_sem_pertinencia: r.resultados.length - avaliados.length,
            },
            resultados: avaliados.slice(0, limite).map(({ x, a }) => ({ ...x, pertinencia: a?.pertinencia ?? "nao_avaliado", motivo_pertinencia: a?.motivo })),
            ...comuns,
            aviso: avisoFalhas(fontes),
          });
        } catch (e) {
          avisoTriagem = `Triagem automática indisponível (${(e as Error).message}); faça a seleção a partir dos candidatos abaixo.`;
        }
      }
      return ok({
        estado: "ENCONTRADO",
        ...r,
        resultados: r.resultados.map((x) => ({
          id: x.id,
          identificacao: x.identificacao,
          autoridade: x.autoridade,
          orgao: x.orgao,
          data_julgamento: x.data_julgamento,
          situacao: x.situacao,
          texto: texto(x),
          fonte_url: x.fonte_url,
          outras_fontes: x.outras_fontes,
        })),
        triagem: {
          feita_por: "voce",
          questao,
          instrucao:
            `Classifique cada candidato pela pertinência à questão ("${questao.slice(0, 200)}"): alta (decide a mesma questão em ` +
            "fatos semelhantes), média, baixa ou nenhuma (só coincidência de palavras). Use só os de pertinência alta e média, " +
            "lendo os principais com obter_documento ou extrair_razao_decidir antes de citá-los.",
        },
        ...comuns,
        aviso: [avisoTriagem, avisoFalhas(fontes)].filter(Boolean).join(" ") || undefined,
      });
    }),
  );

  server.registerTool(
    "obter_documento",
    {
      title: "Obter documento",
      description:
        "Retorna o conteúdo completo de um documento (ementa, tese, decisão, referências legislativas) pelo id retornado na pesquisa. " +
        "Para ids 'STJ-INTEGRA-…' (campo id_inteiro_teor da conferência), devolve o inteiro teor da decisão ou do acórdão do STJ " +
        "(relatório, voto e dispositivo), baixado do arquivo diário dos Dados Abertos (a primeira leitura pode levar até 1 min). " +
        "Textos longos vêm paginados: use 'inicio' para continuar a leitura.",
      inputSchema: {
        id: z.string().describe("Identificador retornado por pesquisar_jurisprudencia"),
        inicio: z.number().int().min(0).optional().describe("Posição (em caracteres) para continuar a leitura do texto"),
        tamanho: z.number().int().min(1000).max(40000).optional().describe("Máximo de caracteres do texto (padrão 12000)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("obter_documento", async ({ id, inicio = 0, tamanho = 12000 }) => {
      // Íntegra do STJ (relatório, voto, decisão): texto lido sob demanda do arquivo diário do DJe
      const integra = id.match(/^STJ-INTEGRA-(\d+)$/);
      if (integra) {
        const r = acervo.db.prepare("SELECT * FROM decisoes_stj WHERE seq = ?").get(Number(integra[1])) as any;
        if (!r) return erro(`Íntegra '${id}' não está no índice das íntegras do STJ.`);
        let guardado = acervo.lerAnalise<{ texto: string; fonte_url: string }>(id, "integra");
        if (!guardado) {
          const t = await textoIntegraStj(r.seq, r.lote, opts.fetchImpl);
          acervo.gravarAnalise(id, "integra", "stj-dados-abertos", t);
          guardado = { modelo: "", conteudo: t, criado_em: new Date().toISOString() };
        }
        const texto = guardado.conteudo.texto;
        const fim = Math.min(texto.length, inicio + tamanho);
        return ok({
          id,
          identificacao: `${r.recurso ? `${r.recurso} no ` : ""}${r.classe} ${r.numero}/STJ`,
          tipo: r.acordao ? "acórdão" : "decisão monocrática terminativa",
          relator: r.ministro,
          data_publicacao: String(r.data_publicacao ?? "").replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3") || null,
          texto: texto.slice(inicio, fim),
          texto_paginacao: { inicio, fim, total: texto.length, proximo_inicio: fim < texto.length ? fim : null },
          fonte: "STJ — Dados Abertos, íntegras de decisões terminativas e acórdãos (DJe); nomes de partes anonimizados pelo STJ",
          fonte_url: guardado.conteudo.fonte_url,
        });
      }
      const d = acervo.obter(id);
      if (!d) return erro(`Documento '${id}' não encontrado no acervo.`);
      const texto = d.inteiro_teor ?? "";
      const fim = Math.min(texto.length, inicio + tamanho);
      return ok({
        id: d.id,
        identificacao: identificacao(d),
        tribunal: d.tribunal,
        tipo: d.tipo,
        orgao: d.orgao,
        relator: d.relator,
        data_julgamento: d.data_julgamento,
        data_publicacao: d.data_publicacao,
        autoridade: d.autoridade,
        situacao: d.situacao,
        ementa: inicio === 0 ? d.ementa : undefined,
        tese: inicio === 0 ? d.tese : undefined,
        referencias_legislativas: inicio === 0 ? d.referencias : undefined,
        assuntos: inicio === 0 ? d.assuntos : undefined,
        texto: texto.slice(inicio, fim),
        texto_paginacao: { inicio, fim, total: texto.length, proximo_inicio: fim < texto.length ? fim : null },
        fonte_url: d.fonte_url,
        id_inteiro_teor: integraDoEspelho(d),
      });
    }),
  );

  server.registerTool(
    "extrair_razao_decidir",
    {
      title: "Extrair razão de decidir",
      description:
        "Identifica a ratio decidendi de um julgado (id retornado na pesquisa): questão jurídica, regra decisiva, fundamentos " +
        "determinantes, obiter dicta, fatos materiais, dispositivos e precedentes citados. Usa a tese firmada nos precedentes " +
        "qualificados e a estrutura da ementa padrão do CNJ (Recomendação 154/2024) quando existe; quando possível, baixa o " +
        "inteiro teor do portal de origem. Se a análise automática não estiver ativa, devolve o texto para você identificar a ratio.",
      inputSchema: {
        id: z.string().describe("Identificador retornado por pesquisar_jurisprudencia"),
        usar_ia: z.boolean().optional().describe("Usa a análise automática no servidor, se configurada (padrão: sim)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("extrair_razao_decidir", async ({ id, usar_ia = true }) => {
      let d = acervo.obter(id);
      if (!d) return erro(`Documento '${id}' não encontrado no acervo.`);

      // Ementa sozinha raramente basta: tenta o inteiro teor no portal de origem.
      let inteiroTeorBaixado = false;
      if ((d.inteiro_teor?.length ?? 0) < 3000 && temInteiroTeorBaixavel(d.fonte_url)) {
        try {
          const texto = await baixarInteiroTeor(d.fonte_url!, opts.fetchImpl);
          if (texto) {
            acervo.gravarInteiroTeor(d.id, texto);
            d = { ...d, inteiro_teor: texto };
            inteiroTeorBaixado = true;
          }
        } catch {
          // segue com a ementa
        }
      }

      const estrutura = extrairEstrutura(d);
      const cabecalho = {
        id: d.id,
        identificacao: identificacao(d),
        tribunal: d.tribunal,
        orgao: d.orgao,
        relator: d.relator,
        data_julgamento: d.data_julgamento,
        autoridade: d.autoridade,
        situacao: d.situacao,
        fonte_url: d.fonte_url,
        texto_analisado: d.inteiro_teor && d.inteiro_teor.length > 3000 ? "inteiro_teor" : "ementa",
        inteiro_teor_baixado_agora: inteiroTeorBaixado || undefined,
      };

      let analise: (Ratio & { modelo: string }) | null = null;
      let avisoIa: string | undefined;
      if (usar_ia && opts.analista && estrutura.metodo !== "tese_firmada") {
        const guardada = acervo.lerAnalise<Ratio>(d.id, "ratio");
        if (guardada && !inteiroTeorBaixado) {
          analise = { ...guardada.conteudo, modelo: guardada.modelo };
        } else {
          try {
            const texto = [d.titulo, d.ementa && `EMENTA: ${d.ementa}`, d.tese && `TESE: ${d.tese}`, d.inteiro_teor && `TEXTO: ${d.inteiro_teor}`]
              .filter(Boolean)
              .join("\n\n")
              .slice(0, 400_000);
            const r = await opts.analista.extrairRatio(texto);
            acervo.gravarAnalise(d.id, "ratio", opts.analista.modelo, r);
            analise = { ...r, modelo: opts.analista.modelo };
          } catch (e) {
            avisoIa = `Análise automática indisponível: ${(e as Error).message}`;
          }
        }
      }

      const precisaLeitura = !analise && estrutura.metodo === "sem_estrutura";
      return ok({
        documento: cabecalho,
        estrutura_da_ementa: estrutura.metodo === "sem_estrutura" ? undefined : estrutura,
        analise_ia: analise ?? undefined,
        aviso: avisoIa,
        texto: precisaLeitura || (!analise && estrutura.metodo === "ementa_padrao_cnj")
          ? { ementa: d.ementa, inteiro_teor: d.inteiro_teor?.slice(0, 15_000), continua: (d.inteiro_teor?.length ?? 0) > 15_000 }
          : undefined,
        orientacao: analise
          ? "A ratio acima foi extraída automaticamente do texto indicado em texto_analisado; confira com o inteiro teor antes de citar."
          : estrutura.metodo === "tese_firmada"
            ? "Precedente qualificado: a tese firmada é a ratio decidendi."
            : "Identifique a ratio a partir do texto: a regra necessária e suficiente para o resultado, os fundamentos determinantes " +
              "(art. 489, § 1º, V, CPC), os obiter dicta e os fatos materiais. Se só houver ementa, diga que a análise é preliminar.",
      });
    }),
  );

  server.registerTool(
    "verificar_citacao",
    {
      title: "Verificar citação",
      description:
        "Confirma se um julgado citado existe e se os dados conferem (classe e número, relator, data), ou se um dispositivo legal " +
        "está vigente (ex.: 'art. 1.022 do CPC': VIGENTE / REVOGADO). Reconhece todas as classes do STF e do STJ, inclusive " +
        "as compostas ('AgInt nos EDcl no AREsp 1.834.945', 'Inq 2.139 AgR', 'APn 971', 'PSV 125'). Processos do STF e do STJ " +
        "são conferidos ao vivo nas fontes oficiais (todo o acervo do tribunal, inclusive julgados antigos e monocráticos); " +
        "números CNJ, no DataJud. Retorna CONFIRMADO, DIVERGENCIA (cada uma com o motivo e se tem explicação), NAO_ENCONTRADO, " +
        "INDISPONIVEL (fonte fora do ar: não conclua que não existe), INCOMPLETO (número CNJ truncado, com candidatos) ou " +
        "NAO_RECONHECIDA. Use antes de incluir em uma peça qualquer julgado que não tenha vindo da pesquisa.",
      inputSchema: {
        citacao: z.string().min(3).describe("Citação como aparece no texto"),
        relator: z.string().optional().describe("Relator atribuído na citação, para conferência"),
        data: z.string().optional().describe("Data atribuída ao julgado (dd/mm/aaaa ou aaaa-mm-dd), para conferência"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("verificar_citacao", async ({ citacao, relator, data }, extra: ExtraFerramenta) => {
      const c = interpretarCitacao(citacao);
      if (c?.tipo === "cnj") return ok(await verificarCnj(c.numero, extra));

      // STF e STJ: conferência ao vivo na fonte oficial (processos e controle concentrado)
      if (c?.processo && (c.processo.tribunal ? ["STF", "STJ"].includes(c.processo.tribunal) : c.processo.tribunais_possiveis.length)) {
        const local = c.tipo === "precedente" ? verificarCitacao(acervo, citacao) : null;
        // a conferência não precisa da ementa: sem PDFs, o portal do STJ recebe um acesso por julgado
        const r = await localizarJulgado(acervo, c.processo, { relator, data, ementas: 0, fetchImpl: opts.fetchImpl });
        if (r.status === "INDISPONIVEL" && local?.status === "CONFIRMADO") {
          return ok({ ...local, aviso: "Fonte oficial indisponível agora: conferido só no acervo local.", fontes_consultadas: r.fontes_consultadas });
        }
        return ok(resumoLocalizacao(r));
      }

      const r = verificarCitacao(acervo, citacao, relator);
      if (r.status === "NAO_RECONHECIDA") {
        const legal = interpretarCitacaoLegal(citacao);
        if (legal) {
          const importacao = await garantirNorma(legal);
          const d = dispositivoCitado(legal);
          if (!d) {
            const { estado, ...resto } = naoEncontradoNaNorma(legal, importacao);
            return ok({ status: estado, ...resto });
          }
          return ok({ status: d.revogado ? "REVOGADO" : "VIGENTE", dispositivo: d, aviso: d.aviso_texto });
        }
        const incompleto = numeroIncompleto(citacao);
        if (incompleto) return ok(await verificarCnjIncompleto(incompleto, extra));
      }
      return ok({
        ...r,
        fontes_consultadas: [{ fonte: "acervo local", status: r.status === "NAO_ENCONTRADO" ? "nao_encontrado" : "ok" }],
        cobertura_acervo: r.status === "NAO_ENCONTRADO" ? acervo.coberturaAcervo(r.citacao?.tribunal ? [r.citacao.tribunal] : undefined) : undefined,
      });
    }),
  );

  server.registerTool(
    "localizar_julgado",
    {
      title: "Localizar julgado no STF ou no STJ (ao vivo)",
      description:
        "Busca um processo do STF ou do STJ pela classe e número, nas fontes oficiais (portal de processos e pesquisa de " +
        "jurisprudência do STF; consulta processual do STJ), cobrindo todo o acervo do tribunal, inclusive julgados antigos, " +
        "de Turma e decisões monocráticas. Devolve relator, redator do acórdão, número único, trânsito em julgado e todos os " +
        "julgados do processo separados por espécie (mérito, cautelar, referendo, embargos, agravo...), cada um com datas de " +
        "julgamento e publicação, sessão virtual, ementa e link do inteiro teor. Aceita classes compostas ('AgInt nos EDcl no " +
        "AREsp 1.834.945', 'Inq 2.139 AgR'). Sem tribunal na citação, consulta os dois quando a classe existe em ambos.",
      inputSchema: {
        citacao: z.string().min(3).describe("Classe e número, ex.: 'AgRg no HC 1.033.863', 'HC 166.373/STF', 'ADI 5.022'"),
        tribunal: z.enum(["STF", "STJ"]).optional().describe("Tribunal, quando a citação não o indica"),
        relator: z.string().optional().describe("Relator atribuído na citação, para conferência"),
        data: z.string().optional().describe("Data atribuída ao julgado, para conferência"),
        ementas: z.number().int().min(0).max(10).optional().describe("STJ: quantos acórdãos ter a ementa lida do PDF (padrão 1, o citado; cada um é um acesso a mais ao portal)"),
        atualizar: z.boolean().optional().describe("Ignora a consulta guardada (24 h) e consulta de novo"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("localizar_julgado", async ({ citacao, tribunal, relator, data, ementas, atualizar }) => {
      const p = interpretarProcesso(citacao);
      if (!p) return ok({ status: "NAO_RECONHECIDA", observacao: "Não identifiquei classe e número de processo do STF ou do STJ." });
      const alvo = tribunal ? { ...p, tribunal, tribunais_possiveis: [tribunal] } : p;
      if (alvo.tribunal && !["STF", "STJ"].includes(alvo.tribunal)) return ok({ status: "NAO_RECONHECIDA", observacao: "Só STF e STJ." });
      const r = await localizarJulgado(acervo, alvo, { relator, data, ementas: ementas ?? 1, atualizar, fetchImpl: opts.fetchImpl });
      const resumo = resumoLocalizacao(r);
      return ok({
        ...resumo,
        // aqui o julgado citado também entra na lista de cada processo
        processos: resumo.processos.map((x, i) => ({ ...x, julgados_por_especie: agruparPorEspecie(r.processos[i].julgados) })),
      });
    }),
  );

  /** Íntegra (inteiro teor) de um espelho de acórdão do STJ: mesmo registro, acórdão, publicação mais próxima. */
  const integraDoEspelho = (d: { tribunal: string; registro: string | null; data_publicacao: string | null }) => {
    const registro = Number(String(d.registro ?? "").replace(/\D/g, ""));
    if (d.tribunal !== "STJ" || !registro) return undefined;
    const pub = Number(String(d.data_publicacao ?? "").replace(/\D/g, "")) || 0;
    const r = acervo.db
      .prepare("SELECT seq FROM decisoes_stj WHERE registro = ? AND acordao = 1 ORDER BY abs(coalesce(data_publicacao, 0) - ?) LIMIT 1")
      .get(registro, pub) as { seq: number } | undefined;
    return r ? `STJ-INTEGRA-${r.seq}` : undefined;
  };

  /** Resposta enxuta da localização ao vivo (julgados do processo agrupados por espécie). */
  const resumoLocalizacao = (r: ResultadoLocalizacao) => ({
    status: r.status,
    citacao: r.citacao?.forma,
    tribunal: r.citacao?.tribunal,
    conferido_em: r.conferido_em,
    observacao: r.observacao,
    citado_em: r.citado_em,
    numeros_proximos: r.numeros_proximos,
    julgado_citado: r.julgado_citado,
    divergencias: r.divergencias.length ? r.divergencias : undefined,
    processos: r.processos.map((p) => ({
      tribunal: p.tribunal,
      classe: p.classe,
      numero_unico: p.numero_unico,
      registro: p.registro ?? undefined,
      relator_atual: p.relator,
      redator_acordao: p.redator_acordao ?? undefined,
      relator_ultimo_incidente: p.relator_ultimo_incidente ?? undefined,
      orgao_julgador: p.orgao_julgador ?? undefined,
      autuacao: p.autuacao,
      origem: p.origem,
      transito_em_julgado: p.transito_em_julgado,
      url: p.url,
      julgados_por_especie: agruparPorEspecie(p.julgados.filter((j) => j !== r.julgado_citado)),
      consultado_em: p.consultado_em,
      falhas: p.falhas.length ? p.falhas : undefined,
    })),
    fontes_consultadas: r.fontes_consultadas,
  });

  /** CNJ completo: DV inválido vira sugestão (DV corrigido, conferido no DataJud), nunca confirmação. */
  const verificarCnj = async (numero: string, extra?: ExtraFerramenta) => {
    const consulta = async (n: string) => {
      try {
        // para conferir a existência, um processo achado nos últimos 30 dias não precisa de nova consulta
        const r = await processoDataJud(n, 0, extra, 30 * 24 * 60 * 60 * 1000);
        return { encontrado: r.processos.length > 0, processos: r.processos.map(({ movimentos, ...p }) => p), indice: r.alias, consultado_em: r.consultado_em };
      } catch (e) {
        return { encontrado: null, erro: (e as Error).message };
      }
    };
    const fontes = (x: { encontrado: boolean | null; erro?: string }) => [
      { fonte: "DataJud/CNJ", status: x.encontrado === null ? "erro" : x.encontrado ? "ok" : "nao_encontrado", erro: x.erro },
    ];
    if (!cnjValido(numero)) {
      const corrigido = corrigirDv(numero)!;
      const r = await consulta(corrigido);
      return {
        status: "DIVERGENCIA",
        citacao: formatarCnj(numero),
        divergencias: [
          {
            campo: "numero", motivo: "dv_cnj_invalido", explicavel: false, informado: formatarCnj(numero), encontrado: formatarCnj(corrigido),
            explicacao:
              `O dígito verificador não confere. Com os demais dígitos como estão, o DV correto seria ${corrigido.slice(7, 9)}. ` +
              "Se o erro estiver em outro dígito (sequencial, ano, origem), esta correção não vale: confira nos autos.",
          },
        ],
        sugestao: { numero: formatarCnj(corrigido), localizado_no_datajud: r.encontrado, processos: r.processos, observacao: "Sugestão, não confirmação." },
        fontes_consultadas: fontes(r),
      };
    }
    const r = await consulta(numero);
    if (r.encontrado === null) {
      return {
        status: "INDISPONIVEL",
        citacao: formatarCnj(numero),
        observacao: `Não foi possível consultar o DataJud agora: ${r.erro}. Não afirme que o processo não existe. A consulta continua em segundo plano e fica guardada: repetir em alguns minutos deve ser rápido.`,
        fontes_consultadas: fontes(r),
      };
    }
    return r.encontrado
      ? { status: "CONFIRMADO", fonte: "DataJud/CNJ", processos: r.processos, consultado_em: r.consultado_em, fontes_consultadas: fontes(r) }
      : {
          status: "NAO_ENCONTRADO",
          citacao: formatarCnj(numero),
          observacao:
            `Processo não localizado no DataJud (${r.indice}). O DataJud não traz processos sigilosos e alguns tribunais enviam os ` +
            "dados com atraso ou de forma incompleta: isso não prova que o processo não existe.",
          fontes_consultadas: fontes(r),
        };
  };

  /** Número CNJ incompleto: monta os candidatos compatíveis e confere cada um no DataJud. */
  const verificarCnjIncompleto = async (digitos: string, extra?: ExtraFerramenta) => {
    const candidatos = candidatosCnj(digitos).slice(0, 3);
    const conferidos = await Promise.all(
      candidatos.map(async (c) => {
        try {
          const r = await processoDataJud(c.numero, 0, extra);
          return { ...c, localizado_no_datajud: r.processos.length > 0, processos: r.processos.map(({ movimentos, ...p }) => p) };
        } catch (e) {
          return { ...c, localizado_no_datajud: null, erro: (e as Error).message };
        }
      }),
    );
    return {
      status: "INCOMPLETO",
      informado: digitos,
      observacao:
        `O número tem ${digitos.length} dígitos (o CNJ tem 20). Lido da direita (origem, tribunal, segmento e ano), estes são os ` +
        "números completos compatíveis. São sugestões: confirme nos autos antes de citar.",
      candidatos: conferidos.map(({ numero, ...x }) => x),
      fontes_consultadas: [{ fonte: "DataJud/CNJ", status: conferidos.some((c) => c.localizado_no_datajud === null) ? "erro" : "ok" }],
    };
  };

  server.registerTool(
    "consultar_processo",
    {
      title: "Consultar processo (DataJud/CNJ)",
      description:
        "Consulta metadados e movimentações de um processo pelo número CNJ (NNNNNNN-DD.AAAA.J.TR.OOOO) na API pública do DataJud. " +
        "Não retorna peças nem inteiro teor; processos sigilosos podem não aparecer. " +
        "ATENÇÃO: o DataJud do CNJ é lento (costuma levar de 20 a 60 s, às vezes até 90 s); a demora é normal, não é erro. " +
        "Se a chamada expirar, repita-a depois: a consulta segue em segundo plano e o processo fica guardado por 6 horas. " +
        "Para vários processos, envie todos em numeros_cnj numa só chamada: são consultados em paralelo.",
      inputSchema: {
        numero_cnj: z.string().optional().describe("Número único do processo (com ou sem pontuação)"),
        numeros_cnj: z
          .array(z.string())
          .max(20)
          .optional()
          .describe("Vários números de uma vez (até 20): consultados em paralelo, levam mais ou menos o tempo de uma consulta"),
        max_movimentos: z.number().int().min(0).max(200).optional().describe("Movimentações mais recentes a retornar (padrão 30)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("consultar_processo", async ({ numero_cnj, numeros_cnj, max_movimentos }, extra: ExtraFerramenta) => {
      const numeros = [...new Set([numero_cnj, ...(numeros_cnj ?? [])].filter((n): n is string => !!n?.trim()))];
      if (!numeros.length) return erro("Informe numero_cnj ou numeros_cnj.");
      const um = async (numero: string) => {
        if (!cnjValido(numero)) {
          const corrigido = corrigirDv(numero);
          return {
            numero,
            estado: "NUMERO_INVALIDO",
            observacao: corrigido
              ? `O dígito verificador não confere; com os demais dígitos como estão, seria ${formatarCnj(corrigido)} (sugestão, confira nos autos).`
              : "Número CNJ inválido (precisa de 20 dígitos).",
          };
        }
        try {
          const r = await processoDataJud(numero, max_movimentos ?? 30, numeros.length === 1 ? extra : undefined);
          return r.processos.length
            ? {
                numero: formatarCnj(numero),
                estado: "ENCONTRADO",
                consultado_em: r.consultado_em,
                ...(r.do_cache ? { observacao: "Dados guardados de uma consulta recente ao DataJud (até 6 horas)." } : {}),
                processos: r.processos,
              }
            : { numero: formatarCnj(numero), estado: "NAO_ENCONTRADO", indice: r.alias, consultado_em: r.consultado_em };
        } catch (e) {
          return { numero: formatarCnj(numero), estado: "INDISPONIVEL", observacao: `DataJud não respondeu: ${(e as Error).message}. Não afirme que o processo não existe.` };
        }
      };
      if (numeros.length === 1) {
        const r = await um(numeros[0]);
        return r.estado === "NUMERO_INVALIDO" ? erro(r.observacao!) : ok({ fonte: "DataJud/CNJ", ...r });
      }
      // até 5 consultas simultâneas: o tempo total fica perto do de uma consulta lenta
      const resultados: Awaited<ReturnType<typeof um>>[] = new Array(numeros.length);
      let proximo = 0;
      await Promise.all(
        Array.from({ length: Math.min(5, numeros.length) }, async () => {
          while (proximo < numeros.length) {
            const i = proximo++;
            resultados[i] = await um(numeros[i]);
          }
        }),
      );
      return ok({ fonte: "DataJud/CNJ", total: numeros.length, resultados });
    }),
  );

  /**
   * Consulta ao DataJud com cache de 6 horas no acervo. O DataJud costuma levar de 20 a 60 s;
   * enquanto espera, envia notificações de progresso (quando o cliente as pede) e, se o cliente
   * desistir, a consulta termina em segundo plano e fica guardada para a próxima chamada.
   */
  const processoDataJud = async (
    cnj: string,
    maxMovimentos: number,
    extra?: ExtraFerramenta,
    /** Validade do que está guardado; para só confirmar a existência, uma consulta antiga basta. */
    validadeMs = CACHE_DATAJUD_MS,
  ): Promise<{ alias: string; processos: ProcessoDataJud[]; consultado_em: string; do_cache: boolean }> => {
    const numero = cnj.replace(/\D/g, "");
    const chaveCache = `datajud:${numero}`;
    const recortar = (ps: ProcessoDataJud[]) => ps.map((p) => ({ ...p, movimentos: p.movimentos.slice(0, maxMovimentos) }));
    const guardado = acervo.lerAnalise<{ alias: string; processos: ProcessoDataJud[] }>(chaveCache, "processo");
    const validade = guardado?.conteudo.processos.length ? validadeMs : Math.min(validadeMs, CACHE_DATAJUD_MS);
    if (guardado && Date.now() - Date.parse(guardado.criado_em) < validade) {
      return { alias: guardado.conteudo.alias, processos: recortar(guardado.conteudo.processos), consultado_em: guardado.criado_em, do_cache: true };
    }
    let tarefa = consultasDataJud.get(numero);
    if (!tarefa) {
      tarefa = consultarProcesso(numero, {
        chave: opts.datajudKey,
        chavePublica: acervo.lerMeta("datajud_chave_publica") ?? undefined,
        aoRenovarChave: (k) => acervo.gravarMeta("datajud_chave_publica", k),
        maxMovimentos: 200,
        fetchImpl: opts.fetchImpl,
      }).then((r) => {
        acervo.gravarAnalise(chaveCache, "processo", "datajud", r);
        return r;
      });
      consultasDataJud.set(numero, tarefa);
      tarefa.finally(() => consultasDataJud.delete(numero)).catch(() => {});
    }
    const token = extra?._meta?.progressToken;
    let segundos = 0;
    const enviar = extra?.sendNotification;
    const timer =
      token !== undefined && enviar
        ? setInterval(() => {
            segundos += 10;
            enviar({
              method: "notifications/progress",
              params: { progressToken: token, progress: segundos, message: `Aguardando o DataJud (${segundos} s; o serviço do CNJ é lento)` },
            }).catch(() => {});
          }, 10_000)
        : undefined;
    try {
      const r = await tarefa;
      return { alias: r.alias, processos: recortar(r.processos), consultado_em: new Date().toISOString(), do_cache: false };
    } finally {
      if (timer) clearInterval(timer);
    }
  };

  /** Importa sob demanda a norma citada que ainda não está no índice (texto atualizado da Câmara). */
  const garantirNorma = async (c: CitacaoLegal, prazoMs = 45_000): Promise<string | undefined> => {
    if (normaIndexada(acervo, c.norma)) return undefined;
    const n = c.avulsa ?? CATALOGO.find((x) => x.sigla === c.norma);
    if (!n) return undefined;
    let tarefa = importacoes.get(n.sigla);
    if (!tarefa) {
      tarefa = importarNorma(acervo, n, { fetchImpl: opts.fetchImpl }).then(() => undefined);
      importacoes.set(n.sigla, tarefa);
      tarefa.finally(() => importacoes.delete(n.sigla)).catch(() => {});
    }
    // A importação continua em segundo plano se passar do prazo; a próxima consulta já a encontra.
    let timer: NodeJS.Timeout | undefined;
    const prazo = new Promise<"prazo">((ok) => (timer = setTimeout(() => ok("prazo"), prazoMs)));
    try {
      const r = await Promise.race([tarefa.then(() => "ok" as const), prazo]);
      return r === "ok"
        ? `${n.nome} importada agora do texto consolidado.`
        : `${n.nome} está sendo importada; repita a consulta em instantes.`;
    } catch (e) {
      return `Não foi possível importar ${n.nome}: ${(e as Error).message}`;
    } finally {
      clearTimeout(timer);
    }
  };

  /** Resposta para citação legal exata que não foi achada (norma fora do índice ou artigo inexistente). */
  const naoEncontradoNaNorma = (c: CitacaoLegal, importacao?: string) => {
    const indexada = normaIndexada(acervo, c.norma);
    const nome = c.avulsa?.nome ?? CATALOGO.find((x) => x.sigla === c.norma)?.nome ?? c.norma;
    return {
      estado: indexada ? "ARTIGO_NAO_ENCONTRADO" : "NAO_INDEXADO",
      citacao: { norma: nome, artigo: c.artigo },
      mensagem: indexada
        ? `${nome} está no índice, mas não tem o art. ${c.artigo}. Confira o número do artigo.`
        : `${nome} não está no índice de legislação consolidada${importacao ? ` (${importacao})` : ""}. ` +
          "Não use artigo de outra norma com o mesmo número; confira o texto no Planalto (https://www.planalto.gov.br/legislacao).",
      importacao,
    };
  };

  /** Dispositivo exato + vizinhos, para citações como "art. 14 do CDC". */
  const dispositivoCitado = (c: CitacaoLegal) => {
    const d = obterDispositivo(acervo, c.norma, c.artigo);
    if (!d) return null;
    const fonte = (acervo.db.prepare("SELECT fonte FROM normas WHERE sigla = ?").get(d.norma) as { fonte: string } | undefined)?.fonte;
    return {
      fonte_do_texto: fonte,
      aviso_texto:
        fonte === "camara-publicacao-original"
          ? "Texto da publicação original: não inclui alterações posteriores. Confira a redação vigente no Planalto antes de citar."
          : undefined,
      id: d.id,
      norma: d.norma,
      norma_nome: d.norma_nome,
      rotulo: `${d.rotulo} (${d.norma})`,
      caminho: d.caminho,
      texto: d.texto,
      revogado: !!d.revogado,
      fonte_url: d.fonte_url,
      atualizado_em: d.atualizado_em,
    };
  };

  const vetorLegislacao = async (consulta: string) => (acervo.temVetoresLegislacao ? vetorDaConsulta(consulta, "dispositivos") : null);

  server.registerTool(
    "buscar_legislacao",
    {
      title: "Buscar legislação atualizada",
      description:
        "Pesquisa a legislação federal consolidada (texto vigente, artigo por artigo): Constituição, códigos e as principais leis. " +
        "Aceita uma citação exata ('art. 14 do CDC', 'CC, art. 186', 'art. 5º, X, da CF') ou um assunto ('responsabilidade do " +
        "fornecedor por defeito do serviço'). Dispositivos revogados vêm marcados. Normas fora do índice são buscadas no LexML.",
      inputSchema: {
        consulta: z.string().min(2).describe("Citação de dispositivo ou assunto"),
        normas: z.array(z.string()).optional().describe("Restringe a normas, ex.: ['CDC','CC'] ou ['Código Civil']"),
        limite: z.number().int().min(1).max(30).optional(),
        incluir_revogados: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("buscar_legislacao", async ({ consulta, normas, limite, incluir_revogados }) => {
      const citacao = interpretarCitacaoLegal(consulta);
      const importacao = citacao ? await garantirNorma(citacao) : undefined;
      if (citacao) {
        const d = dispositivoCitado(citacao);
        // Citação exata que não está no índice: nunca devolver o artigo de mesmo número de outra norma.
        if (!d) return ok(naoEncontradoNaNorma(citacao, importacao));
        const doc = obterDispositivo(acervo, citacao.norma, citacao.artigo)!;
        return ok({
          estado: "ENCONTRADO",
          dispositivo: d,
          contexto: vizinhos(acervo, doc).map((v) => ({ rotulo: v.rotulo, texto: v.texto.slice(0, 600), revogado: !!v.revogado })),
          aviso: [d.revogado ? "Dispositivo revogado: não o cite como direito vigente." : undefined, d.aviso_texto].filter(Boolean).join(" ") || undefined,
          importacao,
        });
      }
      const resultados = pesquisarDispositivos(acervo, consulta, {
        normas,
        limite,
        incluirRevogados: incluir_revogados,
        vetor: await vetorLegislacao(consulta),
      });
      if (resultados.length) {
        return ok({ estado: "ENCONTRADO", fonte: "texto consolidado indexado", resultados, normas_indexadas: undefined });
      }
      try {
        const sigen = await pesquisarSigen(consulta, { limite, fetchImpl: opts.fetchImpl });
        return ok({
          estado: sigen.normas.length ? "NORMAS_ENCONTRADAS" : "SEM_RESULTADO",
          fonte: "Catálogo de legislação do Senado (identificação da norma)",
          ...sigen,
          orientacao:
            "O texto destas normas ainda não está no índice. Para ler um artigo, chame buscar_legislacao com a citação " +
            "completa (ex.: 'art. 3º da Lei 13.146/2015'): a norma é importada do texto consolidado.",
        });
      } catch (e) {
        return ok({
          estado: "SEM_RESULTADO",
          mensagem:
            "Nada encontrado no índice de legislação consolidada. " +
            "Não invente o texto do dispositivo; oriente o usuário a conferir no Planalto (https://www.planalto.gov.br/legislacao).",
        });
      }
    }),
  );

  server.registerTool(
    "historico_legislativo",
    {
      title: "Histórico legislativo (vontade do legislador)",
      description:
        "Reconstrói a tramitação de uma norma no Congresso para interpretação histórica e teleológica: projeto de origem, " +
        "justificação ou exposição de motivos, pareceres das comissões e do plenário, relatórios e razões de veto, com trechos " +
        "e links oficiais (Senado e Câmara). Aceita a lei ('Lei 14.181/2021', 'LC 123/2006', 'EC 103/2019') ou um dispositivo " +
        "('art. 54-A do CDC'); neste caso, procura a lei que incluiu ou alterou o artigo e destaca os trechos que o mencionam.",
      inputSchema: {
        norma: z.string().min(3).describe("Lei ou dispositivo, ex.: 'Lei 13.467/2017', 'art. 477-A da CLT', 'EC 103/2019'"),
        dispositivo: z.string().optional().describe("Artigo a destacar nos documentos, se não vier na própria citação"),
        max_documentos: z.number().int().min(1).max(10).optional().describe("Documentos com trechos (padrão 5)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("historico_legislativo", async ({ norma, dispositivo, max_documentos = 5 }) => {
      const citacao = interpretarCitacaoLegal(norma);
      let alvo: NormaCatalogo | undefined;
      let artigo = dispositivo ?? (citacao ? `art. ${citacao.artigo}` : undefined);
      let explicacao: string | undefined;

      if (citacao) {
        // Dispositivo citado: a história costuma estar na lei que o incluiu ou alterou por último.
        await garantirNorma(citacao, 20_000);
        const d = obterDispositivo(acervo, citacao.norma, citacao.artigo);
        const alteradora = d ? leisAlteradoras(d.texto)[0] : undefined;
        const daAlteradora = alteradora ? normaPorNumero(alteradora) : undefined;
        if (daAlteradora && daAlteradora.sigla !== citacao.norma) {
          alvo = daAlteradora;
          explicacao = `O ${d!.rotulo} (${citacao.norma}) tem redação dada ou incluída pela ${alteradora}; o histórico é dessa lei.`;
        } else {
          alvo = citacao.avulsa ?? CATALOGO.find((n) => n.sigla === citacao.norma);
        }
      }
      alvo ??= normaPorNumero(norma) ?? resolverNorma(norma);
      if (!alvo) return erro("Não identifiquei a norma. Use, por exemplo, 'Lei 14.181/2021', 'LC 123/2006' ou 'art. 54-A do CDC'.");
      if (alvo.tipo === "CON" || alvo.tipo === "ADCT") {
        return ok({
          estado: "SEM_TRAMITACAO",
          mensagem:
            "O texto originário da Constituição vem da Constituinte de 1987-88, fora das bases de tramitação. Para dispositivos " +
            "alterados, informe a emenda (ex.: 'EC 103/2019') ou cite o artigo para que eu localize a emenda pela nota de redação.",
        });
      }

      const chave = `HIST:${alvo.sigla}:${artigo ?? ""}:${max_documentos}`;
      const guardado = acervo.lerAnalise<HistoricoLegislativo>(chave, "historico");
      const fresco = guardado && Date.now() - Date.parse(guardado.criado_em) < 30 * 86_400_000;
      const h = fresco
        ? guardado!.conteudo
        : await historicoLegislativo(alvo, { dispositivo: artigo, maxDocumentos: max_documentos, fetchImpl: opts.fetchImpl });
      if (!fresco && h.processos.length) acervo.gravarAnalise(chave, "historico", "apis-congresso", h);

      return ok({
        estado: h.processos.length ? "ENCONTRADO" : "SEM_RESULTADO",
        explicacao,
        dispositivo_destacado: artigo,
        ...h,
        orientacao:
          "Use os trechos para a interpretação histórica e teleológica, citando o documento (casa, processo, tipo, data) e o link. " +
          "Justificação e pareceres revelam a finalidade, mas não vinculam o intérprete; aponte quando o texto aprovado mudou " +
          "em relação ao projeto. Documentos digitalizados podem não ter texto extraível.",
      });
    }),
  );

  server.registerTool(
    "analisar_caso",
    {
      title: "Analisar caso (legislação e jurisprudência aplicáveis)",
      description:
        "Recebe a narrativa dos fatos e devolve, para cada questão jurídica, os dispositivos legais vigentes, os precedentes " +
        "qualificados (súmulas, temas, IRDR) e a jurisprudência pertinente, com links oficiais. Antes de chamar, decomponha a " +
        "narrativa em 'questoes' (questão neutra + termos de busca + 2 a 4 consultas alternativas + normas prováveis); sem 'questoes', o servidor tenta " +
        "identificá-las sozinho. Informe 'tribunais' (ex.: ['STJ','TJSP']) para incluir a jurisprudência local ao vivo.",
      inputSchema: {
        narrativa: z.string().min(30).describe("Narrativa dos fatos, como contada pelo cliente"),
        questoes: z
          .array(
            z.object({
              questao: z.string().describe("Questão jurídica controvertida, formulada de modo neutro"),
              termos_jurisprudencia: z.string().optional().describe("Consulta curta em linguagem de ementa"),
              consultas_alternativas: z
                .array(z.string())
                .max(5)
                .optional()
                .describe("Outras formulações da busca de jurisprudência, com sinônimos usados nas ementas"),
              termos_legislacao: z.string().optional().describe("Consulta curta para os dispositivos aplicáveis"),
              normas_provaveis: z.array(z.string()).optional().describe("Ex.: ['CDC, art. 14', 'CC, art. 186']"),
            }),
          )
          .max(8)
          .optional(),
        tribunais: z.array(z.string()).optional().describe("Tribunais de interesse; aceita ESTADUAIS, FEDERAIS etc."),
        limite_por_questao: z.number().int().min(1).max(10).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    protegido("analisar_caso", async ({ narrativa, questoes, tribunais, limite_por_questao = 5 }) => {
      let identificadas: Questoes | null = null;
      let avisoIa: string | undefined;
      if (!questoes?.length && opts.analista) {
        try {
          identificadas = await opts.analista.identificarQuestoes(narrativa);
        } catch (e) {
          avisoIa = `Identificação automática das questões indisponível: ${(e as Error).message}`;
        }
      }
      const lista =
        questoes?.length
          ? questoes
          : identificadas?.questoes.slice(0, 8) ?? [{ questao: "Questões não decompostas: pesquisa feita sobre a narrativa inteira", termos_jurisprudencia: narrativa.slice(0, 500), termos_legislacao: narrativa.slice(0, 500) }];
      const alvo = tribunais?.length ? tribunais : identificadas?.tribunais_sugeridos;

      const todasFontes: RelatorioFonte[] = [];
      const analises = await Promise.all(
        lista.map(async (q) => {
          const termosJ = q.termos_jurisprudencia || q.questao;
          const termosL = q.termos_legislacao || q.questao;
          const alternativas = q.consultas_alternativas?.length ? q.consultas_alternativas : undefined;
          const citacoes = (q.normas_provaveis ?? []).map((n) => interpretarCitacaoLegal(n)).filter((c): c is CitacaoLegal => c !== null);
          await Promise.all(citacoes.map((c) => garantirNorma(c, 8_000)));
          const citadas = citacoes
            .map(dispositivoCitado)
            .filter((d): d is NonNullable<ReturnType<typeof dispositivoCitado>> => d !== null);
          const normasFiltro = [...new Set((q.normas_provaveis ?? []).map((n) => resolverNorma(n.split(",")[0])?.sigla).filter(Boolean))] as string[];
          const [porAssunto, qualificados, local] = await Promise.all([
            vetorLegislacao(termosL).then((vetor) =>
              pesquisarDispositivos(acervo, termosL, { normas: normasFiltro.length ? normasFiltro : undefined, limite: limite_por_questao, vetor }),
            ),
            buscarJurisprudencia({ consulta: termosJ, consultas_alternativas: alternativas, autoridade_minima: "B", limite: limite_por_questao }, false),
            buscarJurisprudencia({ consulta: termosJ, consultas_alternativas: alternativas, tribunais: alvo, limite: limite_por_questao }, !!alvo?.length),
          ]);
          todasFontes.push(...local.fontes);
          const legislacao = [...citadas.map((d) => ({ ...d, origem: "citada" })), ...porAssunto.map((d) => ({ ...d, origem: "pesquisa" }))].filter(
            (d, i, arr) => arr.findIndex((x) => x.id === d.id) === i,
          );
          const resumo = (x: (typeof local.r.resultados)[number]) => ({
            id: x.id,
            identificacao: x.identificacao,
            autoridade: x.autoridade,
            orgao: x.orgao,
            relator: x.relator,
            data_julgamento: x.data_julgamento,
            situacao: x.situacao,
            tese_ou_trecho: (x.tese ?? x.trecho).length > 700 ? `${(x.tese ?? x.trecho).slice(0, 700)} […] (íntegra: obter_documento)` : (x.tese ?? x.trecho),
            fonte_url: x.fonte_url,
          });
          const idsQualificados = new Set(qualificados.r.resultados.map((x) => x.id));
          return {
            questao: q.questao,
            legislacao: legislacao.slice(0, limite_por_questao + citadas.length),
            precedentes_qualificados: qualificados.r.resultados.map(resumo),
            jurisprudencia: local.r.resultados.filter((x) => !idsQualificados.has(x.id)).map(resumo),
          };
        }),
      );

      return ok({
        resumo_dos_fatos: identificadas?.resumo_dos_fatos,
        ramos_do_direito: identificadas?.ramos_do_direito,
        questoes_identificadas_por: questoes?.length ? "usuario" : identificadas ? `ia (${opts.analista!.modelo})` : "nenhum (narrativa inteira)",
        analise: analises,
        fatos_a_esclarecer: identificadas?.fatos_a_esclarecer,
        fontes_consultadas: todasFontes.length ? todasFontes : undefined,
        aviso: [avisoIa, avisoFalhas(todasFontes)].filter(Boolean).join(" ") || undefined,
        orientacao:
          "Para cada questão, confirme a pertinência lendo os dispositivos e as teses (use obter_documento e extrair_razao_decidir " +
          "nos julgados centrais). Fundamente com A e B antes de D, aponte divergências e o que depende de fatos a esclarecer. " +
          "Não cite dispositivo ou julgado que não esteja nesta resposta ou em outra ferramenta.",
      });
    }),
  );

  server.registerTool(
    "listar_fontes",
    {
      title: "Cobertura do acervo",
      description: "Informa quais tribunais, tipos de documento e períodos estão indexados, para delimitar o alcance da pesquisa.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    protegido("listar_fontes", () =>
      ok({
        acervo_local: acervo.estatisticas(),
        legislacao_consolidada: normasIndexadas(acervo),
        pesquisa_ao_vivo: (opts.fontes ?? []).map((f) => ({ fonte: f.nome, tribunais: f.tribunais, consultada_por_padrao: f.padrao })),
        outras_consultas: [
          "STF por classe e número (localizar_julgado, verificar_citacao): portal de processos e pesquisa de jurisprudência, todo o acervo do tribunal",
          "STJ por classe e número (localizar_julgado, verificar_citacao): acervo local (espelhos dos Dados Abertos, Corte Especial e Seções desde 2022) e índice das Turmas desde 2022 (etapa stj_turmas_historico)",
          "DataJud/CNJ (metadados e movimentações processuais)",
          "Catálogo de legislação do Senado",
        ],
        nao_conectados: {
          "STJ — pesquisa de jurisprudência por tema (SCON)": "exige reCAPTCHA; por tema, o STJ vem do acervo local (espelhos)",
          "STJ — consulta processual ao vivo": "desde nov/2026 migrou para consulta-processo.web.stj.jus.br, que exige CAPTCHA; acórdãos anteriores a mai/2022 e decisões monocráticas do STJ não são conferidos automaticamente",
          "TJMG, TJGO, e-SAJ do TJSP e do TJCE": "exigem captcha",
          TRF6: "bloqueio anti-robô",
          "TJRS, TJMS, TJAM, TJPE, TRF1, TRF3": "portais sem resposta nos testes (podem responder a partir do Brasil)",
          "TJRS — numeração anterior ao CNJ": "a conversão para o número CNJ depende da consulta do próprio TJRS",
        },
        cobertura_acervo: acervo.coberturaAcervo(["STF", "STJ"]),
        indice_stf: (() => {
          const r = acervo.db.prepare("SELECT COUNT(*) n, MIN(data_julgamento) de, MAX(data_julgamento) ate FROM processos_stf").get() as { n: number; de: string | null; ate: string | null };
          return r.n
            ? { acordaos: r.n, julgados_de: r.de, julgados_ate: r.ate }
            : "não montado (etapa stf_indice; depende de a API do STF aceitar o acesso)";
        })(),
        integras_stj: (() => {
          const r = acervo.db.prepare("SELECT COUNT(*) n, MIN(data_publicacao) de, MAX(data_publicacao) ate FROM decisoes_stj").get() as { n: number; de: number | null; ate: number | null };
          const f = (x: number | null) => (x ? String(x).replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3") : null);
          return r.n
            ? { decisoes_e_acordaos: r.n, publicados_de: f(r.de), publicados_ate: f(r.ate) }
            : "não baixado (etapa stj_integras de atualizar_acervo; o pacote do Mac baixa sozinho em segundo plano)";
        })(),
        indice_turmas_stj: (() => {
          const r = acervo.db.prepare("SELECT COUNT(*) n, MIN(data_julgamento) de, MAX(data_julgamento) ate FROM processos_stj").get() as { n: number; de: string | null; ate: string | null };
          return r.n
            ? { acordaos: r.n, julgados_de: r.de, julgados_ate: r.ate }
            : "não baixado (peça 'atualize o acervo com a etapa stj_turmas_historico' para conferir REsp/AREsp/HC antigos sem o portal)";
        })(),
        atualizacao: opts.permitirAtualizacao ? estadoAtualizacao() : undefined,
      }),
    ),
  );

  if (opts.permitirAtualizacao) {
    server.registerTool(
      "atualizar_acervo",
      {
        title: "Atualizar a base local",
        description:
          "Atualiza em segundo plano a base instalada neste computador: legislação consolidada, STF (controle concentrado), " +
          "STJ (temas e acórdãos dos últimos meses), enunciados do TST, Banco Nacional de Precedentes do CNJ e vetores da busca " +
          "semântica. Use quando o usuário pedir para atualizar a base. A etapa 'stj_turmas_historico' (só quando pedida) baixa " +
          "dos Dados Abertos do STJ o índice dos acórdãos das Turmas desde 2022, para conferir citações de REsp, AREsp, HC etc. " +
          "A etapa 'stj_integras' baixa o índice das íntegras do STJ (decisões monocráticas terminativas e acórdãos publicados " +
          "no DJe desde 2008, cerca de 7 milhões; ~3,4 GB de download, ~400 MB em disco), que permite conferir pelo número " +
          "julgados antigos e monocráticos e ler o inteiro teor. A etapa 'stf_indice' monta, mês a mês, o índice dos acórdãos " +
          "do STF pela API da pesquisa de jurisprudência (para quando o portal recusar o acesso). " +
          "pelo número quando o portal do STJ recusa o acesso; leva algumas horas e ocupa algumas centenas de MB. " +
          "A resposta volta na hora; o andamento aparece em listar_fontes.",
        inputSchema: {
          etapas: z
            .array(z.enum(ETAPAS))
            .optional()
            .describe("Padrão: todas menos 'stj_turmas_historico'. 'bnp' leva cerca de 15 min; 'stj_turmas_historico', horas."),
        },
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      protegido("atualizar_acervo", ({ etapas }) =>
        ok({
          ...iniciarAtualizacao(acervo, (etapas?.length ? etapas : ETAPAS_PADRAO) as Etapa[], opts.embedder),
          orientacao: "A atualização roda em segundo plano; a base continua disponível. Consulte o andamento com listar_fontes.",
        }),
      ),
    );
  }

  server.registerPrompt(
    "analise_de_caso",
    {
      title: "Análise de caso a partir dos fatos",
      description: "Roteiro para indicar a legislação e a jurisprudência aplicáveis a uma narrativa de fatos.",
      argsSchema: { fatos: z.string().describe("Narrativa dos fatos") },
    },
    ({ fatos }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Fatos:\n${fatos}\n\n` +
              "1. Decomponha os fatos em questões jurídicas controvertidas (neutras), com termos de busca e normas prováveis.\n" +
              "2. Chame analisar_caso com essas questões e os tribunais pertinentes.\n" +
              "3. Para cada julgado central, use extrair_razao_decidir e verifique se os fatos materiais se aplicam ao caso (distinguishing).\n" +
              "4. Confira cada dispositivo com buscar_legislacao (texto vigente).\n" +
              "5. Responda como parecer, em prosa: enquadramento jurídico de cada questão, legislação aplicável (transcrevendo o " +
              "essencial do dispositivo), precedentes por ordem de autoridade (com tribunal, número, órgão, relator, data e link), " +
              "pontos controvertidos, fatos a esclarecer e próximos passos. Indique ao final as limitações da pesquisa.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "pesquisa_fundamentada",
    {
      title: "Pesquisa jurisprudencial fundamentada",
      description: "Roteiro para responder uma questão jurídica com precedentes verificados.",
      argsSchema: { questao: z.string().describe("Questão jurídica a pesquisar") },
    },
    ({ questao }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Questão: ${questao}\n\n` +
              "1. Use pesquisar_jurisprudencia com autoridade_minima 'B' para achar precedentes qualificados; depois repita sem o filtro.\n" +
              "2. Leia com obter_documento os 3 a 5 mais pertinentes.\n" +
              "3. Confirme com verificar_citacao qualquer julgado que não tenha vindo da pesquisa.\n" +
              "4. Responda como parecer, em prosa, com tese, precedentes (tribunal, classe/número, órgão, relator, data, link), " +
              "limitações da pesquisa e próximo passo recomendado.",
          },
        },
      ],
    }),
  );

  return server;
}
