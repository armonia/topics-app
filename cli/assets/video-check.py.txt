#!/usr/bin/env python3
"""video-check: controlla un video prima di mostrarlo.

Segnala: tagli fuori dal battito, clip ripetute, volto che cambia tra scene.
Uso:  video-check VIDEO [--audio TRACCIA] [--beat-tol-ms 80] [--json]
      video-check --selftest
Exit: 0 pulito · 1 problemi trovati · 2 errore (file illeggibile, modelli mancanti).
Modelli volto (YuNet + SFace) in ~/.cache/video-check, scaricati al primo uso.
"""
import argparse, json, os, subprocess, sys, tempfile, urllib.request
import cv2
import numpy as np

CACHE = os.path.expanduser("~/.cache/video-check")
ZOO = "https://github.com/opencv/opencv_zoo/raw/main/models/"
MODELS = {
    "yunet.onnx": ZOO + "face_detection_yunet/face_detection_yunet_2023mar.onnx",
    "sface.onnx": ZOO + "face_recognition_sface/face_recognition_sface_2021dec.onnx",
}
SFACE_SAME = 0.363  # soglia coseno ufficiale SFace: sotto = persona diversa  # allow-non-english: SFace is the model name


def model(name):
    p = os.path.join(CACHE, name)
    if not os.path.exists(p) or os.path.getsize(p) < 100_000:
        os.makedirs(CACHE, exist_ok=True)
        urllib.request.urlretrieve(MODELS[name], p)
    return p


def read_frames(path):
    """Tutti i frame: miniatura grigia 64x36 per i tagli, più i frame pieni a richiesta."""
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise SystemExit(f"video illeggibile: {path}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    thumbs = []
    while True:
        ok, f = cap.read()
        if not ok:
            break
        thumbs.append(cv2.resize(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY), (64, 36), interpolation=cv2.INTER_AREA))
    cap.release()
    return fps, np.array(thumbs, dtype=np.float32)


def detect_cuts(thumbs, thr=12.0, min_gap=12):
    """Indici di frame dove inizia una scena nuova: salto medio di luminosità > thr e almeno 4x il rumore locale.
    Tagli a meno di min_gap frame l'uno dall'altro (dissolvenze, doppi rilevamenti) contano come uno."""
    d = np.abs(np.diff(thumbs, axis=0)).mean(axis=(1, 2))
    cuts = []
    for i in range(len(d)):
        if d[i] > thr and d[i] >= 4 * (np.median(d[max(0, i - 8):i + 9]) + 1e-6):
            if not cuts or i + 1 - cuts[-1] >= min_gap:
                cuts.append(i + 1)
    return cuts


def scenes_from(cuts, n):
    b = [0] + cuts + [n]
    return [(b[i], b[i + 1]) for i in range(len(b) - 1) if b[i + 1] - b[i] >= 3]


def audio_pcm(path, sr=22050):
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"],
                       capture_output=True)
    return np.frombuffer(r.stdout, dtype=np.float32), sr


def beat_grid(y, sr, hop=256):
    """Stima tempo e fase del battito dall'inviluppo di onset. Ritorna (tempi battiti, confidenza) o None."""
    if len(y) < sr * 3:
        return None
    n = 2048
    w = np.hanning(n)
    frames = np.lib.stride_tricks.sliding_window_view(y, n)[::hop]
    mag = np.abs(np.fft.rfft(frames * w, axis=1))
    flux = np.maximum(0, np.diff(np.log1p(mag * 10), axis=0)).sum(axis=1)
    flux = flux - np.convolve(flux, np.ones(9) / 9, mode="same")
    flux[flux < 0] = 0
    if flux.max() <= 0:
        return None
    fr = sr / hop
    ac = np.correlate(flux, flux, mode="full")[len(flux) - 1:]
    lo, hi = int(fr * 60 / 180), int(fr * 60 / 60)
    seg = ac[lo:hi]
    k = int(np.argmax(seg))
    lag = lo + k
    conf = float(seg.max() / (ac[0] + 1e-9))  # quota di energia che si ripete al passo: >~0.15 = battito leggibile
    # interpolazione parabolica: il passo è frazionario, altrimenti la griglia deriva
    if 0 < k < len(seg) - 1:
        a, b, c = seg[k - 1], seg[k], seg[k + 1]
        den = a - 2 * b + c
        period = lag + (0.5 * (a - c) / den if den else 0.0)
    else:
        period = float(lag)
    best, phase = -1, 0.0
    for p in np.arange(0, period, 0.25):
        idx = np.round(np.arange(p, len(flux) - 1, period)).astype(int)
        sc = flux[idx].sum()
        if sc > best:
            best, phase = sc, p
    # il flusso scatta quando la finestra comincia a coprire il suono: la finestra parte ~n prima dell'attacco
    t = np.arange(phase, len(flux), period) / fr + (n - hop / 2) / sr
    return t, conf, 60.0 * fr / period


def check_beat(cut_times, grid, tol_ms):
    if grid is None:
        return {"skipped": "audio troppo corto o assente"}, []
    beats, conf, bpm = grid
    if conf < 0.25 or len(beats) < 4:
        return {"skipped": f"nessun battito stabile (confidenza {conf:.2f})", "bpm": round(bpm)}, []
    half = np.median(np.diff(beats)) / 2  # accetto anche i mezzi tempi
    sub = np.sort(np.concatenate([beats, beats + half]))
    bad = []
    for t in cut_times:
        off = float(np.min(np.abs(sub - t)) * 1000)
        if off > tol_ms:
            bad.append({"t": round(t, 2), "fuori_battito_ms": round(off)})
    return {"bpm": round(bpm), "confidenza": round(conf, 2), "tagli": len(cut_times)}, bad


def dhash(gray):
    s = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    return (s[:, 1:] > s[:, :-1]).flatten()


def scene_signature(path, scene, fps, k=5):
    a, b = scene
    idx = np.linspace(a + 1, b - 2, k).astype(int)
    cap = cv2.VideoCapture(path)
    out = []
    for i in idx:
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(i))
        ok, f = cap.read()
        if ok:
            out.append((f, dhash(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY))))
    cap.release()
    return out


def check_repeats(sigs, scenes, fps, thr=0.05):
    """Due scene sono la stessa clip se la maggior parte dei frame campionati ha hash quasi uguale."""
    bad = []
    for i in range(len(sigs)):
        for j in range(i + 1, len(sigs)):
            m = min(len(sigs[i]), len(sigs[j]))
            if m < 3:
                continue
            ds = [np.mean(sigs[i][x][1] != sigs[j][x][1]) for x in range(m)]
            # anche con velocità/offset diversi: miglior match per frame
            best = [min(np.mean(sigs[i][x][1] != sigs[j][y][1]) for y in range(m)) for x in range(m)]
            if np.mean(best) < thr and np.mean(ds) < 0.25:
                bad.append({"scena_a": round(scenes[i][0] / fps, 2), "scena_b": round(scenes[j][0] / fps, 2),
                            "distanza": round(float(np.mean(best)), 3)})
    return bad


def check_faces(sigs, scenes, fps):
    det = cv2.FaceDetectorYN.create(model("yunet.onnx"), "", (320, 320), 0.8)
    rec = cv2.FaceRecognizerSF.create(model("sface.onnx"), "")
    embs = []
    for sg in sigs:
        es = []
        for f, _ in sg:
            h, w = f.shape[:2]
            det.setInputSize((w, h))
            _, faces = det.detect(f)
            if faces is None or len(faces) == 0:
                continue
            face = max(faces, key=lambda r: r[2] * r[3])  # il volto più grande
            es.append(rec.feature(rec.alignCrop(f, face)))
        embs.append(es)
    bad, with_face = [], [i for i, e in enumerate(embs) if e]
    for ai in range(len(with_face)):
        for bi in range(ai + 1, len(with_face)):
            i, j = with_face[ai], with_face[bi]
            # miglior somiglianza fra i frame delle due scene: una sola vista simile = stessa persona
            s = max(rec.match(a, b, cv2.FaceRecognizerSF_FR_COSINE) for a in embs[i] for b in embs[j])
            if s < SFACE_SAME:
                bad.append({"scena_a": round(scenes[i][0] / fps, 2), "scena_b": round(scenes[j][0] / fps, 2),
                            "somiglianza": round(float(s), 3), "soglia": SFACE_SAME})
    return {"scene_con_volto": len(with_face), "scene": len(sigs)}, bad


def analyze(path, audio=None, tol_ms=80):
    fps, thumbs = read_frames(path)
    cuts = detect_cuts(thumbs)
    scenes = scenes_from(cuts, len(thumbs))
    y, sr = audio_pcm(audio or path)
    beat_info, beat_bad = check_beat([c / fps for c in cuts], beat_grid(y, sr), tol_ms)
    sigs = [scene_signature(path, s, fps) for s in scenes]
    rep_bad = check_repeats(sigs, scenes, fps)
    face_info, face_bad = check_faces(sigs, scenes, fps)
    return {
        "file": path, "durata_s": round(len(thumbs) / fps, 2), "scene": len(scenes),
        "tagli_s": [round(c / fps, 2) for c in cuts],
        "battito": beat_info, "tagli_fuori_battito": beat_bad,
        "clip_ripetute": rep_bad, "volto": face_info, "volto_cambia": face_bad,
    }


def problems(r):
    return len(r["tagli_fuori_battito"]) + len(r["clip_ripetute"]) + len(r["volto_cambia"])


def report(r):
    print(f"{r['file']}: {r['durata_s']}s, {r['scene']} scene, tagli a {r['tagli_s']}")
    b = r["battito"]
    print("  battito:", b.get("skipped") or f"{b['bpm']} bpm (conf {b['confidenza']})")
    for x in r["tagli_fuori_battito"]:
        print(f"  ✗ taglio a {x['t']}s fuori battito di {x['fuori_battito_ms']} ms")
    for x in r["clip_ripetute"]:
        print(f"  ✗ clip ripetuta: scena a {x['scena_a']}s = scena a {x['scena_b']}s (distanza {x['distanza']})")
    print(f"  volti: {r['volto']['scene_con_volto']}/{r['volto']['scene']} scene")
    for x in r["volto_cambia"]:
        print(f"  ✗ volto diverso: scena {x['scena_a']}s vs {x['scena_b']}s (somiglianza {x['somiglianza']} < {x['soglia']})")
    print("  esito:", "PULITO" if not problems(r) else f"{problems(r)} problemi")


def selftest():
    """Video sintetico con difetti piantati: devono essere trovati tutti, e un video pulito deve passare."""
    d = tempfile.mkdtemp(prefix="vcheck-")
    try:
        def clip(name, src, dur):
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", src + ("=" if "=" not in src else ":") + "size=320x180:rate=25",
                            "-t", str(dur), "-pix_fmt", "yuv420p", f"{d}/{name}.mp4"], check=True)
        # sorgenti visivamente molto diverse tra loro
        srcs = {"a": "testsrc2", "b": "mandelbrot", "c": "life=ratio=0.2:death_color=#00FF00:life_color=#FF00FF",
                "d": "color=c=white", "e": "gradients"}
        for k, s in srcs.items():
            clip(k, s, 3)
        # battito a 120 bpm: click ogni 0.5 s per 12 s
        click = f"{d}/click.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                        "aevalsrc='if(lt(mod(t,0.5),0.03),sin(2*PI*1000*t),0)':s=22050:d=12", click], check=True)

        def build(name, parts, durs):
            """Concatena spezzoni di durata esatta, con la traccia dei click."""
            args, flt = [], ""
            for i, (p, du) in enumerate(zip(parts, durs)):
                args += ["-i", f"{d}/{p}.mp4"]
                flt += f"[{i}:v]trim=0:{du},setpts=PTS-STARTPTS[v{i}];"
            flt += "".join(f"[v{i}]" for i in range(len(parts))) + f"concat=n={len(parts)}:v=1[v]"
            subprocess.run(["ffmpeg", "-v", "error", "-y", *args, "-i", click, "-filter_complex", flt, "-map", "[v]",
                            "-map", f"{len(parts)}:a", "-shortest", "-pix_fmt", "yuv420p", f"{d}/{name}.mp4"], check=True)
        build("pulito", ["a", "b", "c", "d"], [2.0, 2.5, 2.0, 2.5])        # tagli a 2.0, 4.5, 6.5: sul battito
        build("difetti", ["a", "b", "a", "d"], [2.0, 2.36, 2.0, 2.5])      # taglio a 4.36 (fuori battito) + clip 'a' ripetuta
        ok = True
        r = analyze(f"{d}/pulito.mp4")
        c1 = problems(r) == 0 and not r["battito"].get("skipped")
        print("pulito → nessun problema e battito letto:", "OK" if c1 else f"FALLITO {json.dumps(r, ensure_ascii=False)}")
        r = analyze(f"{d}/difetti.mp4")
        c2 = any(abs(x["t"] - 4.36) < 0.1 for x in r["tagli_fuori_battito"])
        c3 = bool(r["clip_ripetute"])
        print("difetti → taglio fuori battito:", "OK" if c2 else f"FALLITO {r['tagli_fuori_battito']} tagli={r['tagli_s']}")
        print("difetti → clip ripetuta:", "OK" if c3 else f"FALLITO {r['clip_ripetute']}")
        ok = c1 and c2 and c3
        return 0 if ok else 1
    finally:
        import shutil
        shutil.rmtree(d, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("video", nargs="?")
    ap.add_argument("--audio", help="traccia musicale separata per il battito")
    ap.add_argument("--beat-tol-ms", type=int, default=80)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        sys.exit(selftest())
    if not a.video:
        ap.error("serve un video (o --selftest)")
    try:
        r = analyze(a.video, a.audio, a.beat_tol_ms)
    except (SystemExit, Exception) as e:
        print(f"errore: {e}", file=sys.stderr)
        sys.exit(2)
    print(json.dumps(r, ensure_ascii=False, indent=1)) if a.json else report(r)
    sys.exit(1 if problems(r) else 0)


if __name__ == "__main__":
    main()
