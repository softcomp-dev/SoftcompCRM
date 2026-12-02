/**
 * A DECISÃO DA PROPOSTA FECHA O NEGÓCIO (decisão do dono do fork, 02/12/2026).
 *
 *   aceita, todos os itens aceitos      → negócio GANHO
 *   aceita, algum item recusado         → GANHO PARCIAL (valor = o que foi
 *                                         vendido; motivo = os itens recusados)
 *   recusada                            → negócio PERDIDO
 *
 * Antes daqui a decisão só registrava a atividade e sincronizava o valor (spec
 * §16.2) e o negócio ficava aberto até alguém lembrar de fechá-lo. Agora o
 * caminho é o MESMO fecho do botão "Marcar como ganho/perdido"
 * (`encerraDemanda`): campos obrigatórios, motivo, timeline e audit iguais, e
 * — na Cotação — o gatilho do banco cria o pedido (migration 9263).
 *
 * ⚠️ CHAMAR ANTES DE `sincronizarValorVendido`. O ganho parcial compara o valor
 * fechado com o PREVISTO, que é o valor do negócio antes da sincronização;
 * depois dela os dois são iguais e o parcial seria recusado.
 *
 * ⚠️ BEST-EFFORT. A decisão da proposta já foi gravada e não volta atrás. Se o
 * fecho recusar (campo obrigatório faltando, motivo exigido), a recusa vira uma
 * linha na timeline do negócio dizendo o que falta — nunca um 500 para quem
 * decidiu a proposta, e nunca um negócio aberto em silêncio.
 *
 * Só fecha negócio ABERTO: um negócio já ganho ou perdido foi decidido por uma
 * pessoa, e a proposta não desfaz isso. No funil Pedidos nada acontece (lá não
 * se ganha nem se perde).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Actor, HandlerCtx } from "@/lib/api/handlers/types";
import { ApiError } from "@/lib/api/types";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { encerraDemanda } from "@/lib/leads/encerramento";
import { logger } from "@/lib/logger";

import { valorVendidoCents, type ItemComValor } from "./status-do-item";

/** Motivo canônico da perda pela proposta: a frase de verdade vai para a timeline. */
const MOTIVO_DA_RECUSA = "other";

export interface FecharNegocioPelaPropostaInput {
  /** Cliente de serviço: quem decide pode ser o cliente pelo link público. */
  db: SupabaseClient;
  organizationId: string;
  actor: Actor;
  requestId: string;
  propostaId: string;
  leadId: string | null;
  contactId: string | null;
  decisao: "aceita" | "recusada";
  motivo?: string | null;
}

export type DesfechoPelaProposta =
  "ganho" | "ganho_parcial" | "perdido" | "nada" | "recusado_pelo_fecho";

type ItemDaProposta = ItemComValor & { descricao: string };

/** O que a proposta diz sobre o negócio — regra pura, testável sem banco. */
export function desfechoDaProposta(
  decisao: "aceita" | "recusada",
  itens: readonly ItemDaProposta[],
  valorPrevistoCents: number | null,
):
  | { desfecho: "lost" }
  | { desfecho: "won"; parcial: { value_cents: number; reason: string } | null } {
  if (decisao === "recusada") return { desfecho: "lost" };

  const recusados = itens.filter((it) => it.status === "recusado");
  if (recusados.length === 0) return { desfecho: "won", parcial: null };

  const vendido = valorVendidoCents(itens);
  // Parcial é "fechou com MENOS do que se previa": sem previsto maior que o
  // vendido não há o que comparar, e o ganho é inteiro.
  if (valorPrevistoCents === null || vendido <= 0 || vendido >= valorPrevistoCents) {
    return { desfecho: "won", parcial: null };
  }
  const nomes = recusados.map((it) => it.descricao).join(", ");
  return {
    desfecho: "won",
    parcial: {
      value_cents: vendido,
      reason: `Proposta aceita em parte — itens recusados: ${nomes}`.slice(0, 500),
    },
  };
}

export async function fecharNegocioPelaProposta(
  input: FecharNegocioPelaPropostaInput,
): Promise<DesfechoPelaProposta> {
  const { db, organizationId, actor, requestId, propostaId, leadId, contactId, decisao, motivo } =
    input;
  if (!leadId) return "nada";

  try {
    const { data: lead } = await db
      .from("crm_leads")
      .select("status, pipeline_id, value_cents")
      .eq("organization_id", organizationId)
      .eq("id", leadId)
      .maybeSingle();
    const negocio = lead as {
      status: string;
      pipeline_id: string;
      value_cents: number | string | null;
    } | null;
    if (!negocio || negocio.status !== "open") return "nada";

    const { data: funil } = await db
      .from("crm_pipelines")
      .select("system_kind")
      .eq("organization_id", organizationId)
      .eq("id", negocio.pipeline_id)
      .maybeSingle();
    if ((funil as { system_kind?: string | null } | null)?.system_kind === "pedidos") return "nada";

    const { data: itens } = await db
      .from("crm_proposal_items")
      .select("descricao, status, quantidade, preco_unitario_cents, desconto_cents")
      .eq("organization_id", organizationId)
      .eq("proposal_id", propostaId);

    const previsto = negocio.value_cents === null ? null : Number(negocio.value_cents);
    const veredito = desfechoDaProposta(decisao, (itens ?? []) as ItemDaProposta[], previsto);

    const ctx: HandlerCtx = { organization_id: organizationId, actor, requestId };
    if (veredito.desfecho === "lost") {
      await encerraDemanda(db, ctx, {
        leadId,
        desfecho: "lost",
        motivo: MOTIVO_DA_RECUSA,
        razaoNaTimeline: `Perdido — proposta recusada${motivo ? `: ${motivo}` : ""}`,
        payloadNaTimeline: { proposta_id: propostaId },
      });
      return "perdido";
    }
    await encerraDemanda(db, ctx, {
      leadId,
      desfecho: "won",
      parcial: veredito.parcial,
      razaoNaTimeline: veredito.parcial ? veredito.parcial.reason : "Ganho — proposta aceita",
      payloadNaTimeline: { proposta_id: propostaId },
    });
    return veredito.parcial ? "ganho_parcial" : "ganho";
  } catch (err) {
    // O fecho recusou (campo obrigatório, motivo exigido) ou o banco falhou.
    // A proposta já está decidida: o negócio fica aberto, mas COM o aviso de
    // por quê — quem abrir o card sabe o que falta para fechá-lo à mão.
    const porque = err instanceof ApiError ? err.message : "erro inesperado";
    logger.warn("proposal.decide: o negócio não fechou pela proposta", {
      organizationId,
      propostaId,
      leadId,
      decisao,
      erro: (err as Error).message,
    });
    await emitLeadActivity(db, {
      organizationId,
      leadId,
      contactId,
      type: "proposal_outcome_blocked",
      sourceModule: "proposals",
      sourceId: propostaId,
      actor,
      reason: `A proposta foi ${decisao}, mas o negócio não foi ${decisao === "aceita" ? "marcado como ganho" : "marcado como perdido"}: ${porque}`,
    }).catch(() => undefined);
    return "recusado_pelo_fecho";
  }
}
