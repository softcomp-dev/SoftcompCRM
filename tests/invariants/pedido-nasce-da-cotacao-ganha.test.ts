import { describe, expect, it } from "vitest";

import { lastLine, sql } from "./gov-helpers";

/**
 * A 9263 cobrada no banco que o clone recebe: a cotação ganha — por QUALQUER
 * caminho, inclusive arrastar o card, porque o status nasce da etapa — cria o
 * pedido no funil Pedidos, um por cotação; o pedido não ganha nem perde; e o
 * funil padrão é a Cotação.
 */

function criarOrg(slug: string): string {
  return lastLine(
    sql(`
      insert into public.organizations (slug, display_name, legal_name, status)
      values ('${slug}', '${slug}', '${slug}', 'active')
      on conflict (slug) do update set display_name = excluded.display_name;
      select id::text from public.organizations where slug = '${slug}';
    `),
  );
}

const funil = (org: string, tipo: string) =>
  `(select id from public.crm_pipelines where organization_id = '${org}'::uuid and system_kind = '${tipo}')`;
const etapa = (org: string, tipo: string, slug: string) =>
  `(select s.id from public.crm_stages s where s.pipeline_id = ${funil(org, tipo)} and s.slug = '${slug}')`;

/** Cria uma cotação aberta e devolve o id. */
function cotacao(org: string, titulo: string, valor = 50000): string {
  return lastLine(
    sql(`insert into public.crm_leads (organization_id, pipeline_id, stage_id, title, value_cents, position_in_stage)
         values ('${org}'::uuid, ${funil(org, "cotacao")}, ${etapa(org, "cotacao", "enviada")}, '${titulo}', ${valor}, 1000)
         returning id::text;`),
  );
}

function moverComo(papel: "service_role", lead: string, destino: string): void {
  sql(
    `set role ${papel}; update public.crm_leads set stage_id = ${destino} where id = '${lead}'::uuid;`,
  );
}

function pedidosDe(cotacaoId: string): string {
  return lastLine(
    sql(`select coalesce(string_agg(status || '|' || coalesce(value_cents::text, '-'), ','), '(nenhum)')
           from public.crm_leads where origin_quote_lead_id = '${cotacaoId}'::uuid;`),
  );
}

describe("9263 · o pedido nasce da cotação ganha", () => {
  it("a Cotação é o funil padrão e o Pedidos não tem etapa de ganho nem de perda", () => {
    const org = criarOrg("inv-9263-semente");
    expect(
      lastLine(
        sql(`select string_agg(p.system_kind || ':' || p.is_default::text || ':' ||
                               (select count(*) filter (where s.is_won or s.is_lost)
                                  from public.crm_stages s where s.pipeline_id = p.id)::text,
                               ' ' order by p.position)
               from public.crm_pipelines p where p.organization_id = '${org}'::uuid;`),
      ),
    ).toBe("cotacao:true:2 pedidos:false:0");
  });

  it("ARRASTAR a cotação para a etapa de ganho cria o pedido aberto, com o valor e as duas linhas de timeline", () => {
    const org = criarOrg("inv-9263-arrastar");
    const c = cotacao(org, "Cotação ACME");
    moverComo("service_role", c, etapa(org, "cotacao", "aprovada"));

    expect(pedidosDe(c)).toBe("open|50000");
    expect(
      lastLine(
        sql(`select string_agg(type, ',' order by type) from public.crm_lead_activities
              where organization_id = '${org}'::uuid
                and type in ('order_created_from_quote', 'created_from_quote');`),
      ),
    ).toBe("created_from_quote,order_created_from_quote");
  });

  it("reabrir e ganhar de novo não duplica; o valor corrigido acompanha", () => {
    const org = criarOrg("inv-9263-idempotente");
    const c = cotacao(org, "Cotação Beta");
    moverComo("service_role", c, etapa(org, "cotacao", "aprovada"));
    moverComo("service_role", c, etapa(org, "cotacao", "em_negociacao"));
    moverComo("service_role", c, etapa(org, "cotacao", "aprovada"));
    sql(
      `set role service_role; update public.crm_leads set value_cents = 30000 where id = '${c}'::uuid;`,
    );
    expect(pedidosDe(c)).toBe("open|30000");
  });

  it("cotação recusada não gera pedido", () => {
    const org = criarOrg("inv-9263-recusada");
    const c = cotacao(org, "Cotação Gama");
    sql(`update public.crm_leads set lost_reason = 'price' where id = '${c}'::uuid;`);
    moverComo("service_role", c, etapa(org, "cotacao", "recusada"));
    expect(pedidosDe(c)).toBe("(nenhum)");
  });

  it("o pedido em 'Pago' ou 'Cancelado' continua aberto — não ganha nem perde", () => {
    const org = criarOrg("inv-9263-etapas");
    const c = cotacao(org, "Cotação Delta");
    moverComo("service_role", c, etapa(org, "cotacao", "aprovada"));
    const pedido = lastLine(
      sql(`select id::text from public.crm_leads where origin_quote_lead_id = '${c}'::uuid;`),
    );
    moverComo("service_role", pedido, etapa(org, "pedidos", "pago"));
    moverComo("service_role", pedido, etapa(org, "pedidos", "cancelado"));
    expect(pedidosDe(c)).toBe("open|50000");
  });

  it("[service_role] marcar etapa do Pedidos como ganho é recusado", () => {
    const org = criarOrg("inv-9263-guarda");
    expect(() =>
      sql(`set role service_role;
           update public.crm_stages set is_won = true where id = ${etapa(org, "pedidos", "pago")};`),
    ).toThrow(/Pedidos não há etapa de ganho/);
  });

  it("as funções novas não são alcançáveis pela chave que vai para o browser", () => {
    const quem = sql(`
      select coalesce(string_agg(g || ':' || f, ','), '(ninguem)') from (
        select g, f from unnest(array['anon','authenticated','public']) g,
          unnest(array['public.fn_pedido_da_cotacao_ganha()', 'public.fn_pedidos_sem_ganho_nem_perda()']) f
      ) r where has_function_privilege(g, f, 'EXECUTE');
    `);
    expect(lastLine(quem)).toBe("(ninguem)");
  });
});
