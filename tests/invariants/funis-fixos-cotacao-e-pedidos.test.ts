import { describe, expect, it } from "vitest";

import { lastLine, sql } from "./gov-helpers";

/**
 * A 9262 cobrada no banco que o clone recebe: toda organização tem os funis
 * fixos "Cotação" e "Pedidos", e nenhum dos papéis do PostgREST (a tela, a API
 * e o servidor do app) consegue excluí-los, arquivá-los, renomeá-los ou
 * desmarcá-los. As etapas continuam livres, e excluir a ORGANIZAÇÃO ainda leva
 * tudo junto na cascata.
 *
 * O dono do banco (`postgres`) não é barrado — é a mesma régua da auditoria
 * append-only, e é o que deixa os outros invariantes montarem cenário apagando
 * funil. Por isso cada recusa daqui roda com `set role`.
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

function funilFixo(org: string, tipo: "cotacao" | "pedidos"): string {
  return lastLine(
    sql(`select id::text from public.crm_pipelines
          where organization_id = '${org}'::uuid and system_kind = '${tipo}';`),
  );
}

/** Roda como um papel do PostgREST; devolve a mensagem do erro, ou `null`. */
function comoPapel(papel: "service_role" | "authenticated", comando: string): string | null {
  try {
    sql(`set role ${papel}; ${comando}`);
    return null;
  } catch (err) {
    return String((err as Error).message ?? err);
  }
}

describe("9262 · os funis fixos Cotação e Pedidos", () => {
  it("organização nova nasce com os dois, Cotação padrão (9263) e Pedidos com as 8 etapas de sempre", () => {
    const org = criarOrg("inv-9262-nova");
    const linha = lastLine(
      sql(`select string_agg(p.name || ':' || p.system_kind || ':' || p.is_default::text || ':' ||
                             (select count(*) from public.crm_stages s where s.pipeline_id = p.id)::text,
                             ' | ' order by p.position)
             from public.crm_pipelines p where p.organization_id = '${org}'::uuid;`),
    );
    expect(linha).toBe("Cotação:cotacao:true:6 | Pedidos:pedidos:false:8");
  });

  it("um de cada por organização — o banco recusa o segundo", () => {
    const org = criarOrg("inv-9262-unico");
    expect(() =>
      sql(`insert into public.crm_pipelines (organization_id, name, slug, system_kind)
           values ('${org}'::uuid, 'Outra', 'outra', 'pedidos');`),
    ).toThrow(/uniq_crm_pipelines_org_system_kind/);
  });

  for (const papel of ["service_role", "authenticated"] as const) {
    it(`[${papel}] recusa excluir, arquivar, renomear, trocar slug e desmarcar`, () => {
      const org = criarOrg(`inv-9262-guarda-${papel}`);
      const pedidos = funilFixo(org, "pedidos");
      const cotacao = funilFixo(org, "cotacao");
      const casos = [
        `delete from public.crm_pipelines where id = '${pedidos}'::uuid;`,
        `update public.crm_pipelines set is_archived = true where id = '${cotacao}'::uuid;`,
        `update public.crm_pipelines set name = 'Vendas' where id = '${pedidos}'::uuid;`,
        `update public.crm_pipelines set slug = 'vendas' where id = '${pedidos}'::uuid;`,
        `update public.crm_pipelines set system_kind = null where id = '${cotacao}'::uuid;`,
      ];
      for (const c of casos) {
        // `authenticated` sem vínculo com a org não enxerga a linha pela RLS: o
        // comando não afeta nada e não chega à guarda. Os dois desfechos
        // deixam o funil intacto, que é o que se cobra logo abaixo.
        const erro = comoPapel(papel, c);
        if (papel === "service_role") expect(erro, c).toMatch(/fixo do sistema/);
      }
      expect(
        lastLine(
          sql(`select count(*)::text from public.crm_pipelines
                where organization_id = '${org}'::uuid and system_kind is not null
                  and not is_archived and name in ('Cotação', 'Pedidos') and slug in ('cotacao', 'pedidos');`),
        ),
      ).toBe("2");
    });
  }

  it("etapas, descrição e posição seguem livres", () => {
    const org = criarOrg("inv-9262-livre");
    const cotacao = funilFixo(org, "cotacao");
    expect(
      comoPapel(
        "service_role",
        `update public.crm_pipelines set description = 'x', position = 1 where id = '${cotacao}'::uuid;
         update public.crm_stages set name = 'Fechada' where pipeline_id = '${cotacao}'::uuid and slug = 'aprovada';`,
      ),
    ).toBeNull();
  });

  it("excluir a ORGANIZAÇÃO ainda leva os funis fixos na cascata", () => {
    const org = criarOrg("inv-9262-cascata");
    expect(
      comoPapel("service_role", `delete from public.organizations where id = '${org}'::uuid;`),
    ).toBeNull();
    expect(
      lastLine(
        sql(
          `select count(*)::text from public.crm_pipelines where organization_id = '${org}'::uuid;`,
        ),
      ),
    ).toBe("0");
  });

  it("a semente é idempotente: rodar de novo não cria nada", () => {
    const org = criarOrg("inv-9262-idem");
    sql(`select public.fn_garantir_funis_do_sistema('${org}'::uuid);`);
    expect(
      lastLine(
        sql(
          `select count(*)::text from public.crm_pipelines where organization_id = '${org}'::uuid;`,
        ),
      ),
    ).toBe("2");
  });

  it("organização que já tinha um funil 'cotacao' o ADOTA em vez de duplicar", () => {
    const org = criarOrg("inv-9262-adota");
    const cotacao = funilFixo(org, "cotacao");
    // Simula a organização de antes da 9262 que criou "Cotação" à mão.
    sql(`delete from public.crm_pipelines where id = '${cotacao}'::uuid;
         insert into public.crm_pipelines (organization_id, name, slug, position, is_archived)
         values ('${org}'::uuid, 'cotações', 'cotacao', 5000, true);
         select public.fn_garantir_funis_do_sistema('${org}'::uuid);`);
    expect(
      lastLine(
        sql(`select name || '|' || is_archived::text || '|' ||
                    (select count(*) from public.crm_pipelines where organization_id = '${org}'::uuid)::text
               from public.crm_pipelines where organization_id = '${org}'::uuid and system_kind = 'cotacao';`),
      ),
    ).toBe("Cotação|false|2");
  });

  it("as funções não são alcançáveis pela chave que vai para o browser", () => {
    const quem = sql(`
      select coalesce(string_agg(g || ':' || f, ','), '(ninguem)') from (
        select g, f from unnest(array['anon','public']) g,
          unnest(array['public.fn_garantir_funis_do_sistema(uuid)', 'public.fn_proteger_funil_do_sistema()']) f
      ) r where has_function_privilege(g, f, 'EXECUTE');
    `);
    expect(lastLine(quem)).toBe("(ninguem)");
  });
});
