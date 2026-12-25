# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

import pandas as pd
import pytest

from responsibleai.databalanceanalysis import FeatureBalanceMeasures

from ..common_utils import assert_series_and_dict_equal
from .conftest import SYNTHETIC_DATA_GENDER, SYNTHETIC_DATA_LABEL


class TestFeatureBalanceMeasures:
    @pytest.mark.parametrize(
        "values",
        [
            pd.Series(["a", None, "b", "a", "b", "a"], dtype=object),
            pd.Series([1.0, float("nan"), 2.0, 1.0, 2.0, 1.0]),
            pd.Series(
                ["a", None, "b", "a", "b", "a"], dtype="category"
            ),
            pd.Series(
                ["a", pd.NA, "b", "a", "b", "a"], dtype="string"
            ),
            pd.Series([1, pd.NA, 2, 1, 2, 1], dtype="Int64"),
            pd.Series(
                [True, None, False, True, False, True], dtype=object
            ),
            pd.Series(
                [
                    pd.Timestamp("2020-01-01"),
                    pd.NaT,
                    pd.Timestamp("2020-01-02"),
                    pd.Timestamp("2020-01-01"),
                    pd.Timestamp("2020-01-02"),
                    pd.Timestamp("2020-01-01"),
                ]
            ),
            pd.Series(
                ["a", None, "b", pd.NaT, "a", "b"], dtype=object
            ),
        ],
        ids=[
            "object-none",
            "float-nan",
            "category",
            "string-na",
            "Int64-na",
            "bool-none",
            "datetime-nat",
            "object-none-nat",
        ],
    )
    def test_missing_values_match_rows_removed(self, values):
        data = pd.DataFrame(
            {"group": values, "label": [1, 1, 0, 0, 1, 0]}
        )
        expected_data = data[data["group"].notna()]

        actual = FeatureBalanceMeasures(
            cols_of_interest=["group"], label_col="label", pos_label=1
        ).measures(data)
        expected = FeatureBalanceMeasures(
            cols_of_interest=["group"], label_col="label", pos_label=1
        ).measures(expected_data)

        pd.testing.assert_frame_equal(actual, expected)

    def test_columns_of_interest_are_filtered_independently(self):
        data = pd.DataFrame(
            {
                "group_a": ["a", None, "b", "a", "b"],
                "group_b": ["x", "y", None, "x", "y"],
                "label": [1, 0, 1, 0, 1],
            }
        )
        actual = FeatureBalanceMeasures(
            cols_of_interest=["group_a", "group_b"],
            label_col="label",
            pos_label=1,
        ).measures(data)
        expected = pd.concat(
            [
                FeatureBalanceMeasures(
                    cols_of_interest=[column],
                    label_col="label",
                    pos_label=1,
                ).measures(data[data[column].notna()])
                for column in ["group_a", "group_b"]
            ]
        )

        pd.testing.assert_frame_equal(actual, expected)

    def test_one_value_plus_missing_warns_and_returns_empty(self):
        data = pd.DataFrame(
            {"group": ["a", None, "a", pd.NA], "label": [1, 0, 0, 1]}
        )
        warn_text = ("Column 'group' has less than 2 unique values, so"
                     " feature balance measures for label==1 are not being"
                     " computed for this column.")

        with pytest.warns(UserWarning, match=warn_text):
            result = FeatureBalanceMeasures(
                cols_of_interest=["group"],
                label_col="label",
                pos_label=1,
            ).measures(data)

        assert result.empty

    @pytest.mark.parametrize(
        "values,no_positive_value",
        [
            (["a", "a", "b", "b", "c", "c"], "c"),
            ([1, 1, 2, 2, 3, 3], 3),
        ],
    )
    def test_value_without_positive_rows(self, values, no_positive_value):
        data = pd.DataFrame(
            {"group": values, "label": [1, 0, 1, 1, 0, 0]}
        )
        expected_data = data.copy()
        expected_data["group"] = expected_data["group"].astype("category")

        actual = FeatureBalanceMeasures(
            cols_of_interest=["group"], label_col="label", pos_label=1
        ).measures(data)
        expected = FeatureBalanceMeasures(
            cols_of_interest=["group"], label_col="label", pos_label=1
        ).measures(expected_data)

        pd.testing.assert_frame_equal(actual, expected)
        first_to_missing = actual[
            (actual["ClassA"] == values[0]) &
            (actual["ClassB"] == no_positive_value)
        ].iloc[0]
        assert first_to_missing["StatisticalParity"] == 0.5
        missing_pairs = actual[
            (actual["ClassA"] == no_positive_value) |
            (actual["ClassB"] == no_positive_value)
        ]
        assert not missing_pairs.iloc[:, 3:].isna().any().any()

    # Each group is (rows with the positive label, other rows). The p-value
    # of a gap t between two groups is 1/2 - arctan(|t|) / pi.
    @pytest.mark.parametrize(
        "men,women,expected_gap,expected_p_value",
        [
            # (0.5 - 0.25) / 0.5 - (0 - 0.25) / 0.5
            ((50, 0), (0, 50), 1.0, 0.25),
            ((0, 50), (50, 0), -1.0, 0.25),
            ((25, 25), (25, 25), 0.0, 0.5),
            ((40, 40), (10, 10), 0.0, 0.5),
            # (0.22 - 0.64 * 0.25) / 0.4 - (0.03 - 0.36 * 0.25) / 0.3
            ((22, 42), (3, 33), 0.35, 0.3928330766),
        ],
        ids=[
            "only-men-positive",
            "only-women-positive",
            "same-rate-equal-sizes",
            "same-rate-unequal-sizes",
            "different-rate-unequal-sizes",
        ],
    )
    def test_ttest_measures_association_with_positive_label(
        self, men, women, expected_gap, expected_p_value
    ):
        data = pd.DataFrame(
            {
                "gender": ["Male"] * sum(men) + ["Female"] * sum(women),
                "label": (
                    [1] * men[0] + [0] * men[1] +
                    [1] * women[0] + [0] * women[1]
                ),
            }
        )

        result = FeatureBalanceMeasures(
            cols_of_interest=["gender"], label_col="label", pos_label=1
        ).measures(data).iloc[0]

        assert (result["ClassA"], result["ClassB"]) == ("Male", "Female")
        assert result["TTest"] == pytest.approx(expected_gap)
        assert result["TTestPValue"] == pytest.approx(expected_p_value)

    def test_synthetic_data(
        self, synthetic_data, expected_feature_balance_measures_gender
    ):
        feat_measures = (
            FeatureBalanceMeasures(
                cols_of_interest=[SYNTHETIC_DATA_GENDER],
                label_col=SYNTHETIC_DATA_LABEL,
                pos_label=1,
            )
            .measures(dataset=synthetic_data)
            .query("ClassA == 'Male' and ClassB == 'Female'")
            .iloc[0]
        )
        assert_series_and_dict_equal(
            feat_measures, expected_feature_balance_measures_gender
        )

    def test_adult_data(self, adult_data, adult_data_feature_balance_measures):
        train_df, test_df, categorical_cols, target_col, classes = adult_data
        full_df = pd.concat([train_df, test_df])
        pos_label = "1"

        feat_measures = FeatureBalanceMeasures(
            cols_of_interest=categorical_cols,
            label_col=target_col,
            pos_label=pos_label,
        ).measures(dataset=full_df)
        actual = pd.concat(
            [
                feat_measures.query(
                    "(ClassA == 'White' and ClassB == 'Other')"
                ),
                feat_measures.query(
                    "(ClassA == 'Male' and ClassB == 'Female')"
                ),
            ]
        )
        pd.testing.assert_frame_equal(
            actual.reset_index(drop=True),
            adult_data_feature_balance_measures[pos_label].reset_index(
                drop=True
            ),
        )

    def test_col_less_than_two_unique_values(self, singular_valued_col_data):
        col_of_interest = "col1"
        target_feature = "target"
        pos_label = 1

        warn_text = (f"Column '{col_of_interest}' has less than 2 unique"
                     " values, so feature balance measures for"
                     f" {target_feature}=={pos_label} are not being computed"
                     " for this column.")
        with pytest.warns(UserWarning, match=warn_text):
            FeatureBalanceMeasures(
                cols_of_interest=[col_of_interest],
                label_col=target_feature,
                pos_label=pos_label,
            ).measures(singular_valued_col_data)
