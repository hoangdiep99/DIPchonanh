/**
 * DIPchonanh — Unified Cloudflare Worker Backend (D1 + R2 + Google Drive Reader Cache + OneDrive Bridge)
 * - D1 (SQLite APAC): Đồng bộ chọn ảnh (~15ms), quản lý album, tài khoản SaaS đa người dùng, thống kê lượt xem, lưu đơn hàng
 * - R2 (Object Storage APAC, $0 egress): Lưu dữ liệu AI nhận diện khuôn mặt (clusters), AI lọc ảnh lỗi (quality), cache danh sách file Drive
 * - Tương thích 100% với giao thức API hiện tại của DIPchonanh + mở rộng quản lý sub-account cho anh em Photographer
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|heic|heif)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i;

function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

// ============================================================
// Web Crypto Security Helpers (PBKDF2 + Timing-Safe Compare)
// ============================================================

async function sha256Bytes(input) {
  const data = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

async function timingSafeEqualStr(a, b) {
  if (!a || !b) return false;
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

async function hashPassword(password, saltHex = '') {
  const enc = new TextEncoder();
  let salt;
  if (saltHex) {
    salt = new Uint8Array(saltHex.match(/.{1,2}/g).map((b) => parseInt(b, 16)));
  } else {
    salt = crypto.getRandomValues(new Uint8Array(16));
  }
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 60000, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  const hashHex = Array.from(new Uint8Array(bits))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const sHex = Array.from(salt)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${sHex}:${hashHex}`;
}

async function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [saltHex] = stored.split(':');
  const computed = await hashPassword(password, saltHex);
  return timingSafeEqualStr(computed, stored);
}

function generateSecureToken() {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
}

// ============================================================
// D1 Settings & Auth Helpers
// ============================================================

async function getSetting(db, key) {
  const row = await db.prepare('SELECT value FROM kv_settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

async function setSetting(db, key, value) {
  await db
    .prepare(
      'INSERT INTO kv_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )
    .bind(key, String(value), Date.now())
    .run();
}

async function getOrCreateOwnerToken(db) {
  let token = await getSetting(db, 'admin_token');
  if (!token) {
    token = generateSecureToken();
    await setSetting(db, 'admin_token', token);
  }
  return token;
}

/**
 * Xác thực token: trả về { valid: true, ownerId: 'owner' | user.id, role: 'owner' | 'user' }
 */
async function resolveAdminSession(db, token) {
  if (!token) return { valid: false };
  const ownerToken = await getSetting(db, 'admin_token');
  if (ownerToken && (await timingSafeEqualStr(token, ownerToken))) {
    return { valid: true, ownerId: 'owner', role: 'owner' };
  }
  const user = await db
    .prepare('SELECT id, username, role, plan FROM users WHERE session_token = ?')
    .bind(String(token))
    .first();
  if (user) {
    return { valid: true, ownerId: user.id, role: user.role || 'user', username: user.username, plan: user.plan };
  }
  return { valid: false };
}

// ============================================================
// Album & Analytics Helpers
// ============================================================

function sanitizeKey(str) {
  return String(str || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]/g, '_');
}

function rowToHistoryItem(row) {
  let base = {};
  try {
    if (row.raw_json) base = JSON.parse(row.raw_json);
  } catch (_) {}
  if (row.is_deleted) {
    return {
      key: row.key,
      folderId: row.folder_id,
      slug: row.slug,
      __deleted: true,
      updatedAt: row.updated_at,
    };
  }
  return {
    ...base,
    folderId: row.folder_id,
    client: row.client,
    pkg: row.pkg,
    slug: row.slug,
    limit: row.photo_limit,
    download: row.download,
    isPublic: row.is_public !== 0,
    time: row.time_label || base.time || '',
    shortUrl: row.short_url || base.shortUrl || '',
    link: row.full_link || base.link || '',
    coverUrl: row.cover_url || base.coverUrl || '',
    updatedAt: row.updated_at,
  };
}

async function upsertAlbumEntry(db, entry, ownerId = 'owner') {
  if (!entry) return;
  const folderId = String(entry.folderId || '').trim();
  const slug = String(entry.slug || '').toLowerCase().trim();
  const key = sanitizeKey(entry.key || folderId || slug);
  if (!key) return;

  const isDeleted = entry.__deleted || entry._deleted || entry.deleted ? 1 : 0;
  const updatedAt = Number(entry.updatedAt) || Date.now();

  await db
    .prepare(
      `INSERT INTO albums (
        key, slug, folder_id, owner_id, client, pkg, photo_limit, download, is_public,
        time_label, short_url, full_link, cover_url, cover_id, is_deleted, raw_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        slug = CASE WHEN excluded.slug != '' THEN excluded.slug ELSE albums.slug END,
        folder_id = CASE WHEN excluded.folder_id != '' THEN excluded.folder_id ELSE albums.folder_id END,
        client = CASE WHEN excluded.is_deleted = 1 THEN albums.client ELSE excluded.client END,
        pkg = CASE WHEN excluded.is_deleted = 1 THEN albums.pkg ELSE excluded.pkg END,
        photo_limit = excluded.photo_limit,
        download = excluded.download,
        is_public = excluded.is_public,
        time_label = CASE WHEN excluded.time_label != '' THEN excluded.time_label ELSE albums.time_label END,
        short_url = CASE WHEN excluded.short_url != '' THEN excluded.short_url ELSE albums.short_url END,
        full_link = CASE WHEN excluded.full_link != '' THEN excluded.full_link ELSE albums.full_link END,
        cover_url = CASE WHEN excluded.cover_url != '' THEN excluded.cover_url ELSE albums.cover_url END,
        is_deleted = excluded.is_deleted,
        raw_json = excluded.raw_json,
        updated_at = excluded.updated_at`
    )
    .bind(
      key,
      slug,
      folderId || slug,
      ownerId,
      String(entry.client || ''),
      String(entry.pkg || 'Album Tiêu Chuẩn'),
      Number(entry.limit) || 0,
      entry.download === 0 ? 0 : 1,
      entry.isPublic === false ? 0 : 1,
      String(entry.time || ''),
      String(entry.shortUrl || ''),
      String(entry.link || ''),
      String(entry.coverUrl || ''),
      String(entry.coverId || ''),
      isDeleted,
      JSON.stringify(entry),
      updatedAt
    )
    .run();
}

function computeViewStatsFromRows(visits) {
  const totalViews = visits.length;
  const visitorSet = new Set();
  let lastVisit = null;
  const dailyMap = {};
  const deviceMap = { iPhone: 0, Android: 0, PC: 0 };
  const locationMap = {};

  for (const v of visits) {
    if (v.visitor_id) visitorSet.add(v.visitor_id);
    if (!lastVisit || v.ts > lastVisit.ts) lastVisit = v;
    const day = (v.ts || '').slice(0, 10);
    if (day) dailyMap[day] = (dailyMap[day] || 0) + 1;
    const dev = v.device || 'PC';
    deviceMap[dev] = (deviceMap[dev] || 0) + 1;
    if (v.location) {
      locationMap[v.location] = (locationMap[v.location] || 0) + 1;
    }
  }

  const dailyViews = Object.keys(dailyMap)
    .sort()
    .map((d) => ({ date: d, count: dailyMap[d] }));

  const locations = Object.keys(locationMap)
    .map((loc) => ({ name: loc, count: locationMap[loc] }))
    .sort((a, b) => b.count - a.count);

  const recentVisits = visits
    .slice(-10)
    .reverse()
    .map((v) => ({
      ts: v.ts,
      device: v.device || 'PC',
      deviceDetail: v.device_detail || '',
      location: v.location || '',
    }));

  return {
    totalViews,
    uniqueVisitors: visitorSet.size,
    lastViewedAt: lastVisit ? lastVisit.ts : null,
    lastDevice: lastVisit ? lastVisit.device : null,
    lastDeviceDetail: lastVisit ? lastVisit.device_detail || '' : '',
    lastLocation: lastVisit ? lastVisit.location || '' : '',
    dailyViews,
    devices: deviceMap,
    locations,
    recentVisits,
  };
}

// ============================================================
// Built-in OneDrive Bridge
// ============================================================

function encodeShareToken(shareUrl) {
  const bytes = new TextEncoder().encode(shareUrl);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin).replace(/=+$/g, '').replace(/\//g, '_').replace(/\+/g, '-');
  return 'u!' + b64;
}

async function resolveShareUrl(rawUrl) {
  let url = (rawUrl || '').trim();
  if (/^https?:\/\/1drv\.ms\//i.test(url)) {
    const res = await fetch(url, { method: 'GET', redirect: 'follow' });
    if (res && res.url) url = res.url;
  }
  return url;
}

async function fetchOneDriveChildren(shareUrl, itemId = '') {
  const resolvedUrl = await resolveShareUrl(shareUrl);
  const shareToken = encodeShareToken(shareUrl);
  const shareEndpoint = itemId
    ? `https://api.onedrive.com/v1.0/shares/${shareToken}/items/${encodeURIComponent(itemId)}/children?$top=500&$expand=thumbnails`
    : `https://api.onedrive.com/v1.0/shares/${shareToken}/root/children?$top=500&$expand=thumbnails`;

  const res = await fetch(shareEndpoint, { headers: { Accept: 'application/json' } });
  if (res.ok) return res.json();

  const u = new URL(resolvedUrl);
  const cid = u.searchParams.get('cid') || '';
  const resid = itemId || u.searchParams.get('id') || u.searchParams.get('resid') || '';
  const authkey = u.searchParams.get('authkey') || '';
  if (cid && resid) {
    const akParam = authkey ? `&authkey=${encodeURIComponent(authkey)}` : '';
    const fallbackUrl = `https://api.onedrive.com/v1.0/drives/${encodeURIComponent(cid)}/items/${encodeURIComponent(resid)}/children?$top=500&$expand=thumbnails${akParam}`;
    const res2 = await fetch(fallbackUrl, { headers: { Accept: 'application/json' } });
    if (res2.ok) return res2.json();
  }
  throw new Error(`Không đọc được thư mục OneDrive (HTTP ${res.status}). Hãy bật "Anyone with the link can view".`);
}

async function fetchOneDriveItem(shareUrl, itemId) {
  const resolvedUrl = await resolveShareUrl(shareUrl);
  const shareToken = encodeShareToken(shareUrl);
  const res = await fetch(
    `https://api.onedrive.com/v1.0/shares/${shareToken}/items/${encodeURIComponent(itemId)}?$expand=thumbnails`,
    { headers: { Accept: 'application/json' } }
  );
  if (res.ok) return res.json();

  const u = new URL(resolvedUrl);
  const cid = u.searchParams.get('cid') || '';
  const authkey = u.searchParams.get('authkey') || '';
  if (cid && itemId) {
    const akParam = authkey ? `&authkey=${encodeURIComponent(authkey)}` : '';
    const res2 = await fetch(
      `https://api.onedrive.com/v1.0/drives/${encodeURIComponent(cid)}/items/${encodeURIComponent(itemId)}?$expand=thumbnails${akParam}`,
      { headers: { Accept: 'application/json' } }
    );
    if (res2.ok) return res2.json();
  }
  throw new Error(`Không tìm thấy file OneDrive (${res.status})`);
}

function mapOneDriveItem(item, folderId, folderName) {
  const name = item.name || '';
  const mime = item.file?.mimeType || '';
  const isVideo = mime.startsWith('video/') || VIDEO_EXT_RE.test(name);
  const isImage = mime.startsWith('image/') || IMAGE_EXT_RE.test(name);
  if (!isImage && !isVideo) return null;
  return {
    id: item.id,
    name,
    mimeType: mime || (isVideo ? 'video/mp4' : 'image/jpeg'),
    size: item.size || 0,
    folderId: folderId || 'root',
    folderName: folderName || 'Ảnh chung',
    width: item.image?.width || item.video?.width || 1200,
    height: item.image?.height || item.video?.height || 800,
    isVideo,
  };
}

async function handleOneDriveList(shareUrl) {
  if (!shareUrl) return jsonResponse({ status: 'error', message: 'Thiếu shareUrl' }, 400);
  const rootData = await fetchOneDriveChildren(shareUrl);
  const rootItems = Array.isArray(rootData.value) ? rootData.value : [];
  const foldersList = [];
  let photosList = [];
  const subFolders = [];
  const rootPhotos = [];

  for (const item of rootItems) {
    if (item.folder) subFolders.push(item);
    else if (item.file) {
      const m = mapOneDriveItem(item, 'root', 'Ảnh chung');
      if (m) rootPhotos.push(m);
    }
  }
  if (rootPhotos.length > 0) {
    foldersList.push({ id: 'root', name: 'Ảnh chung', count: rootPhotos.length });
    photosList = photosList.concat(rootPhotos);
  }

  const subResults = await Promise.all(
    subFolders.slice(0, 30).map(async (sub) => {
      try {
        const subData = await fetchOneDriveChildren(shareUrl, sub.id);
        const items = [];
        for (const sf of subData.value || []) {
          if (sf.file) {
            const m = mapOneDriveItem(sf, sub.id, sub.name);
            if (m) items.push(m);
          }
        }
        return { folder: sub, items };
      } catch (_) {
        return { folder: sub, items: [] };
      }
    })
  );

  for (const sr of subResults) {
    if (sr.items.length > 0) {
      foldersList.push({ id: sr.folder.id, name: sr.folder.name, count: sr.items.length });
      photosList = photosList.concat(sr.items);
    }
  }
  return jsonResponse({ status: 'success', folders: foldersList, photos: photosList });
}

async function handleOneDriveFile(shareUrl, itemId, size = 'large') {
  if (!shareUrl || !itemId) {
    return new Response('Missing shareUrl or itemId', { status: 400, headers: CORS_HEADERS });
  }
  const item = await fetchOneDriveItem(shareUrl, itemId);
  const thumbs = item.thumbnails && item.thumbnails[0];
  let targetUrl = '';
  if (size === 'raw') {
    targetUrl = item['@content.downloadUrl'] || item['@microsoft.graph.downloadUrl'] || '';
  } else if (thumbs) {
    targetUrl = thumbs[size]?.url || thumbs.large?.url || thumbs.medium?.url || '';
  }
  if (!targetUrl) {
    targetUrl = item['@content.downloadUrl'] || item['@microsoft.graph.downloadUrl'] || '';
  }
  if (!targetUrl) return new Response('File URL not available', { status: 404, headers: CORS_HEADERS });

  if (size === 'raw' && item.file?.mimeType?.startsWith('video/')) {
    return new Response(null, { status: 302, headers: { Location: targetUrl, ...CORS_HEADERS } });
  }
  const upstream = await fetch(targetUrl);
  const headers = new Headers(upstream.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
  headers.set('Cache-Control', 'public, max-age=3600');
  return new Response(upstream.body, { status: upstream.status, headers });
}

// ============================================================
// Main Request Handlers (GET & POST)
// ============================================================

async function handleGet(url, env, ctx) {
  const params = url.searchParams;
  const rawAction = params.get('action');
  const shareUrl = params.get('shareUrl') || '';
  const folderId = (params.get('folderId') || '').trim();
  const slug = (params.get('slug') || '').toLowerCase().trim();

  // OneDrive endpoints
  if (rawAction === 'list' && shareUrl) return handleOneDriveList(shareUrl);
  if (rawAction === 'file' && shareUrl) {
    return handleOneDriveFile(shareUrl, params.get('itemId') || '', params.get('size') || 'large');
  }

  const action = rawAction || (folderId ? 'get_photos' : 'health');

  if (action === 'health') {
    return jsonResponse({ status: 'ok', engine: 'cloudflare-workers-d1-r2', region: 'APAC' });
  }

  // 1. Tra cứu link ngắn ?k=slug
  if (action === 'get_album') {
    if (!slug) return jsonResponse({ status: 'not_found' });
    const row = await env.DB.prepare(
      'SELECT * FROM albums WHERE LOWER(slug) = ? AND is_deleted = 0 ORDER BY updated_at DESC LIMIT 1'
    )
      .bind(slug)
      .first();
    if (row) {
      return jsonResponse({ status: 'success', album: rowToHistoryItem(row) });
    }
    if (env.APPS_SCRIPT_URL) {
      try {
        const fb = await fetch(`${env.APPS_SCRIPT_URL}?action=get_album&slug=${encodeURIComponent(slug)}`);
        const fbJson = await fb.json();
        if (fbJson?.status === 'success' && fbJson.album) {
          ctx.waitUntil(upsertAlbumEntry(env.DB, fbJson.album, 'owner'));
          return jsonResponse(fbJson);
        }
      } catch (_) {}
    }
    return jsonResponse({ status: 'not_found', message: 'Chưa có album cho mã này' });
  }

  // 2. Danh sách album công khai trên Trang chủ
  if (action === 'get_public_albums') {
    const { results } = await env.DB.prepare(
      "SELECT * FROM albums WHERE is_public = 1 AND is_deleted = 0 AND client != '' ORDER BY updated_at DESC LIMIT 60"
    ).all();
    return jsonResponse({
      status: 'success',
      history: (results || []).map(rowToHistoryItem),
    });
  }

  // 3. Danh sách lịch sử album cho Admin (bảo vệ bằng adminToken)
  if (action === 'get_admin_history') {
    const session = await resolveAdminSession(env.DB, params.get('adminToken'));
    if (!session.valid) {
      return jsonResponse({ status: 'unauthorized', message: 'Yêu cầu đăng nhập Admin' });
    }
    const query =
      session.role === 'owner'
        ? 'SELECT * FROM albums ORDER BY updated_at DESC LIMIT 100'
        : 'SELECT * FROM albums WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 100';
    const stmt = session.role === 'owner' ? env.DB.prepare(query) : env.DB.prepare(query).bind(session.ownerId);
    const { results } = await stmt.all();
    return jsonResponse({
      status: 'success',
      history: (results || []).map(rowToHistoryItem),
    });
  }

  // 4. Đồng bộ chọn ảnh đa thiết bị từ D1 (~15ms)
  if (action === 'get_sync') {
    if (!folderId) return jsonResponse({ status: 'error', message: 'Thiếu folderId' }, 400);
    const [meta, rows] = await Promise.all([
      env.DB.prepare('SELECT client_name, updated_at FROM selection_meta WHERE folder_id = ?').bind(folderId).first(),
      env.DB.prepare(
        'SELECT photo_id, selected, priority, tags_json, note, updated_at FROM selections WHERE folder_id = ?'
      )
        .bind(folderId)
        .all(),
    ]);

    const draft = {};
    for (const r of rows?.results || []) {
      let tags = [];
      try {
        tags = JSON.parse(r.tags_json || '[]');
      } catch (_) {}
      draft[r.photo_id] = {
        selected: r.selected === 1,
        priority: r.priority === 1,
        tags,
        note: r.note || '',
        updatedAt: r.updated_at || 0,
      };
    }

    return jsonResponse({
      status: 'success',
      folderId,
      draft,
      updatedAt: meta?.updated_at || 0,
      clientName: meta?.client_name || '',
    });
  }

  // 5. Đọc cụm khuôn mặt AI từ Cloudflare R2
  if (action === 'get_clusters') {
    const keys = [slug, folderId].map(sanitizeKey).filter(Boolean);
    for (const k of keys) {
      const obj = await env.STORAGE.get(`faces/${k}.json`);
      if (obj) {
        const clusters = await obj.json();
        return jsonResponse({ status: 'success', clusters });
      }
    }
    return jsonResponse({ status: 'not_found', message: 'Chưa có dữ liệu khuôn mặt đám mây' });
  }

  // 6. Đọc dữ liệu AI lọc ảnh lỗi từ Cloudflare R2
  if (action === 'get_quality') {
    const keys = [slug, folderId].map(sanitizeKey).filter(Boolean);
    for (const k of keys) {
      const obj = await env.STORAGE.get(`quality/${k}.json`);
      if (obj) {
        const quality = await obj.json();
        return jsonResponse({ status: 'success', quality });
      }
    }
    return jsonResponse({ status: 'not_found', message: 'Chưa có dữ liệu chất lượng ảnh' });
  }

  // 7. Đọc ảnh bìa album từ D1
  if (action === 'get_cover') {
    const coverKey = sanitizeKey(slug || folderId);
    if (coverKey) {
      const raw = await getSetting(env.DB, `cover_${coverKey}`);
      if (raw) {
        try {
          return jsonResponse({ status: 'success', cover: JSON.parse(raw) });
        } catch (_) {}
      }
    }
    return jsonResponse({ status: 'not_found', cover: null });
  }

  // 7b. Trạng thái tiến trình quét Server InsightFace (GitHub Actions -> Cloudflare D1/R2)
  if (action === 'server_ai_status') {
    const jobKey = sanitizeKey(folderId || slug);
    if (!jobKey) return jsonResponse({ status: 'idle', job: null });
    const raw = await getSetting(env.DB, `ai_job_${jobKey}`);
    if (!raw) return jsonResponse({ status: 'idle', job: null });
    try {
      const parsed = JSON.parse(raw);
      const { jobToken: _secret, ...publicJob } = parsed;
      return jsonResponse({ status: 'success', job: publicJob });
    } catch (_) {
      return jsonResponse({ status: 'idle', job: null });
    }
  }

  // 8. Đọc thống kê lượt xem từ D1
  if (action === 'get_views') {
    const viewKey = (slug || folderId).toLowerCase().trim();
    const { results } = await env.DB.prepare(
      'SELECT visitor_id, device, device_detail, location, ts FROM views WHERE slug = ? ORDER BY id ASC LIMIT 500'
    )
      .bind(viewKey)
      .all();
    return jsonResponse({
      status: 'success',
      stats: computeViewStatsFromRows(results || []),
    });
  }

  // 9. Đọc danh sách ảnh/video Google Drive (có R2 Edge Cache 6 tiếng siêu tốc)
  if (action === 'get_photos') {
    if (!folderId) return jsonResponse({ status: 'error', message: 'Thiếu tham số folderId' }, 400);
    const forceRefresh = params.get('refresh') === '1';
    const cacheKey = `drive-cache/v3_${sanitizeKey(folderId)}.json`;

    if (!forceRefresh) {
      const cached = await env.STORAGE.get(cacheKey);
      if (cached) {
        const ageMs = Date.now() - (cached.uploaded?.getTime?.() || 0);
        if (ageMs < 6 * 3600 * 1000) {
          return new Response(cached.body, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              ...CORS_HEADERS,
            },
          });
        }
      }
    }

    if (!env.APPS_SCRIPT_URL) {
      return jsonResponse({ status: 'error', message: 'Chưa cấu hình APPS_SCRIPT_URL đọc Google Drive' }, 500);
    }

    const upstreamUrl = `${env.APPS_SCRIPT_URL}?folderId=${encodeURIComponent(folderId)}${forceRefresh ? '&refresh=1' : ''}`;
    const res = await fetch(upstreamUrl);
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.status === 'success' && Array.isArray(parsed.photos)) {
        ctx.waitUntil(
          env.STORAGE.put(cacheKey, text, {
            httpMetadata: { contentType: 'application/json; charset=utf-8' },
          })
        );
      }
    } catch (_) {}

    return new Response(text, {
      status: res.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...CORS_HEADERS,
      },
    });
  }

  return jsonResponse({ status: 'error', message: `Action không hợp lệ: ${action}` }, 400);
}

async function handlePost(request, env, ctx) {
  const data = await request.json();
  const action = data.action || 'submit_order';

  // 1. Đăng nhập Admin (Hỗ trợ cả Owner & Sub-account SaaS)
  if (action === 'admin_login') {
    const inputPass = String(data.password || '').trim();
    const inputUser = String(data.username || '').trim().toLowerCase();
    if (!inputPass) {
      return jsonResponse({ status: 'error', authenticated: false, message: 'Vui lòng nhập mật khẩu!' });
    }

    // Kiểm tra Sub-account trước nếu có nhập username khác owner
    if (inputUser) {
      const subUser = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(inputUser).first();
      if (subUser && (await verifyPassword(inputPass, subUser.password_hash))) {
        let token = subUser.session_token;
        if (!token) {
          token = generateSecureToken();
          await env.DB.prepare('UPDATE users SET session_token = ? WHERE id = ?').bind(token, subUser.id).run();
        }
        return jsonResponse({
          status: 'success',
          authenticated: true,
          adminToken: token,
          role: subUser.role,
          studioName: subUser.studio_name,
        });
      }
    }

    // Kiểm tra Owner password trong D1
    const storedHash = await getSetting(env.DB, 'admin_pass_hash');
    if (storedHash) {
      const ok = await verifyPassword(inputPass, storedHash);
      if (ok) {
        const token = await getOrCreateOwnerToken(env.DB);
        return jsonResponse({ status: 'success', authenticated: true, adminToken: token, role: 'owner' });
      }
      return jsonResponse({ status: 'error', authenticated: false, message: 'Mật khẩu không chính xác!' });
    }

    // Lần đầu tiên chuyển sang Cloudflare (chưa có hash trong D1): tự xác thực qua Apps Script để kế thừa mật khẩu hiện tại!
    let bootstrapOk = false;
    if (env.APPS_SCRIPT_URL) {
      try {
        const fb = await fetch(env.APPS_SCRIPT_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'admin_login', password: inputPass }),
        });
        const fbJson = await fb.json();
        if (fbJson && fbJson.authenticated === true) bootstrapOk = true;
      } catch (_) {}
    }

    if (bootstrapOk) {
      const hashed = await hashPassword(inputPass);
      await setSetting(env.DB, 'admin_pass_hash', hashed);
      const token = await getOrCreateOwnerToken(env.DB);
      return jsonResponse({ status: 'success', authenticated: true, adminToken: token, role: 'owner' });
    }

    return jsonResponse({ status: 'error', authenticated: false, message: 'Mật khẩu không chính xác!' });
  }

  // 2. Đổi mật khẩu Admin trên D1
  if (action === 'admin_change_pass') {
    const oldPass = String(data.oldPassword || '').trim();
    const newPass = String(data.newPassword || '').trim();
    if (!newPass || newPass.length < 4) {
      return jsonResponse({ status: 'error', message: 'Mật khẩu mới phải có ít nhất 4 ký tự!' });
    }

    const storedHash = await getSetting(env.DB, 'admin_pass_hash');
    let oldValid = false;
    if (storedHash) {
      oldValid = await verifyPassword(oldPass, storedHash);
    } else if (env.APPS_SCRIPT_URL) {
      try {
        const fb = await fetch(env.APPS_SCRIPT_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'admin_login', password: oldPass }),
        });
        const fbJson = await fb.json();
        oldValid = Boolean(fbJson && fbJson.authenticated === true);
      } catch (_) {}
    }

    if (!oldValid) {
      return jsonResponse({ status: 'error', message: 'Mật khẩu hiện tại không đúng!' });
    }

    const newHash = await hashPassword(newPass);
    const rotatedToken = generateSecureToken();
    await setSetting(env.DB, 'admin_pass_hash', newHash);
    await setSetting(env.DB, 'admin_token', rotatedToken);

    if (env.APPS_SCRIPT_URL) {
      ctx.waitUntil(
        fetch(env.APPS_SCRIPT_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'admin_change_pass', oldPassword: oldPass, newPassword: newPass }),
        }).catch(() => {})
      );
    }

    return jsonResponse({
      status: 'success',
      message: 'Đã đổi mật khẩu Studio trên Cloudflare D1 thành công!',
      adminToken: rotatedToken,
    });
  }

  // 3. Quên mật khẩu (rate-limit 5 phút trên D1 + gửi qua Telegram Apps Script)
  if (action === 'admin_forgot_pass') {
    const lastForgot = Number((await getSetting(env.DB, 'forgot_pass_ts')) || 0);
    if (Date.now() - lastForgot < 5 * 60 * 1000) {
      return jsonResponse({
        status: 'error',
        message: 'Vui lòng đợi 5 phút trước khi yêu cầu gửi lại mật khẩu.',
      });
    }
    await setSetting(env.DB, 'forgot_pass_ts', String(Date.now()));
    if (env.APPS_SCRIPT_URL) {
      const fb = await fetch(env.APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'admin_forgot_pass' }),
      });
      const fbJson = await fb.json().catch(() => ({ status: 'ok' }));
      return jsonResponse(fbJson);
    }
    return jsonResponse({ status: 'error', message: 'Chưa cấu hình kênh khôi phục Telegram.' });
  }

  // 4. Lưu đồng bộ chọn ảnh đa thiết bị vào D1 (~10-20ms)
  if (action === 'save_sync') {
    const folderId = String(data.folderId || '').trim();
    if (!folderId) return jsonResponse({ status: 'error', message: 'Thiếu folderId' }, 400);

    const now = Number(data.updatedAt) || Date.now();
    const draft = data.draft && typeof data.draft === 'object' ? data.draft : {};
    const stmts = [env.DB.prepare('DELETE FROM selections WHERE folder_id = ?').bind(folderId)];

    for (const [photoId, item] of Object.entries(draft)) {
      if (!item) continue;
      if (item.selected || item.priority || (item.tags && item.tags.length) || item.note) {
        stmts.push(
          env.DB.prepare(
            'INSERT INTO selections (folder_id, photo_id, selected, priority, tags_json, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            folderId,
            photoId,
            item.selected ? 1 : 0,
            item.priority ? 1 : 0,
            JSON.stringify(item.tags || []),
            String(item.note || ''),
            Number(item.updatedAt) || now
          )
        );
      }
    }

    stmts.push(
      env.DB.prepare(
        `INSERT INTO selection_meta (folder_id, client_name, device_name, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(folder_id) DO UPDATE SET
           client_name = CASE WHEN excluded.client_name != '' THEN excluded.client_name ELSE selection_meta.client_name END,
           device_name = excluded.device_name,
           updated_at = excluded.updated_at`
      ).bind(folderId, String(data.clientName || ''), String(data.deviceName || ''), now)
    );

    await env.DB.batch(stmts);
    return jsonResponse({ status: 'success', message: 'Đã đồng bộ lên Cloudflare D1', updatedAt: now });
  }

  // 5. Ghi nhận lượt xem album vào D1
  if (action === 'track_view') {
    const trackSlug = String(data.slug || data.folderId || '').toLowerCase().trim();
    if (trackSlug) {
      await env.DB.prepare(
        'INSERT INTO views (slug, folder_id, visitor_id, device, device_detail, location, ts) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          trackSlug,
          String(data.folderId || ''),
          String(data.visitorId || ''),
          String(data.device || 'PC'),
          String(data.deviceDetail || ''),
          String(data.location || ''),
          String(data.timestamp || new Date().toISOString())
        )
        .run();
    }
    return jsonResponse({ status: 'ok' });
  }

  // 5b. Callback thời gian thực từ GitHub Actions InsightFace đẩy thẳng về D1 & R2
  if (action === 'server_ai_callback') {
    const cbFolderId = String(data.folderId || '').trim();
    const cbSlug = String(data.slug || '').toLowerCase().trim();
    const jobKey = sanitizeKey(cbFolderId || cbSlug);
    const incomingToken = String(data.jobToken || '');
    if (!jobKey || !incomingToken) {
      return jsonResponse({ status: 'unauthorized', message: 'Thiếu jobToken' }, 401);
    }

    const rawJob = await getSetting(env.DB, `ai_job_${jobKey}`);
    if (!rawJob) return jsonResponse({ status: 'unauthorized', message: 'Job không tồn tại' }, 401);
    let savedJob;
    try {
      savedJob = JSON.parse(rawJob);
    } catch (_) {
      return jsonResponse({ status: 'error' }, 400);
    }

    if (!savedJob.jobToken || !(await timingSafeEqualStr(incomingToken, savedJob.jobToken))) {
      return jsonResponse({ status: 'unauthorized', message: 'jobToken không hợp lệ' }, 401);
    }

    const phase = String(data.phase || 'scanning');
    const percent = Number(data.percent) || 0;
    const msg = String(data.msg || '');
    const runUrl = String(data.runUrl || savedJob.runUrl || '');

    if (phase === 'done') {
      const clusters = Array.isArray(data.clusters) ? data.clusters : [];
      const keys = [...new Set([cbSlug, cbFolderId].map(sanitizeKey).filter(Boolean))];
      const clustersStr = JSON.stringify(clusters);

      await Promise.all(
        keys.map((k) =>
          env.STORAGE.put(`faces/${k}.json`, clustersStr, {
            httpMetadata: { contentType: 'application/json; charset=utf-8' },
          })
        )
      );

      if (data.quality && typeof data.quality === 'object' && Object.keys(data.quality).length > 0) {
        const qualityStr = JSON.stringify(data.quality);
        await Promise.all(
          keys.map((k) =>
            env.STORAGE.put(`quality/${k}.json`, qualityStr, {
              httpMetadata: { contentType: 'application/json; charset=utf-8' },
            })
          )
        );
      }

      // Cập nhật faceCount vào bảng albums trong D1
      if (cbFolderId) {
        const albumRow = await env.DB.prepare('SELECT key, raw_json FROM albums WHERE folder_id = ? LIMIT 1').bind(cbFolderId).first();
        if (albumRow) {
          let rawObj = {};
          try { rawObj = JSON.parse(albumRow.raw_json || '{}'); } catch (_) {}
          rawObj.faceCount = clusters.length;
          await env.DB.prepare('UPDATE albums SET raw_json = ?, updated_at = ? WHERE key = ?')
            .bind(JSON.stringify(rawObj), Date.now(), albumRow.key)
            .run();
        }
      }

      await setSetting(
        env.DB,
        `ai_job_${jobKey}`,
        JSON.stringify({
          phase: 'done',
          percent: 100,
          msg,
          runUrl,
          clustersCount: clusters.length,
          qualitySummary: data.qualitySummary || null,
          updatedAt: Date.now(),
        })
      );
      return jsonResponse({ status: 'success', savedClusters: clusters.length });
    }

    const nextJob = {
      ...(phase === 'error' ? {} : { jobToken: savedJob.jobToken }),
      phase,
      percent,
      msg,
      runUrl,
      updatedAt: Date.now(),
    };
    await setSetting(env.DB, `ai_job_${jobKey}`, JSON.stringify(nextJob));
    return jsonResponse({ status: 'ok' });
  }

  // --- Các action quản trị bên dưới bắt buộc phải có adminToken hợp lệ ---
  const adminActions = new Set([
    'save_album',
    'save_admin_history',
    'save_cover',
    'save_clusters',
    'save_quality',
    'admin_create_user',
    'admin_list_users',
    'admin_delete_user',
    'admin_set_github_token',
    'trigger_server_ai',
  ]);

  if (adminActions.has(action)) {
    const session = await resolveAdminSession(env.DB, data.adminToken);
    if (!session.valid) {
      return jsonResponse({ status: 'unauthorized', message: 'Yêu cầu đăng nhập Admin' }, 401);
    }

    if (action === 'save_album') {
      const albumData = data.albumData || {};
      const slug = String(data.slug || albumData.slug || '').toLowerCase().trim();
      if (slug && albumData.folderId) {
        await upsertAlbumEntry(env.DB, { ...albumData, slug }, session.ownerId);
        return jsonResponse({ status: 'success', message: `Đã lưu album: ${slug}` });
      }
      return jsonResponse({ status: 'error', message: 'Thiếu slug hoặc folderId' }, 400);
    }

    if (action === 'save_admin_history') {
      const historyList = Array.isArray(data.history) ? data.history : [];
      for (const entry of historyList) {
        await upsertAlbumEntry(env.DB, entry, session.ownerId);
      }
      return jsonResponse({ status: 'success', message: 'Đã đồng bộ danh sách album lên Cloudflare D1' });
    }

    if (action === 'save_cover') {
      const coverKey = sanitizeKey(data.slug || data.folderId);
      if (coverKey) {
        const payload = {
          coverUrl: data.coverUrl || '',
          coverId: data.coverId || '',
          folderId: data.folderId || '',
          updatedAt: new Date().toISOString(),
        };
        await setSetting(env.DB, `cover_${coverKey}`, JSON.stringify(payload));
        if (data.folderId) {
          await env.DB.prepare('UPDATE albums SET cover_url = ?, cover_id = ? WHERE folder_id = ?')
            .bind(payload.coverUrl, payload.coverId, String(data.folderId))
            .run();
        }
      }
      return jsonResponse({ status: 'ok' });
    }

    if (action === 'save_clusters') {
      const clusters = Array.isArray(data.clusters) ? data.clusters : [];
      const keys = [data.slug, data.folderId].map(sanitizeKey).filter(Boolean);
      const bodyStr = JSON.stringify(clusters);
      await Promise.all(
        [...new Set(keys)].map((k) =>
          env.STORAGE.put(`faces/${k}.json`, bodyStr, {
            httpMetadata: { contentType: 'application/json; charset=utf-8' },
          })
        )
      );
      return jsonResponse({ status: 'success', message: 'Đã lưu cụm khuôn mặt lên Cloudflare R2' });
    }

    if (action === 'save_quality') {
      const quality = data.quality && typeof data.quality === 'object' ? data.quality : {};
      const keys = [data.slug, data.folderId].map(sanitizeKey).filter(Boolean);
      const bodyStr = JSON.stringify(quality);
      await Promise.all(
        [...new Set(keys)].map((k) =>
          env.STORAGE.put(`quality/${k}.json`, bodyStr, {
            httpMetadata: { contentType: 'application/json; charset=utf-8' },
          })
        )
      );
      return jsonResponse({ status: 'success', message: 'Đã lưu dữ liệu lọc ảnh lỗi lên Cloudflare R2' });
    }

    if (action === 'admin_set_github_token') {
      const ghToken = String(data.githubToken || '').trim();
      if (!ghToken || ghToken.length < 20) {
        return jsonResponse({ status: 'error', message: 'GitHub Token không hợp lệ!' }, 400);
      }
      const repoName = String(data.githubRepo || 'hoangdiep99/DIPchonanh').trim();
      const checkRes = await fetch(`https://api.github.com/repos/${repoName}`, {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'DIPchonanh-Cloudflare-Worker',
        },
      });
      if (!checkRes.ok) {
        return jsonResponse({ status: 'error', message: `GitHub từ chối Token (HTTP ${checkRes.status}). Hãy kiểm tra quyền workflow/repo!` }, 400);
      }
      await setSetting(env.DB, 'github_pat', ghToken);
      await setSetting(env.DB, 'github_repo', repoName);
      return jsonResponse({ status: 'success', message: 'Đã lưu GitHub Token bảo mật trên Cloudflare D1!' });
    }

    if (action === 'trigger_server_ai') {
      const tFolderId = String(data.folderId || '').trim();
      const tSlug = String(data.slug || '').toLowerCase().trim();
      if (!tFolderId) return jsonResponse({ status: 'error', message: 'Thiếu folderId' }, 400);

      const ghToken = await getSetting(env.DB, 'github_pat');
      const repoName = (await getSetting(env.DB, 'github_repo')) || 'hoangdiep99/DIPchonanh';
      const createTokenUrl = 'https://github.com/settings/tokens/new?scopes=workflow,public_repo&description=DIPchonanh_Server_InsightFace';

      if (!ghToken) {
        return jsonResponse({
          status: 'need_github_token',
          tokenCreateUrl: createTokenUrl,
          message: 'Cần dán GitHub Token 1 lần duy nhất để cho phép Cloudflare gọi máy chủ GitHub Actions.',
        });
      }

      const jobKey = sanitizeKey(tFolderId || tSlug);
      const jobToken = generateSecureToken();
      await setSetting(
        env.DB,
        `ai_job_${jobKey}`,
        JSON.stringify({
          jobToken,
          phase: 'queued',
          percent: 8,
          msg: '🚀 Đã gửi lệnh tới máy chủ GitHub InsightFace (ArcFace 300MB)... Đang khởi tạo máy ảo...',
          runUrl: `https://github.com/${repoName}/actions`,
          updatedAt: Date.now(),
        })
      );

      const dispatchRes = await fetch(
        `https://api.github.com/repos/${repoName}/actions/workflows/scan-faces.yml/dispatches`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'DIPchonanh-Cloudflare-Worker',
          },
          body: JSON.stringify({
            ref: 'main',
            inputs: {
              folder_id_or_slug: tSlug || tFolderId,
              folder_id: tFolderId,
              slug: tSlug || tFolderId,
              job_token: jobToken,
              similarity_threshold: String(data.threshold || '0.43'),
              min_photos: '2',
            },
          }),
        }
      );

      if (dispatchRes.status === 401 || dispatchRes.status === 403) {
        return jsonResponse({
          status: 'need_github_token',
          tokenCreateUrl: createTokenUrl,
          message: 'GitHub Token hết hạn hoặc thiếu quyền workflow. Vui lòng cấp lại Token mới!',
        });
      }

      if (!dispatchRes.ok) {
        const errTxt = await dispatchRes.text().catch(() => '');
        return jsonResponse({
          status: 'error',
          message: `Không thể kích hoạt GitHub Actions (HTTP ${dispatchRes.status}): ${errTxt.slice(0, 140)}`,
        }, 500);
      }

      return jsonResponse({
        status: 'success',
        runUrl: `https://github.com/${repoName}/actions`,
        message: '🚀 Đã kích hoạt máy chủ InsightFace 300MB chạy nền!',
      });
    }

    // Quản lý tài khoản SaaS cho Photographer (chỉ Owner chính)
    if (session.role === 'owner' && action === 'admin_create_user') {
      const u = String(data.username || '').trim().toLowerCase();
      const p = String(data.password || '').trim();
      if (!u || p.length < 4) {
        return jsonResponse({ status: 'error', message: 'Tên tài khoản và mật khẩu (>=4 ký tự) là bắt buộc' }, 400);
      }
      const id = 'usr_' + crypto.randomUUID().slice(0, 8);
      const hash = await hashPassword(p);
      await env.DB.prepare(
        'INSERT INTO users (id, username, password_hash, role, plan, studio_name, hotline, session_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(id, u, hash, 'user', data.plan || 'pro', data.studioName || u, data.hotline || '', generateSecureToken(), Date.now())
        .run();
      return jsonResponse({ status: 'success', userId: id, username: u });
    }

    if (session.role === 'owner' && action === 'admin_list_users') {
      const { results } = await env.DB.prepare(
        'SELECT id, username, role, plan, studio_name, hotline, created_at FROM users ORDER BY created_at DESC'
      ).all();
      return jsonResponse({ status: 'success', users: results || [] });
    }

    if (session.role === 'owner' && action === 'admin_delete_user') {
      await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(String(data.userId || '')).run();
      return jsonResponse({ status: 'success' });
    }
  }

  // 6. Mặc định: Tiếp nhận đơn chọn ảnh hoàn tất của khách -> Lưu D1 + Chuyển tiếp thông báo Telegram/Sheet
  await env.DB.prepare(
    `INSERT INTO orders (
      order_id, folder_id, client_name, package_name, photo_limit,
      selected_count, priority_count, over_limit, c1_string, detail_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      String(data.orderId || ''),
      String(data.folderId || ''),
      String(data.clientName || ''),
      String(data.packageName || ''),
      Number(data.limit) || 0,
      Number(data.selectedCount) || 0,
      Number(data.priorityCount) || 0,
      Number(data.overLimit) || 0,
      String(data.c1StringNoExt || ''),
      JSON.stringify(data.items || []),
      String(data.formattedDate || new Date().toISOString())
    )
    .run();

  if (env.APPS_SCRIPT_URL) {
    ctx.waitUntil(
      fetch(env.APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(data),
      }).catch(() => {})
    );
  }

  return jsonResponse({ status: 'success', savedTo: 'cloudflare-d1' });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return await handleGet(url, env, ctx);
      }
      if (request.method === 'POST') {
        return await handlePost(request, env, ctx);
      }
      return jsonResponse({ status: 'error', message: 'Method not allowed' }, 405);
    } catch (err) {
      console.error(JSON.stringify({ event: 'worker_error', path: url.pathname, action: url.searchParams.get('action'), error: err.message }));
      return jsonResponse({ status: 'error', message: err.message || String(err) }, 500);
    }
  },
};
