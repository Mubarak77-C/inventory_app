import argparse
import os
import time
import cv2
import requests
from ultralytics import YOLO


def count_people_in_zone(boxes_xyxy, frame_w, frame_h, zone):
    zx1 = zone["x"] * frame_w
    zy1 = zone["y"] * frame_h
    zx2 = (zone["x"] + zone["w"]) * frame_w
    zy2 = (zone["y"] + zone["h"]) * frame_h

    count = 0
    for box in boxes_xyxy:
        x1, y1, x2, y2 = box
        cx = (x1 + x2) / 2.0
        cy = (y1 + y2) / 2.0
        if zx1 <= cx <= zx2 and zy1 <= cy <= zy2:
            count += 1
    return count


def main():
    parser = argparse.ArgumentParser(description="Low-RAM YOLO Table Occupancy Worker")
    parser.add_argument("--source", required=True, help="Video file path, stream URL, or webcam index like 0")
    parser.add_argument("--api-url", default="http://localhost:3000/api/cv/table-telemetry")
    parser.add_argument("--secret", default=os.getenv("CV_API_SECRET", ""))
    parser.add_argument("--model", default="yolov8n.pt")
    parser.add_argument("--fps", type=float, default=2.5)
    parser.add_argument("--imgsz", type=int, default=416)
    parser.add_argument("--conf", type=float, default=0.45)
    parser.add_argument("--camera-id", default="cam_1", help="Camera identifier for multi-camera telemetry merging")
    parser.add_argument("--debounce-sec", type=float, default=3.0, help="Debounce seconds for occupied/count changes")
    parser.add_argument("--empty-debounce-sec", type=float, default=15.0, help="Grace seconds before confirming table is empty (buffet/restroom return)")
    parser.add_argument("--loop", action="store_true", help="Loop video file continuously for testing")
    args = parser.parse_args()

    if not args.secret:
        raise SystemExit("Missing CV_API_SECRET. Set in .env/environment or pass --secret.")

    src = int(args.source) if args.source.isdigit() else args.source
    model = YOLO(args.model)

    zones = {
        "T1": {"x": 0.02, "y": 0.05, "w": 0.30, "h": 0.42},
        "T2": {"x": 0.35, "y": 0.05, "w": 0.30, "h": 0.42},
        "T3": {"x": 0.68, "y": 0.05, "w": 0.30, "h": 0.42},
        "T4": {"x": 0.02, "y": 0.52, "w": 0.30, "h": 0.42},
        "T5": {"x": 0.35, "y": 0.52, "w": 0.30, "h": 0.42},
    }

    pending_count = {k: None for k in zones}
    pending_since = {k: 0.0 for k in zones}
    last_sent_count = {k: None for k in zones}
    missing_404_tables = set()

    min_interval = 1.0 / max(0.5, args.fps)
    headers = {"X-CV-Secret": args.secret, "Content-Type": "application/json"}

    while True:
        cap = cv2.VideoCapture(src)
        if not cap.isOpened():
            raise SystemExit(f"Unable to open video source: {args.source}")

        print(f"Streaming from {args.source} at ~{args.fps} FPS (imgsz={args.imgsz})...")
        while True:
            t0 = time.monotonic()
            ok, frame = cap.read()
            if not ok:
                break

            h, w = frame.shape[:2]
            is_glitched_frame = float(frame.mean()) < 8.0 or float(frame.std()) < 5.0
            if is_glitched_frame:
                print(f"[GLITCH_SKIP] {args.camera_id}: low brightness/contrast frame detected; skipping count update")
                sleep_for = min_interval - (time.monotonic() - t0)
                if sleep_for > 0:
                    time.sleep(sleep_for)
                continue
            results = model.predict(frame, classes=[0], conf=args.conf, imgsz=args.imgsz, verbose=False)
            boxes = []
            if results and results[0].boxes is not None and len(results[0].boxes.xyxy) > 0:
                boxes = results[0].boxes.xyxy.cpu().numpy()

            now = time.monotonic()
            for tcode, zone in zones.items():
                detected = count_people_in_zone(boxes, w, h, zone)
                if pending_count[tcode] != detected:
                    pending_count[tcode] = detected
                    pending_since[tcode] = now
                elif (now - pending_since[tcode]) >= (args.empty_debounce_sec if detected == 0 else args.debounce_sec) and last_sent_count[tcode] != detected:
                    payload = {"tableCode": tcode, "cameraId": args.camera_id, "occupantCount": int(detected)}
                    if tcode in missing_404_tables:
                        continue
                    try:
                        resp = requests.post(args.api_url, json=payload, headers=headers, timeout=5)
                        if resp.ok:
                            last_sent_count[tcode] = detected
                            print(f"[SENT] {tcode} -> {detected} people ({resp.status_code})")
                        elif resp.status_code == 404:
                            missing_404_tables.add(tcode)
                            print(f"[WARN_404] {tcode} not in floor_tables; suppressing repeat 404 spam: {resp.text}")
                        else:
                            print(f"[ERR] {tcode} -> {resp.status_code}: {resp.text}")
                    except requests.RequestException as exc:
                        print(f"[NET_ERR] {tcode}: {exc}")
            sleep_for = min_interval - (time.monotonic() - t0)
            if sleep_for > 0:
                time.sleep(sleep_for)

        cap.release()
        if not args.loop:
            break
        time.sleep(1.0)


if __name__ == "__main__":
    main()
