import os
import sys

import numpy as np
import pytest

import exercise as X
import reps_truth as R
from synth import knee_frames, squat_series

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                                "bench", "python"))
import run_decimated as D  # noqa: E402


def series(period, seconds=12.0):
    t, a = squat_series(30, seconds, period)
    _, k, _ = X.frames_to_arrays(knee_frames(a, t))
    return t, k


def summary(period, n_true, seconds=12.0, smooth="none", thr="own", seg_extra=None):
    t, k = series(period, seconds)
    seg = {"exercise": "squat", "reps": n_true, "_id": 0, **(seg_extra or {})}
    rows = R.analyze_series(t, k, seg, smooth, thr)
    return rows, R.summarize(rows)[0]


def test_parse_smooth():
    assert R.parse_smooth("none") == ("none", 0.0)
    assert R.parse_smooth("0.15s") == ("s", 0.15)
    assert R.parse_smooth("3f") == ("f", 3.0)
    with pytest.raises(ValueError):
        R.parse_smooth("abc")


def test_slow_squat_counted_at_low_rate():
    rows, s = summary(4.0, 3)          # 12 с, период 4 с -> 3 повторения
    assert s["full_rate_correct"]
    assert s["f_ok"] is not None and s["f_ok"] <= 5
    assert s["period_s"] == pytest.approx(4.0, abs=0.1)


def test_faster_movement_needs_higher_rate():
    _, slow = summary(4.0, 3)
    _, fast = summary(0.8, 15)         # 12 с, период 0,8 с -> 15 повторений
    assert fast["full_rate_correct"]
    assert fast["f_ok"] > slow["f_ok"]


def test_counted_against_truth_not_full_rate():
    rows, s = summary(4.0, 4)           # заведомо неверная «правда»: ошибка даже на 30 кадр/с
    assert not s["full_rate_correct"] and s["f_ok"] is None
    assert all(r["count_err"] == -1 for r in rows)


def test_segment_window():
    _, s = summary(2.0, 2, seconds=12.0, seg_extra={"t0": 0.0, "t1": 4.5})
    assert s["full_rate_correct"]


def test_realtime_indices_constant_latency():
    t = np.arange(0, 2, 1 / 30)
    idx, used = D.realtime_indices(t, [100.0])   # 100 мс = 3 кадра по 33,3 мс
    assert np.all(np.diff(idx) == 3)
    idx2, _ = D.realtime_indices(t, [10.0])      # быстрее кадра — берётся каждый кадр
    assert len(idx2) == len(t)
