import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { AccountingClient } from "../core/accounting-client.js";
import { timingSafeEqualStr } from "../core/crypto.js";
import type { AppDatabase } from "../db/database.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadPlaybookMarkdown(): string {
  const candidates = [
    path.resolve(__dirname, "../../skill/SKILL.md"),
    path.resolve(__dirname, "../../../skill/SKILL.md"),
    path.resolve(process.cwd(), "skill/SKILL.md"),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      // Strip optional YAML frontmatter so any AI client (Gemini/Claude/ChatGPT) gets clean Markdown
      return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
    }
  }
  throw new Error("Arquivo de playbook skill/SKILL.md não encontrado no servidor.");
}

export interface InternalToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const READ_TOOLS: InternalToolDefinition[] = [
  {
    name: "get_playbook",
    description:
      "OBRIGATÓRIO ANTES DE CONCILIAR OU LANÇAR NO CAIXA: retorna o playbook oficial e versionado com todas as regras contábeis do portal contábil (fonte de verdade, totais por categoria, pró-labore oficial vs. lucros, decomposição do DARF Unificado 1099/0561, mapa de IDs de categorias/vínculos e obrigatoriedade de confirmação antes de criar ou excluir). Chame sempre antes de qualquer conciliação ou escrita.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "session_status",
    description:
      "Verifica o status da sessão autenticada no portal contábil (cookie configurado, keepalive e empresa atual). Chame antes de operar para confirmar que o cookie não expirou.",
    inputSchema: {
      type: "object",
      properties: {
        live_check: {
          type: "boolean",
          description:
            "Se true (padrão), valida ao vivo contra /api/plataforma/dadosempresa/get. Se false, retorna apenas o último estado salvo.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_month_snapshot",
    description:
      "Coleta em lote (paralelo) os dados brutos do portal contábil para um mês: extrato bancário do mês M, Lançamentos Caixa de M-1/M/M+1 (com vínculos e categorias ativas), pró-labore oficial de M-1 e M, e guias de impostos com vencimento em M. IMPORTANTE: chame `get_playbook` antes de classificar lançamentos ou propor alterações.",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100, description: "Ano alvo (ex: 2026)" },
        mes: { type: "integer", minimum: 1, maximum: 12, description: "Mês alvo de 1 a 12 (ex: 10)" },
        id_conta_bancaria: {
          type: "integer",
          description: "Opcional: ID da conta bancária caso haja múltiplas contas.",
        },
      },
      required: ["ano", "mes"],
      additionalProperties: false,
    },
  },
  {
    name: "get_bank_statements",
    description:
      "Lista as contas bancárias PJ integradas e o histórico mensal de extratos (ano, mês, situação IMPORTADO/ABERTO).",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100, description: "Filtro opcional de ano" },
        mes: { type: "integer", minimum: 1, maximum: 12, description: "Filtro opcional de mês (1-12)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_bank_statement_transactions",
    description:
      "Lista todas as transações paginadas do extrato bancário PJ de um mês/ano (com dataIso YYYY-MM-DD, descrição, valor e metadados do extrato).",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100 },
        mes: { type: "integer", minimum: 1, maximum: 12 },
        id_conta_bancaria: {
          type: "integer",
          description: "Opcional: resolvido automaticamente quando há um extrato correspondente ao mês.",
        },
      },
      required: ["ano", "mes"],
      additionalProperties: false,
    },
  },
  {
    name: "get_cash_entries",
    description:
      "Lista os lançamentos existentes em Lançamentos Caixa de um mês/ano, junto com vínculos (SOCIO, GUIA_IMPOSTO) e categorias ativas do Caixa.",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100 },
        mes: { type: "integer", minimum: 1, maximum: 12 },
        include_categories: {
          type: "boolean",
          description: "Se true (padrão), inclui categorias ativas retornadas por contas-usuario?origem=CAIXA.",
        },
      },
      required: ["ano", "mes"],
      additionalProperties: false,
    },
  },
  {
    name: "get_prolabore",
    description:
      "Consulta a folha oficial de pró-labore de uma competência (ano/mês) em /api/plataforma/prolabore/list e, opcionalmente, os movimentos discriminados da folha.",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100, description: "Ano de competência" },
        mes: { type: "integer", minimum: 1, maximum: 12, description: "Mês de competência (1-12)" },
        include_movements: {
          type: "boolean",
          description:
            "Se true, consulta também /api/fopag/folha/listarMovimentosFolha para cada folha retornada.",
        },
      },
      required: ["ano", "mes"],
      additionalProperties: false,
    },
  },
  {
    name: "get_tax_guides",
    description:
      "Lista as guias no Histórico de Impostos filtrando pelo mês/ano de vencimento/pagamento. Opcionalmente retorna o detalhe de uma guia específica.",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100, description: "Ano de vencimento/pagamento" },
        mes: { type: "integer", minimum: 1, maximum: 12, description: "Mês de vencimento/pagamento (1-12)" },
        id_guia: { type: "integer", description: "Opcional: ID da guia para consultar detalhes" },
      },
      required: ["ano", "mes"],
      additionalProperties: false,
    },
  },
  {
    name: "read_tax_guide_pdf",
    description:
      "Obtém a URL assinada da guia/parcela, baixa o PDF no servidor e extrai texto completo + composição estruturada do DARF (códigos de receita como 1099/0561 e valores).",
    inputSchema: {
      type: "object",
      properties: {
        id_guia: { type: "integer", description: "ID da guia (de get_tax_guides)" },
        id_parcela: { type: "integer", description: "ID da parcela (caso seja parcelamento)" },
      },
      additionalProperties: false,
    },
  },
];

const WRITE_TOOLS: InternalToolDefinition[] = [
  {
    name: "create_or_update_cash_entry",
    description:
      "Cria (id omitido/null) ou edita (id informado) um lançamento em Lançamentos Caixa via POST /api/plataforma/caixa/lancamentousuario/novo/. Use valor positivo (+) para recebimento e negativo (-) para pagamento. IMPORTANTE: leia `get_playbook` e confirme explicitamente com o usuário antes de executar.",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100 },
        mes: { type: "integer", minimum: 1, maximum: 12 },
        dia: { type: "integer", minimum: 1, maximum: 31 },
        valor: {
          type: "number",
          description: "Valor em reais com sinal: positivo (+) para receita/entrada, negativo (-) para despesa/pagamento.",
        },
        descricao: { type: "string", minLength: 1, maxLength: 500 },
        id_conta_usuario: {
          type: "integer",
          description: "ID numérico da categoria no Caixa (obtido em get_cash_entries -> categoriasAtivas).",
        },
        id_vinculo: {
          type: ["integer", "string", "null"],
          description: "Opcional: ID do sócio (SOCIO), ID da guia (GUIA_IMPOSTO), '0' (SEM GUIA) ou null.",
        },
        id: {
          type: ["integer", "null"],
          description: "Opcional: null/omitido para criar novo lançamento; ID numérico existente para editar.",
        },
      },
      required: ["ano", "mes", "dia", "valor", "descricao", "id_conta_usuario"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_cash_entry",
    description:
      "Exclui permanentemente um lançamento em Lançamentos Caixa via DELETE /api/plataforma/caixa/lancamentousuario/remover/{ano}/{mes}/{id_lancamento}. IMPORTANTE: leia `get_playbook` e confirme explicitamente com o usuário antes de excluir.",
    inputSchema: {
      type: "object",
      properties: {
        ano: { type: "integer", minimum: 2015, maximum: 2100 },
        mes: { type: "integer", minimum: 1, maximum: 12 },
        id_lancamento: { type: "integer", description: "ID do lançamento a excluir" },
      },
      required: ["ano", "mes", "id_lancamento"],
      additionalProperties: false,
    },
  },
];

export function buildAccountingManifest(config: AppConfig) {
  return {
    id: "accounting",
    name: "BR Accounting (API & Caixa)",
    description:
      "Acesso direto às APIs do portal contábil PJ (extratos bancários, Lançamentos Caixa, pró-labore, guias de impostos e leitura de PDFs) com sessão via cookie criptografado e keepalive.",
    version: config.version,
    readOnly: config.readOnly,
    hasDashboard: true,
    tools: config.readOnly ? READ_TOOLS : [...READ_TOOLS, ...WRITE_TOOLS],
  };
}

function shiftMonth(ano: number, mes: number, delta: number): { ano: number; mes: number } {
  const d = new Date(Date.UTC(ano, mes - 1 + delta, 1));
  return { ano: d.getUTCFullYear(), mes: d.getUTCMonth() + 1 };
}

const yearSchema = z.number().int().min(2015).max(2100);
const monthSchema = z.number().int().min(1).max(12);

const sessionStatusSchema = z.object({ live_check: z.boolean().optional() }).strict();
const monthSnapshotSchema = z
  .object({ ano: yearSchema, mes: monthSchema, id_conta_bancaria: z.number().int().optional() })
  .strict();
const bankStatementsSchema = z
  .object({ ano: yearSchema.optional(), mes: monthSchema.optional() })
  .strict();
const bankTransactionsSchema = z
  .object({ ano: yearSchema, mes: monthSchema, id_conta_bancaria: z.number().int().optional() })
  .strict();
const cashEntriesSchema = z
  .object({ ano: yearSchema, mes: monthSchema, include_categories: z.boolean().optional() })
  .strict();
const prolaboreSchema = z
  .object({ ano: yearSchema, mes: monthSchema, include_movements: z.boolean().optional() })
  .strict();
const taxGuidesSchema = z
  .object({ ano: yearSchema, mes: monthSchema, id_guia: z.number().int().optional() })
  .strict();
const readPdfSchema = z
  .object({ id_guia: z.number().int().optional(), id_parcela: z.number().int().optional() })
  .strict()
  .refine((v) => v.id_guia !== undefined || v.id_parcela !== undefined, {
    message: "Informe id_guia ou id_parcela.",
  });
const createCashEntrySchema = z
  .object({
    ano: yearSchema,
    mes: monthSchema,
    dia: z.number().int().min(1).max(31),
    valor: z.number().refine((n) => Number.isFinite(n) && n !== 0, "valor deve ser diferente de zero"),
    descricao: z.string().trim().min(1).max(500),
    id_conta_usuario: z.number().int().positive(),
    id_vinculo: z.union([z.number().int(), z.string(), z.null()]).optional(),
    id: z.union([z.number().int().positive(), z.null()]).optional(),
  })
  .strict();
const deleteCashEntrySchema = z
  .object({ ano: yearSchema, mes: monthSchema, id_lancamento: z.number().int().positive() })
  .strict();

export function createInternalRouter(
  client: AccountingClient,
  db: AppDatabase,
  config: AppConfig,
): Router {
  const router = express.Router();

  // Validate X-Internal-Token in constant time whenever INTERNAL_API_TOKEN is configured
  router.use((req, res, next) => {
    if (!config.internalApiToken) {
      next();
      return;
    }
    const provided = req.header("x-internal-token") || "";
    if (!provided || !timingSafeEqualStr(provided, config.internalApiToken)) {
      res.status(401).json({ error: "Unauthorized: invalid X-Internal-Token" });
      return;
    }
    next();
  });

  router.get("/manifest", (_req, res) => {
    res.json(buildAccountingManifest(config));
  });

  router.post("/tools/:toolName", async (req, res) => {
    const toolName = req.params.toolName;
    const body = (req.body || {}) as { args?: Record<string, unknown> };
    const rawArgs = body.args && typeof body.args === "object" ? body.args : {};

    try {
      let result: unknown;

      switch (toolName) {
        case "get_playbook": {
          const markdown = loadPlaybookMarkdown();
          db.addAuditLog("mcp", toolName, "ok");
          res.json({
            content: [{ type: "text", text: markdown }],
            isError: false,
          });
          return;
        }

        case "session_status": {
          const args = sessionStatusSchema.parse(rawArgs);
          if (args.live_check === false) {
            const summary = db.getSessionSummary();
            result = { authenticated: summary.status === "active", summary };
          } else {
            const checked = await client.checkSession(false);
            result = { authenticated: checked.authenticated, summary: checked.summary };
          }
          break;
        }

        case "get_month_snapshot": {
          const args = monthSnapshotSchema.parse(rawArgs);
          const prev = shiftMonth(args.ano, args.mes, -1);
          const next = shiftMonth(args.ano, args.mes, 1);

          const [
            sessionCheck,
            extrato,
            caixaPrev,
            caixaAtual,
            caixaNext,
            prolaborePrev,
            prolaboreAtual,
            impostosAtual,
          ] = await Promise.all([
            client.checkSession(false),
            client.getBankStatementTransactions({
              ano: args.ano,
              mes: args.mes,
              idContaBancaria: args.id_conta_bancaria,
            }),
            client.getCashEntries({ ano: prev.ano, mes: prev.mes, includeCategories: false }),
            client.getCashEntries({ ano: args.ano, mes: args.mes, includeCategories: true }),
            client.getCashEntries({ ano: next.ano, mes: next.mes, includeCategories: false }),
            client.getProlabore({ ano: prev.ano, mes: prev.mes }),
            client.getProlabore({ ano: args.ano, mes: args.mes }),
            client.getTaxGuides({ ano: args.ano, mes: args.mes }),
          ]);

          result = {
            empresa: sessionCheck.summary.empresa,
            periodoAlvo: { ano: args.ano, mes: args.mes },
            extrato,
            caixaPrev,
            caixaAtual,
            caixaNext,
            prolaborePrev,
            prolaboreAtual,
            impostosAtual,
          };
          break;
        }

        case "get_bank_statements": {
          const args = bankStatementsSchema.parse(rawArgs);
          result = await client.getBankStatements({ ano: args.ano, mes: args.mes });
          break;
        }

        case "get_bank_statement_transactions": {
          const args = bankTransactionsSchema.parse(rawArgs);
          result = await client.getBankStatementTransactions({
            ano: args.ano,
            mes: args.mes,
            idContaBancaria: args.id_conta_bancaria,
          });
          break;
        }

        case "get_cash_entries": {
          const args = cashEntriesSchema.parse(rawArgs);
          result = await client.getCashEntries({
            ano: args.ano,
            mes: args.mes,
            includeCategories: args.include_categories,
          });
          break;
        }

        case "get_prolabore": {
          const args = prolaboreSchema.parse(rawArgs);
          result = await client.getProlabore({
            ano: args.ano,
            mes: args.mes,
            includeMovements: args.include_movements,
          });
          break;
        }

        case "get_tax_guides": {
          const args = taxGuidesSchema.parse(rawArgs);
          result = await client.getTaxGuides({
            ano: args.ano,
            mes: args.mes,
            idGuia: args.id_guia,
          });
          break;
        }

        case "read_tax_guide_pdf": {
          const args = readPdfSchema.parse(rawArgs);
          result = await client.readTaxGuidePdf({
            idGuia: args.id_guia,
            idParcela: args.id_parcela,
          });
          break;
        }

        case "create_or_update_cash_entry": {
          if (config.readOnly) {
            res.status(403).json({
              content: [{ type: "text", text: "Serviço configurado em modo READ_ONLY." }],
              isError: true,
            });
            return;
          }
          const args = createCashEntrySchema.parse(rawArgs);
          result = await client.createOrUpdateCashEntry({
            ano: args.ano,
            mes: args.mes,
            dia: args.dia,
            valor: args.valor,
            descricao: args.descricao,
            idContaUsuario: args.id_conta_usuario,
            idVinculo: args.id_vinculo ?? null,
            id: args.id ?? null,
          });
          break;
        }

        case "delete_cash_entry": {
          if (config.readOnly) {
            res.status(403).json({
              content: [{ type: "text", text: "Serviço configurado em modo READ_ONLY." }],
              isError: true,
            });
            return;
          }
          const args = deleteCashEntrySchema.parse(rawArgs);
          result = await client.deleteCashEntry({
            ano: args.ano,
            mes: args.mes,
            idLancamento: args.id_lancamento,
          });
          break;
        }

        default: {
          res.status(404).json({
            content: [{ type: "text", text: `Tool '${toolName}' não encontrada no serviço accounting.` }],
            isError: true,
          });
          return;
        }
      }

      db.addAuditLog("mcp", toolName, "ok");
      res.json({
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        isError: false,
      });
    } catch (err) {
      const message =
        err instanceof z.ZodError
          ? `Parâmetros inválidos: ${err.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`
          : err instanceof Error
            ? err.message
            : "Erro ao executar tool";
      db.addAuditLog("mcp", toolName, "error", message.slice(0, 240));
      res.status(200).json({
        content: [{ type: "text", text: message }],
        isError: true,
      });
    }
  });

  return router;
}
