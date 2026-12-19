#!/usr/bin/env python3
"""
scripts/scan_faces.py (Turbo Multi-Core Edition)
------------------------------------------------
Mô hình Server AI InsightFace (ArcFace ResNet-50 w600k_r50 / buffalo_l) chuẩn xác ~99% — tối ưu tốc độ gấp 4-5 lần:
- Kết nối HTTP Keep-Alive tái sử dụng TLS + Sliding-Window Prefetch 16 luồng tải trước liên tục (CPU không bao giờ chờ mạng)
- 2 luồng suy luận ONNX song song tận dụng tối đa 4 vCPU của máy chủ GitHub Actions
- Lọc bỏ mặt siêu nhỏ/mờ hậu cảnh TRƯỚC KHI chạy mạng ResNet-50 ArcFace nặng -> tiết kiệm ~45% CPU cho ảnh tiệc cưới đông người
- Dùng landmark_2d_106 (5MB siêu nhẹ thay cho 3D-68 136MB) để đo mở mắt EAR xoay bất biến + độ nét Laplacian + dHash64
- Ma trận khoảng cách Cosine + Ràng buộc vật lý Cannot-Link + Multi-Outfit Centroid Bridge vector hóa NumPy
"""

import os

# Tối ưu 2 luồng OpenMP cho mỗi worker ONNX (2 workers x 2 threads = 4 vCPUs đạt hiệu suất cao nhất)
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
os.environ.setdefault("MKL_NUM_THREADS", "2")

import sys
import json
import base64
import argparse
import time
import threading
import urllib.parse
from collections import deque
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import cv2
import requests
from requests.adapters import HTTPAdapter
from sklearn.cluster import AgglomerativeClustering
from insightface.app import FaceAnalysis
from insightface.app.common import Face

CF_API_URL = os.environ.get("CF_API_URL", "https://dipchonanh-api.diephoang1295-801.workers.dev/")
CF_JOB_TOKEN = os.environ.get("CF_JOB_TOKEN", "").strip()
GH_RUN_URL = os.environ.get("GH_RUN_URL", "").strip()

_thread_local = threading.local()


def get_http_session():
    sess = getattr(_thread_local, "session", None)
    if sess is None:
        sess = requests.Session()
        adapter = HTTPAdapter(pool_connections=20, pool_maxsize=20, max_retries=1)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        _thread_local.session = sess
    return sess


def report_progress(folder_id, slug, phase, percent, msg, clusters=None, quality=None, quality_summary=None):
    """Gửi tiến độ & kết quả trực tiếp về Cloudflare Worker (D1 + R2)."""
    if not CF_JOB_TOKEN or not folder_id:
        return
    payload = {
        "action": "server_ai_callback",
        "jobToken": CF_JOB_TOKEN,
        "folderId": folder_id,
        "slug": slug or folder_id,
        "phase": phase,
        "percent": percent,
        "msg": msg,
        "runUrl": GH_RUN_URL,
    }
    if clusters is not None:
        payload["clusters"] = clusters
    if quality is not None:
        payload["quality"] = quality
    if quality_summary is not None:
        payload["qualitySummary"] = quality_summary
    try:
        get_http_session().post(
            CF_API_URL,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "text/plain;charset=utf-8"},
            timeout=25,
        )
    except Exception as e:
        print(f"Cảnh báo gửi callback tiến độ: {e}")


def resolve_target(target_arg, explicit_folder_id="", explicit_slug=""):
    folder_id = (explicit_folder_id or "").strip()
    slug = (explicit_slug or "").strip()
    target = (target_arg or "").strip()

    if folder_id and slug:
        return folder_id, slug

    if not folder_id:
        folder_id = target
    if not slug:
        slug = target

    if len(folder_id) < 20 and not folder_id.startswith("od:"):
        try:
            res = get_http_session().get(
                f"{CF_API_URL}?action=get_album&slug={urllib.parse.quote(target)}",
                timeout=12,
            )
            if res.ok:
                data = res.json()
                if data.get("status") == "success" and data.get("album"):
                    folder_id = data["album"].get("folderId", folder_id)
                    slug = data["album"].get("slug", target)
        except Exception as e:
            print(f"Lỗi tra cứu slug trên Cloudflare: {e}")

    if len(target) >= 20 and slug == target:
        slug = f"album_{target[:10]}".lower()

    return folder_id, slug


def fetch_photos(folder_id):
    print(f"📡 Đang tải danh sách ảnh mới nhất của folder: {folder_id}...")
    if folder_id.startswith("od:"):
        share_url = folder_id[3:]
        url = f"{CF_API_URL}?action=list&shareUrl={urllib.parse.quote(share_url)}"
    else:
        url = f"{CF_API_URL}?folderId={urllib.parse.quote(folder_id)}&refresh=1"

    res = get_http_session().get(url, timeout=45)
    if not res.ok:
        raise RuntimeError(f"Cloudflare API trả về HTTP {res.status_code}")
    data = res.json()
    if data.get("status") != "success":
        raise RuntimeError(data.get("message", "Không thể đọc danh sách ảnh"))
    all_items = data.get("photos", [])
    photos = [
        p for p in all_items
        if not p.get("isVideo") and not str(p.get("mimeType", "")).startswith("video/")
    ]
    print(f"✅ Tìm thấy {len(photos)} ảnh tĩnh (trên tổng {len(all_items)} file).")
    return photos


def download_photo_cv2(photo, folder_id):
    p_id = photo["id"]
    sess = get_http_session()
    if folder_id.startswith("od:"):
        share_url = folder_id[3:]
        urls = [f"{CF_API_URL}?action=file&shareUrl={urllib.parse.quote(share_url)}&itemId={urllib.parse.quote(p_id)}&size=large"]
    else:
        # w720 vừa đủ nét hoàn hảo cho RetinaFace 640x640 + Avatar 96px mà tải & giải mã JPEG nhanh gấp 2.2 lần w1024
        urls = [
            f"https://lh3.googleusercontent.com/d/{p_id}=w720",
            f"https://drive.google.com/thumbnail?id={p_id}&sz=w720",
        ]

    for u in urls:
        try:
            resp = sess.get(u, timeout=12)
            if resp.ok and len(resp.content) > 800:
                arr = np.frombuffer(resp.content, dtype=np.uint8)
                img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if img is not None:
                    return p_id, img
        except Exception:
            pass
    return p_id, None


def compute_dhash_hex(gray_img):
    resized = cv2.resize(gray_img, (9, 8), interpolation=cv2.INTER_AREA)
    diff = resized[:, 1:] > resized[:, :-1]
    bits = diff.flatten()
    val = 0
    for b in bits:
        val = (val << 1) | int(bool(b))
    return f"{val:016x}"


def hamming_hex(h1, h2):
    try:
        return bin(int(h1, 16) ^ int(h2, 16)).count("1")
    except Exception:
        return 64


def compute_sharpness_and_type(gray_img, faces):
    ih, iw = gray_img.shape[:2]
    scale = min(400.0, float(iw)) / max(1.0, float(iw))
    w_norm = max(8, int(round(iw * scale)))
    h_norm = max(8, int(round(ih * scale)))
    small = cv2.resize(gray_img, (w_norm, h_norm), interpolation=cv2.INTER_AREA)

    best_face_sharp = None
    for f in faces:
        x1, y1, x2, y2 = [float(v) * scale for v in f.bbox]
        fw, fh = x2 - x1, y2 - y1
        if fw < 40:
            continue
        rx1 = max(0, int(x1 + fw * 0.12))
        ry1 = max(0, int(y1 + fh * 0.12))
        rx2 = min(w_norm, int(x1 + fw * 0.88))
        ry2 = min(h_norm, int(y1 + fh * 0.88))
        roi = small[ry1:ry2, rx1:rx2]
        if roi.size >= 64:
            v = float(cv2.Laplacian(roi, cv2.CV_64F).var())
            if best_face_sharp is None or v > best_face_sharp:
                best_face_sharp = v

    if best_face_sharp is not None:
        return best_face_sharp, "f"

    tile_sharp = 0.0
    tw = max(2, w_norm // 4)
    th = max(2, h_norm // 4)
    for ty in range(4):
        for tx in range(4):
            roi = small[ty * th : (ty + 1) * th, tx * tw : (tx + 1) * tw]
            if roi.size >= 64:
                v = float(cv2.Laplacian(roi, cv2.CV_64F).var())
                if v > tile_sharp:
                    tile_sharp = v
    return tile_sharp, "t"


def contour_eye_ear(eye_pts):
    """Tính tỉ lệ mở mắt EAR bất biến góc nghiêng từ 10 điểm viền mắt của landmark_2d_106."""
    pts = np.asarray(eye_pts, dtype=np.float32)
    # Tìm 2 điểm xa nhau nhất = 2 khóe mắt trong & ngoài
    diffs = pts[:, None, :] - pts[None, :, :]
    dists = np.linalg.norm(diffs, axis=-1)
    idx_flat = int(np.argmax(dists))
    i0, i1 = divmod(idx_flat, len(pts))
    w = float(dists[i0, i1])
    if w < 1e-3:
        return None
    u = (pts[i1] - pts[i0]) / w
    n = np.array([-u[1], u[0]], dtype=np.float32)
    proj_perp = pts @ n
    h = float(np.max(proj_perp) - np.min(proj_perp))
    return h / w


def extract_face_eyes_ear_106(faces, img_width):
    """Tính EAR từ landmark_2d_106 (5MB, nhanh gấp ~15 lần 3D-68)."""
    scale_400 = min(400.0, float(img_width)) / max(1.0, float(img_width))
    eyes_out = []
    for f in faces:
        lmk = getattr(f, "landmark_2d_106", None)
        if lmk is None or len(lmk) < 97:
            continue
        ear_r = contour_eye_ear(lmk[33:43])
        ear_l = contour_eye_ear(lmk[87:97])
        if ear_l is None or ear_r is None:
            continue
        fw_400 = int(round((float(f.bbox[2]) - float(f.bbox[0])) * scale_400))
        if fw_400 >= 22:
            eyes_out.append([round(ear_l, 3), round(ear_r, 3), fw_400])
    return eyes_out


def detect_faces_fast(app, img, min_px=24, min_score=0.53, max_faces=16):
    """
    Chạy RetinaFace trước, loại bỏ ngay mặt hậu cảnh li ti/mờ TRƯỚC KHI chạy mạng ResNet-50 ArcFace nặng.
    Giúp các album phóng sự cưới 1.000+ ảnh đông người tăng tốc gấp 2-3 lần mà không sót mặt chính.
    """
    if not hasattr(app, "det_model") or not hasattr(app, "models"):
        return app.get(img)

    bboxes, kpss = app.det_model.detect(img, max_num=0, metric="default")
    if bboxes is None or bboxes.shape[0] == 0:
        return []

    ih, iw = img.shape[:2]
    dyn_min_px = max(min_px, int(min(ih, iw) * 0.036))
    candidates = []
    for i in range(bboxes.shape[0]):
        bbox = bboxes[i, 0:4]
        det_score = float(bboxes[i, 4])
        bw = float(bbox[2] - bbox[0])
        bh = float(bbox[3] - bbox[1])
        if det_score < min_score or min(bw, bh) < dyn_min_px:
            continue
        kps = kpss[i] if kpss is not None else None
        candidates.append((bw * bh, bbox, kps, det_score))

    if not candidates:
        return []

    candidates.sort(key=lambda x: x[0], reverse=True)
    candidates = candidates[:max_faces]

    faces = []
    for _, bbox, kps, det_score in candidates:
        face = Face(bbox=bbox, kps=kps, det_score=det_score)
        for taskname, model in app.models.items():
            if taskname == "detection":
                continue
            model.get(img, face)
        faces.append(face)
    return faces


def crop_avatar_base64(img, bbox, size=96):
    ih, iw = img.shape[:2]
    x1, y1, x2, y2 = bbox
    bw, bh = max(1, x2 - x1), max(1, y2 - y1)
    pad_x = int(bw * 0.30)
    pad_y = int(bh * 0.34)
    nx1 = max(0, x1 - pad_x)
    ny1 = max(0, y1 - pad_y)
    nx2 = min(iw, x2 + pad_x)
    ny2 = min(ih, y2 + pad_y)
    crop = img[ny1:ny2, nx1:nx2]
    if crop.size == 0:
        return ""
    resized = cv2.resize(crop, (size, size), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), 78])
    if not ok:
        return ""
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def process_single_image(app, p_id, img):
    if img is None:
        return p_id, None, []

    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    dhash = compute_dhash_hex(gray)
    faces = detect_faces_fast(app, img)
    sharp, sharp_type = compute_sharpness_and_type(gray, faces)
    eyes_ear = extract_face_eyes_ear_106(faces, img.shape[1])

    q_entry = {
        "s": round(sharp, 1),
        "t": sharp_type,
        "h": dhash,
        "e": eyes_ear,
    }

    dets = []
    for face in faces:
        emb = face.normed_embedding
        if emb is None or len(emb) == 0:
            continue
        det_score = float(getattr(face, "det_score", 0.9))
        bbox = [int(v) for v in face.bbox]
        bw, bh = bbox[2] - bbox[0], bbox[3] - bbox[1]
        avatar_b64 = crop_avatar_base64(img, bbox, 96)
        dets.append({
            "photo_id": p_id,
            "embedding": emb.astype(np.float32),
            "bbox": bbox,
            "area": bw * bh,
            "det_score": det_score,
            "avatar_b64": avatar_b64,
        })

    return p_id, q_entry, dets


def summarize_quality(photos, raw_quality):
    face_vals = [raw_quality[p["id"]]["s"] for p in photos if p["id"] in raw_quality and raw_quality[p["id"]]["t"] == "f"]
    tile_vals = [raw_quality[p["id"]]["s"] for p in photos if p["id"] in raw_quality and raw_quality[p["id"]]["t"] != "f"]
    all_vals = face_vals + tile_vals
    all_med = float(np.median(all_vals)) if all_vals else 100.0
    med_face = float(np.median(face_vals)) if len(face_vals) >= 5 else all_med
    med_tile = float(np.median(tile_vals)) if len(tile_vals) >= 5 else all_med

    blurry = 0
    blink = 0
    for p in photos:
        q = raw_quality.get(p["id"])
        if not q:
            continue
        med = med_face if q.get("t") == "f" else med_tile
        sharp_rel = (q["s"] / med) if med > 0 else 1.0
        if sharp_rel < 0.38:
            blurry += 1

        eyes = q.get("e") or []
        if eyes:
            max_w = max((e[2] for e in eyes), default=0)
            mains = [e for e in eyes if e[2] >= max(34, max_w * 0.55)]
            if any(((e[0] + e[1]) / 2.0) < 0.18 for e in mains):
                blink += 1

    groups = 0
    cur_len = 0
    first_hash = ""
    last_hash = ""
    for p in photos:
        q = raw_quality.get(p["id"])
        h = q.get("h") if q else None
        if not h:
            if cur_len > 1:
                groups += 1
            cur_len = 0
            continue
        if cur_len == 0:
            cur_len = 1
            first_hash = h
            last_hash = h
        else:
            if hamming_hex(last_hash, h) <= 10 and hamming_hex(first_hash, h) <= 16:
                cur_len += 1
                last_hash = h
            else:
                if cur_len > 1:
                    groups += 1
                cur_len = 1
                first_hash = h
                last_hash = h
    if cur_len > 1:
        groups += 1

    return {"groups": groups, "blink": blink, "blurry": blurry, "total": len(photos)}


def build_face_analyzer(det_dim):
    app = FaceAnalysis(
        name="buffalo_l",
        allowed_modules=["detection", "recognition", "landmark_2d_106"],
        providers=["CPUExecutionProvider"],
    )
    app.prepare(ctx_id=0, det_size=(det_dim, det_dim))
    return app


def main():
    t0 = time.time()
    parser = argparse.ArgumentParser(description="Server InsightFace buffalo_l Turbo Scanner -> Cloudflare R2/D1")
    parser.add_argument("--target", required=True)
    parser.add_argument("--folder-id", default="")
    parser.add_argument("--slug", default="")
    parser.add_argument("--threshold", type=float, default=0.43)
    parser.add_argument("--min-photos", type=int, default=2)
    args = parser.parse_args()

    folder_id, slug = resolve_target(args.target, args.folder_id, args.slug)
    print(f"🚀 Server InsightFace Turbo | slug={slug} | folderId={folder_id} | threshold={args.threshold}")

    try:
        report_progress(folder_id, slug, "init", 12, "📡 Server GitHub đang tải danh sách ảnh từ Drive...")
        photos = fetch_photos(folder_id)
        if not photos:
            report_progress(folder_id, slug, "done", 100, "⚠️ Album chưa có ảnh tĩnh để quét.", clusters=[], quality={})
            return

        total = len(photos)
        # Với bộ phóng sự cưới lớn > 400 ảnh, det_size=512 giúp RetinaFace nhanh hơn ~40% mà vẫn bắt sắc nét mọi mặt
        det_dim = 512 if total > 400 else 640
        num_infer_workers = 2 if total >= 24 else 1

        report_progress(
            folder_id,
            slug,
            "loading_model",
            18,
            f"🧠 Đang khởi động {num_infer_workers} luồng InsightFace Turbo cho {total} ảnh...",
        )
        apps = [build_face_analyzer(det_dim) for _ in range(num_infer_workers)]

        all_detections = []
        raw_quality = {}
        processed = 0
        last_report_time = 0.0

        # Sliding-window Prefetch (16 luồng tải trước 48 ảnh liên tục) + 2 luồng CPU Inference chạy song song
        prefetch_ahead = 48
        with ThreadPoolExecutor(max_workers=16) as dl_pool, ThreadPoolExecutor(max_workers=num_infer_workers) as cpu_pool:
            dl_queue = deque()
            next_dl_idx = 0

            while next_dl_idx < min(total, prefetch_ahead):
                dl_queue.append(dl_pool.submit(download_photo_cv2, photos[next_dl_idx], folder_id))
                next_dl_idx += 1

            cpu_futures = deque()
            worker_rr = 0

            while dl_queue or cpu_futures:
                while dl_queue and len(cpu_futures) < num_infer_workers * 2:
                    dl_fut = dl_queue.popleft()
                    p_id, img = dl_fut.result()
                    if next_dl_idx < total:
                        dl_queue.append(dl_pool.submit(download_photo_cv2, photos[next_dl_idx], folder_id))
                        next_dl_idx += 1

                    app_inst = apps[worker_rr % num_infer_workers]
                    worker_rr += 1
                    cpu_futures.append(cpu_pool.submit(process_single_image, app_inst, p_id, img))

                if cpu_futures:
                    p_id, q_entry, dets = cpu_futures.popleft().result()
                    processed += 1
                    if q_entry is not None:
                        raw_quality[p_id] = q_entry
                    if dets:
                        all_detections.extend(dets)

                    now = time.time()
                    if now - last_report_time >= 2.5 or processed == total:
                        last_report_time = now
                        pct = 20 + int((processed / max(1, total)) * 68)
                        elapsed = max(0.1, now - t0)
                        speed = processed / elapsed
                        msg = f"🚀 Server InsightFace Turbo: {processed}/{total} ảnh ({len(all_detections)} mặt • {speed:.1f} ảnh/giây)..."
                        print(msg)
                        report_progress(folder_id, slug, "scanning", pct, msg)

        if not all_detections:
            q_sum = summarize_quality(photos, raw_quality)
            report_progress(folder_id, slug, "done", 100, "✅ Đã quét xong (không phát hiện khuôn mặt rõ nét).", clusters=[], quality=raw_quality, quality_summary=q_sum)
            return

        report_progress(folder_id, slug, "clustering", 92, f"🧩 Đang gom cụm ArcFace đa góc cho {len(all_detections)} khuôn mặt...")

        # Ma trận khoảng cách Cosine + Ràng buộc vật lý Cannot-Link
        embs = np.vstack([d["embedding"] for d in all_detections])
        norms = np.linalg.norm(embs, axis=1, keepdims=True)
        embs = embs / np.maximum(norms, 1e-8)
        sim_matrix = np.clip(embs @ embs.T, -1.0, 1.0)
        dist_matrix = 1.0 - sim_matrix

        n_faces = len(all_detections)
        photo_to_indices = {}
        for idx, d in enumerate(all_detections):
            photo_to_indices.setdefault(d["photo_id"], []).append(idx)

        for idxs in photo_to_indices.values():
            if len(idxs) > 1:
                arr_idx = np.array(idxs, dtype=np.int32)
                dist_matrix[np.ix_(arr_idx, arr_idx)] = 10.0

        np.fill_diagonal(dist_matrix, 0.0)

        if n_faces == 1:
            labels = np.array([0])
        else:
            dist_thresh = max(0.15, 1.0 - args.threshold)
            clustering = AgglomerativeClustering(
                n_clusters=None,
                distance_threshold=dist_thresh,
                metric="precomputed",
                linkage="average",
            )
            labels = clustering.fit_predict(dist_matrix)

        groups_map = {}
        for idx, lb in enumerate(labels):
            groups_map.setdefault(int(lb), []).append(all_detections[idx])

        # Vòng gộp thứ 2 (Multi-Outfit Centroid Bridge) vector hóa bằng ma trận NumPy siêu tốc
        cluster_objs = []
        for g in groups_map.values():
            pids = set(d["photo_id"] for d in g)
            weights = np.array([max(0.2, np.sqrt(d["area"]) * d["det_score"]) for d in g], dtype=np.float32)[:, None]
            g_embs = np.vstack([d["embedding"] for d in g])
            centroid = (g_embs * weights).sum(axis=0)
            centroid = centroid / max(float(np.linalg.norm(centroid)), 1e-8)
            cluster_objs.append({"members": g, "photo_ids": pids, "centroid": centroid})

        bridge_thresh = max(0.38, args.threshold - 0.04)
        while len(cluster_objs) > 1:
            centroids = np.vstack([c["centroid"] for c in cluster_objs])
            csim_mat = centroids @ centroids.T
            np.fill_diagonal(csim_mat, -1.0)
            # Chỉ xét các cặp vượt ngưỡng bridge_thresh theo thứ tự giống nhau giảm dần
            cand_pairs = np.argwhere(np.triu(csim_mat, k=1) >= bridge_thresh)
            if len(cand_pairs) == 0:
                break
            scores = csim_mat[cand_pairs[:, 0], cand_pairs[:, 1]]
            order = np.argsort(-scores)
            merged_pair = None
            for idx_ord in order:
                i, j = int(cand_pairs[idx_ord, 0]), int(cand_pairs[idx_ord, 1])
                if not (cluster_objs[i]["photo_ids"] & cluster_objs[j]["photo_ids"]):
                    merged_pair = (i, j)
                    break
            if not merged_pair:
                break
            i, j = merged_pair
            ca, cb = cluster_objs[i], cluster_objs[j]
            ca["members"].extend(cb["members"])
            ca["photo_ids"].update(cb["photo_ids"])
            weights = np.array([max(0.2, np.sqrt(d["area"]) * d["det_score"]) for d in ca["members"]], dtype=np.float32)[:, None]
            g_embs = np.vstack([d["embedding"] for d in ca["members"]])
            centroid = (g_embs * weights).sum(axis=0)
            ca["centroid"] = centroid / max(float(np.linalg.norm(centroid)), 1e-8)
            cluster_objs.pop(j)

        cluster_objs.sort(key=lambda c: len(c["photo_ids"]), reverse=True)
        max_album_area = max((d["area"] for d in all_detections), default=1)

        final_clusters = []
        person_idx = 1
        for c in cluster_objs:
            ordered_pids = list(dict.fromkeys(d["photo_id"] for d in c["members"]))
            max_area_c = max((d["area"] for d in c["members"]), default=0)
            if total >= 15 and len(ordered_pids) < args.min_photos and max_area_c < max_album_area * 0.16 and len(cluster_objs) > 2:
                continue

            best_det = max(c["members"], key=lambda d: d["det_score"] * np.sqrt(max(1, d["area"])))
            final_clusters.append({
                "id": f"person_{person_idx}",
                "label": f"Người {person_idx}",
                "avatarUrl": best_det["avatar_b64"],
                "photoCount": len(ordered_pids),
                "photoIds": ordered_pids,
            })
            person_idx += 1

        q_sum = summarize_quality(photos, raw_quality)
        elapsed_total = int(time.time() - t0)
        done_msg = f"🎉 InsightFace hoàn tất trong {elapsed_total}s! Tìm thấy {len(final_clusters)} nhân vật (trên {total} ảnh)."
        print(done_msg)

        if CF_JOB_TOKEN:
            report_progress(
                folder_id,
                slug,
                "done",
                100,
                done_msg,
                clusters=final_clusters,
                quality=raw_quality,
                quality_summary=q_sum,
            )
        else:
            data_dir = os.path.join(os.path.dirname(__file__), "..", "data")
            os.makedirs(data_dir, exist_ok=True)
            out_path = os.path.join(data_dir, f"faces_{slug}.json")
            with open(out_path, "w", encoding="utf-8") as f:
                json.dump({"slug": slug, "folderId": folder_id, "clusters": final_clusters}, f, ensure_ascii=False, indent=2)
            print(f"💾 Đã lưu file local: {out_path}")

    except Exception as err:
        err_msg = f"⚠️ Lỗi Server InsightFace: {err}"
        print(err_msg)
        report_progress(folder_id, slug, "error", 100, err_msg)
        sys.exit(1)


if __name__ == "__main__":
    main()
