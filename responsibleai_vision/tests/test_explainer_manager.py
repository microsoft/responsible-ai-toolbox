# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

import base64
from io import BytesIO
from types import SimpleNamespace

import pandas as pd
import pytest
import torch
from ml_wrappers.common.constants import Device
from PIL import Image

from responsibleai_vision.common.constants import ImageColumns, ModelTask
from responsibleai_vision.managers.explainer_manager import ExplainerManager


class _DetectionModel(torch.nn.Module):
    def forward(self, images):
        return [
            {
                "boxes": torch.tensor(
                    [[0., 0., 6., 6.], [8., 8., 15., 15.]],
                    device=image.device),
                "labels": torch.tensor([0, 1], device=image.device),
                "scores": torch.stack([
                    0.6 + 0.35 * image.mean(),
                    0.6 + 0.25 * image.mean(),
                ]),
            }
            for image in images
        ]


@pytest.mark.parametrize("device", [Device.AUTO.value, Device.CPU.value])
@pytest.mark.parametrize("object_index", [None, 1])
def test_object_detection_explanation_with_vem(
        tmp_path, monkeypatch, device, object_index):
    monkeypatch.chdir(tmp_path)
    image_path = tmp_path / "image.png"
    Image.new("RGB", (16, 16), "white").save(image_path)
    examples = pd.DataFrame({
        ImageColumns.IMAGE.value: [str(image_path)],
        ImageColumns.LABEL.value: [0],
    })
    manager = ExplainerManager(
        SimpleNamespace(_model=_DetectionModel()), examples,
        ImageColumns.LABEL.value, ModelTask.OBJECT_DETECTION,
        classes=["first", "second"], num_masks=8, mask_res=2, device=device)

    def unexpected_failure():
        pytest.fail("D-RISE failed instead of producing an explanation")

    monkeypatch.setattr(manager, "_get_fail_str", unexpected_failure)

    with torch.random.fork_rng():
        torch.manual_seed(0)
        explanation = manager.compute_single_explanation(
            0, object_index=object_index)

    if object_index is None:
        assert len(explanation) == 2
        saliency_maps = explanation
    else:
        assert isinstance(explanation, str)
        saliency_maps = [explanation]
    for saliency_map in saliency_maps:
        with Image.open(BytesIO(base64.b64decode(
                saliency_map, validate=True))) as image:
            assert image.format == "JPEG"
            image.verify()
