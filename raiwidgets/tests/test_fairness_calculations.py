# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

from types import SimpleNamespace

import numpy as np
import pytest
from flask import Flask
from pytest import approx

from raiwidgets.dashboard import Dashboard
from raiwidgets.fairness_dashboard import FairnessDashboard
from raiwidgets.fairness_metric_calculation import (compute_wilson_bounds,
                                                    false_negative_rate_wilson,
                                                    false_positive_rate_wilson,
                                                    mae_standard_normal,
                                                    mse_standard_normal,
                                                    precision_wilson,
                                                    recall_wilson,
                                                    true_negative_rate_wilson)


@pytest.fixture()
def sample_binary_data():
    return np.array([0, 1, 1, 1, 0, 1, 0, 1, 0, 0]), \
        np.array([0, 1, 1, 1, 1, 1, 1, 0, 0, 0])


@pytest.fixture()
def sample_continuous_data():
    return np.array([25, 36, 12, 10, 52, 64, 34, 36, 11, 17]), \
        np.array([37, 29, 20, 2, 12, 75, 53, 64, 23, 29])


def test_compute_wilson_bounds():
    assert compute_wilson_bounds(0.5, 100) == (0.4038, 0.5962)
    assert compute_wilson_bounds(0.7, 100) == (0.6042, 0.7811)


def test_recall_wilson(sample_binary_data):
    y_true, y_pred = sample_binary_data
    assert recall_wilson(y_true, y_pred) == (0.3755, 0.9638)


def test_precision_wilson(sample_binary_data):
    y_true, y_pred = sample_binary_data
    assert precision_wilson(y_true, y_pred) == (0.3, 0.9032)


@pytest.mark.parametrize("negative_label", [-1, 0, 2])
def test_wilson_uses_positive_label_one(negative_label):
    y_true = [1] * 20 + [negative_label] * 80
    y_pred = [1] * 4 + [negative_label] * 96

    assert recall_wilson(y_true, y_pred) == compute_wilson_bounds(4 / 20, 20)
    assert precision_wilson(y_true, y_pred) == compute_wilson_bounds(1, 4)


def test_wilson_all_positive_group():
    positive = [1] * 4
    expected = compute_wilson_bounds(1, 4)
    assert recall_wilson(positive, positive) == expected
    assert precision_wilson(positive, positive) == expected
    assert false_negative_rate_wilson(positive, positive) == \
        compute_wilson_bounds(0, 4)
    assert false_positive_rate_wilson(positive, positive) == (None, None)
    assert true_negative_rate_wilson(positive, positive) == (None, None)


def test_wilson_all_negative_group():
    negative = [0] * 4
    assert recall_wilson(negative, negative) == (None, None)
    assert precision_wilson(negative, negative) == (None, None)
    assert false_negative_rate_wilson(negative, negative) == (None, None)
    assert false_positive_rate_wilson(negative, negative) == \
        compute_wilson_bounds(0, 4)
    assert true_negative_rate_wilson(negative, negative) == \
        compute_wilson_bounds(1, 4)


@pytest.mark.parametrize("labels, has_global, has_bins", [
    ([1, 0, 1, 0], True, True),
    ([1, 1, 0, 0], True, False),
    ([0, 0, 0, 0], False, False),
])
def test_dashboard_wilson_bounds(monkeypatch, labels, has_global, has_bins):
    app = Flask(__name__)

    def init_without_server(self, model_data, **kwargs):
        self.model_data = model_data
        self._service = SimpleNamespace(app=app)

    monkeypatch.setattr(Dashboard, "__init__", init_without_server)
    groups = [0, 0, 1, 1]
    FairnessDashboard(sensitive_features=groups, y_true=labels, y_pred=labels)
    response = app.test_client().post("/metrics", json={
        "binVector": groups, "metricKey": "recall_score", "modelIndex": 0
    })
    data = response.get_json()["data"]
    assert len(data["bins"]) == 2
    assert ("bounds" in data) == has_global
    assert ("binBounds" in data) == has_bins
    if has_global:
        assert data["bounds"] == {"lower": 0.3424, "upper": 1.0}
    if has_bins:
        assert data["binBounds"] == [{"lower": 0.2065, "upper": 1.0}] * 2


def test_false_positive_rate_wilson(sample_binary_data):
    y_true, y_pred = sample_binary_data
    assert false_positive_rate_wilson(y_true, y_pred) == (0.1176, 0.7693)


def test_true_negative_rate_wilson(sample_binary_data):
    y_true, y_pred = sample_binary_data
    assert true_negative_rate_wilson(y_true, y_pred) == (0.2307, 0.8824)


def test_false_negative_rate_wilson(sample_binary_data):
    y_true, y_pred = sample_binary_data
    assert false_negative_rate_wilson(y_true, y_pred) == (0.0362, 0.6245)


def test_mse_standard_normal_binary(sample_binary_data):
    y_true, y_pred = sample_binary_data
    mse = mse_standard_normal(y_true, y_pred)
    assert mse == approx((0.0160, 0.5840), rel=1e-3, abs=1e-3)


def test_mae_standard_normal_binary(sample_binary_data):
    y_true, y_pred = sample_binary_data
    mae = mae_standard_normal(y_true, y_pred)
    assert mae == approx((0.0160, 0.5840), rel=1e-3, abs=1e-3)


def test_mse_standard_normal_continuous(sample_continuous_data):
    y_true, y_pred = sample_continuous_data
    mse = mse_standard_normal(y_true, y_pred)
    assert mse == approx((57.7926, 637.2074), rel=1e-3, abs=1e-3)


def test_mae_standard_normal_continuous(sample_continuous_data):
    y_true, y_pred = sample_continuous_data
    mae = mae_standard_normal(y_true, y_pred)
    assert mae == approx((9.4708, 21.9292), rel=1e-3, abs=1e-3)
