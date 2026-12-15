import { z } from "zod";

export class AccountingContractError extends Error {
  readonly endpoint: string;
  readonly issues: string[];

  constructor(endpoint: string, issues: string[], receivedKeys: string[]) {
    const keysHint =
      receivedKeys.length > 0 ? ` | chaves recebidas: [${receivedKeys.join(", ")}]` : "";
    super(
      `CONTRACT DRIFT na API do portal contábil em ${endpoint}: ${issues.join("; ")}${keysHint}. O portal pode ter alterado o formato deste endpoint — atualize o br-accounting-mcp.`,
    );
    this.name = "AccountingContractError";
    this.endpoint = endpoint;
    this.issues = issues;
  }
}

function summarizeReceivedKeys(data: unknown): string[] {
  if (Array.isArray(data)) {
    const first = data[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      return Object.keys(first as Record<string, unknown>).slice(0, 20);
    }
    return [`Array(len=${data.length})`];
  }
  if (data && typeof data === "object") {
    return Object.keys(data as Record<string, unknown>).slice(0, 20);
  }
  return [typeof data];
}

export function validateContract<T extends z.ZodTypeAny>(
  endpoint: string,
  schema: T,
  data: unknown,
): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 6).map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join(".") : "(raiz)";
      return `${pathStr}: ${issue.message}`;
    });
    throw new AccountingContractError(endpoint, issues, summarizeReceivedKeys(data));
  }
  return result.data;
}

export const DadosEmpresaSchema = z
  .object({
    empresaAtual: z
      .object({
        id: z.number(),
        cnpj: z.string().nullable().optional(),
        razaoSocial: z.string().nullable().optional(),
        regimeTributario: z.string().nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const ContaBancariaResponseSchema = z
  .object({
    contasBancarias: z.array(z.object({ id: z.number() }).passthrough()).nullable(),
  })
  .passthrough();

export const ExtratosListSchema = z.array(
  z
    .object({
      ano: z.number(),
      mes: z.number(),
      idContaBancaria: z.number().nullable().optional(),
      situacao: z.string(),
    })
    .passthrough(),
);

export const ExtratoInfoSchema = z
  .object({
    quantidadeLancamentos: z.number(),
    socios: z.array(z.object({}).passthrough()).nullable().optional(),
  })
  .passthrough();

export const ExtratoTransacoesSchema = z.array(
  z
    .object({
      idLancamentoUsuario: z.number().optional(),
      data: z.number(),
      descricao: z.string().nullable(),
      valor: z.number(),
    })
    .passthrough(),
);

export const CashListWrapperSchema = z
  .object({
    serializedList: z.string(),
  })
  .passthrough();

export const CashListPayloadSchema = z
  .object({
    lancamentosUsuarioDTOS: z
      .array(
        z
          .object({
            id: z.number(),
            data: z.number(),
            descricao: z.string().nullable(),
            valor: z.number(),
            confirmadoViaSistema: z.boolean().optional(),
          })
          .passthrough(),
      )
      .nullable(),
    categoriasVinculoDTO: z
      .array(z.object({ tipo: z.string() }).passthrough())
      .nullable()
      .optional(),
  })
  .passthrough();

export const ContasUsuarioListSchema = z.array(
  z
    .object({
      id: z.number(),
      descricao: z.string(),
      situacao: z.string(),
      exibir: z.boolean(),
    })
    .passthrough(),
);

export const ProlaboreListSchema = z.array(
  z
    .object({
      id: z.number(),
      salarioBase: z.number().nullable().optional(),
      totalProventos: z.number().nullable().optional(),
      totalDescontos: z.number().nullable().optional(),
    })
    .passthrough(),
);

export const HistoricoImpostosSchema = z
  .object({
    impostos: z
      .array(
        z
          .object({
            id: z.number().nullable().optional(),
            valor: z.number().nullable().optional(),
          })
          .passthrough(),
      )
      .nullable(),
  })
  .passthrough();

export const DownloadGuideUrlSchema = z
  .object({
    url: z.string().url(),
  })
  .passthrough();
