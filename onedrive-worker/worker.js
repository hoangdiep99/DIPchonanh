/**
 * DIPchonanh — Cloudflare Worker cầu nối OneDrive (Miễn phí 100.000 lượt/ngày)
 * - Đọc danh sách ảnh & video từ link thư mục OneDrive chia sẻ công khai (1drv.ms / onedrive.live.com)
 * - Tự động giải mã link rút gọn, hỗ trợ 1 cấp thư mục phân cảnh con
 * - Proxy ảnh & thumbnail kèm CORS (Access-Control-Allow-Origin: *) để AI Lọc Mặt & AI Lọc Ảnh Lỗi chạy mượt
 * - Tự động làm mới URL tải từ OneDrive nên không bao giờ bị lỗi hết hạn link phiên
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|heic|heif)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i;

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

/**
 * Mã hóa shareUrl sang OneDrive Share Token (u!<base64url>)
 */
function encodeShareToken(shareUrl) {
  const bytes = new TextEncoder().encode(shareUrl);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(bin).replace(/=+$/g, '').replace(/\//g, '_').replace(/\+/g, '-');
  return 'u!' + b64;
}

/**
 * Giải mã link rút gọn 1drv.ms -> URL đầy đủ của onedrive.live.com
 */
async function resolveShareUrl(rawUrl) {
  let url = (rawUrl || '').trim();
  if (/^https?:\/\/1drv\.ms\//i.test(url)) {
    const res = await fetch(url, { method: 'GET', redirect: 'follow' });
    if (res && res.url) {
      url = res.url;
    }
  }
  return url;
}

/**
 * Gọi OneDrive Public API lấy danh sách children (kèm fallback theo cid/resid/authkey)
 */
async function fetchOneDriveChildren(shareUrl, itemId = '') {
  const resolvedUrl = await resolveShareUrl(shareUrl);
  const shareToken = encodeShareToken(shareUrl);

  // Cách 1: OneDrive v1.0 Shares API (hỗ trợ cả link gốc và link rút gọn)
  const shareEndpoint = itemId
    ? `https://api.onedrive.com/v1.0/shares/${shareToken}/items/${encodeURIComponent(itemId)}/children?$top=500&$expand=thumbnails`
    : `https://api.onedrive.com/v1.0/shares/${shareToken}/root/children?$top=500&$expand=thumbnails`;

  let res = await fetch(shareEndpoint, {
    headers: { Accept: 'application/json' },
  });

  if (res.ok) {
    return res.json();
  }

  // Cách 2: Fallback tách cid, id/resid, authkey từ URL sau khi redirect
  try {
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
  } catch (_) {}

  const errText = await res.text().catch(() => '');
  throw new Error(`Không đọc được thư mục OneDrive (HTTP ${res.status}). Hãy đảm bảo thư mục đang bật "Anyone with the link can view". ${errText.slice(0, 120)}`);
}

/**
 * Lấy thông tin 1 item (để lấy URL thumbnail hoặc @content.downloadUrl mới nhất)
 */
async function fetchOneDriveItem(shareUrl, itemId) {
  const resolvedUrl = await resolveShareUrl(shareUrl);
  const shareToken = encodeShareToken(shareUrl);

  const shareEndpoint = `https://api.onedrive.com/v1.0/shares/${shareToken}/items/${encodeURIComponent(itemId)}?$expand=thumbnails`;
  const res = await fetch(shareEndpoint, { headers: { Accept: 'application/json' } });
  if (res.ok) return res.json();

  try {
    const u = new URL(resolvedUrl);
    const cid = u.searchParams.get('cid') || '';
    const authkey = u.searchParams.get('authkey') || '';
    if (cid && itemId) {
      const akParam = authkey ? `&authkey=${encodeURIComponent(authkey)}` : '';
      const fallbackUrl = `https://api.onedrive.com/v1.0/drives/${encodeURIComponent(cid)}/items/${encodeURIComponent(itemId)}?$expand=thumbnails${akParam}`;
      const res2 = await fetch(fallbackUrl, { headers: { Accept: 'application/json' } });
      if (res2.ok) return res2.json();
    }
  } catch (_) {}

  throw new Error(`Không tìm thấy file OneDrive (${res.status})`);
}

function mapOneDriveItem(item, folderId, folderName) {
  const name = item.name || '';
  const mime = item.file?.mimeType || '';
  const isVideo = mime.startsWith('video/') || VIDEO_EXT_RE.test(name);
  const isImage = mime.startsWith('image/') || IMAGE_EXT_RE.test(name);
  if (!isImage && !isVideo) return null;

  const width = item.image?.width || item.video?.width || 1200;
  const height = item.image?.height || item.video?.height || 800;

  return {
    id: item.id,
    name,
    mimeType: mime || (isVideo ? 'video/mp4' : 'image/jpeg'),
    size: item.size || 0,
    folderId: folderId || 'root',
    folderName: folderName || 'Ảnh chung',
    width,
    height,
    isVideo,
  };
}

async function handleList(shareUrl) {
  if (!shareUrl) {
    return jsonResponse({ status: 'error', message: 'Thiếu tham số shareUrl' }, 400);
  }

  const rootData = await fetchOneDriveChildren(shareUrl);
  const rootItems = Array.isArray(rootData.value) ? rootData.value : [];

  const foldersList = [];
  let photosList = [];
  const subFolders = [];

  const rootPhotos = [];
  for (const item of rootItems) {
    if (item.folder) {
      subFolders.push(item);
    } else if (item.file) {
      const mapped = mapOneDriveItem(item, 'root', 'Ảnh chung');
      if (mapped) rootPhotos.push(mapped);
    }
  }

  if (rootPhotos.length > 0) {
    foldersList.push({ id: 'root', name: 'Ảnh chung', count: rootPhotos.length });
    photosList = photosList.concat(rootPhotos);
  }

  // Đọc song song các thư mục con (cấp 1)
  const subResults = await Promise.all(
    subFolders.slice(0, 30).map(async (sub) => {
      try {
        const subData = await fetchOneDriveChildren(shareUrl, sub.id);
        const subItems = Array.isArray(subData.value) ? subData.value : [];
        const items = [];
        for (const sf of subItems) {
          if (sf.file) {
            const mapped = mapOneDriveItem(sf, sub.id, sub.name);
            if (mapped) items.push(mapped);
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

  return jsonResponse({
    status: 'success',
    folders: foldersList,
    photos: photosList,
  });
}

async function handleFileProxy(shareUrl, itemId, size = 'large') {
  if (!shareUrl || !itemId) {
    return new Response('Missing shareUrl or itemId', { status: 400, headers: CORS_HEADERS });
  }

  const item = await fetchOneDriveItem(shareUrl, itemId);
  const thumbs = item.thumbnails && item.thumbnails[0];
  let targetUrl = '';

  if (size === 'raw') {
    targetUrl = item['@content.downloadUrl'] || item['@microsoft.graph.downloadUrl'] || '';
  } else if (thumbs) {
    targetUrl =
      (thumbs[size] && thumbs[size].url) ||
      (thumbs.large && thumbs.large.url) ||
      (thumbs.medium && thumbs.medium.url) ||
      '';
  }

  if (!targetUrl) {
    targetUrl = item['@content.downloadUrl'] || item['@microsoft.graph.downloadUrl'] || '';
  }

  if (!targetUrl) {
    return new Response('File URL not available', { status: 404, headers: CORS_HEADERS });
  }

  // Nếu là file video tải về hoặc kích thước lớn ở chế độ raw, redirect 302 để trình duyệt tải thẳng từ CDN Microsoft
  if (size === 'raw' && item.file?.mimeType?.startsWith('video/')) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: targetUrl,
        ...CORS_HEADERS,
      },
    });
  }

  const upstream = await fetch(targetUrl);
  const headers = new Headers(upstream.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
  headers.set('Cache-Control', 'public, max-age=3600');

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(request.url);
      const action = url.searchParams.get('action') || 'list';
      const shareUrl = url.searchParams.get('shareUrl') || '';

      if (action === 'list') {
        return await handleList(shareUrl);
      }

      if (action === 'file') {
        const itemId = url.searchParams.get('itemId') || '';
        const size = url.searchParams.get('size') || 'large';
        return await handleFileProxy(shareUrl, itemId, size);
      }

      return jsonResponse({ status: 'ok', message: 'DIPchonanh OneDrive Worker is running' });
    } catch (err) {
      return jsonResponse({ status: 'error', message: err.message || String(err) }, 500);
    }
  },
};
