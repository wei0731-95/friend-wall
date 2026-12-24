// 放在獨立的 wall schema，Supabase 的公開 API 不會露出這些表。
// 每一句都能重複執行，伺服器啟動時自動套用。
export const SCHEMA = [
  `create schema if not exists wall`,
  `create table if not exists wall.meta (key text primary key, value text not null)`,
  `create table if not exists wall.members (
    id serial primary key,
    login text not null unique,
    name text not null,
    active boolean not null default true,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists wall.devices (
    id serial primary key,
    member_id int not null references wall.members(id),
    name text not null,
    token_hash text not null unique,
    created_at timestamptz not null default now(),
    last_seen_at timestamptz,
    revoked_at timestamptz
  )`,
  `create table if not exists wall.invites (
    code_hash text primary key,
    member_id int not null references wall.members(id),
    expires_at timestamptz not null,
    used_at timestamptz
  )`,
  // status: session（只是開著，還沒改檔）→ doing → done；todo 是手動加的；archived 是移除
  `create table if not exists wall.tasks (
    id serial primary key,
    member_id int references wall.members(id),
    device_id int references wall.devices(id),
    tool text,
    session_id text,
    workspace text,
    branch text,
    title text,
    status text not null check (status in ('session','todo','doing','done','archived')),
    turn text not null default 'working' check (turn in ('working','waiting','ended')),
    overview_hash text,
    created_at timestamptz not null default now(),
    last_active_at timestamptz not null default now(),
    done_at timestamptz
  )`,
  `create index if not exists tasks_session on wall.tasks (device_id, session_id)`,
  // kind: plan（預告，只提醒）、hold（正要改）、edit（已經改了，擋到併回主線）
  `create table if not exists wall.claims (
    id serial primary key,
    task_id int not null references wall.tasks(id),
    device_id int not null references wall.devices(id),
    workspace text not null,
    branch text not null,
    kind text not null check (kind in ('plan','hold','edit')),
    file text not null,
    unit text not null,
    line_start int,
    line_end int,
    hash text,
    line_count int,
    main_sha text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    released_at timestamptz,
    release_reason text,
    released_by int references wall.members(id)
  )`,
  `create index if not exists claims_open on wall.claims (file) where released_at is null`,
  `create index if not exists claims_task on wall.claims (task_id)`,
  `create table if not exists wall.blocks (
    id serial primary key,
    blocked_task int not null references wall.tasks(id),
    blocker_task int not null references wall.tasks(id),
    file text not null,
    unit text not null,
    line_start int,
    line_end int,
    attempts int not null default 1,
    created_at timestamptz not null default now(),
    last_at timestamptz not null default now(),
    resolved_at timestamptz,
    unique (blocked_task, blocker_task, file, unit)
  )`,
  `create table if not exists wall.notices (
    id serial primary key,
    task_id int not null references wall.tasks(id),
    key text not null,
    text text not null,
    created_at timestamptz not null default now(),
    delivered_at timestamptz,
    unique (task_id, key)
  )`,
];
