# HD-MEM-002 — Пропозиція: структурована пам'ять бюджету подарунка (НЕ ЗАСТОСОВАНО)

Статус: **пропозиція для review**. Файл навмисно лежить у `docs/proposals/`, а не в `supabase/migrations/`, щоб жоден CI / Supabase Preview / `db push` не міг його застосувати. Він не потрібен для поточного патча.

## 1. Навіщо (і чому не зараз)
Поточний патч (`assistant-2026-11-28.1`) отримує бюджет **на читанні** з власних повідомлень користувача про цю людину:
- `happy_chat_turns` + `person_happy_conversations`;
- RLS-клієнт + `user_id` + `person_id`;
- Postgres-префільтр `imatch`, щонайбільше 100 бюджетних повідомлень на таблицю.

Він уже покриває логічні поля: user, person, тип `gift_budget`, сума або діапазон, валюта, подія, джерело (`sourceTurnId`), час, вердикт застосовності. Видалення узгоджене: видалив повідомлення — зник і бюджет. Окремої прихованої копії немає.

Структурована таблиця знадобиться лише якщо власник ухвалить **хоча б одне** з рішень:
1. Бюджет має переживати очищення / ретенцію розмов. Це змінює семантику видалення, тож потрібна окрема UI-кнопка «забути бюджет».
2. Потрібен UI перегляду / редагування бюджетів (налаштування пам'яті людини).
3. Бюджет має бути прив'язаний до конкретного `event_id` (день народження 2026 ≠ 2027), а не лише до типу події та вікна давності.
4. Об'єднання з бюджетом сторінки подарунка (`/gift/start`). Зараз відповідь discovery «budget» ніде не зберігається.

## 2. Схема (чернетка)
```sql
create table public.happy_gift_budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  person_id uuid not null references public.people(id) on delete cascade,
  memory_type text not null default 'gift_budget' check (memory_type = 'gift_budget'),
  occasion text check (occasion in ('birthday','christmas','anniversary','name_day','valentines','wedding','mothers_day','fathers_day')),
  event_id uuid references public.events(id) on delete cascade,
  amount_min numeric(12,2) check (amount_min is null or amount_min > 0),
  amount_max numeric(12,2) not null check (amount_max > 0 and amount_max <= 1000000),
  currency text check (currency ~ '^[A-Z]{3}$'),
  status text not null default 'active' check (status in ('active','superseded','cleared')),
  source text not null check (source in ('user_message','gift_discovery')),
  -- Deleting the source message deletes the budget: no hidden copy survives conversation erasure.
  source_turn_id uuid references public.happy_chat_turns(id) on delete cascade,
  confidence text not null default 'user_stated' check (confidence in ('user_stated','user_confirmed')),
  stated_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (amount_min is null or amount_min <= amount_max),
  check (source <> 'user_message' or source_turn_id is not null)
);
create unique index happy_gift_budgets_one_active_idx
  on public.happy_gift_budgets (user_id, person_id, coalesce(occasion, 'none'))
  where status = 'active';
create index happy_gift_budgets_owner_person_idx on public.happy_gift_budgets (user_id, person_id, stated_at desc);

alter table public.happy_gift_budgets enable row level security;
revoke all on table public.happy_gift_budgets from anon, authenticated;
grant select, delete on table public.happy_gift_budgets to authenticated;
grant select, insert, update (status, updated_at) on table public.happy_gift_budgets to service_role;
create policy "happy_gift_budgets_select_own" on public.happy_gift_budgets for select to authenticated using ((select auth.uid()) = user_id);
create policy "happy_gift_budgets_delete_own" on public.happy_gift_budgets for delete to authenticated using ((select auth.uid()) = user_id);
```
**Обов'язкові супутні зміни:**
- `saveChatTurn` має повертати `id`;
- запис робить сервер після збереження ходу: та сама функція `extractBudgetStatement`, лише з тексту користувача, із заміною попереднього `active` → `superseded` в одній транзакції (RPC);
- експорт даних акаунта: `exportOwnedRows("happy_gift_budgets")`;
- RLS-тести ізоляції власника в CI;
- feature flag для запису й читання.

Backfill не потрібен: у production 0 бюджетних повідомлень (перевірено агрегатно `~*`-префільтром).

## 3. Rollback
Прапорець вимикає запис і читання. Таблиця адитивна; `drop table` — лише окремим рішенням. Поточний механізм на читанні залишається запасним.
