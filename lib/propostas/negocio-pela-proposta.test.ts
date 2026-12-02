import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/types";

import { desfechoDaProposta, fecharNegocioPelaProposta } from "./negocio-pela-proposta";
import type { StatusDoItemDaProposta } from "./tipos";

const encerraDemanda = vi.hoisted(() => vi.fn());
const emitLeadActivity = vi.hoisted(() => vi.fn());
vi.mock("@/lib/leads/encerramento", () => ({ encerraDemanda }));
vi.mock("@/lib/leads/activity-emitter", () => ({ emitLeadActivity }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const item = (descricao: string, status: StatusDoItemDaProposta, preco: number) => ({
  descricao,
  status,
  quantidade: 1,
  preco_unitario_cents: preco,
  desconto_cents: 0,
});

describe("desfechoDaProposta — a regra", () => {
  it("recusada → perdido", () => {
    expect(desfechoDaProposta("recusada", [], 1000)).toEqual({ desfecho: "lost" });
  });

  it("aceita com todos os itens aceitos → ganho inteiro", () => {
    expect(
      desfechoDaProposta("aceita", [item("A", "aceito", 500), item("B", "aceito", 500)], 1000),
    ).toEqual({
      desfecho: "won",
      parcial: null,
    });
  });

  it("aceita com item recusado → ganho parcial com o vendido e os itens recusados no motivo", () => {
    const r = desfechoDaProposta(
      "aceita",
      [item("Mesa", "aceito", 700), item("Cadeira", "recusado", 300)],
      1000,
    );
    expect(r).toEqual({
      desfecho: "won",
      parcial: { value_cents: 700, reason: "Proposta aceita em parte — itens recusados: Cadeira" },
    });
  });

  it("sem valor previsto maior que o vendido não há parcial — o ganho é inteiro", () => {
    const itens = [item("Mesa", "aceito", 700), item("Cadeira", "recusado", 300)];
    expect(desfechoDaProposta("aceita", itens, null)).toEqual({ desfecho: "won", parcial: null });
    expect(desfechoDaProposta("aceita", itens, 700)).toEqual({ desfecho: "won", parcial: null });
  });
});

/** Dublê: cada tabela devolve a linha (ou a lista) dada; `then` responde às listas. */
function dubleDoBanco(linhas: Record<string, unknown>): SupabaseClient {
  return {
    from(tabela: string) {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: linhas[tabela] ?? null, error: null }),
        then: (ok: (r: { data: unknown; error: null }) => unknown) =>
          ok({ data: linhas[tabela] ?? [], error: null }),
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

const base = {
  organizationId: "org-1",
  actor: { type: "user" as const, id: "u-1" },
  requestId: "req-1",
  propostaId: "prop-1",
  leadId: "lead-1",
  contactId: "c-1",
};

beforeEach(() => {
  encerraDemanda.mockReset();
  encerraDemanda.mockResolvedValue({ lead: {}, jaEstava: false });
  emitLeadActivity.mockReset();
  emitLeadActivity.mockResolvedValue(undefined);
});

describe("fecharNegocioPelaProposta — o fecho", () => {
  const aberto = { status: "open", pipeline_id: "p-cot", value_cents: 1000 };

  it("aceita → chama o fecho compartilhado com ganho", async () => {
    const db = dubleDoBanco({
      crm_leads: aberto,
      crm_pipelines: { system_kind: "cotacao" },
      crm_proposal_items: [item("A", "aceito", 1000)],
    });
    expect(await fecharNegocioPelaProposta({ ...base, db, decisao: "aceita" })).toBe("ganho");
    expect(encerraDemanda).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ organization_id: "org-1" }),
      expect.objectContaining({ leadId: "lead-1", desfecho: "won", parcial: null }),
    );
  });

  it("aceita em parte → ganho parcial", async () => {
    const db = dubleDoBanco({
      crm_leads: aberto,
      crm_pipelines: { system_kind: "cotacao" },
      crm_proposal_items: [item("Mesa", "aceito", 700), item("Cadeira", "recusado", 300)],
    });
    expect(await fecharNegocioPelaProposta({ ...base, db, decisao: "aceita" })).toBe(
      "ganho_parcial",
    );
    expect(encerraDemanda.mock.calls[0]![2]).toMatchObject({
      desfecho: "won",
      parcial: { value_cents: 700 },
    });
  });

  it("recusada → perdido com motivo canônico e a frase de verdade na timeline", async () => {
    const db = dubleDoBanco({ crm_leads: aberto, crm_pipelines: { system_kind: "cotacao" } });
    expect(
      await fecharNegocioPelaProposta({ ...base, db, decisao: "recusada", motivo: "achou caro" }),
    ).toBe("perdido");
    expect(encerraDemanda.mock.calls[0]![2]).toMatchObject({
      desfecho: "lost",
      motivo: "other",
      razaoNaTimeline: "Perdido — proposta recusada: achou caro",
    });
  });

  it("negócio já fechado por uma pessoa não é tocado", async () => {
    const db = dubleDoBanco({
      crm_leads: { ...aberto, status: "lost" },
      crm_pipelines: { system_kind: "cotacao" },
    });
    expect(await fecharNegocioPelaProposta({ ...base, db, decisao: "aceita" })).toBe("nada");
    expect(encerraDemanda).not.toHaveBeenCalled();
  });

  it("no funil Pedidos nada acontece — lá não se ganha nem se perde", async () => {
    const db = dubleDoBanco({ crm_leads: aberto, crm_pipelines: { system_kind: "pedidos" } });
    expect(await fecharNegocioPelaProposta({ ...base, db, decisao: "aceita" })).toBe("nada");
    expect(encerraDemanda).not.toHaveBeenCalled();
  });

  it("fecho recusado vira aviso na timeline do negócio — nunca erro para quem decidiu", async () => {
    encerraDemanda.mockRejectedValue(
      new ApiError(422, "validation_failed", undefined, "req-1", "Preencha o CNPJ."),
    );
    const db = dubleDoBanco({
      crm_leads: aberto,
      crm_pipelines: { system_kind: "cotacao" },
      crm_proposal_items: [item("A", "aceito", 1000)],
    });
    expect(await fecharNegocioPelaProposta({ ...base, db, decisao: "aceita" })).toBe(
      "recusado_pelo_fecho",
    );
    expect(emitLeadActivity).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        type: "proposal_outcome_blocked",
        leadId: "lead-1",
        reason: expect.stringContaining("Preencha o CNPJ."),
      }),
    );
  });
});
