-- ============================================================
-- GUAQ 云后台 · PostgreSQL 建表 / 迁移（幂等版）
-- 在云开发控制台「PostgreSQL」→ SQL 编辑器里整段粘贴执行
--
-- ★★ 重要：本文件可以无限次整段重跑，第二次开始全程 no-op（毫秒级）。
--    绝对不要「先删表再重建」——既白白消耗 CU 资源点，
--    也会把用户真实积累的听歌历史一起删掉。
--    想知道有没有生效，跑文末「第 7 段：现状自检」，看一眼结果即可。
--
-- ★★ 以后改 schema 的规矩：
--    1. 只在文件末尾「追加」新的一段，不要回头改已经生效过的语句。
--    2. 新段一律写成 `... if not exists` / `create or replace` 形式。
--    3. 任何 DROP 都必须有明确理由，并且单独确认过，别混在整段里一起跑。
--    因为整段粘贴时，前面的段会自动跳过，只有新段真正执行。
--
-- 设计原则（与 AGENTS.md 一致）：
--   1. 本地 localStorage 仍是真身，云上只存「聚合统计」和「偏好备份」，
--      所以表结构只有三张、字段只有数字和 JSON，不做全量存档镜像。
--   2. 听歌历史不做任何按日期/条数淘汰 —— 云端同理，只有 upsert，没有 delete。
--   3. user_id 用 text 而不是 uuid：CloudBase 的 JWT sub 是数字字符串，
--      用 uuid 会类型不匹配，白排查一轮。
-- ============================================================


-- ---------- 第 0 段：身份函数兜底（先跑这段）----------
-- 为什么需要：原来 RLS 策略直接写 auth.uid()。如果这个环境的 PostgREST
-- 没挂 auth schema，整段脚本会在这里报 "function auth.uid() does not exist"，
-- 前面建的表已经生效、后面的策略没建上 → 状态半新半旧 → 只能删库重来。
-- 这是「每次更新都要重建库」的真正根因。
--
-- guaq_uid() 做了两级降级：
--   ① auth.uid() 存在就用它（正常路径，和原来完全等价）；
--   ② 不存在就读 request.jwt.claims 里的 sub（PostgREST 的通用做法）。
-- 用 to_regprocedure 探测而不是直接调用，所以函数不存在时也不会抛错。
create or replace function guaq_uid() returns text
language plpgsql stable as $$
declare
  v text;
begin
  if to_regprocedure('auth.uid()') is not null then
    execute 'select auth.uid()::text' into v;
    if v is not null then
      return v;
    end if;
  end if;

  begin
    v := current_setting('request.jwt.claims', true)::json ->> 'sub';
  exception when others then
    v := null;
  end;

  return v;
end;
$$;


-- ---------- 第 1 段：建表 ----------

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


-- ---------- 第 2 段：RLS（每个用户只能读写自己那几行）----------
-- 目标：每个用户登录后只能读写自己那几行。
-- 策略统一走 guaq_uid()，不再直接依赖 auth.uid()，避免中途报错。
alter table guaq_profiles enable row level security;
alter table guaq_daily    enable row level security;
alter table guaq_blobs    enable row level security;

drop policy if exists guaq_profiles_own on guaq_profiles;
create policy guaq_profiles_own on guaq_profiles
  for all
  using (guaq_uid() = user_id)
  with check (guaq_uid() = user_id);

drop policy if exists guaq_daily_own on guaq_daily;
create policy guaq_daily_own on guaq_daily
  for all
  using (guaq_uid() = user_id)
  with check (guaq_uid() = user_id);

drop policy if exists guaq_blobs_own on guaq_blobs;
create policy guaq_blobs_own on guaq_blobs
  for all
  using (guaq_uid() = user_id)
  with check (guaq_uid() = user_id);


-- ---------- 第 3 段：updated_at 自动刷新 ----------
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


-- ---------- 第 4 段：后台统计扩展（可重复执行）----------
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


-- ---------- 第 5 段：邮箱（后台认人用，可重复执行）----------
-- 为什么要单独存一份：账号邮箱由云开发内置认证托管，本环境**没有**「查用户资料」
-- 的接口（/auth/v1/user、/auth/v1/me、/auth/v1/users 实测全部 404），
-- 而登录接口只认用户名、返回里不带邮箱 —— 邮箱只在注册那一步出现过一次。
-- 所以只能由客户端在注册时记进会话，再随 pushProfile 写到这里，
-- 后台看板才认得出「user_id 这一串数字是谁」。
--
-- 老账号（升级前注册的）不会有这一列的值，后台显示「—」，
-- 可在后台页面上点该单元格手动补录，或在客户端重新注册一次。
alter table guaq_profiles add column if not exists email text;


-- ---------- 说明：为什么没有 guaq_admins ----------
-- 后台看板需要跨用户读全量，而 RLS 只放行「自己那行」。
-- 让管理员走内置认证会立刻撞上「谁是管理员」的判定难题（JWT 里没有自定义角色），
-- 所以后台看板不部署到公网、也不走用户 token：
-- 它在你自己电脑上打开，用环境 API Key 直连（密钥只存在本机，见 .env.local）。
-- 这样 0 成本、0 额外表，也不用给数据库开一个「读全站」的口子。


-- ---------- 第 6 段：现状自检（只读，无任何副作用）----------
-- 想知道「刚才那段到底生效了没」，看这四张结果表就行，永远不要靠删库重建来验证。

-- 6.1 表在不在、有多少字段、占多少空间
select
  c.relname                                        as "表",
  count(a.attnum) filter (where a.attnum > 0)      as "字段数",
  pg_size_pretty(pg_total_relation_size(c.oid))    as "占用"
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
left join pg_attribute a on a.attrelid = c.oid and not a.attisdropped
where n.nspname = 'public'
  and c.relkind = 'r'
  and c.relname like 'guaq\_%'
group by c.oid, c.relname
order by c.relname;

-- 6.2 字段清单（核对新加的列有没有到位）
select table_name as "表", column_name as "字段", data_type as "类型"
from information_schema.columns
where table_schema = 'public'
  and table_name like 'guaq\_%'
order by table_name, ordinal_position;

-- 6.3 RLS 策略（确认三条 own 策略都在）
select tablename as "表", policyname as "策略", cmd as "动作"
from pg_policies
where schemaname = 'public'
  and tablename like 'guaq\_%'
order by tablename, policyname;

-- 6.4 触发器（确认两个 touch 触发器都在）
select event_object_table as "表", trigger_name as "触发器"
from information_schema.triggers
where trigger_schema = 'public'
  and event_object_table like 'guaq\_%'
order by event_object_table, trigger_name;
