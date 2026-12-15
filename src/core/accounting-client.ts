import type { AppDatabase } from "../db/database.js";
import type { CompanyInfo, ParsedTaxGuidePdf, SessionSummary } from "../types.js";
import {
  CashListPayloadSchema,
  CashListWrapperSchema,
  ContaBancariaResponseSchema,
  ContasUsuarioListSchema,
  AccountingContractError,
  DadosEmpresaSchema,
  DownloadGuideUrlSchema,
  ExtratoInfoSchema,
  ExtratosListSchema,
  ExtratoTransacoesSchema,
  HistoricoImpostosSchema,
  ProlaboreListSchema,
  validateContract,
} from "./accounting-schemas.js";
import { mergeSetCookieHeaders, serializeCookieHeader } from "./cookie-jar.js";
import { extractTaxGuidePdf } from "./pdf-parser.js";

export { AccountingContractError };

export type FetchLike = typeof globalThis.fetch;

export class SessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionExpiredError";
  }
}

export class AccountingApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "AccountingApiError";
    this.status = status;
  }
}

export function epochMsToDateStr(ts: unknown): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  return new Date(ts).toISOString().slice(0, 10);
}

function extractSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function extractFilenameFromUrl(url: string, fallback: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split("/").pop();
    if (base && base.toLowerCase().endsWith(".pdf")) {
      return decodeURIComponent(base);
    }
  } catch {
    // ignore
  }
  return fallback;
}

export interface CreateOrUpdateCashEntryInput {
  ano: number;
  mes: number;
  dia: number;
  valor: number;
  descricao: string;
  idContaUsuario: number;
  idVinculo?: number | string | null;
  id?: number | null;
}

export class AccountingClient {
  private readonly baseUrl: string;
  private readonly db: AppDatabase;
  private readonly fetchFn: FetchLike;

  constructor(params: { baseUrl: string; db: AppDatabase; fetchFn?: FetchLike }) {
    this.baseUrl = params.baseUrl.replace(/\/+$/, "");
    this.db = params.db;
    this.fetchFn = params.fetchFn ?? globalThis.fetch;
  }

  private async requestJson<T>(
    apiPath: string,
    init?: {
      method?: string;
      body?: string;
      extraHeaders?: Record<string, string>;
      allowTextResponse?: boolean;
    },
  ): Promise<T> {
    const jar = this.db.getCookieJar();
    if (!jar || Object.keys(jar).length === 0) {
      throw new SessionExpiredError(
        "Sessão do portal contábil não configurada. Cole o cookie de login no dashboard (/apps/accounting/).",
      );
    }

    const url = apiPath.startsWith("http") ? apiPath : `${this.baseUrl}${apiPath}`;
    const userAgent =
      this.db.getUserAgent() ||
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const headers: Record<string, string> = {
      Accept: "application/json, text/plain, */*",
      Cookie: serializeCookieHeader(jar),
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/painel-de-controle/`,
      "User-Agent": userAgent,
      ...(init?.extraHeaders ?? {}),
    };

    if (init?.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json;charset=UTF-8";
    }

    const resp = await this.fetchFn(url, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body,
      redirect: "manual",
    });

    // Persist any refreshed Set-Cookie headers immediately
    const setCookies = extractSetCookies(resp.headers);
    if (setCookies.length > 0) {
      const merged = mergeSetCookieHeaders(jar, setCookies);
      if (merged.changed) {
        this.db.updateCookieJarOnly(merged.jar);
      }
    }

    // Detect redirect to login
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location") || "";
      if (location.includes("/login")) {
        const msg =
          "Sessão do portal contábil expirada (redirecionou para /login). Atualize o cookie no dashboard (/apps/accounting/).";
        this.db.recordCheckResult({ status: "expired", error: msg });
        throw new SessionExpiredError(msg);
      }
    }

    if (resp.status === 401 || resp.status === 403) {
      const msg = `Sessão do portal contábil expirada ou não autorizada (HTTP ${resp.status}). Atualize o cookie no dashboard (/apps/accounting/).`;
      this.db.recordCheckResult({ status: "expired", error: msg });
      throw new SessionExpiredError(msg);
    }

    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    const rawText = await resp.text();

    if (contentType.includes("text/html") || rawText.trimStart().startsWith("<!DOCTYPE html")) {
      const msg =
        "Sessão do portal contábil expirada (resposta HTML recebida no lugar de JSON). Atualize o cookie no dashboard (/apps/accounting/).";
      this.db.recordCheckResult({ status: "expired", error: msg });
      throw new SessionExpiredError(msg);
    }

    if (!resp.ok) {
      throw new AccountingApiError(
        `Erro HTTP ${resp.status} em ${apiPath}: ${rawText.slice(0, 300)}`,
        resp.status,
      );
    }

    if (init?.allowTextResponse) {
      if (!rawText.trim()) return { ok: true } as T;
      try {
        return JSON.parse(rawText) as T;
      } catch {
        return { ok: true, raw: rawText } as T;
      }
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      throw new AccountingApiError(
        `Resposta JSON inválida em ${apiPath}: ${rawText.slice(0, 200)}`,
        resp.status,
      );
    }
  }

  async checkSession(isKeepalive = false): Promise<{
    authenticated: boolean;
    summary: SessionSummary;
    rawEmpresa?: unknown;
  }> {
    const jar = this.db.getCookieJar();
    if (!jar || Object.keys(jar).length === 0) {
      return { authenticated: false, summary: this.db.getSessionSummary() };
    }

    try {
      const rawData = await this.requestJson<unknown>("/api/plataforma/dadosempresa/get");
      const data = validateContract("/api/plataforma/dadosempresa/get", DadosEmpresaSchema, rawData);

      const emp = data.empresaAtual;
      const empresa: CompanyInfo = {
        id: emp.id,
        cnpj: emp.cnpj ?? null,
        razaoSocial: emp.razaoSocial ?? null,
        regimeTributario: emp.regimeTributario ?? null,
      };

      this.db.recordCheckResult({
        status: "active",
        empresa,
        error: null,
        isKeepalive,
      });

      return {
        authenticated: true,
        summary: this.db.getSessionSummary(),
        rawEmpresa: data,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao verificar sessão";
      const status = err instanceof SessionExpiredError ? "expired" : "error";
      this.db.recordCheckResult({
        status,
        error: message,
        isKeepalive,
      });
      return {
        authenticated: false,
        summary: this.db.getSessionSummary(),
      };
    }
  }

  async getBankStatements(filter?: { ano?: number; mes?: number }) {
    const [rawContas, rawExtratos] = await Promise.all([
      this.requestJson<unknown>("/api/plataforma/movimentacao-financeira/getContaBancaria"),
      this.requestJson<unknown>("/api/plataforma/movimentacao-financeira/v2/extratos"),
    ]);

    const contasResp = validateContract(
      "/api/plataforma/movimentacao-financeira/getContaBancaria",
      ContaBancariaResponseSchema,
      rawContas,
    );
    const extratos = validateContract(
      "/api/plataforma/movimentacao-financeira/v2/extratos",
      ExtratosListSchema,
      rawExtratos,
    );

    const filtered = extratos.filter((e) => {
      if (filter?.ano !== undefined && e.ano !== filter.ano) return false;
      if (filter?.mes !== undefined && e.mes !== filter.mes) return false;
      return true;
    });

    return {
      contasBancarias: contasResp.contasBancarias ?? [],
      extratos: filtered,
    };
  }

  async getBankStatementTransactions(params: {
    ano: number;
    mes: number;
    idContaBancaria?: number;
  }) {
    let idContaBancaria = params.idContaBancaria;
    let extratoResumo: Record<string, unknown> | null = null;

    const rawExtratos = await this.requestJson<unknown>(
      "/api/plataforma/movimentacao-financeira/v2/extratos",
    );
    const extratos = validateContract(
      "/api/plataforma/movimentacao-financeira/v2/extratos",
      ExtratosListSchema,
      rawExtratos,
    );

    const match = extratos.find(
      (e) =>
        e.ano === params.ano &&
        e.mes === params.mes &&
        (idContaBancaria === undefined || e.idContaBancaria === idContaBancaria),
    );
    if (match) {
      extratoResumo = match;
      if (idContaBancaria === undefined && typeof match.idContaBancaria === "number") {
        idContaBancaria = match.idContaBancaria;
      }
    }

    if (idContaBancaria === undefined) {
      return {
        ano: params.ano,
        mes: params.mes,
        extrato: extratoResumo,
        info: null,
        transacoes: [],
      };
    }

    const rawInfo = await this.requestJson<unknown>(
      `/api/plataforma/movimentacao-financeira/extrato/info?idContaBancaria=${idContaBancaria}&ano=${params.ano}&mes=${params.mes}`,
    );
    const info = validateContract(
      "/api/plataforma/movimentacao-financeira/extrato/info",
      ExtratoInfoSchema,
      rawInfo,
    );

    const totalExpected = info.quantidadeLancamentos;
    const allItems: Array<Record<string, unknown>> = [];

    let pagina = 1;
    const maxPages = 25;
    while (pagina <= maxPages) {
      const rawLote = await this.requestJson<unknown>(
        `/api/plataforma/movimentacao-financeira/lancamento-usuario/paginado?idContaBancaria=${idContaBancaria}&ano=${params.ano}&mes=${params.mes}&registroPorPagina=200&pagina=${pagina}`,
      );
      const lote = validateContract(
        "/api/plataforma/movimentacao-financeira/lancamento-usuario/paginado",
        ExtratoTransacoesSchema,
        rawLote,
      );
      if (lote.length === 0) break;
      for (const item of lote) {
        allItems.push({
          ...item,
          dataIso: epochMsToDateStr(item.data),
        });
      }
      if (lote.length < 200 || (totalExpected > 0 && allItems.length >= totalExpected)) {
        break;
      }
      pagina += 1;
    }

    return {
      ano: params.ano,
      mes: params.mes,
      idContaBancaria,
      extrato: extratoResumo,
      info,
      transacoes: allItems,
    };
  }

  async getCashEntries(params: { ano: number; mes: number; includeCategories?: boolean }) {
    const raw = await this.requestJson<unknown>(
      `/api/plataforma/caixa/listpaginada/${params.ano}/${params.mes}/1000/null`,
    );

    const wrapped = validateContract(
      "/api/plataforma/caixa/listpaginada",
      CashListWrapperSchema,
      raw,
    );

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(wrapped.serializedList);
    } catch {
      throw new AccountingContractError(
        "/api/plataforma/caixa/listpaginada",
        ["serializedList não contém JSON válido"],
        [],
      );
    }

    const parsed = validateContract(
      "/api/plataforma/caixa/listpaginada (serializedList)",
      CashListPayloadSchema,
      parsedRaw,
    );

    const lancamentos = (parsed.lancamentosUsuarioDTOS ?? []).map((item) => ({
      ...item,
      dataIso: epochMsToDateStr(item.data),
    }));

    const vinculos = parsed.categoriasVinculoDTO ?? [];
    const socios = vinculos.filter((c) => c.tipo === "SOCIO");
    const guiasImposto = vinculos.filter((c) => c.tipo === "GUIA_IMPOSTO");
    const contasUsuario = vinculos.filter((c) => c.tipo === "CONTA_USUARIO");

    let categoriasAtivas: Array<Record<string, unknown>> | undefined;
    if (params.includeCategories !== false) {
      const rawCats = await this.requestJson<unknown>(
        `/api/plataforma/movimentacao-financeira/contas-usuario/${params.ano}/${params.mes}?origem=CAIXA`,
      );
      const cats = validateContract(
        "/api/plataforma/movimentacao-financeira/contas-usuario",
        ContasUsuarioListSchema,
        rawCats,
      );
      categoriasAtivas = cats.filter((c) => c.exibir === true && c.situacao === "ATIVO");
    }

    return {
      ano: params.ano,
      mes: params.mes,
      lancamentos,
      socios,
      guiasImposto,
      contasUsuario,
      ...(categoriasAtivas !== undefined ? { categoriasAtivas } : {}),
    };
  }

  async getProlabore(params: { ano: number; mes: number; includeMovements?: boolean }) {
    const rawList = await this.requestJson<unknown>(
      `/api/plataforma/prolabore/list?anoCompetencia=${params.ano}&mesCompetencia=${params.mes}`,
    );

    const items = validateContract("/api/plataforma/prolabore/list", ProlaboreListSchema, rawList);

    if (!params.includeMovements || items.length === 0) {
      return {
        anoCompetencia: params.ano,
        mesCompetencia: params.mes,
        folhas: items,
      };
    }

    const folhasComMovimentos = await Promise.all(
      items.map(async (folha) => {
        try {
          const movimentos = await this.requestJson<unknown>(
            "/api/fopag/folha/listarMovimentosFolha",
            {
              method: "POST",
              body: String(folha.id),
              extraHeaders: {
                "Content-Type": "application/json;charset=UTF-8",
                "x-origin": "/sistema/#/prolabore",
              },
            },
          );
          return { ...folha, movimentos };
        } catch (err) {
          return {
            ...folha,
            movimentosError: err instanceof Error ? err.message : "Erro ao buscar movimentos da folha",
          };
        }
      }),
    );

    return {
      anoCompetencia: params.ano,
      mesCompetencia: params.mes,
      folhas: folhasComMovimentos,
    };
  }

  async getTaxGuides(params: { ano: number; mes: number; idGuia?: number }) {
    const rawHistorico = await this.requestJson<unknown>(
      `/api/plataforma/impostos/v5/historico-impostos/guias?mes=${params.mes}&ano=${params.ano}`,
    );
    const historico = validateContract(
      "/api/plataforma/impostos/v5/historico-impostos/guias",
      HistoricoImpostosSchema,
      rawHistorico,
    );

    let detalheGuia: unknown = undefined;
    if (params.idGuia !== undefined) {
      detalheGuia = await this.requestJson<unknown>(
        `/api/plataforma/impostos/v5/impostos-a-pagar/guia/${params.idGuia}`,
      );
    }

    return {
      anoPagamento: params.ano,
      mesPagamento: params.mes,
      impostos: historico.impostos ?? [],
      ...(detalheGuia !== undefined ? { detalheGuia } : {}),
    };
  }

  async readTaxGuidePdf(params: {
    idGuia?: number;
    idParcela?: number;
  }): Promise<ParsedTaxGuidePdf> {
    if (params.idGuia === undefined && params.idParcela === undefined) {
      throw new Error("Informe id_guia ou id_parcela.");
    }

    const endpoint =
      params.idParcela !== undefined
        ? `/api/plataforma/impostos/v3/impostos-a-pagar/parcela/${params.idParcela}/baixar-parcela`
        : `/api/plataforma/impostos/v3/impostos-a-pagar/guia/${params.idGuia}/baixar-guia`;

    const rawUrl = await this.requestJson<unknown>(endpoint);
    const { url } = validateContract(endpoint, DownloadGuideUrlSchema, rawUrl);

    const pdfResp = await this.fetchFn(url, { method: "GET" });
    if (!pdfResp.ok) {
      throw new AccountingApiError(
        `Falha ao baixar PDF da guia (HTTP ${pdfResp.status}).`,
        pdfResp.status,
      );
    }

    const buf = new Uint8Array(await pdfResp.arrayBuffer());
    const fallbackName = `guia-${params.idParcela ?? params.idGuia}.pdf`;
    const filename = extractFilenameFromUrl(url, fallbackName);
    return extractTaxGuidePdf(buf, filename);
  }

  async createOrUpdateCashEntry(input: CreateOrUpdateCashEntryInput) {
    // Use 12:00:00Z (noon UTC) so the calendar date stays exact in both UTC and Brazil timezones (UTC-2..UTC-5)
    const isoDate = new Date(Date.UTC(input.ano, input.mes - 1, input.dia, 12, 0, 0)).toISOString();

    const payload = {
      ano: String(input.ano),
      mes: Number(input.mes),
      lancamentoUsuario: {
        data: isoDate,
        descricao: input.descricao,
        id: input.id ?? null,
        idContaUsuario: Number(input.idContaUsuario),
        idVinculo: input.idVinculo ?? null,
        valor: Number(input.valor),
      },
    };

    const response = await this.requestJson<unknown>(
      "/api/plataforma/caixa/lancamentousuario/novo/",
      {
        method: "POST",
        body: JSON.stringify(payload),
        allowTextResponse: true,
      },
    );

    return {
      ok: true,
      sent: payload,
      response,
    };
  }

  async deleteCashEntry(params: { ano: number; mes: number; idLancamento: number }) {
    const response = await this.requestJson<unknown>(
      `/api/plataforma/caixa/lancamentousuario/remover/${params.ano}/${params.mes}/${params.idLancamento}`,
      {
        method: "DELETE",
        allowTextResponse: true,
      },
    );

    return {
      ok: true,
      deleted: params,
      response,
    };
  }
}
