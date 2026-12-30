# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

import re
import time
from enum import Enum

import numpy as np
import pandas as pd
import pytest
from common_utils import replicate_dataset
from ml_wrappers import wrap_model

from erroranalysis._internal.cohort_filter import filter_from_cohort
from erroranalysis._internal.constants import (ARG, COLUMN, COMPOSITE_FILTERS,
                                               DIFF, LEAF_INDEX, METHOD,
                                               OPERATION, PRED_Y, ROW_INDEX,
                                               SPLIT_FEATURE, SPLIT_INDEX,
                                               TRUE_Y, CohortFilterMethods,
                                               CohortFilterOps, ImageColumns,
                                               Metrics, ModelTask,
                                               regression_metrics)
from erroranalysis._internal.error_analyzer import (ModelAnalyzer,
                                                    PredictionsAnalyzer)
from erroranalysis._internal.process_categoricals import encode_with_categories
from erroranalysis._internal.surrogate_error_tree import (
    TreeSide, cache_subtree_features, compute_error_tree,
    create_surrogate_model, get_categorical_info, get_max_split_index,
    traverse)
from rai_test_utils.datasets.tabular import (
    create_adult_census_data, create_binary_classification_dataset,
    create_cancer_data, create_diabetes_data, create_iris_data,
    create_simple_titanic_data)
from rai_test_utils.datasets.vision import (
    get_images, load_fridge_object_detection_dataset)
from rai_test_utils.models.model_utils import create_models_classification
from rai_test_utils.models.sklearn import (
    create_kneighbors_classifier, create_sklearn_random_forest_regressor,
    create_titanic_pipeline)
from rai_test_utils.models.torch import get_object_detection_fridge_model
from raiutils.exceptions import UserConfigValidationException

try:
    import torch  # noqa: F401
    import torchvision  # noqa: F401
    pytorch_installed = True
except ImportError:
    pytorch_installed = False

SIZE = 'size'
PARENTID = 'parentId'
ERROR = 'error'
ID = 'id'
STRING_INDEX = 'string_index'
INTERNAL_COUNT = 'internal_count'
LEAF_COUNT = 'leaf_count'


class AnalyzerType(Enum):
    """Enum for the type of error analyzer to use."""
    MODEL = "Model"
    PREDICTIONS = "Predictions"


class DummyInvalidShapeModel:
    """Dummy model that returns invalid shape predictions."""
    def predict(self, X):
        """Return predictions with invalid shape.

        :param X: Input data.
        :type X: numpy.ndarray
        :return: Predictions with an invalid 2d shape.
            This will create an invalid square shaped diff.
            During surrogate model training, the diff
            will cause an error.
        :rtype: numpy.ndarray
        """
        return np.zeros((X.shape[0], 2))


class SimplifiedWrappedIndexPredictorModel:
    """Wraps model that uses index to retrieve image data for making
    predictions. Simplified version of the one in responsibleai-vision
    package."""

    def __init__(self, model, dataset, image_mode):
        """Initialize the WrappedIndexPredictorModel.

        :param model: The model to wrap.
        :type model: object
        :param dataset: The dataset to use for making predictions.
        :type dataset: pandas.DataFrame
        :param image_mode: The mode to open the image in.
            See pillow documentation for all modes:
            https://pillow.readthedocs.io/en/stable/handbook/concepts.html
        :type image_mode: str
        """
        self.model = model
        self.dataset = dataset
        self.image_mode = image_mode
        test = get_images(self.dataset, self.image_mode, None)
        self.predictions = self.model.predict(test)
        self.predict_proba = self.model.predict_proba(test)

    def index_predictions(self, index, predictions):
        """Index the predictions.

        :param index: The index to use.
        :type index: list
        :param predictions: The predictions to index.
        :type predictions: list
        """
        if not isinstance(index, list):
            index = list(index)
        if isinstance(predictions, list):
            predictions = [predictions[i] for i in index]
        else:
            predictions = predictions[index]
        return predictions

    def predict(self, X):
        """Predict the class labels for the provided data.

        :param X: Data to predict the labels for.
        :type X: pandas.DataFrame
        :return: Predicted class labels.
        :rtype: list
        """
        index = X.index
        predictions = self.index_predictions(index, self.predictions)
        return predictions

    def predict_proba(self, X):
        """Predict the class probabilities for the provided data.

        :param X: Data to predict the probabilities for.
        :type X: pandas.DataFrame
        :return: Predicted class probabilities.
        :rtype: list[list]
        """
        index = X.index
        pred_proba = self.index_predictions(index, self.predict_proba)
        return pred_proba


class TestSurrogateErrorTree(object):

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    def test_surrogate_error_tree_iris(self, analyzer_type):
        X_train, X_test, y_train, y_test, feature_names, _ = create_iris_data()

        models = create_models_classification(X_train, y_train)

        for model in models:
            run_error_analyzer(model, X_test, y_test, feature_names,
                               analyzer_type)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    def test_surrogate_error_tree_int_categorical(self, analyzer_type):
        X_train, X_test, y_train, y_test, categorical_features = \
            create_adult_census_data()
        model = create_kneighbors_classifier(X_train, y_train)

        run_error_analyzer(model, X_test, y_test, list(X_train.columns),
                           analyzer_type, categorical_features)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    def test_surrogate_error_tree_categorical_filtered(self, analyzer_type):
        X_train, X_test, y_train, y_test, categorical_features = \
            create_adult_census_data()
        model = create_kneighbors_classifier(X_train, y_train)
        filters = [{ARG: [40],
                    COLUMN: 'Age',
                    METHOD: 'less and equal'}]
        run_error_analyzer(model, X_test, y_test, list(X_train.columns),
                           analyzer_type, categorical_features,
                           filters=filters)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    @pytest.mark.parametrize('as_pandas', [True, False])
    def test_error_tree_names_categories_missing_from_cohort(
            self, analyzer_type, as_pandas):
        # the cohort does not contain the first category "a" of "letter"
        letters = np.tile(['a', 'b', 'c', 'd'], 100)
        X = pd.DataFrame({
            'letter': letters,
            'group': np.where(letters == 'a', 'x', 'y')})
        feature_names = list(X.columns)
        if not as_pandas:
            X = X.to_numpy()
        true_y = np.zeros(len(letters), dtype=int)

        class OnlyWrongForLetterC:
            def predict(self, X):
                return (np.asarray(X)[:, 0] == 'c').astype(int)

        model = OnlyWrongForLetterC()
        if analyzer_type == AnalyzerType.MODEL:
            analyzer = ModelAnalyzer(
                model, X, true_y, feature_names, feature_names,
                model_task=ModelTask.CLASSIFICATION)
        else:
            analyzer = PredictionsAnalyzer(
                model.predict(X), X, true_y, feature_names, feature_names,
                model_task=ModelTask.CLASSIFICATION)
        cohort = [{ARG: [1],
                   COLUMN: 'group',
                   METHOD: CohortFilterMethods.METHOD_INCLUDES}]

        tree = analyzer.compute_error_tree(['letter'], cohort, None)

        nodes = {node['condition']: node for node in tree}
        assert set(nodes) == {None, 'letter == c', 'letter != c'}
        assert nodes['letter == c'][ERROR] == 100
        assert nodes['letter != c'][ERROR] == 0
        # the filter of each node selects the rows that the node describes
        for condition in ('letter == c', 'letter != c'):
            node = nodes[condition]
            node_filter = {ARG: [int(arg) for arg in node[ARG]],
                           COLUMN: 'letter',
                           METHOD: node[METHOD]}
            rows = filter_from_cohort(analyzer, cohort + [node_filter], None)
            assert len(rows) == node[SIZE]

    def test_error_tree_on_dataset_in_another_order(self):
        letters = np.tile(['a', 'b', 'c', 'd'], 100)
        X = pd.DataFrame({'letter': letters})
        true_y = np.zeros(len(letters), dtype=int)
        pred_y = (letters == 'c').astype(int)
        analyzer = PredictionsAnalyzer(
            pred_y, X, true_y, ['letter'], ['letter'],
            model_task=ModelTask.CLASSIFICATION)
        dataset = X.assign(**{TRUE_Y: true_y, PRED_Y: pred_y,
                              ROW_INDEX: np.arange(len(letters))})

        tree = analyzer.compute_error_tree_on_dataset(
            ['letter'], dataset.sort_values('letter', ascending=False))

        errors = {node['condition']: node[ERROR] for node in tree}
        assert errors == {None: 100, 'letter == c': 100, 'letter != c': 0}

    def test_encode_with_categories(self):
        dataset = pd.DataFrame({
            'number': [1, 2, 3],
            'letter': pd.Series(['c', np.nan, 'new'], dtype=object)})
        encoded = encode_with_categories(
            ['number', 'letter'], ['letter'], dataset, [['a', 'b', 'c']])
        np.testing.assert_array_equal(encoded, [[2], [np.nan], [-1]])

    def test_large_data_surrogate_error_tree(self):
        # validate tree trains quickly for large data
        X_train, y_train, X_test, y_test, _ = \
            create_binary_classification_dataset(100)
        feature_names = list(X_train.columns)
        model = create_sklearn_random_forest_regressor(X_train, y_train)
        X_test, y_test = replicate_dataset(X_test, y_test)
        assert X_test.shape[0] > 1000000
        t0 = time.time()
        categorical_features = []
        model_analyzer = ModelAnalyzer(model, X_test, y_test,
                                       feature_names, categorical_features)
        max_depth = 3
        num_leaves = 31
        min_child_samples = 20
        categories_reindexed = []
        cat_ind_reindexed = []
        diff = model_analyzer.get_diff()
        surrogate = create_surrogate_model(model_analyzer,
                                           X_test,
                                           diff,
                                           max_depth,
                                           num_leaves,
                                           min_child_samples,
                                           cat_ind_reindexed)
        t1 = time.time()
        execution_time = t1 - t0
        print("creating surrogate model took {} seconds".format(
            execution_time))
        # assert we don't take too long to train the tree on 1 million rows
        # note we train on >1 million rows in ~1 second
        assert execution_time < 20
        model_json = surrogate._Booster.dump_model()
        tree_structure = model_json["tree_info"][0]['tree_structure']
        max_split_index = get_max_split_index(tree_structure) + 1
        assert max_split_index == 3
        cache_subtree_features(tree_structure, feature_names)
        pred_y = model_analyzer.model.predict(X_test)
        traversed_X_test = X_test.copy()
        traversed_X_test[DIFF] = diff
        traversed_X_test[TRUE_Y] = y_test
        traversed_X_test[PRED_Y] = pred_y
        t2 = time.time()
        tree = traverse(traversed_X_test,
                        tree_structure,
                        max_split_index,
                        (categories_reindexed,
                         cat_ind_reindexed),
                        [],
                        feature_names,
                        metric=model_analyzer.metric,
                        classes=model_analyzer.classes)
        t3 = time.time()
        execution_time = t3 - t2
        print("traversing tree took {} seconds".format(execution_time))
        assert tree is not None

    @pytest.mark.parametrize('string_labels', [True, False])
    @pytest.mark.parametrize('metric', [Metrics.ERROR_RATE,
                                        Metrics.PRECISION_SCORE,
                                        Metrics.RECALL_SCORE,
                                        Metrics.ACCURACY_SCORE,
                                        Metrics.F1_SCORE])
    def test_traverse_tree(self, string_labels, metric):
        X_train, X_test, y_train, y_test, categorical_features = \
            create_adult_census_data(string_labels)
        model = create_kneighbors_classifier(X_train, y_train)
        feature_names = list(X_train.columns)
        error_analyzer = ModelAnalyzer(model, X_test, y_test,
                                       feature_names,
                                       categorical_features,
                                       metric=metric)
        categorical_info = get_categorical_info(error_analyzer,
                                                feature_names)
        cat_ind_reindexed, categories_reindexed = categorical_info
        pred_y = model.predict(X_test)
        diff = pred_y != y_test
        max_depth = 3
        num_leaves = 31
        min_child_samples = 20
        surrogate = create_surrogate_model(error_analyzer,
                                           X_test,
                                           diff,
                                           max_depth,
                                           num_leaves,
                                           min_child_samples,
                                           cat_ind_reindexed)
        model_json = surrogate._Booster.dump_model()
        tree_structure = model_json["tree_info"][0]['tree_structure']
        max_split_index = get_max_split_index(tree_structure) + 1
        filtered_indexed_df = X_test
        filtered_indexed_df[DIFF] = diff
        filtered_indexed_df[TRUE_Y] = y_test
        filtered_indexed_df[PRED_Y] = pred_y
        cache_subtree_features(tree_structure, feature_names)
        tree = traverse(filtered_indexed_df,
                        tree_structure,
                        max_split_index,
                        (categories_reindexed,
                         cat_ind_reindexed),
                        [],
                        feature_names,
                        metric=error_analyzer.metric)
        # create dictionary from json tree id to values
        tree_dict = {}
        for entry in tree:
            tree_dict[entry['id']] = entry
        validate_traversed_tree(tree_structure, tree_dict,
                                max_split_index, feature_names,
                                filtered_indexed_df)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    @pytest.mark.parametrize('metric', [Metrics.ERROR_RATE,
                                        Metrics.MACRO_PRECISION_SCORE,
                                        Metrics.MICRO_PRECISION_SCORE,
                                        Metrics.MACRO_RECALL_SCORE,
                                        Metrics.MICRO_RECALL_SCORE,
                                        Metrics.MACRO_F1_SCORE,
                                        Metrics.MICRO_F1_SCORE,
                                        Metrics.ACCURACY_SCORE])
    @pytest.mark.parametrize('min_child_samples', [5, 10, 20])
    @pytest.mark.parametrize('max_depth', [3, 4])
    @pytest.mark.parametrize('num_leaves', [5, 10, 31])
    def test_parameters(self, metric, min_child_samples,
                        max_depth, num_leaves, analyzer_type):
        X_train, X_test, y_train, y_test, feature_names, _ = create_iris_data()

        model = create_kneighbors_classifier(X_train, y_train)
        run_error_analyzer(model, X_test, y_test, feature_names,
                           analyzer_type, max_depth=max_depth,
                           num_leaves=num_leaves,
                           min_child_samples=min_child_samples,
                           metric=metric)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    def test_empty_cohort_cancer_classification(self, analyzer_type):
        X_train, X_test, y_train, y_test, feature_names, _ = \
            create_cancer_data()

        model = create_kneighbors_classifier(X_train, y_train)

        composite_filters = [{COMPOSITE_FILTERS:
                             [{COMPOSITE_FILTERS:
                              [{ARG: [20.45, 22.27],
                                COLUMN: 'mean radius',
                                METHOD: CohortFilterMethods.METHOD_RANGE},
                               {ARG: [10.88, 14.46],
                                COLUMN: 'mean texture',
                                METHOD: CohortFilterMethods.METHOD_RANGE}],
                               OPERATION: CohortFilterOps.AND}],
                             OPERATION: CohortFilterOps.OR}]
        run_error_analyzer(model, X_test, y_test, feature_names,
                           analyzer_type, composite_filters=composite_filters)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    def test_empty_cohort_diabetes_regression(self, analyzer_type):
        X_train, X_test, y_train, y_test, feature_names = \
            create_diabetes_data()

        model = create_kneighbors_classifier(X_train, y_train)

        composite_filters = [{COMPOSITE_FILTERS:
                             [{COMPOSITE_FILTERS:
                              [{ARG: [0.06],
                                COLUMN: 's1',
                                METHOD: CohortFilterMethods.METHOD_GREATER},
                               {ARG: [-0.01],
                                COLUMN: 's2',
                                METHOD: CohortFilterMethods.METHOD_LESS}],
                               OPERATION: CohortFilterOps.AND}],
                             OPERATION: CohortFilterOps.OR}]
        run_error_analyzer(model, X_test, y_test, feature_names,
                           analyzer_type, composite_filters=composite_filters)

    @pytest.mark.parametrize('analyzer_type', [AnalyzerType.MODEL,
                                               AnalyzerType.PREDICTIONS])
    def test_invalid_comparison_titanic(self, analyzer_type):
        (X_train, X_test, y_train, y_test, numeric,
            categorical) = create_simple_titanic_data()
        tree_features = [STRING_INDEX]
        feature_names = categorical + numeric + tree_features
        # Create a bad dummy string categorical feature
        X_train = add_string_index_col(X_train)
        X_test = add_string_index_col(X_test)
        clf = create_titanic_pipeline(X_train, y_train)
        categorical_features = categorical
        tree_features = tree_features + numeric
        with pytest.raises(TypeError) as ve:
            run_error_analyzer(clf, X_test, y_test, feature_names,
                               analyzer_type, categorical_features,
                               tree_features,
                               model_task=ModelTask.CLASSIFICATION)
        assert ('Column string_index of type string is incorrectly treated '
                'as numeric with threshold value') in str(ve.value)

    def test_surrogate_error_tree_with_invalid_feature_names(self):
        X_train, X_test, y_train, y_test, feature_names, _ = create_iris_data()

        model = create_kneighbors_classifier(X_train, y_train)
        err = "not found in dataset. Existing features"
        with pytest.raises(UserConfigValidationException, match=err):
            run_error_analyzer(model, X_test, y_test, feature_names,
                               AnalyzerType.MODEL,
                               tree_features=['invalid_feature'])

    def test_invalid_multidim_label(self):
        X_train, X_test, y_train, y_test, feature_names, _ = create_iris_data()
        model = DummyInvalidShapeModel()
        err = re.escape("The surrogate model could not be trained. "
                        "Predictions and labels must have the same shape. "
                        "Please check the prediction function of the model.")
        with pytest.raises(UserConfigValidationException, match=err):
            run_error_analyzer(model, X_test, y_test, feature_names,
                               AnalyzerType.MODEL)

    @pytest.mark.skipif(not pytorch_installed,
                        reason="requires torch/torchvision")
    def test_surrogate_error_tree_object_detection(self):
        model_task = ModelTask.OBJECT_DETECTION
        model = get_object_detection_fridge_model()

        dataset = load_fridge_object_detection_dataset()
        dataset = dataset.iloc[:3]
        X_test = dataset[[ImageColumns.IMAGE]]
        y_test = dataset[[ImageColumns.LABEL]]
        feature_names = [ImageColumns.IMAGE]
        image_mode = 'RGB'
        model = wrap_model(model, X_test, model_task)
        model = SimplifiedWrappedIndexPredictorModel(model, X_test, image_mode)
        extracted_feature_names = ["mean_pixel_value", "is_cool_image"]
        dummy_data = [[141, True], [54, False], [212, True]]
        ext_dataset = pd.DataFrame(data=dummy_data,
                                   columns=extracted_feature_names)

        run_error_analyzer(model,
                           ext_dataset,
                           y_test,
                           feature_names,
                           AnalyzerType.MODEL,
                           categorical_features=[],
                           model_task=model_task)


def run_error_analyzer(model, X_test, y_test, feature_names,
                       analyzer_type, categorical_features=None,
                       tree_features=None,
                       max_depth=3, num_leaves=31,
                       min_child_samples=20,
                       filters=None,
                       composite_filters=None,
                       metric=None, model_task=None):
    if analyzer_type == AnalyzerType.MODEL:
        error_analyzer = ModelAnalyzer(model, X_test, y_test,
                                       feature_names,
                                       categorical_features,
                                       metric=metric,
                                       model_task=model_task)
    else:
        pred_y = model.predict(X_test)
        error_analyzer = PredictionsAnalyzer(pred_y, X_test, y_test,
                                             feature_names,
                                             categorical_features,
                                             metric=metric,
                                             model_task=model_task)
    if tree_features is None:
        tree_features = feature_names

    # Validate compute_error_tree() output
    tree = error_analyzer.compute_error_tree(
        tree_features, filters, composite_filters,
        max_depth=max_depth, num_leaves=num_leaves,
        min_child_samples=min_child_samples)
    validation_data = X_test.copy()
    if filters is not None or composite_filters is not None:
        validation_data = filter_from_cohort(error_analyzer,
                                             filters,
                                             composite_filters)
        validation_data = validation_data.drop(columns=[TRUE_Y, ROW_INDEX])
        if not isinstance(X_test, pd.DataFrame):
            validation_data = validation_data.values
    is_regression_task = error_analyzer.model_task == ModelTask.REGRESSION
    model_task_na = error_analyzer.model_task is None
    is_regression_metric = error_analyzer.metric in regression_metrics
    is_regression_metric = model_task_na and is_regression_metric
    is_regression = is_regression_task or is_regression_metric
    validate_error_tree(tree, len(validation_data), min_child_samples,
                        is_regression)

    # validate wrapper method compute_error_tree() output
    new_tree = compute_error_tree(
        error_analyzer, tree_features, filters, composite_filters,
        max_depth=max_depth, num_leaves=num_leaves,
        min_child_samples=min_child_samples)
    validate_error_tree(new_tree, len(validation_data),
                        min_child_samples, is_regression)

    # Validate compute_error_tree_on_dataset() output
    if len(validation_data) > 0:
        dataset = X_test.copy()
        if not isinstance(dataset, pd.DataFrame):
            dataset = pd.DataFrame(data=dataset, columns=tree_features)
        dataset[TRUE_Y] = y_test
        dataset[ROW_INDEX] = np.arange(0, len(y_test))
        if analyzer_type == AnalyzerType.PREDICTIONS:
            dataset[PRED_Y] = model.predict(X_test)
    else:
        if isinstance(tree_features, np.ndarray):
            tree_features_list = tree_features.tolist()
        else:
            tree_features_list = tree_features
        if analyzer_type == AnalyzerType.PREDICTIONS:
            dataset = pd.DataFrame(
                data=[],
                columns=tree_features_list + [TRUE_Y, ROW_INDEX, PRED_Y])
        else:
            dataset = pd.DataFrame(
                data=[],
                columns=tree_features_list + [TRUE_Y, ROW_INDEX])

    new_tree = error_analyzer.compute_error_tree_on_dataset(
        tree_features, pd.concat([dataset, dataset]),
        max_depth=max_depth, num_leaves=num_leaves,
        min_child_samples=min_child_samples)

    validate_error_tree(new_tree, len(pd.concat([dataset, dataset])),
                        min_child_samples, is_regression)


def validate_error_tree(tree, validation_data_len, min_child_samples,
                        is_regression):
    assert tree is not None
    assert len(tree) > 0
    assert ERROR in tree[0]
    assert ID in tree[0]
    assert PARENTID in tree[0]
    assert tree[0][PARENTID] is None
    assert SIZE in tree[0]
    assert tree[0][SIZE] == validation_data_len
    for node in tree:
        assert node[SIZE] >= min(min_child_samples, validation_data_len)
        if not is_regression:
            assert isinstance(node[ERROR], int)


def validate_traversed_tree(tree, tree_dict, max_split_index,
                            feature_names, df,
                            parent_id=None):
    if SPLIT_INDEX in tree:
        nodeid = tree[SPLIT_INDEX]
    elif LEAF_INDEX in tree:
        nodeid = max_split_index + tree[LEAF_INDEX]
    else:
        nodeid = 0

    assert tree_dict[nodeid]['id'] == nodeid
    assert tree_dict[nodeid]['parentId'] == parent_id
    if SPLIT_FEATURE in tree:
        node_name = feature_names[tree[SPLIT_FEATURE]]
    else:
        node_name = None
    assert tree_dict[nodeid]['nodeName'] == node_name
    if INTERNAL_COUNT in tree:
        assert tree[INTERNAL_COUNT] == tree_dict[nodeid][SIZE]
    else:
        assert tree[LEAF_COUNT] == tree_dict[nodeid][SIZE]

    # validate children
    if 'leaf_value' not in tree:
        left_child = tree[TreeSide.LEFT_CHILD]
        right_child = tree[TreeSide.RIGHT_CHILD]
        validate_traversed_tree(left_child,
                                tree_dict,
                                max_split_index,
                                feature_names,
                                df,
                                nodeid)
        validate_traversed_tree(right_child,
                                tree_dict,
                                max_split_index,
                                feature_names,
                                df,
                                nodeid)


def add_string_index_col(dataset):
    """Add an index column of type string instead of numeric to the dataset.

    :param dataset: Dataset to add the index column of type string to.
    :type dataset: pandas.DataFrame
    """
    dataset = dataset.reset_index()
    dataset[STRING_INDEX] = dataset['index'].astype('string')
    dataset.drop(columns=['index'], inplace=True)
    return dataset
