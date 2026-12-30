import { test } from "node:test";
import assert from "node:assert/strict";
import { Acervo } from "../src/db.js";
import { resolverNorma } from "../src/legislacao/catalogo.js";
import {
  interpretarCitacaoLegal,
  normalizarArtigo,
  obterDispositivo,
  pesquisarDispositivos,
  salvarNorma,
} from "../src/legislacao/indice.js";

test("resolverNorma entende siglas, apelidos e números", () => {
  assert.equal(resolverNorma("CDC")?.sigla, "CDC");
  assert.equal(resolverNorma("Código Civil")?.sigla, "CC");
  assert.equal(resolverNorma("Lei 8.078/90")?.sigla, "CDC");
  assert.equal(resolverNorma("Constituição Federal")?.sigla, "CF");
  assert.equal(resolverNorma("lei 14.133")?.sigla, "LLC");
  assert.equal(resolverNorma("xyz"), undefined);
});

test("interpretarCitacaoLegal reconhece as formas usuais", () => {
  assert.deepEqual(interpretarCitacaoLegal("art. 186 do CC"), { norma: "CC", artigo: "186" });
  assert.deepEqual(interpretarCitacaoLegal("CDC, art. 14"), { norma: "CDC", artigo: "14" });
  assert.deepEqual(interpretarCitacaoLegal("artigo 5º, X, da Constituição Federal"), { norma: "CF", artigo: "5" });
  assert.deepEqual(interpretarCitacaoLegal("art. 1.022 do Código de Processo Civil"), { norma: "CPC", artigo: "1022" });
  assert.deepEqual(interpretarCitacaoLegal("art. 121-A do CP"), { norma: "CP", artigo: "121-A" });
  assert.equal(interpretarCitacaoLegal("dano moral"), null);
  assert.equal(normalizarArtigo("1.022"), "1022");
});

test("índice de dispositivos: grava, busca e marca revogados", () => {
  const a = new Acervo(":memory:");
  salvarNorma(a, { sigla: "CDC", nome: "Código de Defesa do Consumidor", fonte: "teste" }, [
    { artigo: "14", ordem: 1, rotulo: "Art. 14", caminho: "Seção II - Da Responsabilidade pelo Fato do Produto e do Serviço",
      texto: "Art. 14. O fornecedor de serviços responde, independentemente da existência de culpa, pela reparação dos danos causados aos consumidores por defeitos relativos à prestação dos serviços.", revogado: 0, fonte_url: null },
    { artigo: "43", ordem: 2, rotulo: "Art. 43", caminho: "Seção VI - Dos Bancos de Dados e Cadastros de Consumidores",
      texto: "Art. 43. O consumidor terá acesso às informações existentes em cadastros. § 2º A abertura de cadastro deverá ser comunicada por escrito ao consumidor.", revogado: 0, fonte_url: null },
    { artigo: "99", ordem: 3, rotulo: "Art. 99", caminho: null, texto: "Art. 99. (Revogado).", revogado: 1, fonte_url: null },
  ]);
  assert.equal(obterDispositivo(a, "CDC", "14")?.rotulo, "Art. 14");
  const r = pesquisarDispositivos(a, "comunicação ao consumidor da abertura de cadastro");
  assert.equal(r[0].id, "CDC-art-43");
  assert.equal(pesquisarDispositivos(a, "revogado").length, 0);
  assert.equal(pesquisarDispositivos(a, "revogado", { incluirRevogados: true })[0].revogado, true);
  // reimportar a norma substitui a versão anterior
  salvarNorma(a, { sigla: "CDC", nome: "Código de Defesa do Consumidor", fonte: "teste" }, [
    { artigo: "14", ordem: 1, rotulo: "Art. 14", caminho: null, texto: "Art. 14. Nova redação.", revogado: 0, fonte_url: null },
  ]);
  assert.equal(obterDispositivo(a, "CDC", "43"), undefined);
});

import { deflateRawSync } from "node:zlib";
import { lerNormaAtualizadaCamara, lerNormaEstruturada } from "../src/legislacao/fontes.js";
import { docxParaHtml } from "../src/legislacao/docx.js";
import { normaPorNumero } from "../src/legislacao/catalogo.js";

const HTML_CAMARA = `
<p>TÍTULO I</p><p>DOS DIREITOS DO CONSUMIDOR</p>
<p>CAPÍTULO IV</p><p>DA QUALIDADE DE PRODUTOS</p>
<p>Seção II</p><p>Da Responsabilidade pelo Fato</p>
<p><font>Art. 14. O fornecedor de serviços responde, independentemente da existência de culpa.</font></p>
<p><font>§ 1º O serviço é defeituoso quando não fornece a segurança esperada.</font></p>
<p><font>Art. 14-A. Texto incluído. <a href="x"><i>(Artigo acrescido pela Lei nº 99, de 2020)</i></a></font></p>
<p><font>Arts. 15 a 17. <a href="x"><i>(Revogados pela Lei nº 100, de 2021)</i></a></font></p>
<p>Art. 18. (VETADO).</p>
<p>Brasília, 11 de setembro de 1990.</p><p>Art. 99. Não é artigo, é assinatura.</p>`;

test("lerNormaAtualizadaCamara: caminho, notas, faixas revogadas e fim do texto", () => {
  const d = lerNormaAtualizadaCamara(HTML_CAMARA, "u");
  assert.deepEqual(d.map((x) => x.artigo), ["14", "14-A", "15", "16", "17", "18"]);
  assert.equal(d[0].caminho, "TÍTULO I - DOS DIREITOS DO CONSUMIDOR > CAPÍTULO IV - DA QUALIDADE DE PRODUTOS > Seção II - Da Responsabilidade pelo Fato");
  assert.match(d[0].texto, /§ 1º O serviço é defeituoso/);
  assert.equal(d[1].revogado, 0);
  assert.match(d[1].texto, /Notas: \(Artigo acrescido pela Lei nº 99, de 2020\)/);
  assert.ok(!d[1].texto.startsWith("Art. 14-A. Texto incluído. (Artigo"));
  assert.deepEqual(d.slice(2, 5).map((x) => x.revogado), [1, 1, 1]);
  assert.equal(d[5].revogado, 1);
});

test("lerNormaEstruturada: versão vigente e revogação por versão", () => {
  const no = (id: string, tipo: string, versoes: object[], filhos: object[] = []) => ({
    legislationIdentifier: id, legislationType: { "@id": `x:${tipo}` }, workExample: versoes, hasPart: filhos,
  });
  const json = no("raiz", "articulacao", [], [
    no("cap1", "capitulo", [{ name: "CAPÍTULO I", text: "DAS PESSOAS" }], [
      no("!art3", "artigo", [{ name: "Art. 3º" }], [
        no("!art3_cpt", "caput", [
          { legislationDate: "2002-01-10", legislationLegalForce: "NotInForce", text: "Texto antigo." },
          { legislationDate: "2015-07-06", text: "São absolutamente incapazes os menores de 16 anos." },
        ]),
      ]),
      no("!art4", "artigo", [{ name: "Art. 4º" }], [no("!art4_cpt", "caput", [{ legislationDate: "2020-01-01", legislationType: "Repeal_Version", text: "(Revogado)" }])]),
    ]),
  ]);
  const d = lerNormaEstruturada(json, "u");
  assert.equal(d[0].artigo, "3");
  assert.equal(d[0].caminho, "CAPÍTULO I - DAS PESSOAS");
  assert.match(d[0].texto, /menores de 16 anos/);
  assert.ok(!d[0].texto.includes("Texto antigo"));
  assert.equal(d[1].revogado, 1);
});

/** Monta um zip mínimo (um arquivo, deflate) para testar o leitor de .docx. */
function zipCom(nome: string, conteudo: string): Buffer {
  const dados = deflateRawSync(Buffer.from(conteudo));
  const n = Buffer.from(nome);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(dados.length, 18); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(dados.length, 20); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(0, 42);
  const inicioCentral = 30 + n.length + dados.length;
  const fim = Buffer.alloc(22); fim.writeUInt32LE(0x06054b50, 0); fim.writeUInt16LE(1, 8); fim.writeUInt16LE(1, 10); fim.writeUInt32LE(46 + n.length, 12); fim.writeUInt32LE(inicioCentral, 16);
  return Buffer.concat([local, n, dados, central, n, fim]);
}

test("docxParaHtml lê parágrafos do document.xml", () => {
  const xml = `<w:document><w:body><w:p><w:r><w:t>Art. 1º Esta Lei institui</w:t></w:r><w:r><w:t xml:space="preserve"> a inclusão &amp; acessibilidade.</w:t></w:r></w:p><w:p><w:r><w:t>Art. 2º (Revogado).</w:t></w:r></w:p></w:body></w:document>`;
  const html = docxParaHtml(zipCom("word/document.xml", xml))!;
  const d = lerNormaAtualizadaCamara(html, "u");
  assert.equal(d[0].texto, "Art. 1º Esta Lei institui a inclusão & acessibilidade.");
  assert.equal(d[1].revogado, 1);
});

test("normaPorNumero identifica leis fora do catálogo", () => {
  assert.equal(normaPorNumero("Lei nº 13.146, de 6 de julho de 2015")?.sigla, "LEI-13146-2015");
  assert.equal(normaPorNumero("LC 123/2006")?.sigla, "LCP-123-2006");
  assert.equal(normaPorNumero("Decreto-Lei 911/69")?.sigla, "DEL-911-1969");
  assert.equal(normaPorNumero("Lei 8.078/90")?.sigla, "CDC");
});

test("publicação original da Câmara (formato antigo com <BR> e <CENTER>) vira artigos", async () => {
  const { paragrafosDoTextoAntigo, lerNormaAtualizadaCamara } = await import("../src/legislacao/fontes.js");
  const html = `<div class="texto"><STRONG>O PRESIDENTE DA REPÚBLICA</STRONG><BR>Faço saber que o Congresso Nacional decreta e eu sanciono a seguinte Lei: <BR><BR>
<CENTER>CAPÍTULO I <BR>DISPOSIÇÕES GERAIS<STRONG> </STRONG></CENTER><BR><BR>
<CENTER><B>Seção I </CENTER></B><CENTER><B>Do Objeto </CENTER></B><BR><BR>&nbsp;&nbsp;Art. 1º&nbsp;Pelo contrato de seguro, a seguradora obriga-se. <BR><BR>&nbsp;Art. 2º&nbsp;Somente podem pactuar entidades autorizadas. <BR><BR>&nbsp;Art. 3º&nbsp;Cessão sem anuência. <BR><BR>Brasília, 9 de dezembro de 2024</div>`;
  const ds = lerNormaAtualizadaCamara(paragrafosDoTextoAntigo(html), "https://exemplo");
  assert.deepEqual(ds.map((d) => d.artigo), ["1", "2", "3"]);
  assert.match(ds[1].caminho ?? "", /CAPÍTULO I - DISPOSIÇÕES GERAIS > Seção I - Do Objeto/);
});

test("artigos com letra depois do ordinal (6º-A, 3º-B) são lidos e citados sem virar o artigo sem letra", async () => {
  const { lerNormaAtualizadaCamara } = await import("../src/legislacao/fontes.js");
  const { interpretarCitacaoLegal, normalizarArtigo } = await import("../src/legislacao/indice.js");
  const html = `<p>Art. 6º Os rendimentos do exterior.</p><p>Art. 6º-A. A partir de 2026, dividendos acima de R$ 50 mil.</p>
<p>Art. 6.º-B. Outro.</p><p>Art. 7º Sétimo.</p><p>Art. 54-A. Superendividamento.</p><p>Art. 1.022. Embargos.</p>`;
  const ds = lerNormaAtualizadaCamara(html, "x");
  assert.deepEqual(ds.map((d) => d.artigo), ["6", "6-A", "6-B", "7", "54-A", "1022"]);
  assert.match(ds[0].texto, /exterior/, "o art. 6º não é sobrescrito pelo 6º-A");
  for (const [cit, art] of [["art. 6º-A da Lei 9.250/1995", "6-A"], ["art. 6.º-A da Lei 9.250/1995", "6-A"], ["art. 6o-A da Lei 9.250/95", "6-A"], ["art. 3º-B do CPP", "3-B"], ["art. 54-A do CDC", "54-A"], ["art. 1.022 do CPC", "1022"], ["art. 14 - CDC", "14"], ["art. 5º, X, da CF", "5"]] as const) {
    assert.equal(interpretarCitacaoLegal(cit)?.artigo, art, cit);
  }
  assert.equal(normalizarArtigo("6.º-A"), "6-A");
});
