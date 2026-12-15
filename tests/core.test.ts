import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import type { FetchLike } from "../src/core/accounting-client.js";
import {
  mergeSetCookieHeaders,
  parseCookieInput,
  serializeCookieHeader,
} from "../src/core/cookie-jar.js";
import { decryptSecret, encryptSecret, resolveEncryptionKey } from "../src/core/crypto.js";
import { parseDarfText } from "../src/core/pdf-parser.js";

function makeTestConfig(overrides?: Partial<AppConfig>): AppConfig {
  return {
    port: 0,
    databasePath: ":memory:",
    encryptionKey: "test-encryption-key-only",
    internalApiToken: "test-internal-token",
    dashboardPassword: "",
    portalBaseUrl: "https://app.accounting.example.com",
    keepaliveIntervalMinutes: 0,
    readOnly: false,
    version: "0.1.0",
    ...overrides,
  };
}

function jsonResp(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ "content-type": "application/json", ...(extraHeaders ?? {}) });
  return new Response(JSON.stringify(body), { status, headers });
}

describe("crypto", () => {
  it("encrypts and decrypts secrets and detects tampering", () => {
    const key = resolveEncryptionKey("super-secret-passphrase", ":memory:");
    const ciphertext = encryptSecret("JSESSIONID=abc123; token=xyz", key);
    assert.ok(ciphertext.startsWith("v1:"));
    assert.equal(decryptSecret(ciphertext, key), "JSESSIONID=abc123; token=xyz");

    const tampered = ciphertext.slice(0, -2) + (ciphertext.endsWith("00") ? "ff" : "00");
    assert.throws(() => decryptSecret(tampered, key));
  });
});

describe("cookie-jar", () => {
  it("parses raw cookie string, Cookie: prefix, cURL command, and JSON array", () => {
    const raw = parseCookieInput("JSESSIONID=abc123; session_id=xyz");
    assert.deepEqual(raw, { JSESSIONID: "abc123", session_id: "xyz" });

    const prefixed = parseCookieInput("Cookie: JSESSIONID=def456; foo=bar");
    assert.deepEqual(prefixed, { JSESSIONID: "def456", foo: "bar" });

    const fromCurl = parseCookieInput(
      `curl 'https://app.accounting.example.com/api/plataforma/dadosempresa/get' -H 'accept: application/json' -b 'JSESSIONID=curl123; _cf=ok'`,
    );
    assert.deepEqual(fromCurl, { JSESSIONID: "curl123", _cf: "ok" });

    const fromJson = parseCookieInput(
      JSON.stringify([
        { name: "JSESSIONID", value: "json123", domain: ".accounting.example.com" },
        { name: "other_site", value: "skip", domain: ".google.com" },
      ]),
      "app.accounting.example.com",
    );
    assert.deepEqual(fromJson, { JSESSIONID: "json123" });
    assert.equal(serializeCookieHeader(fromJson), "JSESSIONID=json123");
  });

  it("merges Set-Cookie updates and removes expired cookies", () => {
    const existing = { JSESSIONID: "old", keep: "1", dropme: "bye" };
    const merged = mergeSetCookieHeaders(existing, [
      "JSESSIONID=newval; Path=/; HttpOnly; Secure",
      "dropme=; Path=/; Max-Age=0",
      "added=yes; Path=/",
    ]);
    assert.equal(merged.changed, true);
    assert.deepEqual(merged.jar, { JSESSIONID: "newval", keep: "1", added: "yes" });
  });
});

describe("pdf-parser", () => {
  it("parses DARF Unificado composition rows (1099 INSS + 0561 IRRF)", () => {
    const sampleText = `
      Documento de Arrecadação de Receitas Federais
      Período de Apuração: setembro/2026
      Data de Vencimento: 20/10/2026
      Composição do Documento de Arrecadação
      1099 CP DESCONTADA SEGURADO - CONTRIB INDIVIDUAL 550,00 550,00
      0561 IRRF - RENDIMENTO DO TRABALHO ASSALARIADO 150,00 150,00
      Totais 700,00 700,00
    `;
    const parsed = parseDarfText(sampleText);
    assert.equal(parsed.periodoApuracao, "setembro/2026");
    assert.equal(parsed.dataVencimento, "20/10/2026");
    assert.equal(parsed.valorTotal, 700.0);
    assert.equal(parsed.darfComposition.length, 2);
    assert.equal(parsed.darfComposition[0].codigo, "1099");
    assert.equal(parsed.darfComposition[0].total, 550.0);
    assert.equal(parsed.darfComposition[1].codigo, "0561");
    assert.equal(parsed.darfComposition[1].total, 150.0);

    // Also verify single-line flattened text as returned by unpdf mergePages: true
    const flattened =
      "Documento de Arrecadação de Receitas Federais Período de Apuração setembro/2026 Data de Vencimento 20/10/2026 Composição do Documento de Arrecadação 1099 CP DESCONTADA SEGURADO - CONTRIB INDIVIDUAL 550,00 550,00 01 CP SEGURADOS - CONTRIBUINTES INDIVIDUAIS - 11% PA:09/2026 Vencimento:20/10/2026 0561 IRRF - RENDIMENTO DO TRABALHO ASSALARIADO 150,00 150,00 07 IRRF - RD TRB ASSAL PA:09/2026 Vencimento:20/10/2026 Totais 700,00 700,00";
    const parsedFlat = parseDarfText(flattened);
    assert.equal(parsedFlat.valorTotal, 700.0);
    assert.equal(parsedFlat.darfComposition.length, 2);
    assert.equal(parsedFlat.darfComposition[0].codigo, "1099");
    assert.equal(parsedFlat.darfComposition[0].total, 550.0);
    assert.equal(parsedFlat.darfComposition[1].codigo, "0561");
    assert.equal(parsedFlat.darfComposition[1].total, 150.0);
  });
});

describe("HTTP contract & accounting tools", () => {
  async function startTestServer(fetchFn: FetchLike, configOverrides?: Partial<AppConfig>) {
    const created = createApp(makeTestConfig(configOverrides), { fetchFn });
    const server = await new Promise<ReturnType<typeof created.app.listen>>((resolve) => {
      const s = created.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    return {
      base,
      ...created,
      close: async () => {
        created.keepalive.stop();
        await new Promise<void>((r) => server.close(() => r()));
        created.db.close();
      },
    };
  }

  it("enforces Dino Service Contract v1 health, manifest auth, dashboard cookie flow, and tools", async () => {
    const capturedRequests: Array<{
      url: string;
      method: string;
      cookie: string | null;
      userAgent: string | null;
      body?: string;
    }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      capturedRequests.push({
        url,
        method,
        cookie: headers.get("cookie"),
        userAgent: headers.get("user-agent"),
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.endsWith("/api/plataforma/dadosempresa/get")) {
        return jsonResp(
          {
            empresaAtual: {
              id: 12345,
              cnpj: "00.000.000/0001-91",
              razaoSocial: "CONSULTORIA TESTE LTDA",
              regimeTributario: "SIMPLES_NACIONAL",
            },
          },
          200,
          { "set-cookie": "JSESSIONID=refreshed-cookie; Path=/; HttpOnly" },
        );
      }

      if (url.endsWith("/api/plataforma/movimentacao-financeira/v2/extratos")) {
        return jsonResp([
          { ano: 2026, mes: 10, idContaBancaria: 99, situacao: "IMPORTADO", banco: "Banco Demo" },
        ]);
      }

      if (url.includes("/api/plataforma/movimentacao-financeira/extrato/info")) {
        return jsonResp({ quantidadeLancamentos: 1, socios: [{ id: 777, nome: "SOCIO TESTE" }] });
      }

      if (url.includes("/api/plataforma/movimentacao-financeira/lancamento-usuario/paginado")) {
        return jsonResp([
          { idLancamentoUsuario: 111, data: 1792497600000, descricao: "Boleto pago Simples Nacional", valor: -1500 },
        ]);
      }

      if (url.includes("/api/plataforma/caixa/listpaginada/")) {
        return jsonResp({
          serializedList: JSON.stringify({
            lancamentosUsuarioDTOS: [
              { id: 5001, data: 1792497600000, descricao: "INSS", valor: -550, confirmadoViaSistema: false },
            ],
            categoriasVinculoDTO: [
              { id: 777, descricao: "SOCIO TESTE", tipo: "SOCIO" },
              { id: 888, descricao: "Imposto DARF Unificada 9/2026", tipo: "GUIA_IMPOSTO" },
            ],
          }),
        });
      }

      if (url.includes("/api/plataforma/movimentacao-financeira/contas-usuario/")) {
        return jsonResp([
          { id: 1000000000000003, descricao: "Impostos - Simples Nacional (DAS)", situacao: "ATIVO", exibir: true },
        ]);
      }

      if (url.includes("/api/plataforma/prolabore/list")) {
        return jsonResp([{ id: 9001, salarioBase: 5000, totalProventos: 5000, totalDescontos: 700 }]);
      }

      if (url.includes("/api/fopag/folha/listarMovimentosFolha")) {
        return jsonResp([{ codigo: "INSS", valor: 550 }]);
      }

      if (url.includes("/api/plataforma/impostos/v5/historico-impostos/guias")) {
        return jsonResp({ impostos: [{ id: 3001, valor: 700, nome: { label: "DARF Unificado" } }] });
      }

      if (url.endsWith("/api/plataforma/caixa/lancamentousuario/novo/")) {
        return jsonResp({ id: 9999, ok: true });
      }

      if (url.includes("/api/plataforma/caixa/lancamentousuario/remover/2026/10/9999")) {
        return new Response("OK", { status: 200 });
      }

      return jsonResp({ error: "unexpected url " + url }, 404);
    };

    const srv = await startTestServer(mockFetch);
    try {
      // 1. Healthcheck
      const health = await fetch(`${srv.base}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok", version: "0.1.0" });

      // 2. Manifest rejects missing token
      const unauth = await fetch(`${srv.base}/internal/manifest`);
      assert.equal(unauth.status, 401);

      // 3. Manifest succeeds with valid token
      const manifestResp = await fetch(`${srv.base}/internal/manifest`, {
        headers: { "X-Internal-Token": "test-internal-token" },
      });
      assert.equal(manifestResp.status, 200);
      const manifest = (await manifestResp.json()) as { id: string; tools: Array<{ name: string }> };
      assert.equal(manifest.id, "accounting");
      assert.ok(manifest.tools.some((t) => t.name === "get_playbook"));
      assert.ok(manifest.tools.some((t) => t.name === "get_month_snapshot"));
      assert.ok(manifest.tools.some((t) => t.name === "create_or_update_cash_entry"));

      // 3b. Playbook tool returns versioned skill markdown without YAML frontmatter
      const playbookResp = await fetch(`${srv.base}/internal/tools/get_playbook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": "test-internal-token",
        },
        body: JSON.stringify({ args: {} }),
      });
      assert.equal(playbookResp.status, 200);
      const playbookData = (await playbookResp.json()) as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(playbookData.isError, false);
      assert.equal(playbookData.content[0].text.startsWith("---"), false);
      assert.match(playbookData.content[0].text, /DARF Unificado/);
      assert.match(playbookData.content[0].text, /1000000000000001/);

      // 4. Save login cookie via dashboard API (with explicit Firefox User-Agent)
      const firefoxUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:161.0) Gecko/20100101 Firefox/161.0";
      const saveResp = await fetch(`${srv.base}/api/session/cookie`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookie: "JSESSIONID=initial-cookie; _sess=1", userAgent: firefoxUa }),
      });
      assert.equal(saveResp.status, 200);
      const saveBody = (await saveResp.json()) as {
        authenticated: boolean;
        session: { status: string; userAgent: string; empresa: { razaoSocial: string }; cookieNames: string[] };
      };
      assert.equal(saveBody.authenticated, true);
      assert.equal(saveBody.session.status, "active");
      assert.equal(saveBody.session.userAgent, firefoxUa);
      assert.equal(saveBody.session.empresa.razaoSocial, "CONSULTORIA TESTE LTDA");
      // Secret value must NEVER be exposed back
      assert.equal(JSON.stringify(saveBody).includes("initial-cookie"), false);
      assert.equal(JSON.stringify(saveBody).includes("refreshed-cookie"), false);

      // 5. Call get_month_snapshot and verify Set-Cookie refresh was persisted
      const snapResp = await fetch(`${srv.base}/internal/tools/get_month_snapshot`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": "test-internal-token",
        },
        body: JSON.stringify({ args: { ano: 2026, mes: 10 } }),
      });
      assert.equal(snapResp.status, 200);
      const snapBody = (await snapResp.json()) as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(snapBody.isError, false);
      const snapData = JSON.parse(snapBody.content[0].text) as {
        extrato: { transacoes: Array<{ dataIso: string; valor: number }> };
        caixaAtual: { lancamentos: unknown[]; categoriasAtivas: unknown[] };
      };
      assert.equal(snapData.extrato.transacoes.length, 1);
      assert.equal(snapData.extrato.transacoes[0].valor, -1500);
      assert.equal(snapData.caixaAtual.lancamentos.length, 1);
      assert.equal(snapData.caixaAtual.categoriasAtivas.length, 1);

      // Verify refreshed cookie and stored Firefox User-Agent were used on subsequent calls
      const extratoReq = capturedRequests.find((r) => r.url.includes("/v2/extratos"));
      assert.ok(extratoReq?.cookie?.includes("JSESSIONID=refreshed-cookie"));
      assert.equal(extratoReq?.userAgent, firefoxUa);

      // 6. Create cash entry via tool
      const createResp = await fetch(`${srv.base}/internal/tools/create_or_update_cash_entry`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": "test-internal-token",
        },
        body: JSON.stringify({
          args: {
            ano: 2026,
            mes: 10,
            dia: 20,
            valor: -1500,
            descricao: "Simples Nacional (DAS) competência setembro",
            id_conta_usuario: 1000000000000003,
            id_vinculo: null,
          },
        }),
      });
      assert.equal(createResp.status, 200);
      const createData = (await createResp.json()) as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(createData.isError, false);
      const postReq = capturedRequests.find((r) => r.url.endsWith("/lancamentousuario/novo/"));
      assert.ok(postReq?.body);
      const sentJson = JSON.parse(postReq.body);
      assert.equal(sentJson.ano, "2026");
      assert.equal(sentJson.mes, 10);
      assert.equal(sentJson.lancamentoUsuario.valor, -1500);
      assert.equal(sentJson.lancamentoUsuario.data, "2026-10-20T12:00:00.000Z");

      // 7. Delete cash entry via tool
      const delResp = await fetch(`${srv.base}/internal/tools/delete_cash_entry`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": "test-internal-token",
        },
        body: JSON.stringify({ args: { ano: 2026, mes: 10, id_lancamento: 9999 } }),
      });
      assert.equal(delResp.status, 200);
      const delData = (await delResp.json()) as { isError: boolean };
      assert.equal(delData.isError, false);
    } finally {
      await srv.close();
    }
  });

  it("marks session as expired when portal returns 401 or HTML login page", async () => {
    const expiredFetch: FetchLike = async () =>
      new Response("<!DOCTYPE html><html>Login</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });

    const srv = await startTestServer(expiredFetch);
    try {
      const saveResp = await fetch(`${srv.base}/api/session/cookie`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookie: "JSESSIONID=dead" }),
      });
      const saveData = (await saveResp.json()) as { authenticated: boolean; session: { status: string } };
      assert.equal(saveData.authenticated, false);
      assert.equal(saveData.session.status, "expired");
    } finally {
      await srv.close();
    }
  });

  it("blocks write tools when READ_ONLY=true", async () => {
    const noopFetch: FetchLike = async () => jsonResp({});
    const srv = await startTestServer(noopFetch, { readOnly: true });
    try {
      const manifestResp = await fetch(`${srv.base}/internal/manifest`, {
        headers: { "X-Internal-Token": "test-internal-token" },
      });
      const manifest = (await manifestResp.json()) as { readOnly: boolean; tools: Array<{ name: string }> };
      assert.equal(manifest.readOnly, true);
      assert.equal(
        manifest.tools.some((t) => t.name === "create_or_update_cash_entry"),
        false,
      );

      const writeResp = await fetch(`${srv.base}/internal/tools/delete_cash_entry`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": "test-internal-token",
        },
        body: JSON.stringify({ args: { ano: 2026, mes: 10, id_lancamento: 1 } }),
      });
      assert.equal(writeResp.status, 403);
    } finally {
      await srv.close();
    }
  });

  it("fails loudly with explicit CONTRACT DRIFT error when portal changes response schema", async () => {
    const driftedFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/plataforma/dadosempresa/get")) {
        return jsonResp({ empresaAtual: { id: 1, razaoSocial: "OK" } });
      }
      if (url.includes("/api/plataforma/caixa/listpaginada/")) {
        // Simulate upstream renaming lancamentosUsuarioDTOS -> items
        return jsonResp({
          serializedList: JSON.stringify({
            items: [{ id: 1, valor: -100 }],
            categoriasVinculoDTO: [],
          }),
        });
      }
      return jsonResp({});
    };

    const srv = await startTestServer(driftedFetch);
    try {
      await fetch(`${srv.base}/api/session/cookie`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookie: "oauth-token=abc", skipValidation: true }),
      });

      const resp = await fetch(`${srv.base}/internal/tools/get_cash_entries`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": "test-internal-token",
        },
        body: JSON.stringify({ args: { ano: 2026, mes: 11, include_categories: false } }),
      });
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(body.isError, true);
      assert.match(body.content[0].text, /CONTRACT DRIFT/i);
      assert.match(body.content[0].text, /lancamentosUsuarioDTOS/);
      assert.match(body.content[0].text, /chaves recebidas: \[items/);
    } finally {
      await srv.close();
    }
  });
});
