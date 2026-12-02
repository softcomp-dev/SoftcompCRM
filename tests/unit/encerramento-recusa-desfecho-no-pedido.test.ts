import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/types";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import { encerraDemanda } from "@/lib/leads/encerramento";

vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

/**
 * 9263 — no funil Pedidos não se ganha nem se perde: todo pedido já foi ganho
 * na cotação. `encerraDemanda` é o fecho compartilhado (botão, /win, /lose,
 * MCP, automação, proposta), então a recusa mora nele, com frase própria —
 * sem ela o caminho seguiria até "Pipeline não tem stage de fechamento".
 */

/** Dublê mínimo: cada tabela devolve a linha dada em `maybeSingle`, e registra quem foi lida. */
function dubleDoBanco(linhas: Record<string, unknown>) {
  const lidas: string[] = [];
  const supabase = {
    from(tabela: string) {
      lidas.push(tabela);
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => ({ data: linhas[tabela] ?? null, error: null }),
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { supabase, lidas };
}

const ctx = {
  organization_id: "org-1",
  requestId: "req-1",
  actor: { type: "user", id: "u-1" },
} as unknown as HandlerCtx;
const lead = {
  id: "l-1",
  organization_id: "org-1",
  pipeline_id: "p-pedidos",
  status: "open",
  value_cents: 100,
};

describe("encerraDemanda no funil Pedidos", () => {
  for (const [rotulo, input] of [
    ["ganho", { leadId: "l-1", desfecho: "won" as const }],
    [
      "ganho parcial",
      {
        leadId: "l-1",
        desfecho: "won" as const,
        parcial: { value_cents: 50, reason: "faltou item" },
      },
    ],
    ["perda", { leadId: "l-1", desfecho: "lost" as const, motivo: "price" }],
  ] as const) {
    it(`recusa ${rotulo} com 422 order_has_no_outcome, antes de procurar etapa`, async () => {
      const { supabase, lidas } = dubleDoBanco({
        crm_leads: lead,
        crm_pipelines: { system_kind: "pedidos" },
      });
      const erro = await encerraDemanda(supabase, ctx, input).catch((e: unknown) => e);
      expect(erro).toBeInstanceOf(ApiError);
      expect((erro as ApiError).status).toBe(422);
      expect((erro as ApiError).code).toBe("order_has_no_outcome");
      expect(lidas).not.toContain("crm_stages");
    });
  }

  it("na Cotação o fecho segue adiante (vai procurar a etapa de ganho)", async () => {
    const { supabase, lidas } = dubleDoBanco({
      crm_leads: { ...lead, pipeline_id: "p-cotacao" },
      crm_pipelines: { system_kind: "cotacao" },
    });
    await encerraDemanda(supabase, ctx, { leadId: "l-1", desfecho: "won" }).catch(() => undefined);
    expect(lidas).toContain("crm_stages");
  });
});
