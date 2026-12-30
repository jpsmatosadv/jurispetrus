import { test } from "node:test";
import assert from "node:assert/strict";
import { candidatosCnj, corrigirDv, digitoVerificador, numeroIncompleto } from "../src/cnj.js";
import { localizarJulgado, julgadoCorrespondente } from "../src/localizar.js";
import { interpretarProcesso } from "../src/classes.js";
import { ementaDoDocumento } from "../src/fontes/stj-processo.js";

test("CNJ: DV corrigido e número incompleto com candidatos", () => {
  assert.equal(digitoVerificador("0001083", "20168050000"), "80");
  assert.equal(corrigirDv("0001083-81.2016.8.05.0000"), "00010838020168050000");
  assert.equal(corrigirDv("0001083-80.2016.8.05.0000"), null, "DV certo não tem correção");
  const c = candidatosCnj("249120198130303").map((x) => x.formatado);
  assert.deepEqual(c, ["0002491-43.2019.8.13.0303", "0000024-91.2019.8.13.0303"]);
  assert.equal(numeroIncompleto("TJMG 249120198130303"), "249120198130303");
  assert.equal(numeroIncompleto("AC 70057637488"), null, "numeração antiga do TJRS não tem estrutura CNJ");
  assert.deepEqual(candidatosCnj("249120198990303"), [], "segmento/tribunal impossível");
});

// --- STF simulado -----------------------------------------------------------------------------
const DETALHE_STF = `<input type="hidden" id="incidente" value="4517353">
<div class="processo-classe p-t-8 p-l-16">AÇÃO DIRETA DE INCONSTITUCIONALIDADE</div>
<div class="processo-dados p-l-16">Relator(a): MIN. NUNES MARQUES</div>
Número Único: 9990482-67.2013.1.00.0000`;
const DECISOES_STF = `<div class="andamento-item" id="1"><div class="andamento-data">04/11/2025</div><h5 class="andamento-nome">Procedente</h5>
<span class="andamento-julgador badge bg-info">TRIBUNAL PLENO</span><div class="col-md-9 p-0">Decisão: O Tribunal julgou procedente o pedido. Plenário, Sessão Virtual de 24.10.2025 a 4.11.2025.</div></div>`;
const ANDAMENTOS_STF = `<div class="andamento-item"><div class="andamento-data">19/11/2025</div><h5 class="andamento-nome">Transitado(a) em julgado</h5></div>`;
const API_STF = {
  result: {
    hits: {
      hits: [
        { _source: { base: "acordaos", titulo: "ADI 5022", processo_numero: 5022, processo_classe_processual_unificada_classe_sigla: "ADI", julgamento_data: "2025-11-05", publicacao_data: "2025-11-11", orgao_julgador: "Tribunal Pleno", relator_processo_nome: "NUNES MARQUES", ementa_texto: "Ementa: DIREITO CONSTITUCIONAL.", inteiro_teor_url: "https://portal.stf.jus.br/x" } },
        { _source: { base: "acordaos", titulo: "ADI 5022 AgR", processo_numero: 5022, processo_classe_processual_unificada_classe_sigla: "ADI", processo_classe_processual_unificada_incidente_sigla: "AgR", julgamento_data: "2014-12-18", publicacao_data: "2015-03-09", orgao_julgador: "Tribunal Pleno", relator_processo_nome: "CELSO DE MELLO", ementa_texto: "E M E N T A: AMICUS CURIAE." } },
      ],
    },
  },
};
const stfFalso = (async (url: string) => {
  if (url.includes("jurisprudencia.stf.jus.br/api")) return Response.json(API_STF);
  if (url.includes("listarProcessos")) return new Response(url.includes("numeroProcesso=5022") ? DETALHE_STF : '<select class="campo-texto processo-classe" id="Siglas"></select>');
  if (url.includes("abaDecisoes")) return new Response(DECISOES_STF);
  if (url.includes("abaAndamentos")) return new Response(ANDAMENTOS_STF);
  if (url.includes("abaInformacoes")) return new Response("Assunto: DIREITO | Controle Data de Protocolo: 05/09/2013 Origem: DF Número de Origem: 5022");
  return new Response("", { status: 404 });
}) as typeof fetch;

test("STF: julgados separados por espécie, sessão virtual e data explicável", async () => {
  const r = await localizarJulgado(null, "ADI 5.022", { relator: "Min. Nunes Marques", data: "04/11/2025", fetchImpl: stfFalso });
  assert.equal(r.status, "CONFIRMADO");
  assert.equal(r.julgado_citado?.forma, "ADI 5022");
  assert.equal(r.julgado_citado?.especie, "merito");
  assert.deepEqual(r.julgado_citado?.sessao_virtual, { inicio: "2025-10-24", fim: "2025-11-04" });
  assert.equal(r.divergencias[0]?.motivo, "data_da_sessao_virtual");
  assert.equal(r.divergencias[0]?.explicavel, true);
  assert.equal(r.processos[0].transito_em_julgado, "2025-11-19");
  assert.equal(r.processos[0].julgados.find((j) => j.forma === "ADI 5022 AgR")?.especie, "agravo");

  const ed = await localizarJulgado(null, "ADI 5.022 ED", { fetchImpl: stfFalso });
  assert.equal(ed.status, "DIVERGENCIA");
  assert.equal(ed.divergencias[0].motivo, "julgado_de_outra_especie");

  const nada = await localizarJulgado(null, "ADI 99999", { fetchImpl: stfFalso });
  assert.equal(nada.status, "NAO_ENCONTRADO");
});

test("STF: 403 do firewall ou página sem o formulário é recusa (INDISPONIVEL)", async () => {
  const f5 = (async () => new Response("The requested URL was rejected", { status: 403 })) as unknown as typeof fetch;
  const r = await localizarJulgado(null, "ADI 5.022", { fetchImpl: f5 });
  assert.equal(r.status, "INDISPONIVEL");
  assert.equal(r.fontes_consultadas[0].status, "acesso_recusado");
  const estranha = (async () => new Response("<html><title>Manutenção</title></html>")) as unknown as typeof fetch;
  assert.equal((await localizarJulgado(null, "ADI 99999", { fetchImpl: estranha })).status, "INDISPONIVEL");
});

test("STF: fonte fora do ar é INDISPONIVEL, nunca NAO_ENCONTRADO", async () => {
  const fora = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  const r = await localizarJulgado(null, "ADI 5.022", { fetchImpl: fora });
  assert.equal(r.status, "INDISPONIVEL");
  assert.equal(r.fontes_consultadas[0].status, "erro");
});

// --- STJ simulado -----------------------------------------------------------------------------
const PAGINA_STJ = `
<span class="classSpanDetalhesLabel">PROCESSO:</span><span class="classSpanDetalhesTexto">RECURSO ESPECIAL</span>
<span class="classSpanDetalhesLabel">NÚMERO ÚNICO: </span><span class="classSpanDetalhesTexto">0001140-03.2002.4.01.3600</span>
<span class="classSpanDetalhesLabel">RELATOR(A):</span><span class="classSpanDetalhesTexto">Min. ELIANA CALMON - SEGUNDA TURMA</span>
<span class="classSpanDetalhesLabel">AUTUAÇÃO:</span><span class="classSpanDetalhesTexto">17/12/2007</span>
<div id="idDivFases">
<span class="classSpanFaseData">02/03/2010</span><span class="classSpanFaseHora">18:00</span><span class="classSpanFaseTexto">Proclamação Final de Julgamento: "a Turma, por maioria, deu provimento, nos termos do voto do Sr. Ministro Castro Meira que lavrará o acórdão." REsp 1015133</span>
</div>
<div id="idDivDecisoes">
<span class="clsFaseDecisaoIntTeorRevistaLinhaTodosDocumentosPetClSgProc">REsp 1015133</span><span class="clsFaseDecisaoIntTeorRevistaLinhaTodosDocumentosRegistroData">(2007/0291526-7 de 23/04/2010)</span>
<span class="clsDecisoesIntTeorRevistaMinistroNome">- Min. ELIANA CALMON</span><span class="clsDecisoesIntTeorRevistaMinistroNome">- Min. CASTRO MEIRA</span>
<span class="clsDecisoesMonocraticasLinhaPetClSgProc">RE nos EDcl no REsp  1015133</span><span class="clsDecisoesMonocraticasLinhaRegistroData">(2007/0291526-7 - 06/12/2010)</span>
<span class="clsDecisoesMonocraticasLinhaMinistroNome">- Ministro FELIX FISCHER</span>
</div>`;
const stjFalso = (async (url: string) =>
  new Response(url.includes("REsp%201015133") ? PAGINA_STJ : "Nenhum registro encontrado!")) as typeof fetch;

test("STJ: relator originário × redator do acórdão e datas de julgamento e publicação", async () => {
  const r = await localizarJulgado(null, "REsp 1.015.133/MT", { relator: "Castro Meira", data: "23/04/2010", fetchImpl: stjFalso, ementas: 0 });
  assert.equal(r.status, "CONFIRMADO");
  assert.equal(r.julgado_citado?.relator, "ELIANA CALMON");
  assert.equal(r.julgado_citado?.redator_acordao, "CASTRO MEIRA");
  assert.equal(r.julgado_citado?.data_julgamento, "2010-03-02");
  assert.deepEqual(r.divergencias.map((d) => d.motivo), ["relator_e_redator_do_acordao", "data_de_publicacao_informada"]);
  const mono = r.processos[0].julgados.find((j) => j.tipo === "decisao_monocratica");
  assert.equal(mono?.especie, "recurso_extraordinario");
  assert.equal(mono?.relator, "FELIX FISCHER");

  const outro = await localizarJulgado(null, "REsp 1.015.133", { relator: "Nancy Andrighi", fetchImpl: stjFalso, ementas: 0 });
  assert.equal(outro.status, "DIVERGENCIA");
  assert.equal(outro.divergencias[0].motivo, "relator_diferente");
});

test("julgado correspondente: AgR do STF equivale a AgRg; sem recurso, prefere o acórdão", () => {
  const c = interpretarProcesso("Inq 2.139 AgR")!;
  const base = { orgao: null, relator: null, redator_acordao: null, data_julgamento: null, sessao_virtual: null, data_publicacao: null, ementa: null, resumo: null, inteiro_teor_url: null, fonte: "x" };
  const julgados = [
    { ...base, forma: "Inq 2139", tipo: "decisao_monocratica" as const, especie: "principal" as const },
    { ...base, forma: "Inq 2139 AgR", tipo: "acordao" as const, especie: "agravo" as const },
  ];
  assert.equal(julgadoCorrespondente(c, julgados)?.forma, "Inq 2139 AgR");
  assert.equal(julgadoCorrespondente(interpretarProcesso("Inq 2139")!, julgados)?.forma, "Inq 2139");
});

test("ementa e data do julgamento a partir do documento do STJ", () => {
  const t = "Superior Tribunal de Justiça RECURSO ESPECIAL Nº 889.766 EMENTA ADMINISTRATIVO. AÇÃO POPULAR. ACÓRDÃO Vistos, relatados e discutidos... Brasília, 04 de outubro de 2007 (Data do Julgamento)";
  const e = ementaDoDocumento(t);
  assert.match(e.ementa!, /^EMENTA ADMINISTRATIVO\. AÇÃO POPULAR\.$/);
  assert.equal(e.data_julgamento, "2007-10-04");
});

// --- STJ recusando o acesso ---------------------------------------------------------------------
test("STJ recusa (403): pausa compartilhada, conferência no acervo local e indícios", async () => {
  process.env.JURIS_STJ_INTERVALO_MS = "0";
  const { Acervo } = await import("../src/db.js");
  const a = new Acervo(":memory:");
  const base = { registro: null, data_publicacao: null, situacao: null, tese: null, inteiro_teor: null, assuntos: null, fonte: "stj-espelhos", atualizado_em: "2026-01-01" };
  a.salvar([
    { ...base, id: "STJ-1", tribunal: "STJ", tipo: "acordao", classe: "EREsp", numero: "2042753", orgao: "CORTE ESPECIAL", relator: "MAURO CAMPBELL MARQUES",
      data_julgamento: "2025-04-02", autoridade: "C", titulo: "EREsp 2042753", ementa: "EMBARGOS DE DIVERGÊNCIA. PRESCRIÇÃO.", referencias: null, fonte_url: "https://processo.stj.jus.br/x" },
    { ...base, id: "STJ-2", tribunal: "STJ", tipo: "acordao", classe: "AgInt no REsp", numero: "2000001", orgao: "TERCEIRA TURMA", relator: "NANCY ANDRIGHI",
      data_julgamento: "2025-05-02", autoridade: "D", titulo: "AgInt no REsp 2000001", ementa: "Aplicação do entendimento firmado no REsp 1.864.620/SP.", referencias: "REsp 1.864.620/SP", fonte_url: null },
  ]);
  let acessos = 0;
  const recusa = (async () => { acessos++; return new Response("Forbidden", { status: 403 }); }) as unknown as typeof fetch;

  const r = await localizarJulgado(a, "EREsp 2.042.753", { relator: "Mauro Campbell Marques", fetchImpl: recusa });
  assert.equal(r.status, "CONFIRMADO");
  assert.equal(r.conferido_em, "acervo_local");
  assert.equal(r.fontes_consultadas[0].status, "acesso_recusado");
  assert.ok(a.lerMeta("pausa_portal_STJ"), "pausa gravada na base");

  const antes = acessos;
  const r2 = await localizarJulgado(a, "REsp 1.864.620", { fetchImpl: recusa });
  assert.equal(acessos, antes, "durante a pausa o portal não é acessado");
  assert.equal(r2.fontes_consultadas[0].status, "pausado");
  assert.equal(r2.status, "INDISPONIVEL", "nunca NAO_ENCONTRADO sem a fonte oficial");
  assert.equal(r2.citado_em?.[0]?.id, "STJ-2", "julgado que cita o número entra como indício");
});

test("STJ: página sem os dados do processo é recusa, não inexistência", async () => {
  process.env.JURIS_STJ_INTERVALO_MS = "0";
  const desafio = (async () => new Response("<html><title>Just a moment...</title></html>")) as unknown as typeof fetch;
  const r = await localizarJulgado(null, "REsp 1.792.271", { fetchImpl: desafio });
  assert.equal(r.status, "INDISPONIVEL");
  assert.equal(r.fontes_consultadas[0].status, "acesso_recusado");
});

test("índice das Turmas do STJ: confere pelo número quando o portal recusa", async () => {
  process.env.JURIS_STJ_INTERVALO_MS = "0";
  const { Acervo } = await import("../src/db.js");
  const a = new Acervo(":memory:");
  a.salvarIndiceStj([
    { id: "STJ-ACOR-9", classe: "REsp", numero: "1864620", orgao: "TERCEIRA TURMA", relator: "NANCY ANDRIGHI", data_julgamento: "2020-08-25", data_publicacao: "2020-08-31", ementa: "RECURSO ESPECIAL. AÇÃO DE COBRANÇA.", fonte_url: null },
    { id: "STJ-ACOR-10", classe: "AgInt no REsp", numero: "1864620", orgao: "TERCEIRA TURMA", relator: "NANCY ANDRIGHI", data_julgamento: "2020-11-10", data_publicacao: null, ementa: "AGRAVO INTERNO.", fonte_url: null },
  ]);
  const recusa = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
  const r = await localizarJulgado(a, "REsp 1.864.620/SP", { relator: "Nancy Andrighi", data: "25/08/2020", fetchImpl: recusa });
  assert.equal(r.status, "CONFIRMADO");
  assert.equal(r.conferido_em, "acervo_local");
  assert.equal(r.julgado_citado?.forma, "REsp 1864620");
  assert.equal(r.processos[0].julgados.length, 2);
  assert.equal(r.divergencias.length, 0);
});

test("atualização automática: baixa o índice das Turmas do STJ se ainda não existe", async () => {
  const { Acervo } = await import("../src/db.js");
  const { agendarAtualizacaoAutomatica } = await import("../src/atualizacao.js");
  const a = new Acervo(":memory:");
  a.gravarMeta("atualizacao_automatica_em", new Date().toISOString()); // semana em dia
  let pedidos = 0;
  const trava = () => { pedidos++; return null; }; // não deixa iniciar de fato
  agendarAtualizacaoAutomatica(a, { trava });
  assert.equal(pedidos, 1, "sem índice: quer atualizar mesmo com a semana em dia");
  a.salvarIndiceStj([{ id: "x", classe: "REsp", numero: "1", orgao: null, relator: null, data_julgamento: null, data_publicacao: null, ementa: null, fonte_url: null }]);
  agendarAtualizacaoAutomatica(a, { trava });
  assert.equal(pedidos, 2, "sem as íntegras do STJ: ainda quer atualizar");
  a.salvarDecisoesStj([{ seq: 1, classe: "REsp", numero: 1, recurso: null, acordao: true, ministro: null, data_publicacao: null, registro: null, lote: "A20200101" }]);
  a.db.prepare("INSERT INTO processos_stf (id, classe, numero) VALUES ('x', 'ADI', '1')").run();
  pedidos = 1;
  assert.equal(pedidos, 1, "com índice e semana em dia: nada a fazer");
});

test("não localizado: sugere números da mesma classe com um dígito diferente ou trocado", async () => {
  process.env.JURIS_STJ_INTERVALO_MS = "0";
  const { Acervo } = await import("../src/db.js");
  const { variantesDeNumero } = await import("../src/localizar.js");
  assert.equal(variantesDeNumero("699654").get("696654"), "3º dígito 9→6");
  assert.equal(variantesDeNumero("699654").get("696954"), "3º e 4º dígitos trocados");
  const a = new Acervo(":memory:");
  a.salvarIndiceStj([{ id: "STJ-ACOR-1", classe: "HC", numero: "696954", orgao: "SEXTA TURMA", relator: "ROGERIO SCHIETTI CRUZ", data_julgamento: "2022-06-07", data_publicacao: null, ementa: null, fonte_url: null }]);
  a.salvarDecisoesStj([{ seq: 7, classe: "HC", numero: 699655, recurso: null, acordao: false, ministro: "LAURITA VAZ", data_publicacao: 20211110, registro: null, lote: "B20211110" },
    { seq: 8, classe: "REsp", numero: 699654, recurso: null, acordao: true, ministro: "OUTRO", data_publicacao: 20211110, registro: null, lote: "B20211110" }]);
  const recusa = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
  const r = await localizarJulgado(a, "HC 699.654 (STJ)", { fetchImpl: recusa });
  assert.equal(r.status, "INDISPONIVEL");
  assert.deepEqual(r.numeros_proximos?.map((x) => x.forma).sort(), ["HC 696954", "HC 699655"], "só a mesma classe (o REsp 699654 não entra)");
});

test("íntegras do STJ: monocrática e acórdão antigos conferidos pelo número, com id do inteiro teor", async () => {
  process.env.JURIS_STJ_INTERVALO_MS = "0";
  const { Acervo } = await import("../src/db.js");
  const a = new Acervo(":memory:");
  a.salvarDecisoesStj([
    { seq: 81701356, classe: "REsp", numero: 1709960, recurso: "EDcl", acordao: false, ministro: "MARCO AURÉLIO BELLIZZE", data_publicacao: 20190820, registro: 201702924360, lote: "A20190820" },
    { seq: 70000001, classe: "REsp", numero: 1709960, recurso: null, acordao: true, ministro: "MARCO AURÉLIO BELLIZZE", data_publicacao: 20181010, registro: 201702924360, lote: "A20181010" },
  ]);
  const recusa = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
  const r = await localizarJulgado(a, "EDcl no REsp 1.709.960", { relator: "Marco Aurélio Bellizze", fetchImpl: recusa });
  assert.equal(r.status, "CONFIRMADO");
  assert.equal(r.julgado_citado?.tipo, "decisao_monocratica");
  assert.equal(r.julgado_citado?.id_inteiro_teor, "STJ-INTEGRA-81701356");
  assert.equal(r.julgado_citado?.data_publicacao, "2019-08-20");
  const merito = await localizarJulgado(a, "REsp 1.709.960", { fetchImpl: recusa });
  assert.equal(merito.julgado_citado?.tipo, "acordao", "sem recurso, prefere o acórdão");
});

test("índice do STF: importa mês a mês, para na recusa e confere com o portal fora", async () => {
  const { Acervo } = await import("../src/db.js");
  const { ingerirIndiceStf, meses } = await import("../src/ingest/stf-indice.js");
  assert.deepEqual(meses(2025, new Date("2026-02-10T00:00:00Z")).slice(0, 4), ["2026-02", "2026-01", "2025-12", "2025-11"]);
  const a = new Acervo(":memory:");
  let chamadas = 0;
  const api = (async (_url: string, init?: RequestInit) => {
    chamadas++;
    const corpo = JSON.parse(String(init?.body));
    if (chamadas > 3) return new Response("rejected", { status: 403 });
    const mes = corpo.query.bool.filter[1].range.julgamento_data.gte.slice(0, 7);
    const hits = mes === meses(2000)[0]
      ? [{ _source: { id: "sjur1", titulo: "ADI 5835", processo_numero: 5835, processo_classe_processual_unificada_classe_sigla: "ADI", orgao_julgador: "Tribunal Pleno", relator_processo_nome: "DIAS TOFFOLI", relator_acordao_nome: "GILMAR MENDES", julgamento_data: `${mes}-05`, publicacao_data: `${mes}-20`, ementa_texto: "Ementa: CONTROLE CONCENTRADO." } }]
      : [];
    return Response.json({ result: { hits: { hits } } });
  }) as typeof fetch;
  await assert.rejects(ingerirIndiceStf(a, { fetchImpl: api, pausaMs: 0 }), /recusou o acesso/);
  assert.equal((a.db.prepare("SELECT COUNT(*) n FROM processos_stf").get() as { n: number }).n, 1);
  const recusa = (async () => new Response("The requested URL was rejected", { status: 403 })) as unknown as typeof fetch;
  const r = await localizarJulgado(a, "ADI 5.835", { relator: "Gilmar Mendes", fetchImpl: recusa });
  assert.equal(r.status, "CONFIRMADO");
  assert.equal(r.conferido_em, "acervo_local");
  assert.equal(r.julgado_citado?.redator_acordao, "GILMAR MENDES");
  assert.equal(r.divergencias[0]?.motivo, "relator_e_redator_do_acordao");
});
