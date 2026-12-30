import { test } from "node:test";
import assert from "node:assert/strict";
import { Acervo } from "../src/db.js";
import { pesquisar, montarConsultaFts } from "../src/search.js";
import { interpretarCitacao, verificarCitacao } from "../src/citation.js";
import { aliasTribunal, cnjValido, formatarCnj } from "../src/sources/datajud.js";
import { lerCsv } from "../src/ingest/csv.js";
import { mapearEspelho, mapearTema, normalizarData } from "../src/ingest/stj.js";
import { Cota } from "../src/http.js";

const espelho = {
  id: "1460311",
  numeroProcesso: "1990285",
  numeroRegistro: "202200686198",
  siglaClasse: "REsp",
  descricaoClasse: "RECURSO ESPECIAL",
  nomeOrgaoJulgador: "TERCEIRA TURMA",
  ministroRelator: "MOURA RIBEIRO",
  dataPublicacao: "DJEN       DATA:30/10/2025",
  ementa: "DIREITO CIVIL. RECURSO ESPECIAL. IMPOSIÇÃO DE ALUGUEL-PENA. REEXAME. IMPOSSIBILIDADE. SÚMULAS N. 5 E 7/STJ.",
  dataDecisao: "20251027",
  decisao: "Acordam os Ministros da TERCEIRA TURMA...",
  teseJuridica: null,
  tema: null,
  referenciasLegislativas: ["LEG:FED LEI:013105 ANO:2015\n *****  CPC-15"],
};

const tema = (over: Record<string, string> = {}) => ({
  tipoPrecedente: "Tema",
  numeroPrecedente: "922",
  dataJulgamento: "2016-04-27",
  dataPublicacaoAcordao: "2016-05-30",
  situacao: "Trânsito em Julgado",
  questaoSubmetidaAJulgamento: "Inscrição indevida em cadastro de inadimplentes e dano moral.",
  teseFirmada: "A inscrição indevida comandada pelo credor em cadastro de inadimplentes, quando preexistente legítima anotação, não enseja indenização por dano moral.",
  orgaoJulgador: "S2",
  Assuntos: "DIREITO DO CONSUMIDOR",
  ...over,
});

function acervoDeTeste() {
  const a = new Acervo(":memory:");
  const docs = [
    mapearEspelho(espelho)!,
    mapearTema(tema())!,
    mapearTema(tema({ numeroPrecedente: "1", situacao: "Cancelado", teseFirmada: "Dano moral por inscrição indevida em cadastro é presumido." }))!,
    mapearEspelho({ ...espelho, id: "2", numeroProcesso: "123", ementa: "Dano moral. Inscrição indevida em cadastro de inadimplentes. Valor da indenização.", dataDecisao: "20260101" })!,
  ];
  a.salvar(docs);
  return a;
}

test("normalizarData aceita os formatos do STJ", () => {
  assert.equal(normalizarData("20251027"), "2025-10-27");
  assert.equal(normalizarData("DJEN       DATA:30/10/2025"), "2025-10-30");
  assert.equal(normalizarData("2026-09-09"), "2026-09-09");
  assert.equal(normalizarData(null), null);
});

test("mapearEspelho e mapearTema classificam autoridade", () => {
  const d = mapearEspelho(espelho)!;
  assert.equal(d.id, "STJ-ACOR-1460311");
  assert.equal(d.autoridade, "D");
  assert.equal(d.data_julgamento, "2025-10-27");
  assert.match(d.fonte_url!, /202200686198/);
  assert.equal(mapearEspelho({ ...espelho, nomeOrgaoJulgador: "CORTE ESPECIAL" })!.autoridade, "C");

  assert.equal(mapearTema(tema())!.autoridade, "B");
  assert.equal(mapearTema(tema())!.orgao, "SEGUNDA SEÇÃO");
  assert.equal(mapearTema(tema({ teseFirmada: "" }))!.autoridade, "E");
  assert.equal(mapearTema(tema({ tipoPrecedente: "Controvérsia" })), null);
});

test("lerCsv trata aspas e quebras de linha", () => {
  const r = lerCsv('﻿a,b\n1,"x, ""y""\nz"\n2,w\n');
  assert.deepEqual(r, [{ a: "1", b: 'x, "y"\nz' }, { a: "2", b: "w" }]);
});

test("montarConsultaFts gera expressão segura", () => {
  assert.equal(montarConsultaFts('"dano moral" AND indenização'), '"dano moral" OR indeniz*');
  assert.equal(montarConsultaFts("prescricional"), "prescr*");
  assert.equal(montarConsultaFts("responsabilidade"), "responsabil*");
  assert.equal(montarConsultaFts("de a o"), null);
  assert.doesNotThrow(() => pesquisar(acervoDeTeste(), { consulta: 'NEAR( * ) "' }));
});

test("pesquisar prioriza precedente qualificado e oculta cancelados", () => {
  const a = acervoDeTeste();
  const r = pesquisar(a, { consulta: "dano moral inscrição indevida cadastro" });
  assert.equal(r.resultados[0].id, "STJ-Tema-922");
  assert.ok(!r.resultados.some((x) => x.id === "STJ-Tema-1"));
  const comCancelados = pesquisar(a, { consulta: "dano moral inscrição indevida cadastro", incluir_cancelados: true });
  assert.ok(comCancelados.resultados.some((x) => x.id === "STJ-Tema-1"));
  const soB = pesquisar(a, { consulta: "dano moral", autoridade_minima: "B" });
  assert.ok(soB.resultados.every((x) => x.autoridade <= "B"));
});

test("interpretarCitacao reconhece formatos usuais", () => {
  const { processo, ...resp } = interpretarCitacao("REsp 1.990.285/SP")!;
  assert.deepEqual(resp, { tipo: "processo", classe: "REsp", numero: "1990285", tribunal: "STJ" });
  assert.equal(processo?.uf, "SP");
  assert.deepEqual(interpretarCitacao("AgInt no AREsp n. 2.123.456/RJ")?.classe, "AgInt no AREsp");
  assert.deepEqual(interpretarCitacao("Tema Repetitivo 988"), { tipo: "precedente", numero: "988", tribunal: "STJ", classe: "Tema" });
  assert.deepEqual(interpretarCitacao("Súmula Vinculante nº 13"), { tipo: "precedente", classe: "SV", numero: "13", tribunal: "STF" });
  assert.deepEqual(interpretarCitacao("Súmula 385/STJ"), { tipo: "precedente", classe: "Súmula", numero: "385", tribunal: "STJ" });
  assert.deepEqual(interpretarCitacao("Súmula nº 331 do TST"), { tipo: "precedente", classe: "Súmula", numero: "331", tribunal: "TST" });
  assert.deepEqual(interpretarCitacao("Tema 1.046 da Repercussão Geral"), { tipo: "precedente", classe: "Tema", numero: "1046", tribunal: "STF" });
  assert.deepEqual(interpretarCitacao("Tema 1046/STF"), { tipo: "precedente", classe: "Tema", numero: "1046", tribunal: "STF" });
  assert.deepEqual(interpretarCitacao("IRDR 62/TJSP"), { tipo: "precedente", classe: "IRDR", numero: "62", tribunal: "TJSP" });
  const { processo: _p, ...adi } = interpretarCitacao("ADI 5.766")!;
  assert.deepEqual(adi, { tipo: "precedente", classe: "ADI", numero: "5766", tribunal: "STF" });
  assert.equal(interpretarCitacao("0025207-95.2016.8.19.0208")?.tipo, "cnj");
  assert.equal(interpretarCitacao("conforme a doutrina"), null);
});

test("classes processuais: originárias, compostas e no estilo do STF", () => {
  const casos: [string, string, string[], string | undefined][] = [
    ["APn 971", "APn", [], "STJ"],
    ["QC 2/DF", "QC", [], "STJ"],
    ["Inq 1.656", "Inq", [], undefined],
    ["Inq 2.139 AgR", "Inq", ["AgR"], "STF"],
    ["PSV 125", "PSV", [], "STF"],
    ["ProRQF 1", "ProRQF", [], "STJ"],
    ["Rcl 4.335", "Rcl", [], undefined],
    ["AR 2.876", "AR", [], undefined],
    ["AgInt nos EDcl no AREsp 1.834.945/SP", "AREsp", ["AgInt", "EDcl"], "STJ"],
    ["AgInt na Pet 14.123", "Pet", ["AgInt"], "STJ"],
    ["AgRg no HC 1.033.863", "HC", ["AgRg"], "STJ"],
    ["ADI 5.022 AgR", "ADI", ["AgR"], "STF"],
    ["HC 598.886 (STF)", "HC", [], "STF"],
  ];
  for (const [texto, classe, recursos, tribunal] of casos) {
    const c = interpretarCitacao(texto);
    assert.equal(c?.processo?.classe, classe, texto);
    assert.deepEqual(c?.processo?.recursos, recursos, texto);
    assert.equal(c?.processo?.tribunal, tribunal, texto);
  }
  assert.equal(interpretarCitacao("ADI 5.022 AgR")?.tipo, "processo", "recurso na ADI não é o precedente de mérito");
  // nomes por extenso
  const psv = interpretarCitacao("Proposta de Súmula Vinculante nº 60");
  assert.equal(psv?.processo?.classe, "PSV", "PSV não pode virar a Súmula Vinculante 60");
  assert.equal(interpretarCitacao("Súmula Vinculante 13")?.classe, "SV");
  assert.equal(interpretarCitacao("Recurso Especial nº 1.864.620/RS")?.processo?.forma, "REsp 1864620");
  assert.equal(interpretarCitacao("Embargos de Divergência em Recurso Especial 2.042.753")?.processo?.classe, "EREsp");
  assert.equal(interpretarCitacao("Agravo Interno no Agravo em Recurso Especial 2.554.624")?.processo?.forma, "AgInt no AREsp 2554624");
  assert.equal(interpretarCitacao("Queixa-Crime nº 2")?.processo?.tribunal, "STJ");
  assert.deepEqual(interpretarCitacao("Ação Penal 971")?.processo?.tribunais_possiveis, ["STF", "STJ"]);
});

test("verificarCitacao confirma, diverge e não encontra", () => {
  const a = acervoDeTeste();
  assert.equal(verificarCitacao(a, "REsp 1.990.285/SP").status, "CONFIRMADO");
  assert.equal(verificarCitacao(a, "REsp 1.990.285/SP", "Min. Nancy Andrighi").status, "DIVERGENCIA");
  assert.equal(verificarCitacao(a, "REsp 1.990.285/SP", "Ministro Moura Ribeiro").status, "CONFIRMADO");
  assert.equal(verificarCitacao(a, "AREsp 1.990.285").status, "DIVERGENCIA");
  assert.equal(verificarCitacao(a, "REsp 7.777.777").status, "NAO_ENCONTRADO");
  assert.equal(verificarCitacao(a, "Tema 922/STJ").status, "CONFIRMADO");
});

test("número CNJ: dígito verificador e tribunal", () => {
  assert.ok(cnjValido("0025207-95.2016.8.19.0208"));
  assert.ok(!cnjValido("0025207-96.2016.8.19.0208"));
  assert.equal(formatarCnj("00252079520168190208"), "0025207-95.2016.8.19.0208");
  assert.equal(aliasTribunal("00252079520168190208"), "tjrj");
  assert.equal(aliasTribunal("00000000020248260000"), "tjsp");
  assert.equal(aliasTribunal("00000000020244030000"), "trf3");
  assert.equal(aliasTribunal("00000000020245020000"), "trt2");
  assert.equal(aliasTribunal("00000000020245000000"), "tst");
  assert.equal(aliasTribunal("00000000020246070000"), "tre-df");
});

test("Cota bloqueia após o limite mensal", () => {
  const c = new Cota(2);
  const d = new Date("2026-10-01");
  c.consumir("k", d);
  c.consumir("k", d);
  assert.throws(() => c.consumir("k", d), /Cota mensal/);
  assert.doesNotThrow(() => c.consumir("k", new Date("2026-11-01")));
  assert.doesNotThrow(() => new Cota(0).consumir("k"));
});

test("revisão: norma que acompanha o artigo, data inválida e tribunal explícito no Tema", async () => {
  const { interpretarCitacaoLegal } = await import("../src/legislacao/indice.js");
  assert.equal(interpretarCitacaoLegal("art. 5º, X, da Constituição, c/c Lei 9.099/95")?.norma, "CF");
  assert.equal(interpretarCitacaoLegal("art. 3º da Lei 9.099/95 c/c art. 14 do CDC")?.norma, "LJE");
  assert.equal(interpretarCitacaoLegal("CDC, art. 14")?.norma, "CDC");
  assert.equal(interpretarCitacaoLegal("art. 2º da Lei 15.040/2024")?.norma, "LEI-15040-2024");
  const { dataInformada } = await import("../src/localizar.js");
  assert.equal(dataInformada("31/02/2024"), null);
  assert.equal(dataInformada("12/31/2024"), null);
  assert.equal(dataInformada("29/02/2024"), "2024-02-29");
  assert.equal(interpretarCitacao("Tema 123 do STJ da repercussão geral")?.tribunal, "STJ");
});

test("íntegra do STJ: quebras em HTML viram linhas e texto puro fica intacto", async () => {
  const { textoSemMarcacao } = await import("../src/ingest/stj-integras.js");
  assert.equal(textoSemMarcacao("EMENTA<br>HABEAS CORPUS.<br/>CITAÇÃO &quot;POR WHATSAPP&quot;"), 'EMENTA\nHABEAS CORPUS.\nCITAÇÃO "POR WHATSAPP"');
  assert.equal(textoSemMarcacao("valor < 10 e > 5\r\nfim"), "valor < 10 e > 5\nfim");
});
