"""Occlusion sensitivity map for the fused ensemble (model-agnostic, ONNX-only).

A square patch of the preprocessed image is replaced by the normalization mean
(value 0 after normalization, i.e. an "average colour" patch) and the drop in the
fused probability of the target class is recorded. Cells are reported in the
ORIGINAL image's normalized coordinates so the browser can overlay them.

This is a coarse, qualitative visualisation. It is not a validated attribution
method for the thesis and does not prove which evidence the models rely on
(protocol §9.3: heatmaps are supporting evidence only).
"""
from __future__ import annotations

import math

import numpy as np

from .bundle import Bundle
from .preprocess import layout

MIN_GRID, MAX_GRID, DEFAULT_GRID = 4, 10, 7


def occlusion_map(bundle: Bundle, tensor: np.ndarray, image_size: tuple[int, int], target: int | None = None,
                  grid: int = DEFAULT_GRID, profile: str | None = None) -> dict:
    grid = int(min(MAX_GRID, max(MIN_GRID, grid)))
    s = bundle.preprocess.input_size
    base, _ = bundle.predict(tensor, profile)
    target_idx = int(np.argmax(base[0])) if target is None else int(target)
    base_p = float(base[0, target_idx])

    lay = layout(*image_size, bundle.preprocess)
    w, h = image_size
    # Tensor area actually covered by the image (excludes letterbox padding).
    content_x0, content_y0 = max(0, lay.offset_x), max(0, lay.offset_y)
    content_x1 = min(s, lay.offset_x + lay.resized[0])
    content_y1 = min(s, lay.offset_y + lay.resized[1])

    cell = math.ceil(s / grid)
    boxes, batch = [], []
    for gy in range(grid):
        for gx in range(grid):
            x0, y0 = gx * cell, gy * cell
            x1, y1 = min(s, x0 + cell), min(s, y0 + cell)
            # Skip cells that lie entirely in letterbox padding.
            ix0, iy0 = max(x0, content_x0), max(y0, content_y0)
            ix1, iy1 = min(x1, content_x1), min(y1, content_y1)
            if ix1 <= ix0 or iy1 <= iy0:
                continue
            occluded = tensor.copy()
            occluded[:, :, y0:y1, x0:x1] = 0.0
            batch.append(occluded[0])
            # Map the visible part of the cell back to original-image fractions.
            ox0 = (ix0 - lay.offset_x) / lay.scale_x / w
            oy0 = (iy0 - lay.offset_y) / lay.scale_y / h
            ox1 = (ix1 - lay.offset_x) / lay.scale_x / w
            oy1 = (iy1 - lay.offset_y) / lay.scale_y / h
            boxes.append([max(0.0, ox0), max(0.0, oy0), min(1.0, ox1), min(1.0, oy1)])

    cells = []
    if batch:
        fused, _ = bundle.predict(np.stack(batch).astype(np.float32), profile)
        drops = base_p - fused[:, target_idx]
        for (x0, y0, x1, y1), d in zip(boxes, drops):
            cells.append({"x": round(x0, 4), "y": round(y0, 4), "w": round(x1 - x0, 4), "h": round(y1 - y0, 4),
                          "drop": round(float(d), 5)})
    return {
        "method": "occlusion",
        "profile": bundle.profile(profile).id,
        "grid": grid,
        "fill": "normalization-mean",
        "targetClass": bundle.class_order[target_idx],
        "baseProbability": round(base_p, 6),
        "cells": cells,
    }
