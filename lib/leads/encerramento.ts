/**
 * ENCERRAR A DEMANDA — o outro lado do invariante 4 da doutrina.
 *
 * "Nenhuma demanda aberta sem próximo passo definido e visível" tem duas saídas:
 * ou existe um próximo passo (o retorno agendado), ou existe um DESFECHO
 * registrado. Sem a segunda, o anti-morte fica pela metade — negócios que já
 * acabaram continuam contando como demanda viva, sujam o radar de risco e
 * empurram o operador a resgatar o que ninguém precisa resgatar.
 *
 * ⚠️ ESTE MÓDULO NASCEU DE UMA EXTRAÇÃO, não de código novo. A regra vivia
 * duplicada dentro de `app/api/v1/leads/[id]/win/route.ts` e `.../lose/route.ts`,
 * e a capacidade da IA precisava da MESMA regra. Reimplementá-la faria a IA e o
 * humano encerrarem por critérios diferentes — o sistema mentiria para um dos
 * dois sobre o que "fechado" significa.
 *
 * O que a extração corrigiu de caminho: encerrar NÃO gerava linha na timeline.
 * Ganhar ou perder um negócio é o acontecimento mais importante da vida dele, e
 * só existia em `event_log` e `api_audit_log` — nenhum dos dois aparece na tela.
 * O dossiê de um negócio fechado terminava sem dizer que fechou.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Actor, HandlerCtx } from "@/lib/api/handlers/types";
import { ApiError } from "@/lib/api/types";
import { audit } from "@/lib/audit";
import { traduzir } from "@/lib/i18n/dicionario";
import { posicaoDeEntradaNaEtapa } from "@/lib/kanban/entrada-na-etapa";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { registraFalhaDeAtividade } from "@/lib/leads/activity-write-failure";
import {
  camposComAnexo,
  recusaDeCamposObrigatorios,
  recusaDeMotivoDoGanho,
  settingsDoFunil,
  validaCamposExigidos,
} from "@/lib/leads/campos-exigidos";
import {
  type GanhoParcialInput,
  patchDoGanhoParcial,
  razaoDoGanhoParcialNaTimeline,
  recusaDoValorParcial,
} from "@/lib/leads/ganho-parcial";
import {
  razaoDaPerdaNaTimeline,
  recusaDeMotivoDaPerdaPeloBanco,
} from "@/lib/leads/motivo-da-perda";

/** Como a demanda terminou. Não há terceira: encerrar é ganhar ou perder. */
export type DesfechoDaDemanda = "won" | "lost";

export interface EncerraDemandaInput {
  leadId: string;
  desfecho: DesfechoDaDemanda;
  /**
   * OBRIGATÓRIO em `lost` (P-03): perder sem motivo não ensina nada a ninguém.
   * Em `won` é o MOTIVO DE GANHO (issue #1536): vai para `crm_leads.won_reason`
   * na mesma escrita, é texto livre quando o funil não tem lista e passa a ser
   * exigido quando `settings.won_reason_required` está ligado.
   */
  motivo?: string | null;
  /**
   * A razão da linha na timeline, quando o desfecho padrão ("Ganho" /
   * "Perdido — <motivo>") diria algo FALSO a quem lê. Hoje só a troca de funil a
   * usa: a origem fecha como perda porque é o único desfecho que o schema oferece
   * para "saiu daqui", e "Perdido — other" num negócio que foi levado para outro
   * funil é uma perda que não aconteceu. O motivo continua gravado na coluna e
   * no audit; só a frase da tela muda.
   */
  razaoNaTimeline?: string;
  /** Acrescentado ao `payload` da linha (ex.: para onde o negócio foi). */
  payloadNaTimeline?: Record<string, unknown>;
  /**
   * GANHO PARCIAL (migration 9259): só em `won`. O negócio fecha como ganho —
   * conta como venda em toda métrica —, `value_cents` vira o valor fechado e o
   * motivo é obrigatório. Num negócio que JÁ está ganho, marca o parcial sem
   * mover o card (o ganho total que virou parcial depois da conferência).
   */
  parcial?: GanhoParcialInput | null;
}

export interface DemandaEncerrada {
  lead: Record<string, unknown>;
  /** `true` = já estava no desfecho pedido; nada foi alterado (idempotente). */
  jaEstava: boolean;
}

function actorAuditPayload(actor: Actor): {
  actorUserId: string | null;
  metadataActor: Record<string, unknown>;
} {
  if (actor.type === "user") {
    return { actorUserId: actor.id, metadataActor: { actor_type: "user" } };
  }
  return {
    actorUserId: null,
    metadataActor: { actor_type: actor.type, actor_id: actor.id },
  };
}

/**
 * Fecha o negócio movendo-o para o estágio terminal do funil.
 *
 * ⚠️ SEM TRAVA OTIMISTA, de propósito (o comportamento que já existia): encerrar
 * é intenção explícita, e recusar porque o card se mexeu entre o clique e o
 * commit obrigaria a pessoa a repetir uma decisão que ela já tomou. O `status` e
 * o `closed_at` são do trigger `fn_crm_lead_close_on_stage` — não se escreve
 * status à mão aqui, senão passa a haver duas fontes para a mesma verdade.
 *
 * ⚠️ FILTRA `organization_id` EXPLICITAMENTE. As rotas originais confiavam só na
 * RLS do client do usuário; a capacidade da IA usa client service-role, que
 * bypassa RLS. Uma função compartilhada que dependesse da RLS do chamador seria
 * segura numa porta e aberta na outra.
 */
export async function encerraDemanda(
  supabase: SupabaseClient,
  ctx: HandlerCtx,
  input: EncerraDemandaInput,
): Promise<DemandaEncerrada> {
  if (input.desfecho === "lost" && !input.motivo?.trim()) {
    throw new ApiError(
      422,
      "validation_failed",
      undefined,
      ctx.requestId,
      traduzir("Informe o motivo da perda.", ctx.idioma ?? "pt-BR"),
    );
  }

  if (input.parcial && input.desfecho !== "won") {
    throw new ApiError(
      422,
      "validation_failed",
      undefined,
      ctx.requestId,
      traduzir("Só um ganho pode ser parcial.", ctx.idioma ?? "pt-BR"),
    );
  }
  if (input.parcial && !input.parcial.reason?.trim()) {
    throw new ApiError(
      422,
      "validation_failed",
      undefined,
      ctx.requestId,
      traduzir("Informe o motivo do ganho parcial.", ctx.idioma ?? "pt-BR"),
    );
  }

  const { data: lead, error: selErr } = await supabase
    .from("crm_leads")
    .select("*")
    .eq("id", input.leadId)
    .eq("organization_id", ctx.organization_id)
    .maybeSingle();

  if (selErr) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, selErr.message);
  }
  if (!lead) {
    throw new ApiError(
      404,
      "not_found",
      undefined,
      ctx.requestId,
      traduzir("Lead não encontrado.", ctx.idioma ?? "pt-BR"),
    );
  }

  // 9263 — NO PEDIDOS NÃO SE GANHA NEM SE PERDE: o pedido nasce da cotação
  // ganha, e a venda já foi contada lá. O funil não tem etapa de ganho nem de
  // perda (o banco recusa criá-la), então sem esta recusa o caminho seguiria
  // até "Pipeline não tem stage de fechamento", que não explica nada.
  const { data: funilDoLead } = await supabase
    .from("crm_pipelines")
    .select("system_kind")
    .eq("organization_id", ctx.organization_id)
    .eq("id", (lead as { pipeline_id: string }).pipeline_id)
    .maybeSingle();
  if ((funilDoLead as { system_kind?: string | null } | null)?.system_kind === "pedidos") {
    throw new ApiError(
      422,
      "order_has_no_outcome",
      undefined,
      ctx.requestId,
      traduzir(
        "No funil Pedidos não se marca ganho nem perda: todo pedido já foi ganho na cotação. Mova o pedido pelas etapas.",
        ctx.idioma ?? "pt-BR",
      ),
    );
  }

  if (input.parcial) {
    const recusaValor = recusaDoValorParcial(lead as Record<string, never>, input.parcial.value_cents);
    if (recusaValor) {
      throw new ApiError(
        422,
        "partial_value_invalid",
        undefined,
        ctx.requestId,
        recusaValor === "sem_valor"
          ? traduzir("Informe o valor efetivamente fechado.", ctx.idioma ?? "pt-BR")
          : traduzir(
              "No ganho parcial o valor fechado precisa ser menor que o previsto.",
              ctx.idioma ?? "pt-BR",
            ),
      );
    }
  }

  if ((lead as { status: string }).status === input.desfecho) {
    if (input.parcial) {
      return marcaParcialNoGanho(supabase, ctx, lead as Record<string, unknown>, input.parcial);
    }
    return { lead: lead as Record<string, unknown>, jaEstava: true };
  }

  const colunaTerminal = input.desfecho === "won" ? "is_won" : "is_lost";
  const { data: stage, error: stErr } = await supabase
    .from("crm_stages")
    .select("id, name")
    .eq("organization_id", ctx.organization_id)
    .eq("pipeline_id", (lead as { pipeline_id: string }).pipeline_id)
    .eq(colunaTerminal, true)
    .eq("is_archived", false)
    .order("position", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (stErr) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, stErr.message);
  }
  if (!stage) {
    throw new ApiError(
      422,
      input.desfecho === "won" ? "pipeline_no_won_stage" : "pipeline_no_lost_stage",
      undefined,
      ctx.requestId,
      traduzir(
        input.desfecho === "won"
          ? "Pipeline não tem stage de fechamento como ganho."
          : "Pipeline não tem stage de fechamento como perda.",
        ctx.idioma ?? "pt-BR",
      ),
    );
  }

  const terminalStageId = (stage as { id: string }).id;
  // O card que CHEGA à etapa de ganho/perda entra no TOPO (#3461), a mesma
  // regra da criação e do move sem posição: lê-se o PRIMEIRO da etapa.
  const { data: primeiraPosicao, error: primeiraPosicaoErr } = await supabase
    .from("crm_leads")
    .select("position_in_stage")
    .eq("organization_id", ctx.organization_id)
    .eq("stage_id", terminalStageId)
    .order("position_in_stage", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (primeiraPosicaoErr) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, primeiraPosicaoErr.message);
  }

  // ── OS CAMPOS OBRIGATÓRIOS E O MOTIVO DE GANHO (issue #1536) ────────────────
  //
  // Esta função é o fecho compartilhado: botão "Marcar como ganho/perdido",
  // `/win`, `/lose`, a origem do clone, `crm_close_demand` (MCP) e a ação
  // `create_or_move_lead`. Validar AQUI é o que cobre cinco dos seis caminhos da
  // issue com uma decisão só — e ela precisa vir ANTES do update, porque depois
  // dele o que existe é a linha gravada.
  //
  // O motivo de ganho entra como `faltando` (chave `won_reason`) quando o funil
  // pede e não veio: o MESMO contrato de `{chave, rotulo}` que a tela já sabe
  // dialogar, em vez de um código paralelo que a tela teria de tratar à parte.
  const settings = await settingsDoFunil(
    supabase,
    (lead as { pipeline_id: string }).pipeline_id,
  );
  const vereditoDeCampos = validaCamposExigidos({
    lead: lead as Record<string, unknown>,
    settingsDoFunil: settings,
    camposComAnexo: await camposComAnexo(
      supabase,
      settings,
      ctx.organization_id,
      (lead as { id: string }).id,
    ),
    destino: { stageId: stage.id, desfecho: input.desfecho },
    motivoDeGanho: input.desfecho === "won" ? input.motivo ?? null : null,
  });
  if (vereditoDeCampos.faltando.length > 0) {
    const recusa = recusaDeCamposObrigatorios(
      vereditoDeCampos.faltando,
      ctx.idioma,
    );
    throw new ApiError(
      422,
      recusa.codigo,
      { faltando: vereditoDeCampos.faltando },
      ctx.requestId,
      recusa.mensagem,
    );
  }
  // Sem lista cadastrada o motivo de ganho é texto livre; com lista, só o que
  // está nela passa — quem aplica é o servidor, porque para o GANHO não há
  // trigger no banco (a CHECK da perda é `crm_leads_lost_reason_required`).
  if (input.desfecho === "won") {
    const recusaGanho = recusaDeMotivoDoGanho({
      motivo: input.motivo,
      settingsDoFunil: settings,
      idioma: ctx.idioma,
    });
    if (recusaGanho) {
      throw new ApiError(
        422,
        recusaGanho.codigo,
        undefined,
        ctx.requestId,
        recusaGanho.mensagem,
      );
    }
  }

  const nextPosition = posicaoDeEntradaNaEtapa(
    primeiraPosicao?.position_in_stage == null ? null : Number(primeiraPosicao.position_in_stage),
  );
  const patch: Record<string, unknown> = {
    stage_id: terminalStageId,
    position_in_stage: nextPosition,
    updated_at: new Date().toISOString(),
  };
  if (input.desfecho === "lost") patch.lost_reason = input.motivo;
  // O ganho espelha a perda na MESMA escrita: `won_reason` só entra quando há
  // motivo (a coluna é nullable e sem CHECK — a obrigatoriedade é do funil,
  // decidida acima, nunca do banco).
  if (input.desfecho === "won" && input.motivo?.trim()) {
    patch.won_reason = input.motivo.trim();
  }
  // O parcial entra na MESMA escrita do ganho: a CHECK
  // `crm_leads_parcial_coerente` exige status = 'won', que o gatilho da etapa
  // grava antes de a CHECK ser avaliada.
  if (input.parcial) Object.assign(patch, patchDoGanhoParcial(lead as Record<string, never>, input.parcial));

  const { error: updErr } = await supabase
    .from("crm_leads")
    .update(patch)
    .eq("id", input.leadId)
    .eq("organization_id", ctx.organization_id);

  if (updErr) {
    // Rede de segurança (#917) — mesma dos outros três caminhos (arrasto, lote,
    // agente): a recusa do banco por motivo da perda (fora do vocabulário do
    // funil) vira recusa de negócio (422 lost_reason_invalid), nunca 500. Sem
    // isto, TODO chamador desta função devolvia o erro cru do Postgres — e são
    // cinco: `/lose` e `/win` (as rotas humanas), `/leads/[id]/clone` (encerra a
    // origem), a automação (`create-or-move-lead.ts`) e a capacidade de
    // encerramento da IA (`lib/mcp/tools/retencao.ts`).
    const recusa = recusaDeMotivoDaPerdaPeloBanco(updErr, ctx.idioma);
    if (recusa) {
      throw new ApiError(422, recusa.codigo, undefined, ctx.requestId, recusa.mensagem);
    }
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, updErr.message);
  }

  const { data: fresh } = await supabase
    .from("crm_leads")
    .select("*")
    .eq("id", input.leadId)
    .eq("organization_id", ctx.organization_id)
    .maybeSingle();
  const finalLead = (fresh ?? lead) as Record<string, unknown>;

  // `fn_crm_lead_close_on_stage` atualiza o status e o trigger de eventos grava
  // lead.won/lead.lost no event_log. Não emitir novamente via emit_event aqui:
  // event_log não possui chave idempotente e isso duplicaria notificações.
  const a = actorAuditPayload(ctx.actor);
  const eventType = input.desfecho === "won" ? "lead.won" : "lead.lost";

  // A LINHA NA TIMELINE — o que faltava. `reason` nomeia o desfecho e, na perda,
  // carrega o motivo, que é justamente o que muda a decisão de quem lê depois
  // ("perdemos por preço" e "perdemos por prazo" pedem coisas diferentes).
  const atividade = await emitLeadActivity(supabase, {
    organizationId: ctx.organization_id,
    leadId: input.leadId,
    contactId: (finalLead as { contact_id?: string | null }).contact_id ?? null,
    type: "demand_closed",
    sourceModule: "crm",
    sourceId: input.leadId,
    actor: ctx.actor,
    // O rótulo do tipo já diz "Demanda encerrada" na tela; o reason acrescenta o
    // DESFECHO e, na perda, o motivo — repetir o rótulo aqui deixaria a linha
    // com a mesma frase duas vezes (ver `motivoLegivel` em retorno-crm.ts).
    // Canônico em português: quem traduz é a LEITURA (`t(item.reason)`). Ver o
    // bloco "vocabulario de dominio persistido" em `lib/i18n/dicionario.ts`.
    reason:
      input.razaoNaTimeline ??
      (input.parcial
        ? razaoDoGanhoParcialNaTimeline(input.parcial.reason)
        : input.desfecho === "won"
          ? "Ganho"
          : razaoDaPerdaNaTimeline(input.motivo ?? "")),
    payload: {
      ...(input.payloadNaTimeline ?? {}),
      desfecho: input.desfecho,
      ...(input.parcial
        ? {
            parcial: true,
            valor_fechado_cents: input.parcial.value_cents,
            valor_previsto_cents: (finalLead as { partial_original_value_cents?: unknown })
              .partial_original_value_cents ?? null,
          }
        : {}),
      from_stage_id: (lead as { stage_id: string }).stage_id,
      to_stage_id: (stage as { id: string }).id,
    },
  });
  if (!atividade.ok) {
    // Falha BAIXO: o negócio já fechou e prender o desfecho à timeline deixaria a
    // operação refém do registro. Mas a perda é CONTADA — nunca engolida.
    await registraFalhaDeAtividade(supabase, {
      organizationId: ctx.organization_id,
      leadId: input.leadId,
      tipo: "demand_closed",
      origem: "lib/leads/encerramento.encerraDemanda",
      erro: atividade.error,
      requestId: ctx.requestId,
    });
  }

  await audit({
    action: eventType,
    actorUserId: a.actorUserId,
    organizationId: ctx.organization_id,
    resourceType: "crm_lead",
    resourceId: input.leadId,
    requestId: ctx.requestId,
    metadata: {
      ...a.metadataActor,
      from_stage_id: (lead as { stage_id: string }).stage_id,
      to_stage_id: (stage as { id: string }).id,
      ...(input.desfecho === "lost" ? { lost_reason: input.motivo } : {}),
      ...(input.desfecho === "won" && input.motivo?.trim()
        ? { won_reason: input.motivo.trim() }
        : {}),
      ...(input.parcial
        ? {
            partial: true,
            partial_reason: input.parcial.reason.trim(),
            value_cents: input.parcial.value_cents,
          }
        : {}),
    },
  });

  return { lead: finalLead, jaEstava: false };
}

/**
 * O negócio JÁ estava ganho e agora é parcial (ou o parcial foi corrigido).
 * Não move o card — a etapa de ganho é a mesma —, só grava a marca, o valor
 * fechado e o motivo, com linha na timeline e auditoria como qualquer desfecho.
 */
async function marcaParcialNoGanho(
  supabase: SupabaseClient,
  ctx: HandlerCtx,
  lead: Record<string, unknown>,
  parcial: GanhoParcialInput,
): Promise<DemandaEncerrada> {
  const leadId = lead.id as string;
  const patch = {
    ...patchDoGanhoParcial(lead as Record<string, never>, parcial),
    updated_at: new Date().toISOString(),
  };
  // `.eq("status", "won")` é a trava: se o negócio saiu do ganho entre a
  // leitura e a escrita, nada é gravado e a releitura não encontra o parcial.
  const { error: updErr } = await supabase
    .from("crm_leads")
    .update(patch)
    .eq("id", leadId)
    .eq("organization_id", ctx.organization_id)
    .eq("status", "won");
  if (updErr) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, updErr.message);
  }
  const { data: fresh } = await supabase
    .from("crm_leads")
    .select("*")
    .eq("id", leadId)
    .eq("organization_id", ctx.organization_id)
    .maybeSingle();
  if (!fresh || (fresh as { is_partial_win?: unknown }).is_partial_win !== true) {
    // Saiu do ganho entre a leitura e a escrita: não há o que marcar.
    throw new ApiError(
      409,
      "conflict",
      undefined,
      ctx.requestId,
      traduzir("O negócio não está mais ganho.", ctx.idioma ?? "pt-BR"),
    );
  }
  const finalLead = fresh as Record<string, unknown>;

  const atividade = await emitLeadActivity(supabase, {
    organizationId: ctx.organization_id,
    leadId,
    contactId: (finalLead.contact_id as string | null | undefined) ?? null,
    type: "demand_closed",
    sourceModule: "crm",
    sourceId: leadId,
    actor: ctx.actor,
    reason: razaoDoGanhoParcialNaTimeline(parcial.reason),
    payload: {
      desfecho: "won",
      parcial: true,
      valor_fechado_cents: parcial.value_cents,
      valor_previsto_cents: finalLead.partial_original_value_cents ?? null,
    },
  });
  if (!atividade.ok) {
    await registraFalhaDeAtividade(supabase, {
      organizationId: ctx.organization_id,
      leadId,
      tipo: "demand_closed",
      origem: "lib/leads/encerramento.marcaParcialNoGanho",
      erro: atividade.error,
      requestId: ctx.requestId,
    });
  }

  const a = actorAuditPayload(ctx.actor);
  await audit({
    action: "lead.partial_win",
    actorUserId: a.actorUserId,
    organizationId: ctx.organization_id,
    resourceType: "crm_lead",
    resourceId: leadId,
    requestId: ctx.requestId,
    metadata: {
      ...a.metadataActor,
      partial_reason: parcial.reason.trim(),
      value_cents: parcial.value_cents,
      previous_value_cents: lead.value_cents ?? null,
    },
  });

  return { lead: finalLead, jaEstava: false };
}
