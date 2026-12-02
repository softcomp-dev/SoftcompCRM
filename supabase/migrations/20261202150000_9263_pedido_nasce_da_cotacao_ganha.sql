-- manifest: **O pedido nasce da cotação ganha, e no Pedidos não se ganha nem se perde.** `crm_leads` ganha `origin_quote_lead_id` (a cotação de onde o pedido veio, um pedido por cotação); `trg_pedido_da_cotacao_ganha` cria o negócio no funil Pedidos quando um negócio do funil Cotação vira ganho (por qualquer caminho, porque o status nasce da etapa) e acompanha o valor fechado. As etapas do Pedidos deixam de ser de ganho/perda ("Pago" e "Cancelado" viram etapas comuns) e `trg_pedidos_sem_ganho_nem_perda` recusa (PT403) marcá-las de novo. Cotação passa a ser o funil padrão (organização nova e backfill de quem tinha o Pedidos como padrão), e o onboarding pulado liga as etapas da Cotação ao agente. Idempotente.
-- ---- o pedido nasce da cotação ganha (migration 9263) ----
--
-- ─── A decisão (do dono do fork, 02/12/2026) ──────────────────────────────
--
-- "Tudo que chega ao funil de pedidos foi ganho." O ganho é da COTAÇÃO; o
-- pedido só acompanha a entrega. Então:
--
--   1. a cotação ganha (botão, arrastar para "Aprovada", API, IA, automação,
--      proposta aceita) cria, SOZINHA, o pedido no funil Pedidos, ligado a ela;
--   2. o pedido não ganha nem perde: ele percorre as etapas e fica `open`. A
--      venda é contada uma vez, na cotação — nunca duas;
--   3. "Pago" e "Cancelado" continuam como etapas do Pedidos, mas sem a marca
--      de ganho/perda: cancelar um pedido não vira "perdido" nas métricas;
--   4. o funil padrão (onde nasce o contato novo do WhatsApp) passa a ser a
--      Cotação: nada entra no Pedidos sem ter sido ganho.
--
-- ─── Por que um gatilho do banco ──────────────────────────────────────────
--
-- `status` é derivado da etapa (`fn_crm_lead_close_on_stage`, P-02): arrastar
-- o card para "Aprovada" ganha o negócio sem passar por nenhuma rota. Só um
-- gatilho em `crm_leads` vê TODO ganho. Ele só escreve no banco (o pedido e as
-- duas linhas de timeline) — nenhum HTTP (anti-pattern 9). É SECURITY DEFINER
-- porque quem ganha a cotação pode ser um atendente cuja RLS não alcança o
-- funil Pedidos; o tenant vem da PRÓPRIA linha (`new.organization_id`), nunca
-- de argumento.
--
-- Um pedido por cotação: `uniq_crm_leads_origin_quote_lead` + `on conflict do
-- nothing`. Reabrir e ganhar de novo não duplica. O valor do pedido acompanha
-- o da cotação enquanto ela está ganha (ganho parcial corrigido, valor
-- vendido sincronizado pela proposta).
--
-- ─── Reaplicação ──────────────────────────────────────────────────────────
--
-- Coluna, índice e constraint condicionais; `create or replace function`;
-- `drop trigger if exists` + `create trigger`. Os backfills só tocam o que
-- ainda está no estado antigo, então a segunda passada não escreve nada.
-- Negócios EXISTENTES não mudam de status: um negócio já ganho dentro do
-- Pedidos continua ganho (histórico preservado); a regra vale daqui em diante.

-- ─── 1. a ligação pedido → cotação ────────────────────────────────────────

alter table public.crm_leads
  add column if not exists origin_quote_lead_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.crm_leads'::regclass
       and conname  = 'crm_leads_origin_quote_lead_id_fkey'
  ) then
    alter table public.crm_leads
      add constraint crm_leads_origin_quote_lead_id_fkey
      foreign key (origin_quote_lead_id) references public.crm_leads(id) on delete set null;
  end if;
end
$$;

create unique index if not exists uniq_crm_leads_origin_quote_lead
  on public.crm_leads (origin_quote_lead_id)
  where (origin_quote_lead_id is not null);

comment on column public.crm_leads.origin_quote_lead_id is
  'Pedido nascido de cotacao ganha (migration 9263): o negocio do funil Cotacao de onde este pedido veio. '
  'Um pedido por cotacao (uniq_crm_leads_origin_quote_lead). Preenchido por trg_pedido_da_cotacao_ganha.';

-- ─── 2. a semente: Cotação padrão, Pedidos sem ganho/perda ────────────────

create or replace function public.fn_garantir_funis_do_sistema(p_organization_id uuid)
  returns void
  language plpgsql
  set search_path to 'public', 'pg_temp'
as $$
declare
  v_tipo        text;
  v_nome        text;
  v_pipeline_id uuid;
  v_position    numeric;
  v_padrao      boolean;
  v_etapas      jsonb;
  e             jsonb;
  v_pos_etapa   numeric;
begin
  foreach v_tipo in array array['cotacao', 'pedidos'] loop
    if exists (
      select 1 from public.crm_pipelines
       where organization_id = p_organization_id and system_kind = v_tipo
    ) then
      continue;
    end if;

    v_nome := case v_tipo when 'cotacao' then 'Cotação' else 'Pedidos' end;

    select id into v_pipeline_id
      from public.crm_pipelines
     where organization_id = p_organization_id and slug = v_tipo;

    if v_pipeline_id is not null then
      update public.crm_pipelines
         set system_kind = v_tipo,
             name        = v_nome,
             is_archived = false
       where id = v_pipeline_id;
      continue;
    end if;

    if v_tipo = 'cotacao' then
      v_etapas := jsonb_build_array(
        jsonb_build_object('nome', 'Nova solicitação', 'slug', 'nova_solicitacao', 'won', false, 'lost', false),
        jsonb_build_object('nome', 'Em elaboração',    'slug', 'em_elaboracao',    'won', false, 'lost', false),
        jsonb_build_object('nome', 'Enviada',          'slug', 'enviada',          'won', false, 'lost', false),
        jsonb_build_object('nome', 'Em negociação',    'slug', 'em_negociacao',    'won', false, 'lost', false),
        jsonb_build_object('nome', 'Aprovada',         'slug', 'aprovada',         'won', true,  'lost', false),
        jsonb_build_object('nome', 'Recusada',         'slug', 'recusada',         'won', false, 'lost', true));
    else
      -- As mesmas oito etapas de sempre, mas NENHUMA de ganho ou perda: o
      -- pedido já é venda ganha (na cotação) e só acompanha a entrega.
      v_etapas := jsonb_build_array(
        jsonb_build_object('nome', 'Carrinho abandonado',  'slug', 'carrinho_abandonado',  'won', false, 'lost', false),
        jsonb_build_object('nome', 'Aguardando pagamento', 'slug', 'aguardando_pagamento', 'won', false, 'lost', false),
        jsonb_build_object('nome', 'Pago',                 'slug', 'pago',                 'won', false, 'lost', false),
        jsonb_build_object('nome', 'Em separação',         'slug', 'em_separacao',         'won', false, 'lost', false),
        jsonb_build_object('nome', 'Enviado',              'slug', 'enviado',              'won', false, 'lost', false),
        jsonb_build_object('nome', 'Entregue',             'slug', 'entregue',             'won', false, 'lost', false),
        jsonb_build_object('nome', 'Pós-venda',            'slug', 'pos_venda',            'won', false, 'lost', false),
        jsonb_build_object('nome', 'Cancelado',            'slug', 'cancelado',            'won', false, 'lost', false));
    end if;

    if exists (select 1 from public.crm_pipelines where organization_id = p_organization_id) then
      select coalesce(max(position), 0) + 1000 into v_position
        from public.crm_pipelines where organization_id = p_organization_id;
    else
      v_position := case v_tipo when 'cotacao' then 500 else 1000 end;
    end if;

    -- A COTAÇÃO é o padrão (9263): é onde nasce o contato novo.
    v_padrao := v_tipo = 'cotacao' and not exists (
      select 1 from public.crm_pipelines
       where organization_id = p_organization_id and is_default
    );

    insert into public.crm_pipelines
      (organization_id, name, slug, system_kind, is_default, position)
    values
      (p_organization_id, v_nome, v_tipo, v_tipo, v_padrao, v_position)
    returning id into v_pipeline_id;

    v_pos_etapa := 1000;
    for e in select * from jsonb_array_elements(v_etapas) loop
      insert into public.crm_stages
        (organization_id, pipeline_id, name, slug, position, is_won, is_lost)
      values
        (p_organization_id, v_pipeline_id, e->>'nome', e->>'slug', v_pos_etapa,
         (e->>'won')::boolean, (e->>'lost')::boolean);
      v_pos_etapa := v_pos_etapa + 1000;
    end loop;
  end loop;
end$$;

revoke execute on function public.fn_garantir_funis_do_sistema(uuid) from public, anon;
grant  execute on function public.fn_garantir_funis_do_sistema(uuid) to authenticated, service_role;

-- ─── 3. backfill: Pedidos sem ganho/perda, Cotação padrão ─────────────────

-- O CHECK `crm_stages_hint_coerente_com_won_lost` recusa `won`/`lost` fora de
-- etapa de ganho/perda: o passo do agente sai ANTES da marca.
update public.crm_stages s
   set agent_stage_hint = null
  from public.crm_pipelines p
 where p.id = s.pipeline_id
   and p.system_kind = 'pedidos'
   and s.agent_stage_hint in ('won', 'lost');

update public.crm_stages s
   set is_won = false,
       is_lost = false
  from public.crm_pipelines p
 where p.id = s.pipeline_id
   and p.system_kind = 'pedidos'
   and (s.is_won or s.is_lost);

-- Quem tinha o Pedidos como padrão passa a ter a Cotação. Quem já escolheu
-- outro funil (o do onboarding, por exemplo) continua com o dele.
do $$
declare
  r record;
begin
  for r in
    select organization_id from public.crm_pipelines
     where is_default and system_kind = 'pedidos'
  loop
    -- `uniq_crm_pipelines_org_default` é imediato: libera antes de ocupar.
    update public.crm_pipelines set is_default = false
     where organization_id = r.organization_id and is_default;
    update public.crm_pipelines set is_default = true
     where organization_id = r.organization_id and system_kind = 'cotacao';
  end loop;
end
$$;

-- ─── 4. a guarda: etapa do Pedidos não é de ganho nem de perda ────────────

create or replace function public.fn_pedidos_sem_ganho_nem_perda() returns trigger
  language plpgsql
  set search_path to 'public', 'pg_temp'
as $$
begin
  -- Mesma régua da guarda dos funis fixos (9262): vale para os papéis do
  -- PostgREST, não para o dono do banco.
  if current_user not in ('anon', 'authenticated', 'service_role') then
    return new;
  end if;
  if not (new.is_won or new.is_lost) then
    return new;
  end if;
  if exists (
    select 1 from public.crm_pipelines
     where id = new.pipeline_id and system_kind = 'pedidos'
  ) then
    raise exception 'No funil Pedidos não há etapa de ganho nem de perda: todo pedido já foi ganho na cotação.'
      using errcode = 'PT403', hint = 'pedidos_sem_ganho_nem_perda';
  end if;
  return new;
end$$;

revoke execute on function public.fn_pedidos_sem_ganho_nem_perda() from public, anon, authenticated;
grant  execute on function public.fn_pedidos_sem_ganho_nem_perda() to service_role;

drop trigger if exists trg_pedidos_sem_ganho_nem_perda on public.crm_stages;
create trigger trg_pedidos_sem_ganho_nem_perda
  before insert or update of is_won, is_lost, pipeline_id on public.crm_stages
  for each row execute function public.fn_pedidos_sem_ganho_nem_perda();

-- ─── 5. a cotação ganha cria o pedido ─────────────────────────────────────

create or replace function public.fn_pedido_da_cotacao_ganha() returns trigger
  language plpgsql
  security definer
  set search_path to 'public', 'pg_temp'
as $$
declare
  v_pedidos uuid;
  v_etapa   uuid;
  v_posicao numeric;
  v_pedido  uuid;
begin
  -- Só a cotação (funil fixo `cotacao`) gera pedido.
  if not exists (
    select 1 from public.crm_pipelines
     where id = new.pipeline_id
       and organization_id = new.organization_id
       and system_kind = 'cotacao'
  ) then
    return null;
  end if;

  -- Já estava ganha e só o VALOR mudou: o pedido acompanha o valor fechado.
  if tg_op = 'UPDATE' and old.status = 'won' then
    update public.crm_leads
       set value_cents = new.value_cents,
           currency    = new.currency
     where origin_quote_lead_id = new.id
       and organization_id = new.organization_id
       and value_cents is distinct from new.value_cents;
    return null;
  end if;

  select id into v_pedidos
    from public.crm_pipelines
   where organization_id = new.organization_id and system_kind = 'pedidos';
  if v_pedidos is null then
    return null;
  end if;

  -- A primeira etapa ativa do Pedidos, na ordem que a empresa deixou.
  select id into v_etapa
    from public.crm_stages
   where pipeline_id = v_pedidos
     and organization_id = new.organization_id
     and not coalesce(is_archived, false)
     and not is_won and not is_lost
   order by position
   limit 1;
  if v_etapa is null then
    return null;
  end if;

  -- O card que chega entra no TOPO da etapa (#3461), como todo card novo.
  select coalesce(min(position_in_stage), 2000) / 2 into v_posicao
    from public.crm_leads
   where stage_id = v_etapa;

  insert into public.crm_leads
    (organization_id, pipeline_id, stage_id, contact_id, title, description,
     value_cents, currency, owner_user_id, assigned_at, source, source_metadata,
     tags, origin_quote_lead_id, position_in_stage, created_by_user_id)
  values
    (new.organization_id, v_pedidos, v_etapa, new.contact_id, new.title, new.description,
     new.value_cents, new.currency, new.owner_user_id,
     case when new.owner_user_id is not null then now() end,
     'cotacao', jsonb_build_object('cotacao_lead_id', new.id),
     new.tags, new.id, v_posicao, auth.uid())
  on conflict (origin_quote_lead_id) where (origin_quote_lead_id is not null) do nothing
  returning id into v_pedido;

  if v_pedido is null then
    return null;  -- já existia: reabriu e ganhou de novo.
  end if;

  -- Os dois lados da timeline. Os literais são do vocabulário de
  -- `lib/leads/activity-vocabulary.ts` (`order_created_from_quote` e
  -- `created_from_quote`); a coluna é de vocabulário aberto, então renomear
  -- lá exige renomear aqui.
  insert into public.crm_lead_activities
    (organization_id, lead_id, contact_id, source_module, source_id, type, payload, performed_by_user_id)
  values
    (new.organization_id, new.id, new.contact_id, 'crm', v_pedido, 'order_created_from_quote',
     jsonb_build_object('pedido_lead_id', v_pedido), auth.uid()),
    (new.organization_id, v_pedido, new.contact_id, 'crm', new.id, 'created_from_quote',
     jsonb_build_object('cotacao_lead_id', new.id), auth.uid());

  return null;
end$$;

-- Gatilho não precisa de EXECUTE; as três origens saem (0156).
revoke execute on function public.fn_pedido_da_cotacao_ganha() from public, anon, authenticated;
grant  execute on function public.fn_pedido_da_cotacao_ganha() to service_role;

-- Sem `update of status`: o status muda pelo gatilho BEFORE da etapa, e um
-- gatilho por coluna só dispara para coluna que está no SET da instrução.
drop trigger if exists trg_pedido_da_cotacao_ganha on public.crm_leads;
create trigger trg_pedido_da_cotacao_ganha
  after update on public.crm_leads
  for each row
  when (new.status = 'won'
        and (old.status is distinct from 'won'
             or old.value_cents is distinct from new.value_cents))
  execute function public.fn_pedido_da_cotacao_ganha();

drop trigger if exists trg_pedido_da_cotacao_ganha_ins on public.crm_leads;
create trigger trg_pedido_da_cotacao_ganha_ins
  after insert on public.crm_leads
  for each row
  when (new.status = 'won')
  execute function public.fn_pedido_da_cotacao_ganha();

-- ─── 6. o onboarding pulado liga a COTAÇÃO (0621) ─────────────────────────
--
-- O pulo liga o funil PADRÃO, que agora é a Cotação. As etapas do Pedidos
-- ("Pago" ganha, "Cancelado" perde) deixaram de existir como ganho e perda.
create or replace function public.fn_ligar_funil_pulado() returns trigger
  language plpgsql
  security definer
  set search_path to 'public', 'pg_temp'
as $$
declare
  v_pipeline_id uuid;
begin
  select id
    into v_pipeline_id
    from public.crm_pipelines
   where organization_id = new.id
     and is_default
     and coalesce(is_archived, false) = false
   order by position
   limit 1;

  if v_pipeline_id is null then
    return new;
  end if;

  update public.crm_stages s
     set agent_stage_hint = v.hint
    from (values
           ('em_negociacao', 'negotiating'),
           ('aprovada',      'won'),
           ('recusada',      'lost')
         ) as v(slug, hint)
   where s.pipeline_id = v_pipeline_id
     and s.slug = v.slug
     and s.agent_stage_hint is null
     and (v.hint <> 'won' or s.is_won)
     and (v.hint <> 'lost' or s.is_lost)
     and not exists (
           select 1
             from public.crm_stages ocupada
            where ocupada.pipeline_id = s.pipeline_id
              and ocupada.agent_stage_hint = v.hint
              and coalesce(ocupada.is_archived, false) = false
         );

  return new;
end$$;

revoke execute on function public.fn_ligar_funil_pulado() from public, anon, authenticated;
grant execute on function public.fn_ligar_funil_pulado() to service_role;

notify pgrst, 'reload schema';
