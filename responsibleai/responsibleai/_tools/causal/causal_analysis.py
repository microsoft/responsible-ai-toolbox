# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

"""Compatibility for cloning EconML's selected classification models."""

from econml.solutions.causal_analysis import \
    CausalAnalysis as _EconMLCausalAnalysis
from econml.utilities import _RegressionWrapper
from sklearn.base import BaseEstimator


class _ClonableRegressionWrapper(_RegressionWrapper, BaseEstimator):
    def __init__(self, clf):
        self.clf = clf

    @property
    def _clf(self):
        return self.clf


class CausalAnalysis(_EconMLCausalAnalysis):
    @property
    def _model_y(self):
        return self._selected_model_y

    @_model_y.setter
    def _model_y(self, model):
        # EconML 0.15/0.16 otherwise deep-copies a fitted classifier when
        # cloning its wrapper, retaining the pre-projection feature count.
        if isinstance(model, _RegressionWrapper):
            model = _ClonableRegressionWrapper(model._clf)
        self._selected_model_y = model
