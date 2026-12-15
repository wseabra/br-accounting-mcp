export type SessionStatus = "unconfigured" | "active" | "expired" | "error";

export interface CompanyInfo {
  id: number | null;
  cnpj: string | null;
  razaoSocial: string | null;
  regimeTributario: string | null;
}

export interface SessionSummary {
  configured: boolean;
  status: SessionStatus;
  cookieCount: number;
  cookieNames: string[];
  userAgent: string | null;
  empresa: CompanyInfo | null;
  updatedAt: string | null;
  lastCheckedAt: string | null;
  lastKeepaliveAt: string | null;
  lastError: string | null;
}

export interface AuditLogEntry {
  id: number;
  timestamp: string;
  source: "mcp" | "dashboard" | "keepalive";
  action: string;
  status: "ok" | "error";
  detail: string | null;
}

export interface DarfCompositionItem {
  codigo: string;
  denominacao: string;
  principal: number | null;
  multa: number | null;
  juros: number | null;
  total: number;
}

export interface ParsedTaxGuidePdf {
  filename: string;
  byteLength: number;
  pageCount: number;
  rawText: string;
  periodoApuracao: string | null;
  dataVencimento: string | null;
  valorTotal: number | null;
  darfComposition: DarfCompositionItem[];
}
