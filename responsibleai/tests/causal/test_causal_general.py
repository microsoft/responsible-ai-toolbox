# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.


import numpy as np
import pandas as pd
import pytest
from lightgbm import LGBMClassifier

from responsibleai import RAIInsights

from ..causal_manager_validator import _check_causal_result
from ..common_utils import create_adult_income_dataset


@pytest.mark.parametrize('nuisance_model', ['linear', 'automl'])
def test_causal_classification_lightgbm_projection(tmp_path, nuisance_model):
    rng = np.random.RandomState(0)
    data = pd.DataFrame(rng.normal(size=(500, 3)),
                        columns=['treatment', 'feature1', 'feature2'])
    target = (3 * data['treatment'] + 10 * np.sin(3 * data['feature1']) +
              rng.normal(scale=0.1, size=len(data)))
    data['target'] = (target > target.median()).astype(int)
    insights = RAIInsights(
        None, data.iloc[:450], data.iloc[450:], 'target', 'classification')
    insights.causal.add(
        ['treatment'], nuisance_model=nuisance_model,
        n_jobs=1, random_state=0)

    insights.compute()

    result = insights.causal.get()[0]
    if nuisance_model == 'automl':
        assert isinstance(result.causal_analysis._model_y._clf, LGBMClassifier)
    assert not result.global_effects.empty
    assert np.isfinite(result.global_effects['point']).all()
    assert len(result.local_effects) == 50

    save_dir = tmp_path / 'causal-lightgbm'
    insights.save(save_dir)
    restored = RAIInsights.load(save_dir)
    restored_result = restored.causal.get()[0]
    pd.testing.assert_frame_equal(
        restored_result.global_effects, result.global_effects)
    before = result.causal_analysis.local_causal_effect(data.iloc[450:, :3])
    after = restored_result.causal_analysis.local_causal_effect(
        data.iloc[450:, :3])
    pd.testing.assert_frame_equal(after, before)


def test_causal_classification_scikitlearn_issue():
    # This test gets stuck on SciKit-Learn v1.1.0
    # See PR #1429
    data_train, data_test, _, _, categorical_features, \
        _, target_name, classes, _, _ = \
        create_adult_income_dataset()

    rai_i = RAIInsights(
        model=None,
        train=data_train,
        test=data_test,
        task_type='classification',
        target_column=target_name,
        categorical_features=categorical_features,
        classes=classes
    )
    assert rai_i is not None

    treatment_features = ["age", "gender"]
    cat_expansion = 49
    rai_i.causal.add(treatment_features=treatment_features,
                     heterogeneity_features=["marital_status"],
                     nuisance_model="automl",
                     heterogeneity_model="forest",
                     alpha=0.06,
                     upper_bound_on_cat_expansion=cat_expansion,
                     treatment_cost=[0.1, 0.2],
                     min_tree_leaf_samples=2,
                     skip_cat_limit_checks=False,
                     categories="auto",
                     n_jobs=1,
                     verbose=1,
                     random_state=100,
                     )

    rai_i.compute()

    results = rai_i.causal.get()
    assert results is not None
    assert isinstance(results, list)
    assert len(results) == 1
    _check_causal_result(results[0])
