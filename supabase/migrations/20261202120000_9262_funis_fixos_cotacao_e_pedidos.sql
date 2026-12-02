-- manifest: **Toda organização tem os funis fixos "Cotação" e "Pedidos", e eles não saem.** `crm_pipelines` ganha `system_kind` (`cotacao` | `pedidos`, único por organização); `fn_garantir_funis_do_sistema` cria os que faltam (ou adota o funil de mesmo slug), o gatilho de organização nova passa a semear os dois e o backfill cobre as organizações existentes. `trg_proteger_funil_do_sistema` recusa (PT403) excluir, arquivar, renomear, trocar o slug ou desmarcar um funil do sistema — só a exclusão da própria organização o leva junto. As etapas continuam livres. Idempotente.
-- ---- funis fixos: Cotação e Pedidos (migration 9262) ----
--
-- ─── A decisão (do dono do fork, 02/12/2026) ──────────────────────────────
--
-- Toda instalação tem dois funis obrigatórios: "Cotação" e "Pedidos". O
-- usuário cria quantos funis extras quiser, mas nunca remove nenhum destes.
-- O NOME é fixo; as ETAPAS são livres (cada empresa ajusta as colunas).
--
-- ─── O desenho ────────────────────────────────────────────────────────────
--
--   crm_pipelines.system_kind text — `cotacao` | `pedidos` | null.
--
-- Coluna de papel, como `is_default` e `is_client_pipeline` já são, com índice
-- único parcial: quem cobra "um de cada por organização" é o banco. `text` +
-- CHECK, não enum (doutrina do repo).
--
-- A PROTEÇÃO É DO BANCO, não só da rota: o PostgREST deixa um manager escrever
-- em `crm_pipelines` direto pela REST (policy `crm_pipelines_manager_write`),
-- e a rota `/api/v1/pipelines/[id]` é só uma das portas. O gatilho
-- `trg_proteger_funil_do_sistema` vale para os papéis do PostgREST (`anon`,
-- `authenticated`, `service_role`) — não para o dono do banco — e recusa com
-- `PT403`:
--
--   DELETE                      — salvo quando a ORGANIZAÇÃO já não existe:
--                                 é a cascata de excluir a organização inteira,
--                                 que precisa continuar funcionando;
--   is_archived false → true    — arquivar é remover da lista;
--   name / slug alterados       — o nome é fixo;
--   system_kind alterado        — desmarcar seria a porta dos fundos das três
--                                 recusas acima. (null → tipo é aceito: é o que
--                                 o backfill faz ao ADOTAR um funil existente,
--                                 e o índice único impede um segundo.)
--
-- `is_default`, `is_client_pipeline`, `position`, `description`, `vocabulary`
-- e `settings` seguem livres.
--
-- ─── Quem cria ────────────────────────────────────────────────────────────
--
-- `fn_garantir_funis_do_sistema(org)` é a ÚNICA fonte das duas sementes, usada
-- pelo gatilho de organização nova e pelo backfill. Para cada tipo:
--
--   1. já existe funil com esse `system_kind`  → nada;
--   2. existe funil com o slug `cotacao`/`pedidos` → ADOTA (marca, tira do
--      arquivo, fixa o nome). É o "Pedidos" que o gatilho antigo semeou, e o
--      "Cotação" que uma empresa já tenha criado à mão — sem duplicar quadro;
--   3. senão → CRIA, com as etapas padrão, no fim da lista.
--
-- O "Pedidos" continua nascendo como funil PADRÃO numa organização nova (é o
-- contrato que `quadro-do-onboarding` e a 0621 medem: 8 etapas, mesmas slugs).
-- No backfill, o padrão de quem já tem um não muda.
--
-- ─── Reaplicação ──────────────────────────────────────────────────────────
--
-- `add column if not exists`, constraint e índice condicionais, `create or
-- replace function`, `drop trigger if exists` + `create trigger`. O backfill
-- passa pelo passo 1 na segunda vez e não escreve nada.

alter table public.crm_pipelines
  add column if not exists system_kind text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.crm_pipelines'::regclass
       and conname  = 'crm_pipelines_system_kind_conhecido'
  ) then
    alter table public.crm_pipelines
      add constraint crm_pipelines_system_kind_conhecido
      check (system_kind is null or system_kind in ('cotacao', 'pedidos'));
  end if;
end
$$;

create unique index if not exists uniq_crm_pipelines_org_system_kind
  on public.crm_pipelines (organization_id, system_kind)
  where (system_kind is not null);

comment on column public.crm_pipelines.system_kind is
  'Funil fixo do sistema (migration 9262): cotacao | pedidos | null. Toda organizacao tem um de cada; '
  'o gatilho trg_proteger_funil_do_sistema recusa excluir, arquivar, renomear ou desmarcar. '
  'As etapas sao livres. Null = funil criado pelo usuario.';

-- ─── a semente única ──────────────────────────────────────────────────────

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

    -- 2. adotar o funil que já ocupa o slug (o slug é único por organização).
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

    -- 3. criar.
    if v_tipo = 'cotacao' then
      v_etapas := jsonb_build_array(
        jsonb_build_object('nome', 'Nova solicitação', 'slug', 'nova_solicitacao', 'won', false, 'lost', false),
        jsonb_build_object('nome', 'Em elaboração',    'slug', 'em_elaboracao',    'won', false, 'lost', false),
        jsonb_build_object('nome', 'Enviada',          'slug', 'enviada',          'won', false, 'lost', false),
        jsonb_build_object('nome', 'Em negociação',    'slug', 'em_negociacao',    'won', false, 'lost', false),
        jsonb_build_object('nome', 'Aprovada',         'slug', 'aprovada',         'won', true,  'lost', false),
        jsonb_build_object('nome', 'Recusada',         'slug', 'recusada',         'won', false, 'lost', true));
    else
      -- As MESMAS oito etapas que o gatilho semeia desde sempre: a 0621 liga
      -- três delas pelo slug quando o onboarding é pulado.
      v_etapas := jsonb_build_array(
        jsonb_build_object('nome', 'Carrinho abandonado',  'slug', 'carrinho_abandonado',  'won', false, 'lost', false),
        jsonb_build_object('nome', 'Aguardando pagamento', 'slug', 'aguardando_pagamento', 'won', false, 'lost', false),
        jsonb_build_object('nome', 'Pago',                 'slug', 'pago',                 'won', true,  'lost', false),
        jsonb_build_object('nome', 'Em separação',         'slug', 'em_separacao',         'won', false, 'lost', false),
        jsonb_build_object('nome', 'Enviado',              'slug', 'enviado',              'won', false, 'lost', false),
        jsonb_build_object('nome', 'Entregue',             'slug', 'entregue',             'won', false, 'lost', false),
        jsonb_build_object('nome', 'Pós-venda',            'slug', 'pos_venda',            'won', false, 'lost', false),
        jsonb_build_object('nome', 'Cancelado',            'slug', 'cancelado',            'won', false, 'lost', true));
    end if;

    -- Organização nova (sem funil nenhum): Cotação em 500 e Pedidos em 1000,
    -- Cotação antes porque vem antes no processo. Organização existente: no
    -- fim da lista, sem empurrar o quadro de ninguém.
    if exists (select 1 from public.crm_pipelines where organization_id = p_organization_id) then
      select coalesce(max(position), 0) + 1000 into v_position
        from public.crm_pipelines where organization_id = p_organization_id;
    else
      v_position := case v_tipo when 'cotacao' then 500 else 1000 end;
    end if;

    -- Só o Pedidos vira padrão, e só quando a organização ainda não tem um
    -- (`uniq_crm_pipelines_org_default` é imediato).
    v_padrao := v_tipo = 'pedidos' and not exists (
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

-- Duas origens de EXECUTE (PUBLIC e o default ACL para `anon`) saem. Fica para
-- `service_role` (quem cria organização) e `authenticated`: a função NÃO é
-- security definer, então roda sob a RLS de quem chama e só alcança a própria
-- organização — e o pior que ela faz é garantir dois funis que já deviam existir.
revoke execute on function public.fn_garantir_funis_do_sistema(uuid) from public, anon;
grant  execute on function public.fn_garantir_funis_do_sistema(uuid) to authenticated, service_role;

-- O gatilho de organização nova passa a semear os DOIS.
create or replace function public.fn_seed_default_pipeline_for_org() returns trigger
  language plpgsql
  set search_path to 'public', 'pg_temp'
as $$
begin
  perform public.fn_garantir_funis_do_sistema(new.id);
  return new;
end$$;

-- ─── a guarda ─────────────────────────────────────────────────────────────

create or replace function public.fn_proteger_funil_do_sistema() returns trigger
  language plpgsql
  set search_path to 'public', 'pg_temp'
as $$
begin
  -- A garantia é sobre os papéis que o PostgREST assume — a tela, a API e o
  -- servidor do app —, nunca absoluta: o dono do banco (`postgres`, em
  -- migration, manutenção e nos invariantes) pode tudo, como em qualquer
  -- tabela. É a mesma régua da auditoria append-only (migration 0258).
  if current_user not in ('anon', 'authenticated', 'service_role') then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if old.system_kind is null then
      return old;
    end if;
    -- Cascata da exclusão da ORGANIZAÇÃO: a linha dela já sumiu nesta
    -- instrução, e o funil precisa ir junto.
    if not exists (select 1 from public.organizations where id = old.organization_id) then
      return old;
    end if;
    raise exception 'O funil «%» é fixo do sistema e não pode ser excluído.', old.name
      using errcode = 'PT403', hint = 'funil_do_sistema_protegido';
  end if;

  -- UPDATE
  if old.system_kind is null then
    return new;
  end if;

  if new.system_kind is distinct from old.system_kind then
    raise exception 'O funil «%» é fixo do sistema e não pode deixar de ser.', old.name
      using errcode = 'PT403', hint = 'funil_do_sistema_protegido';
  end if;
  if new.is_archived and not old.is_archived then
    raise exception 'O funil «%» é fixo do sistema e não pode ser arquivado.', old.name
      using errcode = 'PT403', hint = 'funil_do_sistema_protegido';
  end if;
  if new.name is distinct from old.name or new.slug is distinct from old.slug then
    raise exception 'O funil «%» é fixo do sistema e não pode ser renomeado.', old.name
      using errcode = 'PT403', hint = 'funil_do_sistema_protegido';
  end if;

  return new;
end$$;

-- Função de gatilho: ninguém a chama por RPC.
revoke execute on function public.fn_proteger_funil_do_sistema() from public, anon, authenticated;
grant  execute on function public.fn_proteger_funil_do_sistema() to service_role;

drop trigger if exists trg_proteger_funil_do_sistema on public.crm_pipelines;
create trigger trg_proteger_funil_do_sistema
  before update or delete on public.crm_pipelines
  for each row execute function public.fn_proteger_funil_do_sistema();

-- ─── backfill: toda organização existente ganha os dois ───────────────────

do $$
declare
  r record;
begin
  for r in select id from public.organizations loop
    perform public.fn_garantir_funis_do_sistema(r.id);
  end loop;
end
$$;

-- ─── o onboarding não reescreve mais um funil fixo ────────────────────────
--
-- O passo "funil" do wizard (0156) trocava NOME e etapas do funil padrão —
-- que numa organização nova é o "Pedidos". Com o nome fixo, a guarda acima o
-- recusaria. Decisão do dono do fork: o quadro do ramo nasce num funil NOVO,
-- que passa a ser o padrão; Cotação e Pedidos ficam intactos ao lado.
--
-- Quem REFAZ o passo chega com o funil que a primeira passada criou (ele é o
-- padrão agora, e não é fixo): esse continua sendo reescrito no lugar, com as
-- mesmas recusas de sempre (negócio dentro, etapa usada por webhook).
--
-- A resposta ganha `pipeline_id` — o funil que recebeu o quadro —, que é o
-- que o wizard registra no estado do onboarding.
create or replace function public.fn_aplicar_quadro_do_onboarding(
  p_organization_id uuid,
  p_pipeline_id uuid,
  p_nome text,
  p_slug text,
  p_etapas jsonb
) returns jsonb
  language plpgsql
  security definer
  set search_path to 'public', 'pg_temp'
as $$
declare
  v_system   text;
  v_negocios bigint;
  v_fontes   bigint;
  v_criadas  bigint;
  v_destino  uuid;
begin
  -- O funil é DESTA organização? A função roda como `postgres` e passa por cima
  -- da RLS; o filtro de tenant é responsabilidade dela.
  select system_kind into v_system
    from public.crm_pipelines
   where id = p_pipeline_id and organization_id = p_organization_id;
  if not found then
    return jsonb_build_object('ok', false, 'motivo', 'funil_nao_encontrado');
  end if;

  if v_system is not null then
    -- Funil fixo: o quadro do ramo vai para um funil NOVO.
    if exists (
      select 1 from public.crm_pipelines
       where organization_id = p_organization_id and slug = p_slug
    ) then
      return jsonb_build_object('ok', false, 'motivo', 'nome_em_uso');
    end if;

    insert into public.crm_pipelines (organization_id, name, slug, is_default, position)
    select p_organization_id, p_nome, p_slug, false,
           -- primeiro da lista: é o quadro de trabalho da empresa.
           coalesce(min(position), 1000) / 2
      from public.crm_pipelines
     where organization_id = p_organization_id
    returning id into v_destino;

    insert into public.crm_stages
      (organization_id, pipeline_id, name, slug, position, is_won, is_lost, agent_stage_hint)
    select p_organization_id,
           v_destino,
           e->>'nome',
           e->>'slug',
           (e->>'position')::numeric,
           coalesce((e->>'is_won')::boolean, false),
           coalesce((e->>'is_lost')::boolean, false),
           nullif(e->>'agent_stage_hint', '')
      from jsonb_array_elements(p_etapas) as e;
    get diagnostics v_criadas = row_count;

    -- `uniq_crm_pipelines_org_default` é imediato: libera o antigo ANTES.
    update public.crm_pipelines
       set is_default = false
     where organization_id = p_organization_id
       and is_default
       and id <> v_destino;
    update public.crm_pipelines
       set is_default = true
     where id = v_destino;

    return jsonb_build_object('ok', true, 'etapas', v_criadas, 'pipeline_id', v_destino);
  end if;

  -- Funil comum (o que uma passada anterior do wizard criou): reescreve no lugar.
  select count(*) into v_negocios
    from public.crm_leads
   where pipeline_id = p_pipeline_id
     and organization_id = p_organization_id;

  if v_negocios > 0 then
    return jsonb_build_object('ok', false, 'motivo', 'funil_com_negocios', 'quantos', v_negocios);
  end if;

  -- ON DELETE CASCADE: sem esta recusa, trocar as colunas apaga a fonte inteira.
  select count(*) into v_fontes
    from public.webhook_sources w
    join public.crm_stages s on s.id = w.default_stage_id
   where s.pipeline_id = p_pipeline_id;

  if v_fontes > 0 then
    return jsonb_build_object('ok', false, 'motivo', 'etapa_em_uso_por_webhook', 'quantos', v_fontes);
  end if;

  delete from public.crm_stages
   where pipeline_id = p_pipeline_id
     and organization_id = p_organization_id;

  insert into public.crm_stages
    (organization_id, pipeline_id, name, slug, position, is_won, is_lost, agent_stage_hint)
  select p_organization_id,
         p_pipeline_id,
         e->>'nome',
         e->>'slug',
         (e->>'position')::numeric,
         coalesce((e->>'is_won')::boolean, false),
         coalesce((e->>'is_lost')::boolean, false),
         nullif(e->>'agent_stage_hint', '')
    from jsonb_array_elements(p_etapas) as e;
  get diagnostics v_criadas = row_count;

  update public.crm_pipelines
     set name = p_nome,
         slug = p_slug,
         updated_at = now()
   where id = p_pipeline_id
     and organization_id = p_organization_id;

  return jsonb_build_object('ok', true, 'etapas', v_criadas, 'pipeline_id', p_pipeline_id);
end$$;

-- As três origens de EXECUTE, como na 0156: só o service role a chama.
revoke execute on function public.fn_aplicar_quadro_do_onboarding(uuid, uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.fn_aplicar_quadro_do_onboarding(uuid, uuid, text, text, jsonb)
  to service_role;

notify pgrst, 'reload schema';
