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
  // 要馬上停下來看的通知（計劃改了、決定被否決），會擋一次修改，確定 AI 先讀到
  `alter table wall.notices add column if not exists urgent boolean not null default false`,
  // 隊友讓出來、替對方保留的位置
  `alter table wall.claims add column if not exists reserved boolean not null default false`,
  // merge_state: asked（使用者說可以併）→ running → merged；gated 是在等隊友同意
  `alter table wall.tasks add column if not exists merge_state text check (merge_state in ('asked','running','gated','failed','merged'))`,
  `alter table wall.tasks add column if not exists merge_note text`,
  // kind: help（卡住）、choice（重大選擇）、plan（改計劃）、swap（換順序）
  // status: open → yes / no；closed 是不用再決定了
  `create table if not exists wall.cards (
    id serial primary key,
    kind text not null check (kind in ('help','choice','plan','swap')),
    status text not null default 'open' check (status in ('open','yes','no','closed')),
    key text not null,
    task_id int references wall.tasks(id),
    member_id int not null references wall.members(id),
    title text not null,
    detail text not null default '',
    options jsonb not null default '[]',
    data jsonb not null default '{}',
    version int not null default 1,
    deadline timestamptz,
    helper_id int references wall.members(id),
    result text,
    created_at timestamptz not null default now(),
    decided_at timestamptz,
    recorded_at timestamptz,
    record_after timestamptz not null default now()
  )`,
  `create unique index if not exists cards_open on wall.cards (key) where status = 'open'`,
  `create table if not exists wall.votes (
    card_id int not null references wall.cards(id),
    member_id int not null references wall.members(id),
    version int not null,
    choice int not null,
    note text not null default '',
    created_at timestamptz not null default now(),
    primary key (card_id, member_id)
  )`,
  `alter table wall.tasks add column if not exists cancelled_by int references wall.cards(id)`,
  // 每個工作目錄拿到新版主線了沒
  `create table if not exists wall.places (
    device_id int not null references wall.devices(id),
    workspace text not null,
    state text not null check (state in ('latest','dirty','conflict')),
    updated_at timestamptz not null default now(),
    primary key (device_id, workspace)
  )`,

  // 一面牆可以有很多專案。成員共用，任務、卡片、登記都屬於其中一個專案。
  `create table if not exists wall.projects (
    id serial primary key,
    repo text not null,
    main_sha text,
    created_at timestamptz not null default now(),
    hidden_at timestamptz
  )`,
  `create unique index if not exists projects_repo on wall.projects (lower(repo))`,
  `create table if not exists wall.device_projects (
    device_id int not null references wall.devices(id),
    project_id int not null references wall.projects(id),
    last_seen_at timestamptz not null default now(),
    primary key (device_id, project_id)
  )`,
  `alter table wall.tasks add column if not exists project_id int references wall.projects(id)`,
  `alter table wall.cards add column if not exists project_id int references wall.projects(id)`,
  `alter table wall.places add column if not exists project_id int references wall.projects(id)`,
  `create index if not exists tasks_project on wall.tasks (project_id)`,
  // 以前一面牆只有一個專案，把當時的資料歸到那個專案。
  `insert into wall.projects (repo, main_sha) select value, (select value from wall.meta where key = 'main') from wall.meta where key = 'repo' on conflict do nothing`,
  `delete from wall.meta where key in ('repo','main')`,
  ...['tasks', 'cards', 'places'].map((t) => `update wall.${t} set project_id = (select min(id) from wall.projects) where project_id is null and exists (select 1 from wall.projects)`),
  `insert into wall.device_projects (device_id, project_id) select distinct device_id, project_id from wall.tasks where device_id is not null and project_id is not null on conflict do nothing`,

  // 等使用者在瀏覽器按「連接」的電腦
  `create table if not exists wall.connects (
    code text primary key,
    secret_hash text not null unique,
    device text not null,
    repo text not null,
    member_id int references wall.members(id),
    expires_at timestamptz not null
  )`,
  `alter table wall.members add column if not exists github_id bigint`,

  // 每次併回主線前後的版本，之後要還原才知道是哪一段
  `create table if not exists wall.merges (
    id serial primary key,
    project_id int not null references wall.projects(id),
    member_id int not null references wall.members(id),
    from_sha text not null,
    to_sha text not null,
    note text,
    created_at timestamptz not null default now(),
    undone_at timestamptz
  )`,
  `alter table wall.claims add column if not exists merge_id int references wall.merges(id)`,
  `create index if not exists claims_merge on wall.claims (merge_id) where merge_id is not null`,
  // 還原（back 是加回來）。一個專案同時只做一個。
  `create table if not exists wall.undos (
    id serial primary key,
    project_id int not null references wall.projects(id),
    task_id int not null references wall.tasks(id),
    member_id int not null references wall.members(id),
    device_id int references wall.devices(id),
    back boolean not null default false,
    state text not null default 'asked' check (state in ('asked','running','failed','done')),
    note text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create unique index if not exists undos_open on wall.undos (project_id) where state in ('asked','running')`,
  // 隊友在網頁上留的話：text 是 AI 看到的整句，said 是原文
  `alter table wall.notices add column if not exists sender int references wall.members(id)`,
  `alter table wall.notices add column if not exists said text`,
  // AI 寫給隊友看的白話說明
  `alter table wall.tasks add column if not exists summary text`,
  // 函式的參數或回傳也改了，用到它的人要注意
  `alter table wall.claims add column if not exists signature boolean not null default false`,
  // 上次看這個專案是什麼時候；away_from 有值就顯示「你不在時發生的事」
  `create table if not exists wall.visits (
    member_id int not null references wall.members(id),
    project_id int not null references wall.projects(id),
    seen_at timestamptz not null default now(),
    away_from timestamptz,
    primary key (member_id, project_id)
  )`,
];
