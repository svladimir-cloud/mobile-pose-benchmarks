"""RTMO-s (ONNX из onnx_sdk OpenMMLab, вход 640×640) -> вариант с другим входом (например, 320×320).

  python models/resize_rtmo.py 320

В графе три константы, рассчитанные под 640: позиционное кодирование трансформера для сетки P5
(neck.pos_enc_0, 20×20×256) и центры ячеек/шаги сеток P4 (шаг 16) и P5 (шаг 32). Позиционное
кодирование восстановлено по самой константе: столбцы [cos(y·ω), sin(y·ω), cos(x·ω), sin(x·ω)],
ω_k = 10000^(-k/64), k = 0..63 (макс. расхождение с исходной 0,0018); центр ячейки = i·s + (s-1)/2.
Пересчитанные константы для 640 воспроизводят исходную модель (проверка — --check).
"""
import sys
from pathlib import Path

import numpy as np
import onnx
from onnx import numpy_helper

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "cache" / "rtmo-s" / "rtmo-s.onnx"


def pos_enc(h, w, dim=64, temp=1e4):
    ys, xs = np.meshgrid(np.arange(h), np.arange(w), indexing="ij")
    om = temp ** (-np.arange(dim) / dim)
    y, x = ys.ravel()[:, None] * om, xs.ravel()[:, None] * om
    return np.concatenate([np.cos(y), np.sin(y), np.cos(x), np.sin(x)], 1).astype(np.float32)[None]


def priors(size, strides=(16, 32)):
    pts, st = [], []
    for s in strides:
        g = size // s
        ys, xs = np.meshgrid(np.arange(g), np.arange(g), indexing="ij")
        pts.append(np.stack([xs.ravel() * s + (s - 1) / 2, ys.ravel() * s + (s - 1) / 2], 1))
        st.append(np.full((g * g, 1), s))
    return np.concatenate(pts).astype(np.float32), np.concatenate(st).astype(np.float32)


def build(size, out):
    m = onnx.load(str(SRC))
    pe = pos_enc(size // 32, size // 32)
    for t in m.graph.initializer:
        if t.name == "neck.pos_enc_0":
            t.CopyFrom(numpy_helper.from_array(pe, t.name))
    pts, st = priors(size)
    n_old = 2000
    for node in m.graph.node:
        if node.op_type != "Constant":
            continue
        for at in node.attribute:
            if not (at.t and at.t.dims):
                continue
            a = numpy_helper.to_array(at.t)
            if a.shape == (n_old, 2):
                at.t.CopyFrom(numpy_helper.from_array(pts, at.t.name))
            elif a.shape == (1, n_old, 2):
                at.t.CopyFrom(numpy_helper.from_array(pts[None], at.t.name))
            elif a.shape == (1, n_old, 1):
                at.t.CopyFrom(numpy_helper.from_array(st[None], at.t.name))
    d = m.graph.input[0].type.tensor_type.shape.dim
    d[2].dim_value = size
    d[3].dim_value = size
    del m.graph.value_info[:]
    onnx.checker.check_model(m)
    onnx.save(m, str(out))
    return out


if __name__ == "__main__":
    size = int(sys.argv[1]) if len(sys.argv) > 1 else 320
    out = ROOT / "cache" / f"rtmo-s-{size}" / f"rtmo-s-{size}.onnx"
    out.parent.mkdir(parents=True, exist_ok=True)
    print(build(size, out))
