-- Additive manual ledger. All amounts are integer minor units; currencies never mix.
create table public.finance_accounts (
 owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
 id uuid not null, name text not null check(length(btrim(name)) between 1 and 60),
 kind text not null check(kind in ('cash','bank','ewallet','other')),
 currency text not null check(currency in ('MYR','USD','SGD','CNY','EUR','GBP')),
 opening_minor bigint not null default 0 check(abs(opening_minor)<=100000000000),
 archived boolean not null default false, version integer not null default 1 check(version>0),
 primary key(owner_id,id)
);
create unique index finance_accounts_owner_name on public.finance_accounts(owner_id,lower(name));
create table public.finance_entries (
 owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
 id uuid not null, kind text not null check(kind in ('expense','income','transfer')),
 amount_minor bigint not null check(amount_minor between 1 and 100000000000),
 entry_date date not null check(entry_date between date '1900-01-01' and date '9998-12-31'),
 account_id uuid not null, to_account_id uuid, category text check(length(btrim(category)) between 1 and 60),
 note text not null default '' check(length(note)<=1000), version integer not null default 1 check(version>0),
 primary key(owner_id,id),
 foreign key(owner_id,account_id) references public.finance_accounts(owner_id,id) on delete restrict,
 foreign key(owner_id,to_account_id) references public.finance_accounts(owner_id,id) on delete restrict,
 check((kind='transfer' and to_account_id is not null and to_account_id<>account_id and category is null)
    or (kind<>'transfer' and to_account_id is null and category is not null))
);
create index finance_entries_owner_date on public.finance_entries(owner_id,entry_date desc,id desc);
create index finance_entries_owner_source on public.finance_entries(owner_id,account_id);
create index finance_entries_owner_destination on public.finance_entries(owner_id,to_account_id) where to_account_id is not null;
create table public.finance_budgets (
 owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
 month text not null check(month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and month between '1900-01' and '9998-12'),
 currency text not null check(currency in ('MYR','USD','SGD','CNY','EUR','GBP')),
 amount_minor bigint not null check(amount_minor between 0 and 100000000000),
 primary key(owner_id,month,currency)
);
alter table public.finance_accounts enable row level security;
alter table public.finance_entries enable row level security;
alter table public.finance_budgets enable row level security;
create policy finance_accounts_owner on public.finance_accounts to authenticated using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
create policy finance_entries_owner on public.finance_entries to authenticated using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
create policy finance_budgets_owner on public.finance_budgets to authenticated using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
revoke all on public.finance_accounts,public.finance_entries,public.finance_budgets from anon;
grant select,insert,update,delete on public.finance_accounts,public.finance_entries,public.finance_budgets to authenticated;

create function public.planner_finance_guard() returns trigger language plpgsql security invoker set search_path='' as $$
declare a public.finance_accounts; b public.finance_accounts; old_source uuid; old_destination uuid;
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('finance:'||auth.uid()::text,0));
 if tg_table_name='finance_accounts' then
  if new.currency<>old.currency and exists(select 1 from public.finance_entries where owner_id=new.owner_id and (account_id=new.id or to_account_id=new.id)) then
   raise sqlstate 'PT409' using message='An account with entries must keep its currency.';
  end if;
 else
  if tg_op='UPDATE' then old_source:=old.account_id;old_destination:=old.to_account_id;end if;
  select * into a from public.finance_accounts where owner_id=new.owner_id and id=new.account_id;
  if a.id is null then raise sqlstate 'PT422' using message='Account not found.';end if;
  if a.archived and new.account_id is distinct from old_source then raise sqlstate 'PT422' using message='Choose an active account.';end if;
  if new.kind='transfer' then
   select * into b from public.finance_accounts where owner_id=new.owner_id and id=new.to_account_id;
   if b.id is null or b.currency<>a.currency then raise sqlstate 'PT422' using message='Transfers need two accounts in the same currency.';end if;
   if b.archived and new.to_account_id is distinct from old_destination then raise sqlstate 'PT422' using message='Choose an active account.';end if;
  end if;
 end if;
 return new;
end $$;
create trigger finance_accounts_guard before update on public.finance_accounts for each row execute function public.planner_finance_guard();
create trigger finance_entries_guard before insert or update on public.finance_entries for each row execute function public.planner_finance_guard();

create function public.planner_finance_export() returns jsonb language sql stable security invoker set search_path='' as $$
 select jsonb_build_object(
 'accounts',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'kind',kind,'currency',currency,'openingMinor',opening_minor,'archived',archived,'version',version) order by lower(name),id) from public.finance_accounts where owner_id=(select auth.uid())),'[]'::jsonb),
 'entries',coalesce((select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'amountMinor',amount_minor,'date',entry_date,'accountId',account_id,'toAccountId',to_account_id,'category',category,'note',note,'version',version) order by entry_date desc,id desc) from public.finance_entries where owner_id=(select auth.uid())),'[]'::jsonb),
 'budgets',coalesce((select jsonb_agg(jsonb_build_object('month',month,'currency',currency,'amountMinor',amount_minor)) from public.finance_budgets where owner_id=(select auth.uid())),'[]'::jsonb));
$$;

create function public.planner_finance_snapshot(query jsonb) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare m date:=(query->>'month'||'-01')::date; c text:=query->>'currency'; result jsonb;
begin
 with accounts as (
  select a.*,a.opening_minor+coalesce((select sum(case when e.account_id=a.id then case when e.kind='income' then e.amount_minor else -e.amount_minor end else 0 end + case when e.to_account_id=a.id then e.amount_minor else 0 end) from public.finance_entries e where e.owner_id=a.owner_id and (e.account_id=a.id or e.to_account_id=a.id)),0) as balance
  from public.finance_accounts a where a.owner_id=(select auth.uid())
 ), entries as (
  select e.* from public.finance_entries e join accounts a on a.id=e.account_id where e.owner_id=(select auth.uid()) and a.currency=c
 ), monthly as (select * from entries where entry_date>=m and entry_date<(m+interval '1 month')),
 filtered as (
  select e.* from monthly e where (coalesce(query->>'kind','all')='all' or e.kind=query->>'kind')
   and (nullif(query->>'accountId','') is null or e.account_id=(query->>'accountId')::uuid or e.to_account_id=(query->>'accountId')::uuid)
   and (nullif(query->>'category','') is null or e.category=query->>'category')
   and (coalesce(query->>'q','')='' or position(lower(query->>'q') in lower(concat_ws(' ',e.note,e.category,(select name from accounts where id=e.account_id),(select name from accounts where id=e.to_account_id))))>0)
 ), category_totals as (select category,sum(amount_minor) as amount from monthly where kind='expense' group by category),
 months as (select (m+(i||' months')::interval)::date as d from generate_series(-5,0) i)
 select jsonb_build_object(
  'month',query->>'month','currency',c,
  'accounts',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'kind',kind,'currency',currency,'openingMinor',opening_minor,'archived',archived,'version',version,'balanceMinor',balance) order by archived,lower(name),id) from accounts),'[]'::jsonb),
  'entries',coalesce((select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'amountMinor',amount_minor,'date',entry_date,'accountId',account_id,'toAccountId',to_account_id,'category',category,'note',note,'version',version) order by entry_date desc,id desc) from (select * from filtered order by entry_date desc,id desc limit 50 offset coalesce((query->>'offset')::integer,0)) page),'[]'::jsonb),
  'total',(select count(*) from filtered),
  'summary',jsonb_build_object('incomeMinor',coalesce((select sum(amount_minor) from monthly where kind='income'),0),'expenseMinor',coalesce((select sum(amount_minor) from monthly where kind='expense'),0),'balanceMinor',coalesce((select sum(balance) from accounts where currency=c),0),'budgetMinor',coalesce((select amount_minor from public.finance_budgets where owner_id=(select auth.uid()) and month=query->>'month' and currency=c),0)),
  'categories',coalesce((select jsonb_agg(jsonb_build_object('name',category,'amountMinor',amount) order by amount desc,category) from category_totals),'[]'::jsonb),
  'categoryOptions',coalesce((select jsonb_agg(jsonb_build_object('kind',kind,'name',category) order by kind,category) from (select distinct kind,category from public.finance_entries where owner_id=(select auth.uid()) and kind<>'transfer') options),'[]'::jsonb),
  'trend',(select jsonb_agg(jsonb_build_object('month',to_char(d,'YYYY-MM'),'incomeMinor',coalesce((select sum(amount_minor) from entries where kind='income' and entry_date>=d and entry_date<d+interval '1 month'),0),'expenseMinor',coalesce((select sum(amount_minor) from entries where kind='expense' and entry_date>=d and entry_date<d+interval '1 month'),0)) order by d) from months)
 ) into result;
 return result;
end $$;

create function public.planner_finance_copy_id(key text,kind text,id text) returns uuid language sql immutable security invoker set search_path='' as $$
 select (left(h,8)||'-'||substr(h,9,4)||'-4'||substr(h,14,3)||'-8'||substr(h,18,3)||'-'||substr(h,21))::uuid from (select md5(key||':'||kind||':'||id) h) v;
$$;
create function public.planner_finance_apply(command jsonb) returns void language plpgsql security invoker set search_path='' as $$
declare u uuid:=auth.uid(); op text:=command->>'type'; v jsonb; a public.finance_accounts; e public.finance_entries; expected integer:=(command->>'expectedVersion')::integer; target uuid; archived_ids uuid[]; created_ids uuid[]:=array[]::uuid[]; id_map jsonb:='{}'::jsonb; affected integer; copy_mode boolean:=coalesce((command->>'asCopy')::boolean,false); copy_key text:=coalesce(command->>'restoreKey',gen_random_uuid()::text);
begin
 if u is null then raise sqlstate 'PT401' using message='Sign in again.';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('finance:'||u::text,0));
 if op in ('account.save','entry.save','account.delete','entry.delete') and (expected is null or expected<0) then raise sqlstate 'PT422' using message='Expected version is required.';end if;
 if op='account.save' then
  v:=command->'account';target:=(v->>'id')::uuid;
  select * into a from public.finance_accounts where owner_id=u and id=target for update;
  if coalesce(a.version,0)<>expected then raise sqlstate 'PT409' using message='This record changed elsewhere. Reload before trying again.';end if;
  if a.id is null then
   if (select count(*) from public.finance_accounts where owner_id=u)>=100 then raise sqlstate 'PT422' using message='You can have up to 100 accounts.';end if;
   insert into public.finance_accounts(owner_id,id,name,kind,currency,opening_minor,archived) values(u,target,btrim(v->>'name'),v->>'kind',v->>'currency',(v->>'openingMinor')::bigint,(v->>'archived')::boolean);
  else
   update public.finance_accounts set name=btrim(v->>'name'),kind=v->>'kind',currency=v->>'currency',opening_minor=(v->>'openingMinor')::bigint,archived=(v->>'archived')::boolean,version=version+1 where owner_id=u and id=target;
  end if;
 elsif op='entry.save' then
  v:=command->'entry';target:=(v->>'id')::uuid;
  select * into e from public.finance_entries where owner_id=u and id=target for update;
  if coalesce(e.version,0)<>expected then raise sqlstate 'PT409' using message='This record changed elsewhere. Reload before trying again.';end if;
  if e.id is null then
   if (select count(*) from public.finance_entries where owner_id=u)>=20000 then raise sqlstate 'PT422' using message='This ledger has reached its 20,000 entry limit.';end if;
   insert into public.finance_entries(owner_id,id,kind,amount_minor,entry_date,account_id,to_account_id,category,note) values(u,target,v->>'kind',(v->>'amountMinor')::bigint,(v->>'date')::date,(v->>'accountId')::uuid,(v->>'toAccountId')::uuid,v->>'category',v->>'note');
  else
   update public.finance_entries set kind=v->>'kind',amount_minor=(v->>'amountMinor')::bigint,entry_date=(v->>'date')::date,account_id=(v->>'accountId')::uuid,to_account_id=(v->>'toAccountId')::uuid,category=v->>'category',note=v->>'note',version=version+1 where owner_id=u and id=target;
  end if;
 elsif op in ('account.delete','entry.delete') then
  target:=(command->>'id')::uuid;
  if op='account.delete' then
   select * into a from public.finance_accounts where owner_id=u and id=target for update;
   if a.id is null then raise sqlstate 'PT404' using message='Account not found.';end if;
   if a.version<>expected then raise sqlstate 'PT409' using message='This account changed elsewhere. Reload before trying again.';end if;
   if exists(select 1 from public.finance_entries where owner_id=u and (account_id=target or to_account_id=target)) then raise sqlstate 'PT409' using message='This account has entries. Archive it to keep your history.';end if;
   delete from public.finance_accounts where owner_id=u and id=target;
  else
   select * into e from public.finance_entries where owner_id=u and id=target for update;
   if e.id is null then raise sqlstate 'PT404' using message='Entry not found.';end if;
   if e.version<>expected then raise sqlstate 'PT409' using message='This entry changed elsewhere. Reload before trying again.';end if;
   delete from public.finance_entries where owner_id=u and id=target;
  end if;
 elsif op='budget.set' then
  v:=command->'budget';if not exists(select 1 from public.finance_budgets where owner_id=u and month=v->>'month' and currency=v->>'currency') and (select count(*) from public.finance_budgets where owner_id=u)>=2000 then raise sqlstate 'PT422' using message='This ledger has reached its budget limit.';end if;insert into public.finance_budgets(owner_id,month,currency,amount_minor) values(u,v->>'month',v->>'currency',(v->>'amountMinor')::bigint) on conflict(owner_id,month,currency) do update set amount_minor=excluded.amount_minor;
 elsif op='restore' then
  archived_ids:=array(select id from public.finance_accounts where owner_id=u and archived);
  update public.finance_accounts set archived=false where owner_id=u and archived;
  for v in select value from jsonb_array_elements(command->'ledger'->'accounts') loop
   target:=case when copy_mode then public.planner_finance_copy_id(copy_key,'account',v->>'id') else (v->>'id')::uuid end;
   id_map:=id_map||jsonb_build_object(v->>'id',target);
   if exists(select 1 from public.finance_accounts where owner_id=u and id=target and currency<>v->>'currency') then raise sqlstate 'PT409' using message='An existing account has a different currency from this backup.';end if;
   insert into public.finance_accounts(owner_id,id,name,kind,currency,opening_minor,archived,version) values(u,target,case when copy_mode then left(v->>'name',46)||' · '||left(target::text,6) else v->>'name' end,v->>'kind',v->>'currency',(v->>'openingMinor')::bigint,false,(v->>'version')::integer) on conflict(owner_id,id) do nothing;
   get diagnostics affected=row_count;if affected>0 then created_ids:=array_append(created_ids,target);end if;
  end loop;
  for v in select value from jsonb_array_elements(command->'ledger'->'entries') loop
   insert into public.finance_entries(owner_id,id,kind,amount_minor,entry_date,account_id,to_account_id,category,note,version) values(u,case when copy_mode then public.planner_finance_copy_id(copy_key,'entry',v->>'id') else (v->>'id')::uuid end,v->>'kind',(v->>'amountMinor')::bigint,(v->>'date')::date,(id_map->>(v->>'accountId'))::uuid,(id_map->>(v->>'toAccountId'))::uuid,v->>'category',v->>'note',(v->>'version')::integer) on conflict(owner_id,id) do nothing;
  end loop;
  update public.finance_accounts set archived=true where owner_id=u and (id=any(archived_ids) or (id=any(created_ids) and id in(select (id_map->>(value->>'id'))::uuid from jsonb_array_elements(command->'ledger'->'accounts') where (value->>'archived')::boolean)));
  for v in select value from jsonb_array_elements(command->'ledger'->'budgets') loop
   insert into public.finance_budgets(owner_id,month,currency,amount_minor) values(u,v->>'month',v->>'currency',(v->>'amountMinor')::bigint) on conflict(owner_id,month,currency) do nothing;
  end loop;
  if (select count(*) from public.finance_accounts where owner_id=u)>100 or (select count(*) from public.finance_entries where owner_id=u)>20000 or (select count(*) from public.finance_budgets where owner_id=u)>2000 then raise sqlstate 'PT422' using message='This import exceeds the ledger limits. No Money records were changed.';end if;
 else raise sqlstate 'PT422' using message='Unknown ledger command.';
 end if;
end $$;
revoke all on function public.planner_finance_guard(),public.planner_finance_export(),public.planner_finance_snapshot(jsonb),public.planner_finance_apply(jsonb) from public,anon;
grant execute on function public.planner_finance_export(),public.planner_finance_snapshot(jsonb),public.planner_finance_apply(jsonb) to authenticated;
comment on table public.finance_entries is 'Manual bookkeeping only. A transfer is one atomic row and never contributes to income or expense. Amounts are integer minor units.';

revoke all on function public.planner_finance_copy_id(text,text,text) from public,anon;
grant execute on function public.planner_finance_copy_id(text,text,text) to authenticated;
