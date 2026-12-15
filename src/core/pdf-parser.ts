import { extractText, getDocumentProxy } from "unpdf";
import type { DarfCompositionItem, ParsedTaxGuidePdf } from "../types.js";

function parseBrNumber(raw: string): number | null {
  const cleaned = raw.trim().replace(/\./g, "").replace(",", ".");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/**
 * Extracts structured DARF composition rows (e.g., 1099 INSS, 0561 IRRF) from extracted PDF text.
 * Always keeps rawText alongside parsed rows so the skill/agent can double-check any layout variation.
 */
export function parseDarfText(rawText: string): {
  periodoApuracao: string | null;
  dataVencimento: string | null;
  valorTotal: number | null;
  darfComposition: DarfCompositionItem[];
} {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const joined = lines.join("\n");

  // Período de Apuração (e.g., "setembro/2026" or "09/2026")
  const paMatch =
    joined.match(
      /Per[ií]odo de Apura[çc][ãa]o[\s\S]{0,80}?([a-zç]+\/\d{4}|\d{2}\/\d{4})/i,
    ) || joined.match(/\b((?:janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\/\d{4})\b/i);
  const periodoApuracao = paMatch?.[1] ?? null;

  // Data de Vencimento (DD/MM/YYYY)
  const vencMatch =
    joined.match(/Data de Vencimento[\s\S]{0,80}?(\d{2}\/\d{2}\/\d{4})/i) ||
    joined.match(/Pagar(?: este documento)? at[eé]:?\s*(\d{2}\/\d{2}\/\d{4})/i);
  const dataVencimento = vencMatch?.[1] ?? null;

  // Valor Total
  const totalMatch =
    joined.match(/Totais\s+([\d.]+,\d{2})(?:\s+([\d.]+,\d{2}))?/i) ||
    joined.match(/Valor Total do Documento[\s\S]{0,40}?([\d.]+,\d{2})/i);
  const valorTotal = totalMatch ? parseBrNumber(totalMatch[totalMatch.length - 1] || totalMatch[1]) : null;

  // Extract the DARF composition block (works for both multi-line and flattened single-line PDF text)
  const compStart = joined.search(/Composi[çc][ãa]o do Documento de Arrecada[çc][ãa]o/i);
  const compEnd = compStart >= 0 ? joined.indexOf("Totais", compStart) : -1;
  const compBlock =
    compStart >= 0
      ? joined.slice(compStart, compEnd > compStart ? compEnd : undefined)
      : joined;

  const darfComposition: DarfCompositionItem[] = [];
  const itemRe =
    /(?:^|[\s\n])(\d{4})\s+([A-ZÀ-Ú][A-ZÀ-Ú0-9\s\-/.()]{3,}?)\s+((?:[\d.]+,\d{2})(?:\s+[\d.]+,\d{2}){0,3})(?=[\s\n]|$)/g;

  for (const m of compBlock.matchAll(itemRe)) {
    const codigo = m[1];
    const denominacao = m[2].replace(/\s+/g, " ").trim();
    const amounts = (m[3].match(/[\d.]+,\d{2}/g) || [])
      .map(parseBrNumber)
      .filter((n): n is number => n !== null);
    if (amounts.length === 0) continue;

    // Usually: [principal, total] when multa/juros are blank, or [principal, multa, juros, total]
    const principal = amounts[0] ?? null;
    const total = amounts[amounts.length - 1];
    const multa = amounts.length >= 4 ? amounts[1] : null;
    const juros = amounts.length >= 4 ? amounts[2] : null;

    darfComposition.push({
      codigo,
      denominacao,
      principal,
      multa,
      juros,
      total,
    });
  }

  return {
    periodoApuracao,
    dataVencimento,
    valorTotal,
    darfComposition,
  };
}

export async function extractTaxGuidePdf(
  pdfBytes: Uint8Array,
  filename: string,
): Promise<ParsedTaxGuidePdf> {
  const byteLength = pdfBytes.byteLength;
  const pdf = await getDocumentProxy(pdfBytes);
  const { totalPages, text } = await extractText(pdf, { mergePages: true });
  const rawText = Array.isArray(text) ? text.join("\n") : String(text || "");
  const parsed = parseDarfText(rawText);

  return {
    filename,
    byteLength,
    pageCount: totalPages,
    rawText,
    ...parsed,
  };
}
