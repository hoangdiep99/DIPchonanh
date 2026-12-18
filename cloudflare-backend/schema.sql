-- DIPchonanh Cloudflare D1 Schema (SQLite)
-- Lưu trữ đồng bộ chọn ảnh (~15ms), quản lý album, tài khoản SaaS, thống kê lượt xem & đơn chọn ảnh

CREATE TABLE IF NOT EXISTS kv_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  plan TEXT NOT NULL DEFAULT 'pro',
  studio_name TEXT NOT NULL DEFAULT '',
  hotline TEXT NOT NULL DEFAULT '',
  telegram_chat_id TEXT NOT NULL DEFAULT '',
  session_token TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS albums (
  key TEXT PRIMARY KEY,
  slug TEXT NOT NULL DEFAULT '',
  folder_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT 'owner',
  client TEXT NOT NULL DEFAULT '',
  pkg TEXT NOT NULL DEFAULT '',
  photo_limit INTEGER NOT NULL DEFAULT 0,
  download INTEGER NOT NULL DEFAULT 1,
  is_public INTEGER NOT NULL DEFAULT 1,
  time_label TEXT NOT NULL DEFAULT '',
  short_url TEXT NOT NULL DEFAULT '',
  full_link TEXT NOT NULL DEFAULT '',
  cover_url TEXT NOT NULL DEFAULT '',
  cover_id TEXT NOT NULL DEFAULT '',
  is_deleted INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_albums_slug ON albums(slug);
CREATE INDEX IF NOT EXISTS idx_albums_folder_id ON albums(folder_id);
CREATE INDEX IF NOT EXISTS idx_albums_public ON albums(is_public, is_deleted, updated_at DESC);

CREATE TABLE IF NOT EXISTS selections (
  folder_id TEXT NOT NULL,
  photo_id TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (folder_id, photo_id)
);

CREATE TABLE IF NOT EXISTS selection_meta (
  folder_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  device_name TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  folder_id TEXT NOT NULL DEFAULT '',
  visitor_id TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT 'PC',
  device_detail TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  ts TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_views_slug ON views(slug, id DESC);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL DEFAULT '',
  folder_id TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  package_name TEXT NOT NULL DEFAULT '',
  photo_limit INTEGER NOT NULL DEFAULT 0,
  selected_count INTEGER NOT NULL DEFAULT 0,
  priority_count INTEGER NOT NULL DEFAULT 0,
  over_limit INTEGER NOT NULL DEFAULT 0,
  c1_string TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
