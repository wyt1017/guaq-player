-- ============================================================
-- GUAQ 云后台 · PostgreSQL 建表
-- 在云开发控制台「PostgreSQL」→ SQL 编辑器里整段粘贴执行
--
-- 设计原则（与 AGENTS.md 一致）：
--   1. 本地 localStorage 仍是真身，云上只存「聚合统计」和「偏好备份」，
--      所以表结构只有三张、字段只有数字和 JSON，不做全量存档镜像。
--   2. 听歌历史不做任何按日期/条数淘汰 —— 云端同理，只有 upsert，没有 delete。
--   3. user_id 用 text 而不是 uuid：CloudBase 的 JWT sub 是数字字符串，
--      用 uuid 会类型不匹配，白排查一轮。
-- ============================================================

-- ---------- 第一段：建表（先跑这段，一定会成功）----------

-- 用户资料：auth 用户本身由 CloudBase 内置认证托管，这里只存扩展信息
create table if not exists guaq_profiles (
  user_id        text primary key,
  nickname       text,
  created_at     timestamptz not null default now(),
  last_active_at timestamptz not null default now()
);

-- 每日听歌聚合：后台监管的主表，一行 = 一个用户一天
-- seconds/plays/songs 是当日汇总；hours 是 24 个时段桶（与本地 playStats 同口径）
create table if not exists guaq_daily (
  user_id    text    not null,
  day        date    not null,
  seconds    integer not null default 0,
  plays      integer not null default 0,
  songs      integer not null default 0,
  hours      jsonb   not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

-- 后台按天查「全站日活/总时长」很频繁，单列索引
create index if not exists guaq_daily_day_idx on guaq_daily (day);

-- 收藏 / 歌单 / 偏好：整包 JSON，一份文档换一次同步
create table if not exists guaq_blobs (
  user_id    text primary key,
  favorites  jsonb not null default '[]'::jsonb,
  playlists  jsonb not null default '[]'::jsonb,
  prefs      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- ---------- 第二段：RLS（建表探测通过后再跑这段）----------
-- 目标：每个用户登录后只能读写自己那几行。
-- 如果这段报 "function auth.uid() does not exist"，说明这个环境的
-- PostgREST 没挂 auth schema，把三段 auth.uid() 换成：
--     (current_setting('request.jwt.claims', true)::json ->> 'sub')
-- 改完再执行一次。

alter table guaq_profiles enable row level security;
alter table guaq_daily    enable row level security;
alter table guaq_blobs    enable row level security;

drop policy if exists guaq_profiles_own on guaq_profiles;
create policy guaq_profiles_own on guaq_profiles
  for all
  using (auth.uid()::text = user_id)
  with check (auth.uid()::text = user_id);

drop policy if exists guaq_daily_own on guaq_daily;
create policy guaq_daily_own on guaq_daily
  for all
  using (auth.uid()::text = user_id)
  with check (auth.uid()::text = user_id);

drop policy if exists guaq_blobs_own on guaq_blobs;
create policy guaq_blobs_own on guaq_blobs
  for all
  using (auth.uid()::text = user_id)
  with check (auth.uid()::text = user_id);

-- ---------- 说明：为什么没有 guaq_admins ----------
-- 后台看板需要跨用户读全量，而 RLS 只放行「自己那行」。
-- 让管理员走内置认证会立刻撞上「谁是管理员」的判定难题（JWT 里没有自定义角色），
-- 所以后台看板不部署到公网、也不走用户 token：
-- 它在你自己电脑上打开，用环境 API Key 直连（密钥只存在本机，见 .env.local）。
-- 这样 0 成本、0 额外表，也不用给数据库开一个「读全站」的口子。

-- ---------- 第三段：updated_at 自动刷新（建议执行）----------
-- 为什么需要：列的 `default now()` 只在 INSERT 时求值。客户端用 upsert 覆盖当天
-- 那一行时走的是 UPDATE 分支，updated_at 不会动 —— 实测表现是
-- 「点了同步，数据变了，updated_at 还停在首次写入的时刻」，后台会误判用户最后活跃时间。
-- 客户端已经补了显式传值，这个触发器是第二道保险：以后无论谁写库
-- （后台脚本、手工 SQL、未来的 Web 端）都不会漏掉。
create or replace function guaq_touch_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists guaq_daily_touch on guaq_daily;
create trigger guaq_daily_touch
  before update on guaq_daily
  for each row execute function guaq_touch_updated_at();

drop trigger if exists guaq_blobs_touch on guaq_blobs;
create trigger guaq_blobs_touch
  before update on guaq_blobs
  for each row execute function guaq_touch_updated_at();

-- ---------- 第四段：后台统计扩展（本次新增，可重复执行）----------
-- 1) top_songs：当天播放次数最多的几首（客户端只传前 10，不是全量曲目明细）。
--    为什么不建「用户×日期×曲目」的明细表：那是每用户每天几十行、一个月几百行，
--    100 个用户就是几万行，免费版的 3000 资源点撑不住；而"最常听"这种榜单
--    只需要每用户每天的前几名就够看了。
-- 2) favorites_count / playlists_count：收藏与歌单的数量由客户端顺带报上来。
--    不直接 JSON 解析 guaq_blobs 的原因是：那份备份要用户手动点「备份」才有，
--    很多人永远不会点，后台就会一直是 0 —— 而数量是随播放行为自然变化的，
--    放在每日上报里更稳。
alter table guaq_daily add column if not exists top_songs jsonb not null default '[]'::jsonb;
alter table guaq_profiles add column if not exists favorites_count integer not null default 0;
alter table guaq_profiles add column if not exists playlists_count integer not null default 0;
