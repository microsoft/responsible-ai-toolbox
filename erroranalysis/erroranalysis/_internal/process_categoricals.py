# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

"""Module for processing categorical features and their values."""
from typing import Dict, List, Tuple

import numpy
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.preprocessing import OrdinalEncoder


def process_categoricals(all_feature_names: List[str],
                         categorical_features: List[str],
                         dataset: pd.DataFrame) -> \
        Tuple[List[List[str]], List[int], Dict[int, str], numpy.ndarray]:
    """Process categorical features to return the categories, indices
     and encoded values.

    :param all_feature_names: The list of all feature names.
    :type all_feature_names: list[str]
    :param categorical_features: The list of categorical features.
    :type categorical_features: list[str]
    :param dataset: The dataset.
    :type dataset: pd.DataFrame
    :return: The list of unique categories,
        the list of indices of categorical features,
        the dictionary of indices and categorical values
        and the encoded data.
    :rtype: (list[list[str]], list[int], dict[int, str], numpy.ndarray)
    """
    categories = []
    categorical_indexes = []
    category_dictionary = {}
    string_ind_data = numpy.array([])

    if categorical_features:
        categorical_indexes = [all_feature_names.index(feature)
                               for feature in categorical_features]
        ordinal_enc = OrdinalEncoder()
        ct = ColumnTransformer([('ord', ordinal_enc,
                                 categorical_indexes)],
                               remainder='drop')
        string_ind_data = ct.fit_transform(dataset)
        transformer_categories = ct.transformers_[0][1].categories_
        for category_arr, category_index in zip(transformer_categories,
                                                categorical_indexes):
            category_values = category_arr.tolist()
            categories.append(category_values)
            category_dictionary[category_index] = category_values

    return categories, categorical_indexes, category_dictionary, \
        string_ind_data


def encode_with_categories(all_feature_names: List[str],
                           categorical_features: List[str],
                           dataset: pd.DataFrame,
                           categories: List[List[str]]) -> numpy.ndarray:
    """Encode categorical features as indexes into the given categories.

    A cohort may not contain all categories of the full dataset, so the
    encoded values from process_categoricals can have a different meaning
    in the cohort.

    :param all_feature_names: The list of all feature names.
    :type all_feature_names: list[str]
    :param categorical_features: The list of categorical features.
    :type categorical_features: list[str]
    :param dataset: The dataset to encode.
    :type dataset: pd.DataFrame
    :param categories: The list of unique categories for each
        categorical feature.
    :type categories: list[list[str]]
    :return: The encoded categorical features. Missing values stay NaN, and
        values that are not in the categories are encoded as -1.
    :rtype: numpy.ndarray
    """
    dataset_categories, _, _, encoded = process_categoricals(
        all_feature_names, categorical_features, dataset)
    for idx, (dataset_values, values) in enumerate(
            zip(dataset_categories, categories)):
        new_codes = pd.Index(values, dtype=object).get_indexer(
            pd.Index(dataset_values, dtype=object))
        has_code = ~numpy.isnan(encoded[:, idx])
        encoded[has_code, idx] = new_codes[encoded[has_code, idx].astype(int)]
    return encoded
