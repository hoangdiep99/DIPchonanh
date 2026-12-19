#!/usr/bin/env python3
"""
scripts/scan_faces.py
---------------------
Mô hình Server AI InsightFace (ArcFace ResNet-100 / buffalo_l ~300MB) chuẩn xác ~99%:
- Tải ảnh đa luồng siêu tốc (10 luồng song song, w1024 sắc nét)
- Phát hiện & trích xuất vector 512 chiều ArcFace + Ràng buộc vật lý Cannot-Link (không gộp 2 người đứng chung 1 ảnh)
- Tự nối cụm đa vòng khi mẫu thay nhiều trang phục, đổi góc chụp nghiêng sâu, đổi kiểu tóc/ánh sáng
- Phân tích luôn Chất lượng ảnh chuẩn schema {s, t, h, e}: Độ nét Laplacian + Nhắm mắt EAR 3D-68 + Nhóm ảnh trùng dHash64
- Báo tiến độ thời gian thực & đẩy thẳng kết quả về Cloudflare R2 + D1 (không cần git commit gây rác repo!)
"""

import os
import sys
import json
import base64
import argparse
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

import numpy as np
import cv2
import requests
from sklearn.cluster import AgglomerativeClustering
from insightface.app import FaceAnalysis

CF_API_URL = os.environ.get("CF_API_URL", "https://dipchonanh-api.diephoang1295-801.workers.dev/")
CF_JOB_TOKEN = os.environ.get("CF_JOB_TOKEN", "").strip()
GH_RUN_URL = os.environ.get("GH_RUN_URL", "").strip()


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
        requests.post(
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
            res = requests.get(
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

    res = requests.get(url, timeout=45)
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
    if folder_id.startswith("od:"):
        share_url = folder_id[3:]
        urls = [f"{CF_API_URL}?action=file&shareUrl={urllib.parse.quote(share_url)}&itemId={urllib.parse.quote(p_id)}&size=large"]
    else:
        urls = [
            f"https://lh3.googleusercontent.com/d/{p_id}=w1024",
            f"https://drive.google.com/thumbnail?id={p_id}&sz=w1024",
        ]

    for u in urls:
        try:
            resp = requests.get(u, timeout=15)
            if resp.ok and len(resp.content) > 800:
                arr = np.frombuffer(resp.content, dtype=np.uint8)
                img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if img is not None:
                    return img
        except Exception:
            pass
    return None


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


def extract_face_eyes_ear(faces, img_width):
    """Tính Eye Aspect Ratio (EAR) từ 68 điểm 3D Landmark của InsightFace buffalo_l."""
    scale_400 = min(400.0, float(img_width)) / max(1.0, float(img_width))
    eyes_out = []
    for f in faces:
        lmk = getattr(f, "landmark_3d_68", None)
        if lmk is None or len(lmk) < 48:
            continue
        pts = np.asarray(lmk[:, :3], dtype=np.float32)
        # Left eye: 36..41, Right eye: 42..47
        l_w = float(np.linalg.norm(pts[36] - pts[39]))
        r_w = float(np.linalg.norm(pts[42] - pts[45]))
        if l_w < 1e-3 or r_w < 1e-3:
            continue
        ear_l = (float(np.linalg.norm(pts[37] - pts[41])) + float(np.linalg.norm(pts[38] - pts[40]))) / (2.0 * l_w)
        ear_r = (float(np.linalg.norm(pts[43] - pts[47])) + float(np.linalg.norm(pts[44] - pts[46]))) / (2.0 * r_w)
        fw_400 = int(round((float(f.bbox[2]) - float(f.bbox[0])) * scale_400))
        if fw_400 >= 20:
            eyes_out.append([round(ear_l, 3), round(ear_r, 3), fw_400])
    return eyes_out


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


def main():
    parser = argparse.ArgumentParser(description="Server InsightFace buffalo_l Scanner -> Cloudflare R2/D1")
    parser.add_argument("--target", required=True)
    parser.add_argument("--folder-id", default="")
    parser.add_argument("--slug", default="")
    parser.add_argument("--threshold", type=float, default=0.43)
    parser.add_argument("--min-photos", type=int, default=2)
    args = parser.parse_args()

    folder_id, slug = resolve_target(args.target, args.folder_id, args.slug)
    print(f"🚀 Server InsightFace Scanner | slug={slug} | folderId={folder_id} | threshold={args.threshold}")

    try:
        report_progress(folder_id, slug, "init", 12, "📡 Server GitHub đang tải danh sách ảnh từ Drive...")
        photos = fetch_photos(folder_id)
        if not photos:
            report_progress(folder_id, slug, "done", 100, "⚠️ Album chưa có ảnh tĩnh để quét.", clusters=[], quality={})
            return

        report_progress(folder_id, slug, "loading_model", 18, f"🧠 Đang khởi động InsightFace ArcFace 300MB cho {len(photos)} ảnh...")
        app = FaceAnalysis(
            name="buffalo_l",
            allowed_modules=["detection", "recognition", "landmark_3d_68"],
            providers=["CPUExecutionProvider"],
        )
        app.prepare(ctx_id=0, det_size=(640, 640))

        all_detections = []
        raw_quality = {}
        total = len(photos)
        processed = 0
        last_report_time = 0.0

        # Tải song song theo từng lô 24 ảnh để giữ RAM nhẹ và tốc độ cực cao
        batch_size = 24
        for start in range(0, total, batch_size):
            batch = photos[start : start + batch_size]
            downloaded = {}
            with ThreadPoolExecutor(max_workers=10) as pool:
                fut_map = {pool.submit(download_photo_cv2, p, folder_id): p for p in batch}
                for fut in as_completed(fut_map):
                    p = fut_map[fut]
                    downloaded[p["id"]] = fut.result()

            for p in batch:
                p_id = p["id"]
                img = downloaded.get(p_id)
                processed += 1
                if img is None:
                    continue

                gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
                dhash = compute_dhash_hex(gray)
                faces = app.get(img)
                sharp, sharp_type = compute_sharpness_and_type(gray, faces)
                eyes_ear = extract_face_eyes_ear(faces, img.shape[1])

                raw_quality[p_id] = {
                    "s": round(sharp, 1),
                    "t": sharp_type,
                    "h": dhash,
                    "e": eyes_ear,
                }

                for face in faces:
                    emb = face.normed_embedding
                    if emb is None or len(emb) == 0:
                        continue
                    det_score = float(getattr(face, "det_score", 0.9))
                    bbox = [int(v) for v in face.bbox]
                    bw, bh = bbox[2] - bbox[0], bbox[3] - bbox[1]
                    if min(bw, bh) < 26 or det_score < 0.52:
                        continue

                    avatar_b64 = crop_avatar_base64(img, bbox, 96)
                    all_detections.append({
                        "photo_id": p_id,
                        "embedding": emb.astype(np.float32),
                        "bbox": bbox,
                        "area": bw * bh,
                        "det_score": det_score,
                        "avatar_b64": avatar_b64,
                    })

            now = time.time()
            if now - last_report_time >= 2.5 or processed == total:
                last_report_time = now
                pct = 20 + int((processed / max(1, total)) * 68)
                msg = f"🚀 Server InsightFace đang quét: {processed}/{total} ảnh (tìm thấy {len(all_detections)} khuôn mặt)..."
                print(msg)
                report_progress(folder_id, slug, "scanning", pct, msg)

        if not all_detections:
            q_sum = summarize_quality(photos, raw_quality)
            report_progress(folder_id, slug, "done", 100, "✅ Đã quét xong (không phát hiện khuôn mặt rõ nét).", clusters=[], quality=raw_quality, quality_summary=q_sum)
            return

        report_progress(folder_id, slug, "clustering", 92, f"🧩 Đang gom cụm ArcFace đa góc cho {len(all_detections)} khuôn mặt...")

        # Ma trận khoảng cách Cosine + Ràng buộc vật lý Cannot-Link (2 mặt trong cùng 1 ảnh có khoảng cách = 10.0 -> không bao giờ gộp!)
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
                for a in idxs:
                    for b in idxs:
                        if a != b:
                            dist_matrix[a, b] = 10.0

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

        # Vòng gộp thứ 2 (Multi-Outfit Centroid Bridge) cho các cụm chưa từng xuất hiện chung 1 ảnh
        cluster_objs = []
        for g in groups_map.values():
            pids = set(d["photo_id"] for d in g)
            weights = np.array([max(0.2, np.sqrt(d["area"]) * d["det_score"]) for d in g], dtype=np.float32)[:, None]
            g_embs = np.vstack([d["embedding"] for d in g])
            centroid = (g_embs * weights).sum(axis=0)
            centroid = centroid / max(float(np.linalg.norm(centroid)), 1e-8)
            cluster_objs.append({"members": g, "photo_ids": pids, "centroid": centroid})

        merged_any = True
        bridge_thresh = max(0.38, args.threshold - 0.04)
        while merged_any and len(cluster_objs) > 1:
            merged_any = False
            best_pair = None
            best_sim = -1.0
            for i in range(len(cluster_objs)):
                for j in range(i + 1, len(cluster_objs)):
                    ca, cb = cluster_objs[i], cluster_objs[j]
                    if ca["photo_ids"] & cb["photo_ids"]:
                        continue  # Cannot-Link!
                    csim = float(np.dot(ca["centroid"], cb["centroid"]))
                    if csim >= bridge_thresh and csim > best_sim:
                        best_sim = csim
                        best_pair = (i, j)
            if best_pair:
                i, j = best_pair
                ca, cb = cluster_objs[i], cluster_objs[j]
                ca["members"].extend(cb["members"])
                ca["photo_ids"].update(cb["photo_ids"])
                weights = np.array([max(0.2, np.sqrt(d["area"]) * d["det_score"]) for d in ca["members"]], dtype=np.float32)[:, None]
                g_embs = np.vstack([d["embedding"] for d in ca["members"]])
                centroid = (g_embs * weights).sum(axis=0)
                ca["centroid"] = centroid / max(float(np.linalg.norm(centroid)), 1e-8)
                cluster_objs.pop(j)
                merged_any = True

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
        done_msg = f"🎉 InsightFace hoàn tất! Tìm thấy {len(final_clusters)} nhân vật (trên {total} ảnh)."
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
