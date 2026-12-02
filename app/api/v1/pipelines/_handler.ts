/**
 * Core handlers para /api/v1/pipelines.
 *
 * `listPipelinesHandler` tem dois chamadores: a tool MCP `crm_list_pipelines`
 * e o `GET /api/v1/pipelines` (sessão ou Bearer `dsk_…`). Nos dois o client
 * pode ser o admin, então o filtro de `organization_id` abaixo é obrigatório.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { ApiError } from "@/lib/api/types";
import type { HandlerCtx } from "@/lib/api/handlers/types";

type SB = SupabaseClient;

export interface ListPipelinesQuery {
  include_archived?: boolean;
}

export interface PipelineRow {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  description: string | null;
  is_default: boolean;
  is_archived: boolean;
  /** Funil fixo do sistema (migration 9262): `cotacao` | `pedidos` | `null`. */
  system_kind: string | null;
  position: number;
  vocabulary: Record<string, unknown> | null;
  settings: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export async function listPipelinesHandler(
  supabase: SB,
  ctx: HandlerCtx,
  q: ListPipelinesQuery = {},
): Promise<{ pipelines: PipelineRow[] }> {
  // ⚠️ O FILTRO DE ORGANIZAÇÃO É O QUE SEPARA OS TENANTS AQUI, e ele faltava.
  // O `ctx.organization_id` chegava e não era usado: quem tem UMA organização não
  // notava (a RLS já limitava), mas o produto é multi-tenant e um usuário pode ser
  // membro de várias — aí a policy autoriza TODAS e a lista vinha misturada, sem
  // dizer de quem era cada funil. Medido em QA: o manager da `e2e-test-org`, com
  // ela ativa, recebeu como primeiro item um funil da `e2e-segunda-org`; a tela de
  // entradas automáticas oferece essa lista para escolher o destino dos contatos.
  //
  // A tool MCP já se defendia filtrando o RESULTADO em JS (`lib/mcp/tools/pipelines.ts`)
  // — o remendo estava no chamador, e o outro chamador não o tinha. Filtrar aqui
  // é a correção na origem; a defesa em profundidade da tool fica redundante e
  // inofensiva, que é como defesa em profundidade deve ficar.
  let query = supabase
    .from("crm_pipelines")
    .select(
      "id, organization_id, name, slug, description, is_default, is_archived, system_kind, position, vocabulary, settings, created_at, updated_at",
    )
    .eq("organization_id", ctx.organization_id)
    .order("position", { ascending: true });

  if (!q.include_archived) {
    query = query.eq("is_archived", false);
  }

  const { data, error } = await query;
  if (error) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, error.message);
  }
  return { pipelines: (data ?? []) as PipelineRow[] };
}
