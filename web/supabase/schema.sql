-- ============================================================================
-- StemLab RX SaaS — Hardened PostgreSQL Schema (Supabase)
-- Security guarantees:
-- 1. Strict Row Level Security (RLS) on all tables.
-- 2. Users CANNOT directly UPDATE their own credit balance or payment status.
-- 3. Credit deductions, refunds, and payment top-ups are atomic SECURITY DEFINER
--    functions callable ONLY by `service_role` (server-side API routes).
-- ============================================================================

create extension if not exists "pgcrypto";

-- 1. User Profiles & Credit Balance
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  credits integer not null default 2 check (credits >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

-- Users may ONLY read their own profile (NO insert/update/delete policy for authenticated role)
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own"
  on public.profiles for select
  to authenticated
  using (auth.uid() = id);

-- Auto-create profile with 2 free starter credits when a user signs up
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, credits)
  values (new.id, coalesce(new.email, ''), 2)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 2. Separation Jobs Audit Log
create table if not exists public.separation_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  filename text not null,
  model_id text not null,
  shifts integer not null default 1,
  credits_charged integer not null check (credits_charged >= 0),
  status text not null default 'processing' check (status in ('processing', 'completed', 'failed', 'refunded')),
  elapsed_sec numeric(8, 2),
  created_at timestamptz not null default now()
);

alter table public.separation_jobs enable row level security;

drop policy if exists "jobs_select_own" on public.separation_jobs;
create policy "jobs_select_own"
  on public.separation_jobs for select
  to authenticated
  using (auth.uid() = user_id);

-- 3. Payment Orders (Midtrans QRIS / E-Wallet / VA)
create table if not exists public.payment_orders (
  order_id text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  package_id text not null,
  credits_amount integer not null check (credits_amount > 0),
  gross_amount integer not null check (gross_amount > 0),
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'expired')),
  midtrans_transaction_id text,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.payment_orders enable row level security;

drop policy if exists "orders_select_own" on public.payment_orders;
create policy "orders_select_own"
  on public.payment_orders for select
  to authenticated
  using (auth.uid() = user_id);

-- 4. Atomic Credit Deduction (prevents race-condition double-spend)
create or replace function public.deduct_credits_atomic(
  p_user_id uuid,
  p_cost integer
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_remaining integer;
begin
  if p_cost <= 0 then
    raise exception 'invalid_cost';
  end if;

  update public.profiles
  set credits = credits - p_cost,
      updated_at = now()
  where id = p_user_id
    and credits >= p_cost
  returning credits into v_remaining;

  if not found then
    return -1; -- insufficient credits
  end if;

  return v_remaining;
end;
$$;

-- 5. Atomic Credit Refund (called automatically if GPU worker fails)
create or replace function public.refund_credits_atomic(
  p_user_id uuid,
  p_amount integer
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_remaining integer;
begin
  if p_amount <= 0 then
    raise exception 'invalid_refund';
  end if;

  update public.profiles
  set credits = credits + p_amount,
      updated_at = now()
  where id = p_user_id
  returning credits into v_remaining;

  return coalesce(v_remaining, 0);
end;
$$;

-- 6. Idempotent Payment Settlement (prevents webhook replay attacks)
create or replace function public.settle_payment_atomic(
  p_order_id text,
  p_transaction_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_credits integer;
begin
  update public.payment_orders
  set status = 'paid',
      midtrans_transaction_id = p_transaction_id,
      paid_at = now()
  where order_id = p_order_id
    and status = 'pending'
  returning user_id, credits_amount into v_user_id, v_credits;

  if not found then
    return false; -- already paid or not found
  end if;

  update public.profiles
  set credits = credits + v_credits,
      updated_at = now()
  where id = v_user_id;

  return true;
end;
$$;

-- Lock down RPC execution strictly to service_role (revoke from anon & authenticated)
revoke all on function public.deduct_credits_atomic(uuid, integer) from public, anon, authenticated;
grant execute on function public.deduct_credits_atomic(uuid, integer) to service_role;

revoke all on function public.refund_credits_atomic(uuid, integer) from public, anon, authenticated;
grant execute on function public.refund_credits_atomic(uuid, integer) to service_role;

revoke all on function public.settle_payment_atomic(text, text) from public, anon, authenticated;
grant execute on function public.settle_payment_atomic(text, text) to service_role;
