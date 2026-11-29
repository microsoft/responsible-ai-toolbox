# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

import numpy as np
import pandas as pd
import pytest

from raiutils.exceptions import UserConfigValidationException
from raiutils.sampling import generate_random_sample


class TestRandomSampling:
    def validate_sampled_data(
            self, original_data, sampled_data, num_requested_samples):
        if original_data.shape[0] > num_requested_samples:
            assert sampled_data.shape[0] == num_requested_samples
        else:
            assert sampled_data.shape[0] == original_data.shape[0]
        assert sampled_data.shape[1] == original_data.shape[1]
        assert isinstance(sampled_data, type(original_data))

    def generate_dataset(self, is_classification=False, is_skewed=False):
        """Generate a classification/regression dataset."""
        X1 = np.arange(1000)
        if is_classification:
            y = np.round(np.sin(X1)).astype('int')
        else:
            y = np.sin(X1)

        if is_classification and is_skewed:
            y[0] = 2

        X2 = np.cos(X1)
        X3 = np.cos(X1)

        train_numpy = np.hstack((
            y.reshape(-1, 1),
            X2.reshape(-1, 1),
            X3.reshape(-1, 1)))
        train = pd.DataFrame(
            data=train_numpy, columns=['target_column', 'col2', 'col3'])
        target_column_name = 'target_column'

        if is_classification:
            classes = np.unique(y).tolist()
        else:
            classes = None

        return train, target_column_name, classes

    def test_generate_random_sample_classification(self):
        dataset, target_column_name, classes = self.generate_dataset(
            is_classification=True)
        sampled_dataset = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=500,
            is_classification=True)
        self.validate_sampled_data(
            original_data=dataset,
            sampled_data=sampled_dataset,
            num_requested_samples=500)
        for some_class in classes:
            assert some_class in sampled_dataset['target_column'].values

    def test_generate_random_sample_classification_skewed_data(self):
        dataset, target_column_name, classes = self.generate_dataset(
            is_classification=True, is_skewed=True)
        sampled_dataset = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=500,
            is_classification=True)
        self.validate_sampled_data(
            original_data=dataset,
            sampled_data=sampled_dataset,
            num_requested_samples=500)
        for some_class in classes:
            assert some_class in sampled_dataset['target_column'].values

    def test_generate_random_sample_regression(self):
        dataset, target_column_name, _ = self.generate_dataset(
            is_classification=True)
        sampled_dataset = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=500,
            is_classification=False)
        self.validate_sampled_data(
            original_data=dataset,
            sampled_data=sampled_dataset,
            num_requested_samples=500)

        same_dataset = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=5000,
            is_classification=False)
        self.validate_sampled_data(
            original_data=dataset,
            sampled_data=same_dataset,
            num_requested_samples=5000)

    @pytest.mark.parametrize(
        "number_samples, expected_number_samples",
        [
            (np.int64(500), 500),
            (np.int32(500), 500),
            (np.uint16(500), 500),
            (np.uint64(500), 500),
            (np.uint8(200), 200),
        ])
    def test_generate_random_sample_accepts_numpy_integer(
            self, number_samples, expected_number_samples):
        dataset, target_column_name, _ = self.generate_dataset()
        expected = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=expected_number_samples)
        actual = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=number_samples)

        assert len(actual) == expected_number_samples
        assert actual.equals(expected)

    def test_generate_random_sample_accepts_numpy_boolean(self):
        dataset, target_column_name, classes = self.generate_dataset(
            is_classification=True)
        sampled_dataset = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=500,
            is_classification=np.bool_(True))
        expected = generate_random_sample(
            dataset=dataset, target_column=target_column_name,
            number_samples=500,
            is_classification=True)

        assert len(sampled_dataset) == 500
        assert sampled_dataset.equals(expected)
        for some_class in classes:
            assert some_class in sampled_dataset['target_column'].values

    @pytest.mark.parametrize(
        "number_samples",
        [
            True,
            False,
            np.bool_(True),
            2.0,
            "5",
            None,
            np.timedelta64(5),
            np.timedelta64(5, "ns"),
            np.timedelta64(5, "D"),
            np.timedelta64("NaT"),
        ])
    def test_generate_random_sample_rejects_non_integer_count(
            self, number_samples):
        dataset, target_column_name, _ = self.generate_dataset()

        with pytest.raises(
                UserConfigValidationException,
                match="Expecting an integer for number_samples"):
            generate_random_sample(
                dataset=dataset, target_column=target_column_name,
                number_samples=number_samples)

    @pytest.mark.parametrize("number_samples", [0, -1, np.int64(0)])
    def test_generate_random_sample_rejects_non_positive_count(
            self, number_samples):
        dataset, target_column_name, _ = self.generate_dataset()

        with pytest.raises(
                UserConfigValidationException,
                match="should be greater than zero"):
            generate_random_sample(
                dataset=dataset, target_column=target_column_name,
                number_samples=number_samples)

    @pytest.mark.parametrize("is_classification", [1, "yes", None])
    def test_generate_random_sample_rejects_non_boolean_classification(
            self, is_classification):
        dataset, target_column_name, _ = self.generate_dataset()

        with pytest.raises(
                UserConfigValidationException,
                match="Expecting a boolean for is_classification"):
            generate_random_sample(
                dataset=dataset, target_column=target_column_name,
                number_samples=500,
                is_classification=is_classification)
